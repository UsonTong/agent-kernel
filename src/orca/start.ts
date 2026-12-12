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
}

export function terminalHandle(receipt: OrcaRecord): string | undefined {
  const direct = string(receipt.terminal);
  return string(receipt.terminalHandle) ?? string(record(receipt.terminal)?.handle)
    ?? (receipt.mode === 'structured' || direct?.startsWith('structworker_') ? undefined : direct);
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
  return {
    dispatchId, runId: knownField(matching, 'runId') ?? runId, requestId: knownField(matching, 'requestId') ?? requestId,
    terminalHandle: matching.map(terminalHandle).find((handle) => handle !== undefined),
    worktree: knownField(matching, 'workspace'), state: knownField(matching.slice().reverse(), 'state'),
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

type RunOrca = (args: readonly string[]) => Promise<OrcaRecord>;

async function findWorker(run: RunOrca, runId: string, dispatchId: string | undefined, requestId: string | undefined) {
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const result = await run(['orchestration', 'worker-list', '--run', runId, ...(cursor ? ['--cursor', cursor] : [])]);
    const workers = Array.isArray(result.workers) ? result.workers : [];
    for (const worker of workers) {
      const row = record(worker);
      if (row && ((dispatchId && row.dispatchId === dispatchId) || (requestId && row.requestId === requestId))) {
        const handle = workerHandle([row], runId, requestId);
        if (handle) return handle;
      }
    }
    cursor = string(result.nextCursor);
    if (!cursor || seenCursors.has(cursor)) break;
    seenCursors.add(cursor);
  } while (cursor);
  return undefined;
}

export interface StartRecoveryOptions {
  mode: StartRequestMode;
  requestKey: string;
  maxAttempts: number;
  retryDelayMs: number;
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
        const check = await run(['orchestration', 'request-show', '--request', requestId]);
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

    if (!safeToReplay && !safeToStart && runId) {
      try {
        const recovered = await findWorker(run, runId, knownDispatchId, requestId);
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
