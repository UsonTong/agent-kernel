import { setTimeout as delay } from 'node:timers/promises';
import { observeDispatch, type WorkerObserver } from '../orca/observation.js';
import type { OrcaWorkerEvent } from '../orca/adapter.js';
import { OrcaWorkerBlockedError } from '../orca/runner.js';
import type { OrcaWorkerHandle, WorkerStartRequest } from '../orca/start.js';
import type { CrossModelReviewer, CrossModelReviewResult } from '../verify/contract.js';
import type { TaskSpec } from './spec.js';

export interface ReviewOrca extends WorkerObserver {
  startWorker(request: WorkerStartRequest): Promise<OrcaWorkerHandle>;
  peekRunMessages(runId: string): Promise<OrcaWorkerEvent[]>;
  stopWorker(dispatchId: string): Promise<unknown>;
  releaseWorker(dispatchId: string): Promise<unknown>;
}

export interface ReviewContext {
  taskId: string;
  fencingToken: number;
  title: string;
  spec: TaskSpec;
  /** Exact Orca selector of the task worktree, id:<repo>::<path>. */
  worktreeSelector: string;
  branch: string;
  model?: string;
  effort?: string;
  timeoutMs: number;
  /** Interval between non-blocking mailbox peeks while waiting for the reviewer. */
  pollIntervalMs?: number;
  onDispatched?: (worker: OrcaWorkerHandle) => void;
}

/**
 * Polls without --wait: the kernel only peeks, so older unread mail would make `check --peek --wait` return at once
 * and spin. Returns the reviewer's worker_done or escalation, or null at the deadline.
 */
export async function waitForDispatchSettlement(orca: Pick<ReviewOrca, 'peekRunMessages' | 'showWorker'>, runId: string, dispatchId: string,
  timeoutMs: number, pollIntervalMs = 5000, onHandoff?: (id: string) => void): Promise<OrcaWorkerEvent | null> {
  const ids = new Set([dispatchId]);
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (orca.showWorker) {
      const chain = await observeDispatch(orca, dispatchId, runId).catch(() => undefined);
      if (chain && chain.ids.length > 1) {
        for (const id of chain.ids) ids.add(id);
        dispatchId = chain.worker.dispatchId;
        onHandoff?.(dispatchId);
      }
    }
    const events = await orca.peekRunMessages(runId);
    const settled = events.find((event) => ids.has(event.dispatchId) && (event.type === 'worker_done' || event.type === 'escalation'));
    if (settled) return settled;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return null;
    await delay(Math.min(pollIntervalMs, remaining));
  }
}

const maxDiff = 40_000;
export const REVIEW_MARKER = 'REVIEW_DECISION=';

export function reviewBrief(context: ReviewContext, request: Parameters<CrossModelReviewer>[0]): string {
  const { evidence } = request;
  const diff = request.diff.length > maxDiff
    ? `${request.diff.slice(0, maxDiff)}\n[diff truncated at ${maxDiff} characters; read the rest with git diff]` : request.diff;
  return [
    `# Read-only review: ${context.title}`,
    `You are the cross-model reviewer for kernel task ${context.taskId}. Another model (${request.authorProvider}) wrote commit ${evidence.headCommit} on branch \`${context.branch}\`, based on ${evidence.baseCommit}.`,
    'This is a READ-ONLY review. Do not edit files, stage, commit, check out, reset, install packages or run anything that writes. Only read the code and the diff (for example with `git diff` or `git show`).',
    `## Goal of the task\n${context.spec.goal}`,
    `## Acceptance criteria\n${context.spec.acceptance.map((item) => `- ${item}`).join('\n') || '- The project acceptance commands pass.'}`,
    `## Kernel checks so far\n${evidence.checks.filter((check) => check.status !== 'not_run').map((check) => `- ${check.id}: ${check.status} (${check.detail})`).join('\n')}`,
    ...(evidence.externalVerification?.length ? [
      `## Checks assigned to the project manager\nThese checks are outside this kernel run. Report them as pending external verification and review the implementation and the remaining criteria.\n${evidence.externalVerification.map((item) => `- ${item}`).join('\n')}`,
    ] : []),
    ...(evidence.pendingExternalTests?.length ? [
      `## New tests awaiting Windows execution\nInspect the source and assertions of each new test in the diff. Their execution remains pending.\n${evidence.pendingExternalTests.map((file) => `- ${file}`).join('\n')}`,
    ] : []),
    `## Diff\n\`\`\`diff\n${diff}\n\`\`\``,
    'Approve only if the change achieves the goal and acceptance criteria, does not special-case tests or weaken checks, and has no unrelated or risky changes.',
    `When done, send worker_done with --outcome succeeded. The first line of the body must be exactly ${REVIEW_MARKER}APPROVE or ${REVIEW_MARKER}REJECT, followed by your reasons.`,
  ].join('\n\n');
}

/** An escalation saying the agent never got past a startup screen. */
export function startBlocked(event: OrcaWorkerEvent): boolean {
  return event.type === 'escalation' && (event.stopReason === 'start-blocked'
    || /needs a person before it can start/i.test(`${event.subject ?? ''}\n${event.body ?? ''}`));
}

export function parseReviewReply(event: OrcaWorkerEvent | null): CrossModelReviewResult {
  if (!event) return { decision: 'unavailable', summary: 'The reviewer did not report before the timeout' };
  const text = [event.subject, event.body].filter(Boolean).join('\n');
  if (event.type !== 'worker_done' || event.payload.outcome === 'failed') {
    return { decision: 'unavailable', summary: `Reviewer ${event.type}: ${text}`.slice(0, 8000) };
  }
  const match = new RegExp(`${REVIEW_MARKER}(APPROVE|REJECT)\\b`).exec(text);
  if (!match) return { decision: 'unavailable', summary: `Reviewer reply had no ${REVIEW_MARKER} line: ${text}`.slice(0, 8000) };
  return { decision: match[1] === 'APPROVE' ? 'approve' : 'reject', summary: text.slice(0, 8000) };
}

/** Starts a separate worker of another provider in the task worktree and waits for its verdict. */
export function createOrcaReviewer(orca: ReviewOrca, context: ReviewContext): CrossModelReviewer {
  return async (request) => {
    const worker = await orca.startWorker({
      // One start key per reviewer: the adapter refuses a second, different start under the same key.
      taskId: `${context.taskId}#review#${request.evidence.headCommit}#${request.reviewerProvider}`, fencingToken: context.fencingToken,
      agent: request.reviewerProvider, worktree: context.worktreeSelector,
      ...(context.model ? { model: context.model, ...(context.effort ? { effort: context.effort } : {}) } : {}),
      startTimeoutMs: 90_000, taskTitle: `Review ${context.taskId}`, spec: reviewBrief(context, request),
    });
    context.onDispatched?.(worker);
    let target = worker.dispatchId;
    try {
      if (!worker.runId) return { decision: 'unavailable', summary: 'Orca did not return the reviewer run ID' };
      const reply = await waitForDispatchSettlement(orca, worker.runId, worker.dispatchId, context.timeoutMs, context.pollIntervalMs,
        (id) => { target = id; });
      // Orca can accept the start and then report that the agent waits at a startup screen.
      if (reply && startBlocked(reply)) throw new OrcaWorkerBlockedError(target, 'start-blocked', reply.body);
      return parseReviewReply(reply);
    } finally {
      await orca.stopWorker(target).catch(() => undefined);
      await orca.releaseWorker(target).catch(() => undefined);
    }
  };
}
