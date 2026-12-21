import { setTimeout as delay } from 'node:timers/promises';
import {
  OrcaCommandError, OrcaStartOutcomeUnknownError, OrcaUnavailableError, OrcaWorkerBlockedError,
  record, string, type OrcaRecord,
} from './runner.js';

export type StartRequestMode = 'replay-only' | 'caller-id';

export type WorkerStartRequest = {
  taskId: string;
  fencingToken: number;
  requestId?: string;
  agent: string;
  runId?: string;
  worktree?: string;
  repo?: string;
  baseBranch?: string;
  name?: string;
  taskTitle?: string;
  model?: string;
  effort?: string;
  onEffortFallback?: (effort: 'high', rejection: OrcaCommandError) => void;
  startTimeoutMs?: number;
  setup?: 'run' | 'skip' | 'inherit';
  keepOpen?: boolean;
} & ({ spec: string; orcaTaskId?: never } | { orcaTaskId: string; spec?: never });

export interface OrcaWorkerHandle {
  dispatchId: string;
  runId: string | undefined;
  requestId: string | undefined;
  terminalHandle: string | undefined;
  worktree: string | undefined;
  state: string | undefined;
  liveness?: string;
}

export interface WorkerLookupQuery {
  taskId: string;
  runId?: string;
  dispatchId?: string;
  requestId?: string;
  name?: string;
  taskTitle?: string;
  repo?: string;
  worktree?: string;
}

export const RECOVERY_COMMAND_TIMEOUT_MS = 30_000;
const MAX_WORKER_LIST_PAGES = 50;

export function terminalHandle(receipt: OrcaRecord): string | undefined {
  const direct = string(receipt.terminal);
  return string(receipt.terminalHandle) ?? string(record(receipt.terminal)?.handle)
    ?? (receipt.mode === 'structured' || direct?.startsWith('structworker_') ? undefined : direct);
}

function workspaceString(receipt: OrcaRecord): string | undefined {
  return string(receipt.workspace)
    ?? string(record(receipt.workspace)?.id)
    ?? string(record(receipt.resource)?.worktreeId)
    ?? string(record(record(receipt.projection)?.workspace)?.id);
}

function workspaceName(workspace: string | undefined): string | undefined {
  if (!workspace) return undefined;
  const pathPart = workspace.includes('::') ? workspace.slice(workspace.indexOf('::') + 2) : workspace;
  const normalized = pathPart.replaceAll('\\', '/').replace(/\/+$/, '');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return base || undefined;
}

function rowTaskTitle(receipt: OrcaRecord): string | undefined {
  return string(receipt.taskTitle)
    ?? string(receipt.title)
    ?? string(record(receipt.task)?.title)
    ?? string(record(receipt.projection)?.taskTitle);
}

function rowLiveness(receipt: OrcaRecord): string | undefined {
  return string(receipt.liveness)
    ?? string(record(record(receipt.projection)?.liveness)?.verdict);
}

function workerHandle(receipts: readonly OrcaRecord[], runId?: string, requestId?: string): OrcaWorkerHandle | undefined {
  for (const receipt of receipts) {
    const dispatchId = string(receipt.dispatchId);
    if (receipt.blockedReason === 'agent-interactive-prompt') {
      throw new OrcaWorkerBlockedError(dispatchId, receipt.blockedReason, string(receipt.screen));
    }
  }
  const dispatchId = knownField(receipts, 'dispatchId');
  if (!dispatchId) return undefined;
  const matching = receipts.filter((row) => row.dispatchId === dispatchId);
  const liveness = matching.slice().reverse().map(rowLiveness).find((value) => value !== undefined);
  return {
    dispatchId, runId: knownField(matching, 'runId') ?? runId, requestId: knownField(matching, 'requestId') ?? requestId,
    terminalHandle: matching.map(terminalHandle).find((handle) => handle !== undefined),
    worktree: matching.map(workspaceString).find((workspace) => workspace !== undefined),
    state: knownField(matching.slice().reverse(), 'state') ?? knownField(matching.slice().reverse(), 'workerState'),
    ...(liveness ? { liveness } : {}),
  };
}

function evidence(receipt: unknown, depth = 0): OrcaRecord[] {
  const value = record(receipt);
  if (!value) return [];
  if (depth === 3) return [value];
  // Orca returns the start payload directly or nested in a replay receipt or error data.
  return [value, ...['result', 'error', 'data', 'receipt', 'outcome', 'response', 'request', 'mutation', 'worker', '_meta']
    .flatMap((key) => evidence(value[key], depth + 1))];
}

