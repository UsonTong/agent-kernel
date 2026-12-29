import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ExecFileOrcaCommandRunner, OrcaCommandError, OrcaUnavailableError, OrcaVersionMismatchError,
  record, string, type OrcaCommandRunner, type OrcaRecord,
} from './runner.js';
import { extractWorktreePathFromSelector, isBusyFsError, terminateWorkspaceProcesses } from '../reconcile/worktree-cleanup.js';
import { OrcaEffortRejectedError, findWorker, startWithRecovery, terminalHandle, type OrcaWorkerHandle, type StartRequestMode, type WorkerLookupQuery, type WorkerStartRequest } from './start.js';

export interface OrcaAdapterOptions {
  runner?: OrcaCommandRunner;
  executable?: string;
  environment?: string;
  expectedVersion?: string;
  mailboxWorktree?: string;
  mailboxFolder?: string;
  mailboxTitle?: string;
  startRequestMode?: StartRequestMode;
  maxStartAttempts?: number;
  retryDelayMs?: number;
  pollIntervalMs?: number;
  onError?: (error: unknown) => void;
}

export interface OrcaCapabilities {
  appVersion: string | null;
  runtimeId: string | null;
  connectionState: string | null;
  automaticUpdates: boolean | null;
  remoteUpdateSupport: OrcaRecord | null;
  capabilities: string[];
  replayOnlyRetry: boolean;
}

export interface OrcaWorkerEvent {
  id: string;
  dispatchId: string;
  type: 'worker_done' | 'escalation' | 'question';
  stopReason: string | undefined;
  subject: string | undefined;
  body: string | undefined;
  payload: OrcaRecord;
}

export interface OrcaWorkerReadOptions {
  terminalHandle?: string;
  cursor?: string;
  limit?: number;
  source?: 'auto' | 'transcript' | 'terminal';
}

export interface OrcaPeekRunOptions {
  strict?: boolean;
}

export interface OrcaWorkerOutput {
  dispatchId: string;
  source: string;
  text: string | undefined;
  transcript: unknown;
  nextCursor: string | undefined;
  raw: OrcaRecord;
}

const replayOnlyCapability = 'orchestration.replay-only-retry.v1';
const watchedTypes = 'worker_done,escalation,question';
const checkBatchSaturationThreshold = 50;
const inboxInitialLimit = 100;
const inboxMaxLimit = 800;
const defaultPollIntervalMs = 1000;
const maxDefaultInboxPollIntervalMs = 2000;

function comparableRepoPath(path: string): string {
  return /^[A-Za-z]:[\\/]|^\\\\/.test(path) ? path.replaceAll('\\', '/').toLowerCase() : path;
}

function validInteger(value: number, name: string, min = 1): number {
  if (!Number.isSafeInteger(value) || value < min) throw new RangeError(`${name} must be an integer >= ${min}`);
  return value;
}

function startArgs(request: WorkerStartRequest): string[] {
  const args = ['orchestration', 'worker-start', '--agent', request.agent];
  if (request.orcaTaskId !== undefined) args.push('--task', request.orcaTaskId);
  else args.push('--spec', request.spec);
  const options = {
    '--run': request.runId, '--worktree': request.worktree, '--repo': request.repo, '--base-branch': request.baseBranch, '--name': request.name,
    '--task-title': request.taskTitle, '--model': request.model, '--effort': request.effort, '--setup': request.setup,
  };
  for (const [flag, value] of Object.entries(options)) if (value !== undefined) args.push(flag, value);
  if (request.startTimeoutMs !== undefined) args.push('--timeout-ms', String(validInteger(request.startTimeoutMs, 'startTimeoutMs')));
  if (request.keepOpen) args.push('--keep-open');
  return args;
}

