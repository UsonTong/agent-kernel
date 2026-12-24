import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ExecFileOrcaCommandRunner, OrcaCommandError, OrcaUnavailableError, OrcaVersionMismatchError,
  record, string, type OrcaCommandRunner, type OrcaRecord,
} from './runner.js';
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

function parseEvent(value: unknown, dispatchId?: string): OrcaWorkerEvent | undefined {
  const message = record(value);
  const payload = record(message?.payload);
  if (!message || !payload || typeof payload.dispatchId !== 'string' || (dispatchId !== undefined && payload.dispatchId !== dispatchId)) {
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

export class OrcaAdapter {
  private readonly runner: OrcaCommandRunner;
  private readonly maxStartAttempts: number;
  private readonly retryDelayMs: number;
  private readonly pollIntervalMs: number;
  private startMode: StartRequestMode;
  private mailbox: { worktree: string; handle: Promise<string> } | undefined;
  private closingMailbox: Promise<void> | undefined;
  private readonly starts = new Map<string, { fingerprint: string; promise: Promise<OrcaWorkerHandle> }>();
  private readonly workerTerminals = new Map<string, string>();

  constructor(private readonly options: OrcaAdapterOptions = {}) {
    this.runner = options.runner ?? new ExecFileOrcaCommandRunner(options.executable);
    this.startMode = options.startRequestMode ?? 'replay-only';
    this.maxStartAttempts = validInteger(options.maxStartAttempts ?? 3, 'maxStartAttempts');
    this.retryDelayMs = validInteger(options.retryDelayMs ?? 100, 'retryDelayMs', 0);
    this.pollIntervalMs = validInteger(options.pollIntervalMs ?? 100, 'pollIntervalMs');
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
    const handle = ready.then(() => this.command(['terminal', 'create', '--worktree', worktreeSelector, '--title', this.options.mailboxTitle ?? 'kernel-mailbox']))
      .then((result) => {
        const value = string(record(result.terminal)?.handle);
        if (!value) throw new OrcaCommandError('invalid_response', 'Orca terminal create did not return a terminal handle');
        return value;
      }).catch((error: unknown) => {
        if (this.mailbox?.handle === handle) this.mailbox = undefined;
        throw error;
      });
    this.mailbox = { worktree: worktreeSelector, handle };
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
    const result = await this.withMailboxRecovery((mailbox) => this.command([
      'orchestration', 'check', '--terminal', mailbox, '--run', runId, '--peek', '--wait',
      '--types', watchedTypes, '--timeout-ms', String(timeoutMs),
    ], timeoutMs + 5000));
    if (!Array.isArray(result.messages)) throw new OrcaCommandError('invalid_response', 'Orca check did not return a message list');
    return result.messages.flatMap((row) => {
      const event = parseEvent(row, dispatchId);
      return event ? [event] : [];
    });
  }

  /** Unread worker messages of a Run without consuming them; callers deduplicate by message ID. */
  async peekRunMessages(runId: string): Promise<OrcaWorkerEvent[]> {
    const result = await this.withMailboxRecovery((mailbox) => this.command([
      'orchestration', 'check', '--terminal', mailbox, '--run', runId, '--peek', '--types', watchedTypes,
    ]));
    if (!Array.isArray(result.messages)) throw new OrcaCommandError('invalid_response', 'Orca check did not return a message list');
    return result.messages.flatMap((row) => {
      const event = parseEvent(row);
      return event ? [event] : [];
    });
  }

  /** Mails a worker Dispatch from the kernel mailbox. A finished worker starts a follow-up turn. */
  async sendToDispatch(dispatchId: string, subject: string, body: string, type: 'question' | 'handoff' | 'status' = 'handoff'): Promise<OrcaRecord> {
    return this.withMailboxRecovery((mailbox) => this.command([
      'orchestration', 'send', '--from', mailbox, '--to', `dispatch:${dispatchId}`, '--type', type, '--subject', subject, '--body', body,
    ]));
  }

  /** Answers a worker question by its message ID. */
  async replyToMessage(messageId: string, body: string): Promise<OrcaRecord> {
    const mailbox = await this.mailboxHandle();
    return this.command(['orchestration', 'reply', '--from', mailbox, '--id', messageId, '--body', body]);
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
    this.mailbox = { worktree: worktreeSelector, handle: Promise.resolve(handle) };
    return true;
  }

  async waitForWorkerSettlement(runId: string, dispatchId: string, timeoutMs = 30_000): Promise<OrcaWorkerEvent | null> {
    validInteger(timeoutMs, 'timeoutMs');
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
      const events = await this.pollEvents(runId, dispatchId, Math.min(remaining, 30_000));
      const settlement = events.find(({ type }) => type === 'worker_done' || type === 'escalation');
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

  removeWorktree(worktreeSelector: string, options: { force?: boolean; deleteBranch?: boolean } = {}): Promise<OrcaRecord> {
    return this.command(['worktree', 'rm', '--worktree', worktreeSelector,
      ...(options.force ? ['--force'] : []), ...(options.deleteBranch ? ['--delete-branch'] : [])]);
  }

  private mailboxHandle(): Promise<string> {
    if (this.closingMailbox) return Promise.reject(new OrcaCommandError('mailbox_closing', 'Orca mailbox is closing'));
    if (this.mailbox) return this.mailbox.handle;
    if (this.options.mailboxWorktree) return this.ensureMailboxTerminal(this.options.mailboxWorktree);
    return Promise.reject(new OrcaCommandError('mailbox_required', 'Create an Orca mailbox terminal before dispatch or polling'));
  }

  private async withMailboxRecovery<T>(run: (handle: string) => Promise<T>, recovery = { retried: false }): Promise<T> {
    const handle = this.mailboxHandle();
    const mailbox = this.mailbox;
    const terminal = await handle;
    try {
      return await run(terminal);
    } catch (error) {
      if (!mailbox || !this.mailbox || this.closingMailbox || recovery.retried || !isMailboxInactive(error)) throw error;
      recovery.retried = true;
      // Concurrent failures against the old mailbox share its replacement.
      if (this.mailbox === mailbox) this.mailbox = undefined;
      return run(await this.ensureMailboxTerminal(mailbox.worktree));
    }
  }

  private command(args: readonly string[], timeoutMs?: number): Promise<OrcaRecord> {
    const environment = this.options.environment;
    return this.runner.run([...args, ...(environment ? ['--environment', environment] : []), '--json'],
      timeoutMs === undefined ? undefined : { timeoutMs });
  }
}