function knownField(receipts: readonly OrcaRecord[], key: string): string | undefined {
  for (const receipt of receipts) {
    const value = string(receipt[key]);
    if (value) return value;
  }
  return undefined;
}

type RunOrca = (args: readonly string[], timeoutMs?: number) => Promise<OrcaRecord>;

function matchesWorker(row: OrcaRecord, query: WorkerLookupQuery): boolean {
  const rowDispatchId = string(row.dispatchId);
  if (!rowDispatchId) return false;
  if (query.dispatchId) return rowDispatchId === query.dispatchId;

  const rowRequestId = knownField(evidence(row), 'requestId');
  if (query.requestId && rowRequestId === query.requestId) return true;
  if (query.requestId && rowRequestId && rowRequestId !== query.requestId) return false;

  const workspace = workspaceString(row);
  const expectedRepo = query.repo?.startsWith('id:') ? query.repo.slice(3) : undefined;
  const actualRepo = workspace?.includes('::')
    ? workspace.slice(0, workspace.indexOf('::')).replace(/^id:/, '')
    : undefined;
  if (expectedRepo && actualRepo && actualRepo !== expectedRepo) return false;

  const expectedName = query.name?.trim();
  const actualName = workspaceName(workspace) ?? string(row.worktreeName) ?? string(row.name);
  const title = rowTaskTitle(row);
  const taskTag = `[${query.taskId}]`;
  const titleMatched = Boolean(
    title && (
      (query.taskTitle && title === query.taskTitle)
      || title.includes(taskTag)
    ),
  );

  if (expectedName) {
    if (actualName) {
      if (actualName !== expectedName) return false;
      if (title && query.taskTitle && !titleMatched) return false;
      return true;
    }
    return titleMatched;
  }

  if (titleMatched) {
    if (query.worktree && query.worktree !== 'new-top-level' && query.worktree !== 'current' && workspace) {
      if (workspace.replace(/^id:/, '') !== query.worktree.replace(/^id:/, '')) return false;
    }
    return true;
  }
  return false;
}

export async function findWorker(run: RunOrca, query: WorkerLookupQuery): Promise<OrcaWorkerHandle | undefined> {
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let repeatedCursorCount = 0;
  for (let page = 0; page < MAX_WORKER_LIST_PAGES; page += 1) {
    const result = await run([
      'orchestration', 'worker-list',
      ...(query.runId ? ['--run', query.runId] : []),
      '--limit', '100',
      ...(cursor ? ['--cursor', cursor] : []),
    ], RECOVERY_COMMAND_TIMEOUT_MS);
    const workers = Array.isArray(result.workers) ? result.workers : [];
    for (const worker of workers) {
      const row = record(worker);
      if (!row || !matchesWorker(row, query)) continue;
      let handle = workerHandle([row], query.runId, query.requestId);
      if (handle && (!handle.runId || !handle.worktree)) {
        try {
          const shown = await run(['orchestration', 'worker-show', '--dispatch', handle.dispatchId], RECOVERY_COMMAND_TIMEOUT_MS);
          handle = workerHandle([row, ...evidence(shown)], query.runId, query.requestId) ?? handle;
        } catch (error) {
          if (error instanceof OrcaWorkerBlockedError) throw error;
        }
      }
      if (handle) return handle;
    }
    const nextCursor = string(result.nextCursor) ?? string(record(result.page)?.nextCursor);
    if (!nextCursor) break;
    if (seenCursors.has(nextCursor)) {
      repeatedCursorCount += 1;
      if (repeatedCursorCount > 1) break;
    } else {
      seenCursors.add(nextCursor);
      repeatedCursorCount = 0;
    }
    cursor = nextCursor;
  }
  return undefined;
}

export interface StartRecoveryOptions {
  mode: StartRequestMode;
  requestKey: string;
  maxAttempts: number;
  retryDelayMs: number;
}

export class OrcaEffortRejectedError extends OrcaCommandError {}

function rejectedEffort(error: unknown, effort: string | undefined, receipts: readonly OrcaRecord[]): error is OrcaCommandError {
  if (!effort || !(error instanceof OrcaCommandError) || error.failure.timedOut) return false;
  if (receipts.some((row) => row.dispatchId || row.failedStage || row.applied === true || row.requestId
    || row.state === 'pending' || row.state === 'completed')) return false;
  const value = effort.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`\\bdoes not support effort\\s+["']?${value}(?=$|[\\s"'.,;:)\\]])`, 'i').test(error.message)) return true;
  return error.code === 'invalid_argument' && new RegExp(
    `\\b(?:invalid|unsupported|unknown|unrecognized)\\s+(?:--)?effort\\b|\\b(?:--)?effort\\b(?:\\s+["']?${value}["']?)?\\s+(?:is\\s+)?(?:invalid|unsupported|not supported|must be one of)\\b|\\binvalid value\\s+["']?${value}["']?\\s+for\\s+["']?--effort\\b`, 'i',
  ).test(error.message);
}

