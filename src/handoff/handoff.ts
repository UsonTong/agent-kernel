import type { JsonValue } from '../ledger/events.js';
import type { Ledger } from '../ledger/ledger.js';
import type { DispatchBudgetOptions, ProviderBudget } from '../routing/budget.js';
import { StaleFencingTokenError, TaskNotClaimableError } from '../state/errors.js';
import { TaskStateMachine, type TaskLeaseState } from '../state/state-machine.js';
import type { AcceptanceContract, VerificationEvidence } from '../verify/contract.js';
import { projectContract } from '../verify/project-contract.js';
import { assertWorktreeRoot, writeWipCheckpoint } from './checkpoint.js';
import { withKernelGit } from './git.js';
import { assertTaskLease, operationClock, taskProject } from './lease.js';
import { verifyCheckpoint } from './verification.js';
import { WorktreeWriterLock, type WorktreeWriteLease, type WriterCredentials } from './writer-lock.js';

export type QuotaBudgetGuard = Pick<ProviderBudget, 'canHandoff' | 'canDispatchProvider' | 'recordHandoff'>;

export interface HandoffContext extends WriterCredentials {
  taskId: string;
  projectId: string;
  worktreePath: string;
  fromProvider: string;
  candidateProviders: readonly string[];
  providerBudgets?: Readonly<Record<string, DispatchBudgetOptions>>;
  baseCommit: string;
  lastPassedCommit: string;
  frozenSpec: JsonValue;
  remainingSteps: readonly string[];
  forbiddenPaths: readonly string[];
  expectedFailingTests: readonly string[];
  verifyContract: AcceptanceContract;
  writer?: WorktreeWriteLease;
  executionId?: string;
  nowMs?: number;
  tempRoot?: string;
}

type PacketDetails = {
  taskId: string;
  projectId: string;
  worktreePath: string;
  fromProvider: string;
  toProvider: string;
  frozenSpec: JsonValue;
  baseCommit: string;
  handoffCommit: string;
  releasedFencingToken: number;
  remainingSteps: string[];
  forbiddenPaths: string[];
  expectedFailingTests: string[];
  diffStat: string;
};

export type HandoffPacket = PacketDetails & (
  { rolledBack: false; evidence: VerificationEvidence }
  | { rolledBack: true; rejectedWipCommit: string; failureEvidence: VerificationEvidence }
);

export type HandoffEscalation = {
  outcome: 'escalate_needs_decision';
  reason: string;
  rejectedProviders?: { provider: string; reason: string }[];
};

export type HandoffResult = HandoffEscalation | { outcome: 'prepared'; packet: HandoffPacket; task: TaskLeaseState };

export interface HandoffDependencies {
  ledger: Ledger;
  budget: QuotaBudgetGuard;
  stateMachine?: TaskStateMachine;
}

export interface HandoffClaimOptions {
  taskId: string;
  provider: string;
  ownerId: string;
  leaseDurationMs: number;
  nowMs?: number;
  tempRoot?: string;
}

function providerName(provider: string): string {
  const name = provider.trim().toLowerCase();
  return name === 'agy' ? 'antigravity' : name;
}

export function prepareHandoff(context: HandoffContext, budget: QuotaBudgetGuard, nowMs = context.nowMs ?? Date.now()):
  HandoffEscalation | { outcome: 'ready'; toProvider: string } {
  const maximum = budget.canHandoff(context.taskId);
  if (!maximum.allowed) return { outcome: 'escalate_needs_decision', reason: maximum.reason };
  const rejectedProviders: { provider: string; reason: string }[] = [];
  for (const provider of context.candidateProviders) {
    const normalized = providerName(provider);
    if (!normalized || normalized === providerName(context.fromProvider)) continue;
    const decision = budget.canDispatchProvider(normalized, { ...(context.providerBudgets?.[provider]
      ?? context.providerBudgets?.[normalized]), nowMs });
    if (decision.allowed) return { outcome: 'ready', toProvider: normalized };
    rejectedProviders.push({ provider: normalized, reason: decision.reason });
  }
  return { outcome: 'escalate_needs_decision', reason: 'no_eligible_provider', rejectedProviders };
}