function parsePayload(value: unknown): OrcaRecord | undefined {
  if (typeof value !== 'string') return record(value);
  try {
    return record(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function parseEvent(value: unknown): OrcaWorkerEvent | undefined {
  const message = record(value);
  const payload = parsePayload(message?.payload);
  if (!message || !payload || typeof payload.dispatchId !== 'string') {
    return undefined;
  }
  const { type } = message;
  const id = string(message.id);
  if (!id || (type !== 'worker_done' && type !== 'escalation' && type !== 'question')) return undefined;
  return {
    id, dispatchId: payload.dispatchId, type, payload, stopReason: string(payload.stopReason),
    subject: string(message.subject), body: string(message.body),
  };
}

function outputText(result: OrcaRecord): string | undefined {
  if (typeof result.text === 'string') return result.text;
  if (Array.isArray(result.tail) && result.tail.every((line: unknown) => typeof line === 'string')) {
    return result.tail.join('\n');
  }
  return undefined;
}

function isMailboxInactive(error: unknown): boolean {
  if (error instanceof OrcaCommandError) {
    if (error.failure.timedOut || error.failure.response?.ok === true) return false;
    if (error.code === 'terminal_not_found' || error.code === 'orphaned') return true;
  }
  return error instanceof Error && /\b(?:no stable pane identity|terminal_not_found|orphaned)\b/i.test(error.message);
}

function mismatchedRun(error: unknown): string | undefined {
  if (error instanceof OrcaCommandError && (error.failure.timedOut || error.failure.response?.ok === true)) return undefined;
  if (!(error instanceof Error)) return undefined;
  return /\bThis caller is bound to Run [\w-]+, not Run ([\w-]+)\. Nothing changed\./i.exec(error.message)?.[1]
    ?? /\bThis caller (?:is not bound to|does not coordinate) Run ([\w-]+)(?:, which is bound to|, which has no coordinator now)/i.exec(error.message)?.[1];
}

function isWatchedMessageType(type: unknown): type is OrcaWorkerEvent['type'] {
  return type === 'worker_done' || type === 'escalation' || type === 'question';
}

function isSettlementEvent(event: OrcaWorkerEvent): boolean {
  return event.type === 'worker_done' || event.type === 'escalation';
}

function isElevatedPriority(row: OrcaRecord): boolean {
  const priority = string(row.priority)?.toLowerCase();
  if (priority !== undefined) return priority !== 'normal' && priority !== 'low';
  if (typeof row.priority === 'number') return row.priority > 0;
  return row.type === 'escalation';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isOutputLimitError(error: unknown): boolean {
  const matches = (value: unknown): boolean => {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as { code?: unknown; message?: unknown };
    if (candidate.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return true;
    return typeof candidate.message === 'string' && /maxBuffer|stdout.*limit|output.*too large/i.test(candidate.message);
  };
  if (matches(error)) return true;
  if (error instanceof OrcaCommandError && matches(error.failure.cause)) return true;
  if (error instanceof Error && matches(error.cause)) return true;
  return false;
}

function parseUnreadInboxEvents(rawMessages: readonly unknown[]): OrcaWorkerEvent[] {
  const unread = rawMessages.flatMap((value) => {
    const row = record(value);
    if (!row || (row.read === undefined ? row.handled === true : row.read !== 0)) return [];
    const event = parseEvent(row);
    return event ? [{ event, sequence: typeof row.sequence === 'number' ? row.sequence : Infinity }] : [];
  });
  // Reversing the inbox's newest-first order also gives FIFO for rows without a sequence.
  return unread.reverse().sort((a, b) => a.sequence - b.sequence).map(({ event }) => event);
}

function isBatchSaturated(result: OrcaRecord, rawCount: number, limit: number): boolean {
  return rawCount >= limit
    || result.hasMore === true
    || result.truncated === true
    || (typeof result.totalUnread === 'number' && result.totalUnread > rawCount)
    || (typeof result.unreadCount === 'number' && result.unreadCount > rawCount);
}

function mergeEventsById(checkedEvents: readonly OrcaWorkerEvent[], inboxEvents: readonly OrcaWorkerEvent[]): OrcaWorkerEvent[] {
  const inboxIds = new Set<string>();
  const dedupedInbox: OrcaWorkerEvent[] = [];
  for (const event of inboxEvents) {
    if (inboxIds.has(event.id)) continue;
    inboxIds.add(event.id);
    dedupedInbox.push(event);
  }
  const seenOlder = new Set<string>();
  const olderPrefix: OrcaWorkerEvent[] = [];
  for (const event of checkedEvents) {
    if (inboxIds.has(event.id) || seenOlder.has(event.id)) continue;
    seenOlder.add(event.id);
    olderPrefix.push(event);
  }
  return [...olderPrefix, ...dedupedInbox];
}

type Mailbox = { worktree: string; handle: Promise<string>; mismatchedRuns: Set<string> };
type CheckRunResult = { events: OrcaWorkerEvent[]; saturated: boolean; normalBoundaryIds: ReadonlySet<string> };
type PeekRunInboxOptions = { normalBoundaryIds?: ReadonlySet<string>; onIncomplete?: (error: Error) => void; strict?: boolean };

export class OrcaAdapter {
  private readonly runner: OrcaCommandRunner;
  private readonly maxStartAttempts: number;
  private readonly retryDelayMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxInboxPollIntervalMs: number;
  private startMode: StartRequestMode;
  private mailbox: Mailbox | undefined;
  private closingMailbox: Promise<void> | undefined;
  private readonly runMail = new Map<string, Promise<unknown>>();
  private readonly starts = new Map<string, { fingerprint: string; promise: Promise<OrcaWorkerHandle> }>();
  private readonly workerTerminals = new Map<string, string>();

  constructor(private readonly options: OrcaAdapterOptions = {}) {
    this.runner = options.runner ?? new ExecFileOrcaCommandRunner(options.executable);
    this.startMode = options.startRequestMode ?? 'replay-only';
    this.maxStartAttempts = validInteger(options.maxStartAttempts ?? 3, 'maxStartAttempts');
    this.retryDelayMs = validInteger(options.retryDelayMs ?? 100, 'retryDelayMs', 0);
    this.pollIntervalMs = validInteger(options.pollIntervalMs ?? defaultPollIntervalMs, 'pollIntervalMs');
    this.maxInboxPollIntervalMs = options.pollIntervalMs === undefined
      ? maxDefaultInboxPollIntervalMs
      : this.pollIntervalMs;
  }

  async probeCapabilities(): Promise<OrcaCapabilities> {
    let result: OrcaRecord;
    try {
      result = await this.command(['status']);
    } catch (error) {
      if (error instanceof OrcaUnavailableError) throw error;
      throw new OrcaUnavailableError('Orca status could not be read', { cause: error });
    }
    const runtime = record(result.runtime);
    if (runtime?.state !== 'ready' || runtime.reachable !== true) {
      throw new OrcaUnavailableError('Orca runtime is not ready or reachable');
    }
    const appVersion = string(runtime.appVersion) ?? null;
    if (this.options.expectedVersion !== undefined && appVersion !== this.options.expectedVersion) {
      throw new OrcaVersionMismatchError(this.options.expectedVersion, appVersion);
    }
    const capabilities = Array.isArray(runtime.capabilities)
      ? runtime.capabilities.filter((item): item is string => typeof item === 'string') : [];
    if (capabilities.includes(replayOnlyCapability) || appVersion === '1.4.304') this.startMode = 'replay-only';
    const automatic = record(runtime.automaticUpdates)?.enabled ?? runtime.automaticUpdates;
    return {
      appVersion, runtimeId: string(runtime.runtimeId) ?? null, connectionState: string(runtime.connectionState) ?? null,
      automaticUpdates: typeof automatic === 'boolean' ? automatic : null,
      remoteUpdateSupport: record(runtime.remoteUpdateSupport) ?? null,
      capabilities, replayOnlyRetry: this.startMode === 'replay-only',
    };
  }

  ensureMailboxTerminal(worktreeSelector: string): Promise<string> {
    if (this.closingMailbox) return this.closingMailbox.then(() => this.ensureMailboxTerminal(worktreeSelector));
    if (this.mailbox) {
      if (this.mailbox.worktree !== worktreeSelector) {
        return Promise.reject(new OrcaCommandError('mailbox_worktree_changed', 'Close the existing Orca mailbox before changing worktrees'));
      }
      return this.mailbox.handle;
    }
    const folder = this.options.mailboxFolder;
    const ready = folder && worktreeSelector === `path:${folder}` ? this.registerFolder(folder) : Promise.resolve();
    const handle = ready.then(() => this.createMailbox(worktreeSelector)).catch((error: unknown) => {
      if (this.mailbox?.handle === handle) this.mailbox = undefined;
      throw error;
    });
    this.mailbox = { worktree: worktreeSelector, handle, mismatchedRuns: new Set() };
    return handle;
  }

  /** The mailbox handle, creating the terminal on first use when a mailbox worktree is configured. */
  mailboxTerminalHandle(): Promise<string> {
    return this.mailboxHandle();
  }

  closeMailboxTerminal(): Promise<void> {
    if (this.closingMailbox) return this.closingMailbox;
    if (!this.mailbox) return Promise.resolve();
    const mailbox = this.mailbox;
    this.closingMailbox = mailbox.handle.then(async (handle) => {
      await this.command(['terminal', 'close', '--terminal', handle]);
      if (this.mailbox === mailbox) this.mailbox = undefined;
    }).finally(() => {
      this.closingMailbox = undefined;
    });
    return this.closingMailbox;
  }

  startWorker(request: WorkerStartRequest): Promise<OrcaWorkerHandle> {
    validInteger(request.fencingToken, 'fencingToken');
    const leaseKey = JSON.stringify([request.taskId, request.fencingToken]);
    const requestKey = request.requestId ?? `kernel-${createHash('sha256').update(leaseKey).digest('hex')}`;
    if (!requestKey.trim()) throw new TypeError('requestId must be non-empty');
    const args = startArgs(request);
    const fingerprint = JSON.stringify([requestKey, ...args]);
    const previous = this.starts.get(leaseKey);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        return Promise.reject(new OrcaCommandError('start_request_changed', 'The same task lease already has a different start request'));
      }
      return previous.promise;
    }

    const capturedRequest = { ...request };
    return this.mailboxHandle().then(() => {
      const startedWhileOpening = this.starts.get(leaseKey);
      if (startedWhileOpening) {
        if (startedWhileOpening.fingerprint !== fingerprint) {
          throw new OrcaCommandError('start_request_changed', 'The same task lease already has a different start request');
        }
        return startedWhileOpening.promise;
      }
      // Give Orca time to report its own readiness timeout and dispatch receipt before killing its client.
      const mailboxRecovery = { retried: false };
      const runStartCommand = (command: readonly string[], timeoutMs?: number) => {
        if (command[1] !== 'worker-start') return this.command(command, timeoutMs);
        const startTimeoutMs = capturedRequest.startTimeoutMs;
        return this.withMailboxRecovery((handle) => this.command([...command, '--from', handle],
          timeoutMs ?? (startTimeoutMs === undefined ? undefined : startTimeoutMs + 5000)), mailboxRecovery);
      };
      const recovery = {
        mode: this.startMode, requestKey, maxAttempts: this.maxStartAttempts, retryDelayMs: this.retryDelayMs,
      };
      const promise = startWithRecovery(runStartCommand, args, capturedRequest, recovery).catch((error: unknown) => {
        if (!(error instanceof OrcaEffortRejectedError) || capturedRequest.effort?.toLowerCase() !== 'xhigh') throw error;
        const fallback = { ...capturedRequest, effort: 'high' };
        capturedRequest.onEffortFallback?.('high', error);
        const fallbackKey = `kernel-${createHash('sha256').update(JSON.stringify([requestKey, 'effort', 'high'])).digest('hex')}`;
        return startWithRecovery(runStartCommand, startArgs(fallback), fallback, { ...recovery, requestKey: fallbackKey });
      }).then((worker) => {
        if (worker.terminalHandle) this.workerTerminals.set(worker.dispatchId, worker.terminalHandle);
        return worker;
      });
      this.starts.set(leaseKey, { fingerprint, promise });
      return promise;
    });
  }

  findWorker(query: WorkerLookupQuery): Promise<OrcaWorkerHandle | undefined> {
    return findWorker((command, timeoutMs) => this.command(command, timeoutMs), query).then((worker) => {
      if (worker?.terminalHandle) this.workerTerminals.set(worker.dispatchId, worker.terminalHandle);
      return worker;
    });
  }

  async pollEvents(runId: string, dispatchId: string, timeoutMs = 30_000): Promise<OrcaWorkerEvent[]> {
    validInteger(timeoutMs, 'timeoutMs');
    const deadline = performance.now() + timeoutMs;
    const checked = await this.checkRunMessages(runId, timeoutMs);
    let lastMatched: OrcaWorkerEvent[] = [];
    if (checked) {
      const matched = checked.events.filter((event) => event.dispatchId === dispatchId);
      const hasNormalSettlement = matched.some((event) => isSettlementEvent(event) && checked.normalBoundaryIds.has(event.id));
      const hasElevatedMatch = matched.some((event) => !checked.normalBoundaryIds.has(event.id));
      if (!checked.saturated || (hasNormalSettlement && !hasElevatedMatch)) return matched;
      lastMatched = matched;
    }
    const requireSettlement = checked?.saturated === true;
    let nextPollIntervalMs = this.pollIntervalMs;
    let warnedIncomplete = false;
    const onIncomplete = (error: Error) => {
      if (warnedIncomplete) return;
      warnedIncomplete = true;
      this.reportWarning(error);
    };
    do {
      const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
      let inbox: OrcaWorkerEvent[];
      try {
        inbox = await this.peekRunInbox(runId, remaining, checked
          ? { normalBoundaryIds: checked.normalBoundaryIds, onIncomplete }
          : { onIncomplete });
      } catch (error) {
        if (error instanceof OrcaCommandError && error.failure.timedOut && remaining <= timeoutMs) return lastMatched;
        throw error;
      }
      const combined = checked ? mergeEventsById(checked.events, inbox) : inbox;
      const events = combined.filter((event) => event.dispatchId === dispatchId);
      if (events.length > 0) lastMatched = events;
      if (requireSettlement ? events.some(isSettlementEvent) : events.length > 0) return events;
      const waitMs = Math.min(nextPollIntervalMs, deadline - performance.now());
      if (waitMs > 0) await delay(waitMs);
      nextPollIntervalMs = Math.min(nextPollIntervalMs * 2, this.maxInboxPollIntervalMs);
    } while (performance.now() < deadline);
    return lastMatched;
  }

  /** Unread worker messages of a Run without consuming them; callers deduplicate by message ID. */
  async peekRunMessages(runId: string, options?: OrcaPeekRunOptions): Promise<OrcaWorkerEvent[]> {
    const strict = options?.strict === true;
    const checked = await this.checkRunMessages(runId);
    if (!checked) return this.peekRunInbox(runId, undefined, { strict });
    if (!checked.saturated) return checked.events;
    try {
      const inboxEvents = await this.peekRunInbox(runId, undefined, {
        normalBoundaryIds: checked.normalBoundaryIds,
        strict,
      });
      return mergeEventsById(checked.events, inboxEvents);
    } catch (error) {
      if (strict) {
        if (error instanceof OrcaCommandError && error.code === 'inbox_incomplete') throw error;
        throw new OrcaCommandError(
          'inbox_incomplete',
          `Orca strict inbox fallback failed for Run ${runId}: ${errorMessage(error)}`,
          { cause: error },
        );
      }
      this.reportWarning(new Error(
        `Orca inbox fallback failed for Run ${runId}; returning ${checked.events.length} checked event(s) only: ${errorMessage(error)}`,
        { cause: error },
      ));
      return checked.events;
    }
  }

  /** Mails a worker Dispatch from the kernel mailbox. A finished worker starts a follow-up turn. */
  async sendToDispatch(dispatchId: string, subject: string, body: string, type: 'question' | 'handoff' | 'status' = 'handoff'): Promise<OrcaRecord> {
    return this.sendMailboxCommand(['orchestration', 'send'],
      ['--to', `dispatch:${dispatchId}`, '--type', type, '--subject', subject, '--body', body]);
  }

  /** Answers a worker question by its message ID. */
  async replyToMessage(messageId: string, body: string): Promise<OrcaRecord> {
    return this.sendMailboxCommand(['orchestration', 'reply'], ['--id', messageId, '--body', body]);
  }

  async worktreeBranch(selector: string): Promise<string> {
    const tree = record((await this.command(['worktree', 'show', '--worktree', selector])).worktree);
    const branch = string(tree?.branch);
    if (!branch?.startsWith('refs/heads/') || selector !== 'id:' + tree?.id) throw new Error('Unexpected Orca worktree');
    return branch.slice('refs/heads/'.length);
  }

  async findRepoId(repoPath: string, selector?: string): Promise<string | undefined> {
    const result = await this.command(['repo', 'list']);
    const repos = Array.isArray(result.repos) ? result.repos : [];
    for (const row of repos) {
      const repo = record(row);
      if (!repo) continue;
      const path = string(repo.path);
      const id = string(repo.id);
      if (path && id && comparableRepoPath(path) === comparableRepoPath(repoPath)
        && (!selector || selector === 'id:' + id || selector === 'name:' + (repo.displayName ?? repo.name))) return id;
    }
    return undefined;
  }

  async registerFolder(path: string): Promise<void> {
    if (await this.findRepoId(path)) return;
    await this.command(['repo', 'add', '--kind', 'folder', '--path', path]);
  }

  async hideScratchFolders(paths: readonly string[], onError: (error: unknown) => void): Promise<void> {
    if (!paths.length) return;
    const targets = new Set(paths.map(comparableRepoPath));
    const { repos } = await this.command(['repo', 'list']);
    if (!Array.isArray(repos)) throw new Error('Orca repo list did not return a repo inventory');
    for (const row of repos) {
      const repo = record(row);
      if (repo?.kind !== 'folder' || repo.hiddenAt != null) continue;
      const path = string(repo.path);
      const id = string(repo.id);
      if (!path || !id || !targets.has(comparableRepoPath(path))) continue;
      await this.command(['repo', 'hide', '--repo', 'id:' + id]).catch(onError);
    }
  }

  /** Reuses a mailbox terminal from an earlier kernel process when Orca still knows it. */
  async adoptMailboxTerminal(worktreeSelector: string, handle: string): Promise<boolean> {
    if (this.mailbox || this.closingMailbox) return false;
    try {
      const result = await this.command(['terminal', 'show', '--terminal', handle]);
      const terminal = record(result.terminal) ?? result;
      if (terminal.orphaned === true || terminal.connected === false || terminal.writable === false || terminal.exitCause != null
        || (typeof terminal.paneRuntimeId === 'number' && terminal.paneRuntimeId < 0)) return false;
      const shown = string(terminal.handle) ?? string(result.handle);
      if (shown !== undefined && shown !== handle) return false;
    } catch (error) {
      if (error instanceof OrcaUnavailableError) throw error;
      return false;
    }
    if (this.mailbox || this.closingMailbox) return false;
    this.mailbox = { worktree: worktreeSelector, handle: Promise.resolve(handle), mismatchedRuns: new Set() };
    return true;
  }

  async waitForWorkerSettlement(runId: string, dispatchId: string, timeoutMs = 30_000): Promise<OrcaWorkerEvent | null> {
    validInteger(timeoutMs, 'timeoutMs');
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
      const events = await this.pollEvents(runId, dispatchId, Math.min(remaining, 30_000));
      const settlement = events.find(isSettlementEvent);
      if (settlement) return settlement;
      // Unread items from another dispatch can make --peek --wait return immediately.
      const waitMs = Math.min(this.pollIntervalMs, deadline - performance.now());
      if (waitMs > 0) await delay(waitMs);
    }
    return null;
  }

  async readWorkerOutput(dispatchId: string, options: OrcaWorkerReadOptions = {}): Promise<OrcaWorkerOutput> {
    const handle = options.terminalHandle ?? this.workerTerminals.get(dispatchId);
    const limit = options.limit === undefined ? [] : ['--limit', String(validInteger(options.limit, 'limit'))];
    try {
      const result = await this.command([
        'orchestration', 'worker-read', '--dispatch', dispatchId, ...limit,
        ...(options.source ? ['--source', options.source] : []), ...(options.cursor ? ['--cursor', options.cursor] : []),
      ]);
      return {
        dispatchId, source: string(result.source) ?? 'worker_read', text: outputText(record(result.terminal) ?? result),
        transcript: result.transcript, nextCursor: string(result.nextCursor), raw: result,
      };
    } catch (error) {
      if (!(error instanceof OrcaCommandError && error.code === 'worker_identity_changed' && handle)) throw error;
      const result = await this.command(['terminal', 'read', '--terminal', handle, ...limit]);
      return {
        dispatchId, source: 'terminal_fallback', text: outputText(record(result.terminal) ?? result),
        transcript: undefined, nextCursor: undefined, raw: result,
      };
    }
  }

  async showWorker(dispatchId: string): Promise<OrcaRecord> {
    const result = await this.command(['orchestration', 'worker-show', '--dispatch', dispatchId]);
    const handle = terminalHandle(result);
    if (handle) this.workerTerminals.set(dispatchId, handle);
    return result;
  }

  stopWorker(dispatchId: string): Promise<OrcaRecord> {
    return this.command(['orchestration', 'worker-stop', '--dispatch', dispatchId]);
  }

  releaseWorker(dispatchId: string): Promise<OrcaRecord> {
    return this.command(['orchestration', 'worker-release', '--dispatch', dispatchId]);
  }

  async removeWorktree(worktreeSelector: string, options: { force?: boolean; deleteBranch?: boolean } = {}): Promise<OrcaRecord> {
    const args = ['worktree', 'rm', '--worktree', worktreeSelector,
      ...(options.force ? ['--force'] : []), ...(options.deleteBranch ? ['--delete-branch'] : [])];
    try {
      return await this.command(args);
    } catch (error) {
      if (!isBusyFsError(error)) throw error;
      const targetPath = extractWorktreePathFromSelector(worktreeSelector);
      if (!targetPath) throw error;
      const cleanup = await terminateWorkspaceProcesses(targetPath);
      if (!cleanup.eligible) throw error;
      return this.command(args);
    }
  }

  private mailboxHandle(): Promise<string> {
    if (this.closingMailbox) return Promise.reject(new OrcaCommandError('mailbox_closing', 'Orca mailbox is closing'));
    if (this.mailbox) return this.mailbox.handle;
    if (this.options.mailboxWorktree) return this.ensureMailboxTerminal(this.options.mailboxWorktree);
    return Promise.reject(new OrcaCommandError('mailbox_required', 'Create an Orca mailbox terminal before dispatch or polling'));
  }

  private async createMailbox(worktree: string, title = this.options.mailboxTitle ?? 'kernel-mailbox'): Promise<string> {
    const result = await this.command(['terminal', 'create', '--worktree', worktree, '--title', title]);
    const handle = string(record(result.terminal)?.handle);
    if (!handle) throw new OrcaCommandError('invalid_response', 'Orca terminal create did not return a terminal handle');
    return handle;
  }

  private async checkRunMessages(runId: string, timeoutMs?: number): Promise<CheckRunResult | undefined> {
    return this.withMailboxRecovery(async (handle, mailbox) => {
      if (mailbox.mismatchedRuns.has(runId)) return undefined;
      const wait = timeoutMs === undefined ? [] : ['--wait'];
      const timeout = timeoutMs === undefined ? [] : ['--timeout-ms', String(timeoutMs)];
      let result: OrcaRecord;
      try {
        result = await this.command([
          'orchestration', 'check', '--terminal', handle, '--run', runId, '--peek', ...wait,
          '--types', watchedTypes, ...timeout,
        ], timeoutMs === undefined ? undefined : timeoutMs + 5000);
      } catch (error) {
        if (mismatchedRun(error) !== runId) throw error;
        mailbox.mismatchedRuns.add(runId);
        return undefined;
      }
      if (!Array.isArray(result.messages)) throw new OrcaCommandError('invalid_response', 'Orca check did not return a message list');
      const saturated = isBatchSaturated(result, result.messages.length, checkBatchSaturationThreshold);
      const normalBoundaryIds = new Set<string>();
      for (const value of result.messages) {
        const row = record(value);
        if (!row || !isWatchedMessageType(row.type) || isElevatedPriority(row)) continue;
        const id = string(row.id);
        if (id) normalBoundaryIds.add(id);
      }
      const events = result.messages.map((row) => parseEvent(row)).filter((event) => event !== undefined);
      return { events, saturated, normalBoundaryIds };
    });
  }

  private async peekRunInbox(runId: string, timeoutMs?: number, options?: PeekRunInboxOptions): Promise<OrcaWorkerEvent[]> {
    const inboxDeadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
    const reportIncomplete = options?.onIncomplete ?? ((error: Error) => this.reportWarning(error));
    let lastEvents: OrcaWorkerEvent[] | undefined;
    let lastLimit = 0;

    for (let limit = inboxInitialLimit; limit <= inboxMaxLimit; limit *= 2) {
      let stepTimeoutMs: number | undefined;
      if (inboxDeadline !== undefined) {
        const remaining = inboxDeadline - performance.now();
        if (lastEvents !== undefined && remaining <= 0) {
          const timeoutError = new OrcaCommandError(
            'inbox_incomplete',
            `Orca inbox expansion for Run ${runId} stopped at limit=${lastLimit} due to timeout; `
            + 'unread history may be deep—consider rotating the Run',
          );
          if (options?.strict) throw timeoutError;
          reportIncomplete(timeoutError);
          return lastEvents;
        }
        stepTimeoutMs = Math.max(1, Math.ceil(remaining));
      }

      let rawMessages: unknown[];
      let saturated: boolean;
      try {
        const result = await this.command(
          ['orchestration', 'inbox', '--terminal', `run:${runId}`, '--limit', String(limit), '--full'],
          stepTimeoutMs,
        );
        if (!Array.isArray(result.messages)) {
          throw new OrcaCommandError('invalid_response', 'Orca inbox did not return a message list');
        }
        rawMessages = result.messages;
        saturated = isBatchSaturated(result, rawMessages.length, limit);
      } catch (error) {
        if (options?.strict) {
          if (error instanceof OrcaCommandError && error.code === 'inbox_incomplete') throw error;
          throw new OrcaCommandError(
            'inbox_incomplete',
            `Orca strict inbox read for Run ${runId} failed at limit=${limit}: ${errorMessage(error)}`,
            { cause: error },
          );
        }
        if (isOutputLimitError(error)) {
          const limitError = new Error(
            `Orca inbox for Run ${runId} exceeded stdout output limit at limit=${limit}; `
            + 'unread history is too deep—consider rotating the Run',
            { cause: error },
          );
          if (lastEvents !== undefined) {
            reportIncomplete(limitError);
            return lastEvents;
          }
          throw limitError;
        }
        if (lastEvents !== undefined) {
          reportIncomplete(new Error(
            `Orca inbox expansion for Run ${runId} failed at limit=${limit}; `
            + `returning partial window (limit=${lastLimit}): ${errorMessage(error)}`,
            { cause: error },
          ));
          return lastEvents;
        }
        throw error;
      }

      const events = parseUnreadInboxEvents(rawMessages);
      lastEvents = events;
      lastLimit = limit;

      if (!saturated) return events;
      if (options?.normalBoundaryIds && options.normalBoundaryIds.size > 0
        && rawMessages.some((value) => {
          const id = string(record(value)?.id);
          return id !== undefined && options.normalBoundaryIds!.has(id);
        })) {
        return events;
      }
    }

    const incompleteError = new OrcaCommandError(
      'inbox_incomplete',
      `Orca inbox for Run ${runId} reached max limit=${inboxMaxLimit} without covering older unread mail; `
      + 'unread history is too deep—consider rotating the Run',
    );
    if (options?.strict) throw incompleteError;
    reportIncomplete(incompleteError);
    return lastEvents ?? [];
  }

  private reportWarning(error: unknown): void {
    if (this.options.onError) {
      try {
        this.options.onError(error);
        return;
      } catch {
        // A diagnostics hook must never turn a successful send into a retry.
      }
    }
    process.stderr.write(`[orca-adapter] ${errorMessage(error)}\n`);
  }

  private async sendMailboxCommand(command: readonly string[], args: readonly string[]): Promise<OrcaRecord> {
    let worktree: string | undefined;
    try {
      return await this.withMailboxRecovery((handle, mailbox) => {
        worktree = mailbox.worktree;
        return this.command([...command, '--from', handle, ...args]);
      });
    } catch (error) {
      const runId = mismatchedRun(error);
      if (!runId || !worktree) throw error;
      return this.withRunMailbox(runId, worktree, (temporary) =>
        this.command([...command, '--from', temporary, ...args, '--run', runId]));
    }
  }

  private async withRunMailbox<T>(runId: string, worktree: string, action: (handle: string) => Promise<T>): Promise<T> {
    // A concurrent run-use would fence the first temporary coordinator.
    const previous = this.runMail.get(runId) ?? Promise.resolve();
    const pending = previous.catch(() => undefined).then(async () => {
      const handle = await this.createMailbox(worktree, 'kernel-run-mailbox');
      try {
        await this.command(['orchestration', 'run-use', '--id', runId, '--from', handle]);
        return await action(handle);
      } finally {
        try {
          await this.command(['terminal', 'close', '--terminal', handle]);
        } catch (error) {
          // Cleanup cannot invalidate a send receipt or mask the original rejection.
          if (!isMailboxInactive(error)) this.reportWarning(error);
        }
      }
    });
    this.runMail.set(runId, pending);
    try {
      return await pending;
    } finally {
      if (this.runMail.get(runId) === pending) this.runMail.delete(runId);
    }
  }

  private async withMailboxRecovery<T>(run: (handle: string, mailbox: Mailbox) => Promise<T>, recovery = { retried: false }): Promise<T> {
    const handle = this.mailboxHandle();
    const mailbox = this.mailbox;
    const terminal = await handle;
    try {
      return await run(terminal, mailbox!);
    } catch (error) {
      if (!mailbox || !this.mailbox || this.closingMailbox || recovery.retried || !isMailboxInactive(error)) throw error;
      recovery.retried = true;
      // Concurrent failures against the old mailbox share its replacement.
      if (this.mailbox === mailbox) this.mailbox = undefined;
      const replacement = this.ensureMailboxTerminal(mailbox.worktree);
      const current = this.mailbox!;
      return run(await replacement, current);
    }
  }

  private command(args: readonly string[], timeoutMs?: number): Promise<OrcaRecord> {
    const environment = this.options.environment;
    return this.runner.run([...args, ...(environment ? ['--environment', environment] : []), '--json'],
      timeoutMs === undefined ? undefined : { timeoutMs });
  }
}