export async function startWithRecovery(
  run: RunOrca, args: readonly string[], request: WorkerStartRequest, options: StartRecoveryOptions,
): Promise<OrcaWorkerHandle> {
  let replayId = options.mode === 'caller-id' ? options.requestKey : undefined;
  let runId = request.runId;
  let knownDispatchId: string | undefined;

  for (let attempt = 1; ; attempt += 1) {
    let failure: unknown;
    let receipts: OrcaRecord[] = [];
    try {
      const result = await run([...args, ...(replayId ? ['--retry-request', replayId] : [])]);
      receipts = evidence(result);
      const handle = workerHandle(receipts, runId, knownField(receipts, 'requestId') ?? replayId);
      if (handle) return handle;
      failure = new OrcaCommandError('invalid_response', 'Orca worker-start did not return a dispatch ID');
    } catch (error) {
      if (error instanceof OrcaWorkerBlockedError) throw error;
      if (error instanceof OrcaCommandError) receipts = evidence(error.failure.response);
      // A validation rejection on the first call is definitive. Preserve recovery for any mutation evidence.
      if (attempt === 1 && rejectedEffort(error, request.effort, receipts)) {
        throw new OrcaEffortRejectedError(error.code, error.message, error.failure);
      }
      const code = error instanceof OrcaUnavailableError ? record(error.cause)?.code : undefined;
      if (receipts.length === 0 && (code === 'ENOENT' || code === 'EACCES')) throw error;
      failure = error;
    }

    const requestId = options.mode === 'caller-id' ? options.requestKey : knownField(receipts, 'requestId') ?? replayId;
    runId = knownField(receipts, 'runId') ?? runId;
    const fromStart = workerHandle(receipts, runId, requestId);
    knownDispatchId = fromStart?.dispatchId ?? knownDispatchId;
    let safeToStart = !knownDispatchId && receipts.some(({ applied, state }) => applied === false || state === 'not_applied');
    let safeToReplay = false;

    if (requestId) {
      try {
        const check = await run(['orchestration', 'request-show', '--request', requestId], RECOVERY_COMMAND_TIMEOUT_MS);
        if (string(check.requestId) && check.requestId !== requestId) {
          throw new OrcaCommandError('invalid_response', 'Orca request-show returned another request ID');
        }
        const checkedReceipts = evidence(check);
        runId = knownField(checkedReceipts, 'runId') ?? runId;
        knownDispatchId = knownField(checkedReceipts, 'dispatchId') ?? knownDispatchId;
        if (check.state === 'completed') {
          const completed = workerHandle(checkedReceipts, runId, requestId) ?? fromStart;
          if (completed) return completed;
        }
        safeToReplay = check.state === 'completed' || check.state === 'pending';
        safeToStart = !safeToReplay && !knownDispatchId
          && (safeToStart || check.state === 'not_applied' || check.applied === false);
      } catch (error) {
        if (error instanceof OrcaWorkerBlockedError) throw error;
        // A failed lookup cannot establish whether the mutation took effect.
        safeToStart = false;
        failure = error;
      }
    }

    const canFindWorker = Boolean(knownDispatchId || requestId || request.name || request.taskTitle);
    if (!safeToReplay && !safeToStart && canFindWorker) {
      try {
        const recovered = await findWorker(run, {
          taskId: request.taskId,
          ...(runId ? { runId } : {}),
          ...(knownDispatchId ? { dispatchId: knownDispatchId } : {}),
          ...(requestId ? { requestId } : {}),
          ...(request.name ? { name: request.name } : {}),
          ...(request.taskTitle ? { taskTitle: request.taskTitle } : {}),
          ...(request.repo ? { repo: request.repo } : {}),
          ...(request.worktree ? { worktree: request.worktree } : {}),
        });
        if (recovered) return recovered;
      } catch (error) {
        if (error instanceof OrcaWorkerBlockedError) throw error;
        failure = error;
      }
    }
    if ((!safeToReplay && !safeToStart) || (safeToReplay && attempt >= options.maxAttempts)) {
      throw new OrcaStartOutcomeUnknownError(request.taskId, requestId, runId, knownDispatchId, failure);
    }
    if (attempt >= options.maxAttempts) throw failure;
    replayId = safeToReplay || options.mode === 'caller-id' ? requestId : undefined;
    await delay(Math.min(5000, options.retryDelayMs * 2 ** (attempt - 1)));
  }
}