/** The caller must stop the departing worker's writes before executing its handoff. */
export async function executeHandoff(context: HandoffContext, dependencies: HandoffDependencies): Promise<HandoffResult> {
  const { ledger, budget } = dependencies;
  const state = dependencies.stateMachine ?? new TaskStateMachine(ledger);
  const clock = operationClock(context.nowMs);
  const plan = prepareHandoff(context, budget, clock());
  if (plan.outcome !== 'ready') return plan;
  const frozenSpec = structuredClone(context.frozenSpec);
  const project = taskProject(ledger, context.taskId, context.projectId);
  const verifyContract = projectContract(ledger, project.id) ?? structuredClone(context.verifyContract);
  const remainingSteps = [...context.remainingSteps];
  const forbiddenPaths = [...context.forbiddenPaths];
  const expectedFailingTests = [...context.expectedFailingTests];
  const locks = new WorktreeWriterLock();
  const writer = context.writer ?? locks.acquire(context.worktreePath, context);
  try {
    const live = () => {
      locks.assertHeld(context.worktreePath, context, writer);
      return assertTaskLease(state, context.taskId, context, clock(), ['running', 'verifying'], 'rework_queued');
    };
    live();
    return await withKernelGit(context.tempRoot, async (git) => {
      const path = writer.worktreePath;
      await assertWorktreeRoot(git, path);
      const [baseCommit, lastPassed, initialHead] = await Promise.all([
        git.commitOid(path, context.baseCommit), git.commitOid(path, context.lastPassedCommit), git.commitOid(path, 'HEAD'),
      ]);
      if (!(await git.isAncestor(path, baseCommit, lastPassed)) || !(await git.isAncestor(path, lastPassed, initialHead))) {
        throw new Error('The last passed checkpoint must be between the task baseline and the worktree HEAD');
      }
      const checkpoint = await writeWipCheckpoint(git, { ...context, persistence: {
        ledger, stateMachine: state, taskId: context.taskId,
        ...(context.executionId ? { executionId: context.executionId } : {}),
      } }, writer, clock, true);
      const validation = await verifyCheckpoint(git, path, baseCommit, checkpoint.wipCommit,
        { ...verifyContract, protectedPaths: [...new Set([...(verifyContract.protectedPaths ?? []), ...forbiddenPaths])] }, context.fromProvider);
      const latest = prepareHandoff({ ...context, candidateProviders: [plan.toProvider] }, budget, clock());
      if (latest.outcome !== 'ready') return latest;

      const rolledBack = validation.verdict !== 'verified';
      const handoffCommit = rolledBack ? lastPassed : checkpoint.wipCommit;
      const diffStat = (await git.run(path, ['diff', '--stat', '--no-ext-diff', '--no-textconv', baseCommit, handoffCommit, '--'])).trim();
      if (await git.commitOid(path, 'HEAD') !== checkpoint.wipCommit) throw new Error('The worktree HEAD changed during checkpoint verification');
      live();
      if (rolledBack) {
        await git.run(path, ['reset', '--hard', lastPassed]);
        live();
        await git.run(path, ['clean', '-fd']);
      }
      if (await git.commitOid(path, 'HEAD') !== handoffCommit || !(await git.isClean(path))) {
        throw new Error('The handoff worktree is not clean at the selected checkpoint');
      }

      const task = live();
      const nowMs = clock();
      const recorded = budget.recordHandoff(task.id, context.fromProvider, plan.toProvider, nowMs);
      if (!recorded.allowed) return { outcome: 'escalate_needs_decision', reason: recorded.reason };
      const details: PacketDetails = {
        taskId: task.id, projectId: context.projectId, worktreePath: path, fromProvider: providerName(context.fromProvider),
        toProvider: plan.toProvider, frozenSpec, baseCommit, handoffCommit, releasedFencingToken: task.fencingToken + 1,
        remainingSteps, forbiddenPaths, expectedFailingTests, diffStat,
      };
      const packet: HandoffPacket = rolledBack ? { ...details, rolledBack, rejectedWipCommit: checkpoint.wipCommit,
        failureEvidence: validation.evidence } : { ...details, rolledBack, evidence: validation.evidence };
      ledger.appendEvent({ entityType: 'task', entityId: task.id, taskId: task.id, ts: nowMs,
        eventType: 'task.handoff_prepared', fencingToken: task.fencingToken, payload: packet });
      const releasedTask = state.transitionTask(task.id, 'rework_queued', { ownerId: context.ownerId, fencingToken: context.fencingToken, nowMs });
      writer.release();
      return { outcome: 'prepared', packet, task: releasedTask };
    });
  } finally {
    if (!context.writer) writer.release();
  }
}

export async function claimHandoff(options: HandoffClaimOptions, dependencies: Pick<HandoffDependencies, 'ledger' | 'stateMachine'>):
  Promise<{ packet: HandoffPacket; task: TaskLeaseState; writer: WorktreeWriteLease }> {
  const state = dependencies.stateMachine ?? new TaskStateMachine(dependencies.ledger);
  const clock = operationClock(options.nowMs);
  const read = dependencies.ledger.db.prepare(`
    SELECT payload_json AS packet FROM events WHERE task_id = ? AND event_type = 'task.handoff_prepared' ORDER BY seq DESC LIMIT 1
  `).get(options.taskId) as { packet: string } | undefined;
  if (!read) throw new Error(`No handoff is available for task ${options.taskId}`);
  const packet = JSON.parse(read.packet) as HandoffPacket;
  if (packet.toProvider !== providerName(options.provider)) throw new Error(`Handoff is reserved for provider ${packet.toProvider}`);
  const task = state.getTask(options.taskId);
  if (task.status !== 'rework_queued') throw new TaskNotClaimableError(task.id, task.status);
  if (task.fencingToken !== packet.releasedFencingToken) throw new StaleFencingTokenError(task.id);
  const locks = new WorktreeWriterLock();
  const writer = locks.acquire(packet.worktreePath, { ownerId: options.ownerId, fencingToken: task.fencingToken + 1 });
  try {
    await withKernelGit(options.tempRoot, async (git) => {
      await assertWorktreeRoot(git, writer.worktreePath);
      if (await git.commitOid(writer.worktreePath, 'HEAD') !== packet.handoffCommit || !(await git.isClean(writer.worktreePath))) {
        throw new Error('The handoff checkpoint has changed since preparation');
      }
    });
    const pending = state.getTask(task.id);
    if (pending.status !== 'rework_queued') throw new TaskNotClaimableError(task.id, pending.status);
    if (pending.fencingToken !== packet.releasedFencingToken) throw new StaleFencingTokenError(task.id);
    const claimed = state.claimTask(task.id, options.ownerId, options.leaseDurationMs, clock());
    locks.assertHeld(packet.worktreePath, { ownerId: options.ownerId, fencingToken: claimed.fencingToken }, writer);
    return { task: claimed, packet, writer };
  } catch (error) {
    writer.release();
    throw error;
  }
}
