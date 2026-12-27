import type { HostRunner } from '../orca/windows.js';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { JsonValue } from '../ledger/events.js';
import type { Ledger } from '../ledger/ledger.js';
import { withKernelGit, type KernelGit } from '../handoff/git.js';
import { WorktreeBusyError, WorktreeWriterLock } from '../handoff/writer-lock.js';
import { MergeCoordinator, ProjectMergeBusyError } from '../merge/coordinator.js';
import { projectContract } from '../verify/project-contract.js';
import { writeTransaction } from '../ledger/transaction.js';
import { isSquashMerged } from '../merge/squash.js';
import { TaskStateMachine } from '../state/state-machine.js';
import type { TaskStatus } from '../state/status.js';
import { followDispatch } from '../orca/observation.js';
import type { ObservedWorker, ReconcileOrca } from './orca.js';
import { OrcaCommandError } from '../orca/runner.js';
import { networkRetry } from '../autopilot/network-retry.js';
import { pruneOrphanTempDirs } from '../runtime/temp-directories.js';
import { DEFAULT_SCRATCH_RETENTION_MS } from '../runtime/windows-native.js';
import { pruneScratchDirs } from './scratch-cleanup.js';
import { pruneManagedWorktrees, type TerminateWorkspaceProcessesOptions } from './worktree-cleanup.js';

export type ReconcileReason = 'periodic' | 'wake_from_sleep' | 'startup';

export interface RecoveredCommitRequest {
  taskId: string;
  repoPath: string;
  commit: string;
  baseCommit: string | null;
}

export interface ReconcilerOptions {
  targets?: ReadonlyMap<string, { orca: ReconcileOrca; host: HostRunner }>;
  localEnvironment?: string;
  intervalMs?: number;
  wakeThresholdMs?: number;
  maxConsecutiveReconcileLost?: number;
  clock?: () => number;
  tempRoot?: string;
  scratchRoot?: string;
  dataDir?: string;
  scratchRetentionMs?: number;
  kernelStartedAtMs?: number;
  tempDirGraceMs?: number;
  processCleanup?: TerminateWorkspaceProcessesOptions;
  verifyRecoveredCommit?: (candidate: RecoveredCommitRequest) => boolean | Promise<boolean>;
  onError?: (error: unknown) => void;
}

export interface ReconcileReport {
  reason: ReconcileReason;
  reclaimed: string[];
  recoveredMerges: string[];
  settledExecutions: string[];
  cleanedWorkers: string[];
  prunedWorktrees: string[];
  terminatedOrphanProcesses: number;
  prunedTempDirs: number;
  prunedScratchDirs: number;
  scratchPruneErrors: number;
  scratchHideErrors: number;
  errors: { subject: string; message: string }[];
}

type TaskRow = { taskId: string; repoPath: string; defaultBranch: string; status: TaskStatus; verdict: string | null;
  verdictEvidence: string | null; fencingToken: number };
type ExecutionRow = TaskRow & { executionEnvironment: string; executionId: string; dispatchId: string; executionToken: number; runId: string | null;
  worktreePath: string | null; baseCommit: string | null; wipCommit: string | null };

const oid = /^(?:[a-f\d]{40}|[a-f\d]{64})$/i;
const finishedTerminals = new Set(['reclaimable', 'release_pending', 'retained', 'release_unknown']);

function cleanupFailure(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  const code = error instanceof OrcaCommandError ? error.code : '';
  if (code === 'stop_unknown' || /\bstop_unknown\b/i.test(text)) return 'stop_unknown';
  if (code === 'already_released' || /\balready[ _]released\b/i.test(text)) return 'already_released';
  if (/^(?:(?:dispatch|worker)_)?not_found$/.test(code) || /^(?:not found)$|\b(?:worker|dispatch)\b.*\bnot found\b/i.test(text)) return 'not_found';
  if (/only a settled worker can release/i.test(text) && /\b(?:ready|active|running|starting)\b/i.test(text.split(';')[0]!)) return 'active';
  return undefined;
}

function verifiedHead(task: TaskRow): string | null {
  if (task.verdict !== 'verified' || !task.verdictEvidence) return null;
  const evidence = JSON.parse(task.verdictEvidence) as { headCommit?: unknown } | null;
  return typeof evidence?.headCommit === 'string' && oid.test(evidence.headCommit) ? evidence.headCommit : null;
}

export class Reconciler {
  private readonly state: TaskStateMachine;
  private readonly localEnvironment: string;
  private readonly locks = new WorktreeWriterLock();
  private readonly clock: () => number;
  private readonly intervalMs: number;
  private readonly wakeThresholdMs: number;
  private readonly kernelStartedAtMs: number;
  private readonly tempDirGraceMs: number;
  private readonly scratchRetentionMs: number;
  private previousTick: number | undefined;
  private timer: NodeJS.Timeout | undefined;
  private active: Promise<ReconcileReport> | undefined;

  constructor(private readonly ledger: Ledger, private readonly orca: ReconcileOrca, private readonly options: ReconcilerOptions = {}) {
    this.state = new TaskStateMachine(ledger, options.maxConsecutiveReconcileLost);
    this.localEnvironment = options.localEnvironment ?? 'wsl-local';
    this.intervalMs = options.intervalMs ?? 240_000;
    this.wakeThresholdMs = options.wakeThresholdMs ?? 480_000;
    this.clock = options.clock ?? Date.now;
    this.kernelStartedAtMs = options.kernelStartedAtMs ?? this.clock();
    this.tempDirGraceMs = options.tempDirGraceMs ?? 60 * 60_000;
    this.scratchRetentionMs = options.scratchRetentionMs ?? DEFAULT_SCRATCH_RETENTION_MS;
    if (!Number.isSafeInteger(this.scratchRetentionMs) || this.scratchRetentionMs < 0) throw new RangeError('Invalid scratch retention');
    if (!Number.isSafeInteger(this.intervalMs) || this.intervalMs < 1 || this.intervalMs > 2_147_483_647
      || !Number.isSafeInteger(this.wakeThresholdMs) || this.wakeThresholdMs < 1) throw new RangeError('Invalid reconciliation interval');
    if (!Number.isSafeInteger(this.tempDirGraceMs) || this.tempDirGraceMs < 0) throw new RangeError('Invalid temp directory grace period');
    const previous = ledger.db.prepare("SELECT ts FROM events WHERE event_type = 'reconcile.cycle_completed' ORDER BY seq DESC LIMIT 1").get();
    if (typeof previous?.ts === 'number') this.previousTick = previous.ts;
  }

  start(): Promise<ReconcileReport> {
    if (!this.timer) {
      this.timer = setInterval(() => { void this.tick().catch((error: unknown) => this.options.onError?.(error)); }, this.intervalMs);
      this.timer.unref();
    }
    return this.tick('startup');
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.active;
  }

  tick(defaultReason: 'periodic' | 'startup' = 'periodic'): Promise<ReconcileReport> {
    const elapsed = this.previousTick === undefined ? 0 : this.clock() - this.previousTick;
    return this.runCycle(elapsed > Math.max(this.intervalMs * 2, this.wakeThresholdMs) ? 'wake_from_sleep' : defaultReason,
      defaultReason === 'startup');
  }

  reconcile(reason: ReconcileReason): Promise<ReconcileReport> {
    return this.runCycle(reason, reason === 'startup');
  }

  private runCycle(reason: ReconcileReason, startup: boolean): Promise<ReconcileReport> {
    if (this.active) return this.active;
    const now = this.clock();
    if (reason === 'wake_from_sleep') this.ledger.appendEvent({ ts: now, entityType: 'kernel', entityId: 'reconciler',
      eventType: 'reconcile.wake_detected', payload: { previousTick: this.previousTick ?? null, now } });
    this.previousTick = now;
    const tempCutoff = startup ? this.kernelStartedAtMs : now - this.tempDirGraceMs;
    this.active = this.run(reason, now, tempCutoff).finally(() => { this.active = undefined; });
    return this.active;
  }

  private async run(reason: ReconcileReason, now: number, tempCutoff: number): Promise<ReconcileReport> {
    const report: ReconcileReport = { reason, reclaimed: this.state.reclaimExpiredLeases(now).map(({ id }) => id),
      recoveredMerges: [], settledExecutions: [], cleanedWorkers: [], prunedWorktrees: [], terminatedOrphanProcesses: 0,
      prunedTempDirs: 0, prunedScratchDirs: 0, scratchPruneErrors: 0, scratchHideErrors: 0, errors: [] };
    const token = process.env.KERNEL_TOKEN;
    const reportError = (subject: string, error: unknown): void => {
      const message = error instanceof Error ? error.message : String(error);
      report.errors.push({
        subject: token ? subject.replaceAll(token, '[redacted]') : subject,
        message: (token ? message.replaceAll(token, '[redacted]') : message).slice(0, 1200),
      });
    };
    const scratchRoots = [this.options.scratchRoot, this.options.dataDir && join(this.options.dataDir, 'scratch')]
      .filter((root): root is string => Boolean(root));
    report.prunedTempDirs = await pruneOrphanTempDirs(this.options.tempRoot, tempCutoff, error => reportError('temp_prune', error), scratchRoots);
    if (report.prunedTempDirs > 0) {
      this.ledger.appendEvent({ ts: this.clock(), entityType: 'kernel', entityId: 'reconciler',
        eventType: 'reconcile.temp_pruned', payload: { reason, count: report.prunedTempDirs } });
    }
    const merging = this.ledger.db.prepare(`
      SELECT t.id AS taskId, p.id AS projectId, p.repo_path AS repoPath, p.default_branch AS defaultBranch, t.status,
        t.verdict, t.verdict_evidence_json AS verdictEvidence, t.fencing_token AS fencingToken
      FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.status IN ('merging','ready_to_merge')
      ORDER BY t.id
    `).all() as unknown as (TaskRow & { projectId: string })[];
    for (const task of merging) {
      try {
        if (await this.recoverMerge(task)) report.recoveredMerges.push(task.taskId);
      } catch (error) {
        if (error instanceof WorktreeBusyError || error instanceof ProjectMergeBusyError) continue;
        reportError(task.taskId, error);
        this.requeueMerge(task, 'recovery_error');
      }
    }

    const known = this.ledger.db.prepare(`
      SELECT e.execution_environment AS executionEnvironment,e.id AS executionId,e.dispatch_id AS dispatchId,e.orca_run_id AS runId,e.fencing_token AS executionToken,e.worktree_path AS worktreePath,
        e.base_commit AS baseCommit,e.wip_commit AS wipCommit,t.id AS taskId,t.verdict,t.verdict_evidence_json AS verdictEvidence,
        t.status,t.fencing_token AS fencingToken,p.repo_path AS repoPath,p.default_branch AS defaultBranch,e.status AS executionStatus,
        json_extract(t.spec_json,'$.kind') AS kind, json_extract(e.summary_json,'$.workspaceKind') AS workspaceKind,
        json_extract(e.summary_json,'$.workerCleanupAbandoned') AS abandoned
      FROM executions e JOIN tasks t ON t.id=e.task_id JOIN projects p ON p.id=t.project_id
      WHERE e.dispatch_id IS NOT NULL ORDER BY e.started_at,e.id
    `).all() as unknown as (ExecutionRow & { executionStatus: string; kind: string | null; workspaceKind: string | null; abandoned: number | null })[];
    // Historical records from a different runtime remain in the ledger after cutover.
    const configured = known.filter(row => row.executionEnvironment === this.localEnvironment
      || this.options.targets?.has(row.executionEnvironment));
    const inventories = new Map<string, Map<string, ObservedWorker>>();
    const environments = new Set([this.localEnvironment, ...configured.map((row) => row.executionEnvironment)]);
    await Promise.all([...environments].map(async (environment) => {
      try {
        const client = this.client(environment);
        inventories.set(environment, new Map((await client.listWorkers()).map((worker) => [worker.dispatchId, worker])));
      } catch (error) { reportError(environment === this.localEnvironment ? 'orca_inventory' : 'orca_inventory/' + environment, error); }
    }));
    const duplicates = new Set<string>();
    const ids = new Set<string>();
    for (const { dispatchId, executionEnvironment } of configured) {
      const key = executionEnvironment + '/' + dispatchId;
      if (ids.has(key)) duplicates.add(key);
      ids.add(key);
    }
    const liveWorktrees = new Set<string>();
    for (const execution of configured) {
      const { dispatchId, executionId, taskId, executionToken } = execution;
      if (duplicates.has(execution.executionEnvironment + '/' + dispatchId)) {
        if (execution.worktreePath) liveWorktrees.add(execution.worktreePath);
        continue;
      }
      const active = execution.executionStatus === 'starting' || execution.executionStatus === 'running';
      try {
        const orca = this.client(execution.executionEnvironment);
        let worker = inventories.get(execution.executionEnvironment)?.get(dispatchId);
        if (execution.abandoned) {
          if (execution.worktreePath && worker?.state !== 'exited') liveWorktrees.add(execution.worktreePath);
          continue;
        }
        if (active) {
          const chain = await followDispatch(dispatchId, (id) => orca.inspectWorker(id), execution.runId);
          worker = chain.worker;
          if (chain.ids.length > 1) {
            const task = this.state.getTask(taskId);
            if (task.fencingToken === executionToken && task.leaseOwner) {
              this.state.followWorker(taskId, executionId, chain.ids, { ownerId: task.leaseOwner,
                fencingToken: executionToken, nowMs: this.clock() });
              // Give the mailbox collector a pass before considering an exited successor lost.
              continue;
            }
          }
        }
        if (!worker) {
          if (execution.worktreePath && !inventories.has(execution.executionEnvironment)) liveWorktrees.add(execution.worktreePath);
          continue;
        }
        if (execution.worktreePath && (worker.state === 'live' || worker.state === 'unknown')) {
          liveWorktrees.add(execution.worktreePath);
        }
        const current = this.state.getTask(taskId);
        if (current.status === 'verifying' && current.fencingToken === executionToken && execution.runId) continue;
        const probe = execution.kind === 'read_only_probe';
        if (probe && current.fencingToken === executionToken && (current.leaseExpiresAt ?? 0) > now) continue;
        const orphan = this.state.isOrphanWorker(execution, worker.dispatchId, this.clock());
        if (!orphan && active && current.status === 'running' && current.fencingToken === executionToken
          && (worker.dispatchState === 'ready' || networkRetry(this.ledger, execution)?.nextRetryAt != null)) continue;
        if (!probe && orphan && (worker.state === 'live' || worker.dispatchState === 'ready' || worker.terminalState === 'ready'
          || worker.dispatchState === 'stop_unknown' || worker.terminalState === 'stop_unknown'
          || (worker.state === 'exited' && finishedTerminals.has(worker.terminalState ?? '')))) {
          const result = await this.cleanOrphan(execution, worker);
          if (result === 'abandoned') {
            if (active) report.settledExecutions.push(executionId);
            continue;
          }
          if (result === 'cleaned') {
            report.cleanedWorkers.push(dispatchId);
            worker = { ...worker, state: 'exited' };
          }
        }
        if (active && (worker.state === 'missing' || worker.state === 'exited')) {
          const scratch = execution.workspaceKind === 'scratch';
          if (scratch && !orphan && execution.runId && finishedTerminals.has(worker.terminalState ?? '')) {
            // The autopilot settles the worker_done receipt and records usage for scratch work.
            continue;
          }
          const proof = probe || scratch ? { completed: false, git: null } : await this.inspectLost(execution);
          if (this.state.reconcileLostExecution({ taskId, executionId, dispatchId, fencingToken: executionToken },
            proof.completed ? 'completed' : 'reconciled_lost', { ...proof, orcaState: worker.state }, this.clock())) report.settledExecutions.push(executionId);
        }
      } catch (error) {
        if (execution.worktreePath) liveWorktrees.add(execution.worktreePath);
        reportError(dispatchId, error);
      }
    }
    try {
      const pruned = await pruneManagedWorktrees(this.ledger, {
        orca: this.orca,
        environment: this.localEnvironment,
        protectedWorktrees: liveWorktrees,
        clock: this.clock,
        ...(this.options.tempRoot ? { tempRoot: this.options.tempRoot } : {}),
        ...(this.options.processCleanup ? { processCleanup: this.options.processCleanup } : {}),
        onError: (error) => reportError('worktree_prune', error),
      });
      report.prunedWorktrees.push(...pruned.map((item) => item.worktreePath));
      report.terminatedOrphanProcesses += pruned.reduce((sum, item) => sum + item.terminatedOrphanProcesses, 0);
    } catch (error) {
      reportError('worktree_prune', error);
    }
    if (scratchRoots.length) {
      const pruneError = (error: unknown) => { report.scratchPruneErrors++; reportError('scratch_prune', error); };
      const hideError = (error: unknown) => { report.scratchHideErrors++; reportError('scratch_hide', error); };
      try {
        const removed = await pruneScratchDirs(this.ledger, scratchRoots, now - this.scratchRetentionMs, liveWorktrees, pruneError);
        report.prunedScratchDirs = removed.length;
        if (removed.length) await this.orca.hideScratchFolders?.(removed, hideError).catch(hideError);
      } catch (error) { pruneError(error); }
    }
    this.ledger.appendEvent({ ts: this.clock(), entityType: 'kernel', entityId: 'reconciler', eventType: 'reconcile.cycle_completed',
      payload: { reason, reclaimed: report.reclaimed.length, recoveredMerges: report.recoveredMerges.length,
        settledExecutions: report.settledExecutions.length, cleanedWorkers: report.cleanedWorkers.length,
        prunedWorktrees: report.prunedWorktrees.length, terminatedOrphanProcesses: report.terminatedOrphanProcesses,
        prunedTempDirs: report.prunedTempDirs, prunedScratchDirs: report.prunedScratchDirs,
        scratchPruneErrors: report.scratchPruneErrors, scratchHideErrors: report.scratchHideErrors, errors: report.errors.length,
        ...(report.errors.length ? { errorSamples: report.errors.slice(0, 5).map(({ subject, message }) =>
          ({ subject, message: message.slice(0, 200) })) } : {}) } });
    return report;
  }

  private client(environment: string) {
    if (environment === this.localEnvironment) return this.orca;
    const target = this.options.targets?.get(environment);
    if (!target) throw new Error('Unconfigured reconciliation environment: ' + environment);
    return target.orca;
  }

  private async cleanOrphan(execution: ExecutionRow, worker: ObservedWorker): Promise<'cleaned' | 'abandoned' | undefined> {
    const { dispatchId } = worker;
    const client = this.client(execution.executionEnvironment);
    const previous = this.ledger.db.prepare(`SELECT event_type AS type FROM events WHERE entity_type='dispatch' AND entity_id=?
      AND task_id=? AND event_type IN ('reconcile.orphan_worker_cleaned','reconcile.orphan_stop_unknown')
      ORDER BY seq DESC LIMIT 1`).get(dispatchId, execution.taskId);
    if (previous?.type === 'reconcile.orphan_worker_cleaned') return;
    const abandon = (reason: 'stop_unknown' | 'not_found' | 'already_released' | 'release_after_stop') =>
      this.state.abandonWorker(execution, dispatchId, reason, this.clock()) ? 'abandoned' : undefined;
    if (previous || worker.dispatchState === 'stop_unknown' || worker.terminalState === 'stop_unknown') return abandon('stop_unknown');
    const orphan = () => this.state.isOrphanWorker(execution, dispatchId, this.clock());
    let needsStop = worker.state === 'live';
    let stopped = false;
    try {
      if (!needsStop) {
        try {
          if (!await client.releaseWorker(dispatchId)) return;
        } catch (error) {
          if (cleanupFailure(error) !== 'active') throw error;
          needsStop = true;
        }
      }
      if (needsStop) {
        if (!orphan() || !await client.stopWorker(dispatchId) || !orphan()) return;
        stopped = true;
        if (!await client.releaseWorker(dispatchId)) return abandon('release_after_stop');
      }
    } catch (error) {
      const reason = cleanupFailure(error);
      if (reason && reason !== 'active') return abandon(reason);
      if (stopped) return abandon('release_after_stop');
      throw error;
    }
    this.ledger.appendEvent({ entityType: 'dispatch', entityId: dispatchId, taskId: execution.taskId,
      fencingToken: execution.executionToken, ts: this.clock(), eventType: 'reconcile.orphan_worker_cleaned',
      payload: { executionId: execution.executionId, dispatchId } });
    return 'cleaned';
  }

  private async inspectLost(execution: ExecutionRow): Promise<{ completed: boolean; git: JsonValue }> {
    if (!execution.worktreePath) return { completed: false, git: null };
    try {
      return await withKernelGit(this.options.tempRoot, async (git) => {
        const path = execution.worktreePath!;
        const remote = await this.options.targets?.get(execution.executionEnvironment)?.host.inspect(path);
        const head = remote?.head ?? await git.commitOid(path, 'HEAD');
        const clean = remote?.clean ?? await git.isClean(path);
        const completed = clean && head !== execution.baseCommit && (head === verifiedHead(execution)
          || Boolean(await this.options.verifyRecoveredCommit?.({ taskId: execution.taskId, repoPath: path,
            commit: head, baseCommit: execution.baseCommit })));
        return { completed, git: { head, clean, worktreePath: path } };
      });
    } catch (error) {
      return { completed: false, git: { error: error instanceof Error ? error.message : String(error) } };
    }
  }

  private requeueMerge(task: TaskRow, reason: string) {
    writeTransaction(this.ledger.db, () => {
      const current = this.state.getTask(task.taskId);
      if (current.status !== 'ready_to_merge' || current.fencingToken !== task.fencingToken) return;
      const nowMs = this.clock();
      this.state.transitionTask(task.taskId, 'rework_queued', { nowMs });
      this.ledger.appendEvent({ entityType: 'task', entityId: task.taskId, taskId: task.taskId, ts: nowMs,
        eventType: 'reconcile.merge_requeued', payload: { reason } });
    });
  }

  private async recoverMerge(task: TaskRow & { projectId: string }): Promise<boolean> {
    const ownerId = 'kernel-reconciler';
    const evidence = verifiedHead(task);
    const saved = this.ledger.db.prepare(`SELECT coalesce(
        (SELECT json_extract(payload_json,'$.evidence.git.head') FROM events
         WHERE entity_type='execution' AND entity_id=x.id AND event_type='reconcile.execution_reconciled'
           AND json_extract(payload_json,'$.outcome')='completed' ORDER BY seq DESC LIMIT 1),
        wip_commit) AS commitId,base_commit AS baseCommit FROM executions x
      WHERE task_id=? ORDER BY fencing_token DESC, started_at DESC LIMIT 1`).get(task.taskId) as
      { commitId: string | null; baseCommit: string | null } | undefined;
    const commit = evidence ?? saved?.commitId;
    if (!commit || (!evidence && !this.options.verifyRecoveredCommit) || !oid.test(commit)) {
      this.requeueMerge(task, 'missing_merge_evidence');
      return false;
    }
    let unpublished = false;
    const writer = this.locks.acquire(task.repoPath, { ownerId, fencingToken: Math.max(task.fencingToken, 1) });
    try {
      const recovered = await withKernelGit(this.options.tempRoot, async (git) => {
        const path = writer.worktreePath;
        const ref = task.defaultBranch.startsWith('refs/heads/') ? task.defaultBranch : `refs/heads/${task.defaultBranch}`;
        const head = await git.commitOid(path, ref);
        if (!evidence && !(await this.options.verifyRecoveredCommit?.({ taskId: task.taskId, repoPath: path,
          commit, baseCommit: saved?.baseCommit ?? null }))) {
          this.requeueMerge(task, 'verification_failed');
          return false;
        }
        const matches = await git.isAncestor(path, commit, head) || await isSquashMerged({ repoPath: path,
          sourceCommit: commit, targetCommit: head, tempRoot: git.directory });
        if (head !== await git.commitOid(path, ref)) return false;
        if (!matches) {
          unpublished = true;
          return false;
        }
        await this.repairPublishedCheckout(git, path, ref, head);
        const now = this.clock();
        let active = this.state.getTask(task.taskId);
        if (active.status !== task.status || active.fencingToken !== task.fencingToken) return false;
        if (active.status === 'ready_to_merge') {
          const busy = this.ledger.db.prepare(`SELECT 1 FROM tasks WHERE status='merging' AND lease_expires_at>?
            AND project_id=(SELECT project_id FROM tasks WHERE id=?) LIMIT 1`).get(now, task.taskId);
          if (busy) return false;
          active = this.state.transitionTask(task.taskId, 'merging', { ownerId, leaseDurationMs: 10_000, nowMs: now });
        }
        if (active.status !== 'merging' || !active.leaseOwner || active.leaseExpiresAt === null || active.leaseExpiresAt <= now) return false;
        this.state.transitionTask(task.taskId, 'done', { ownerId: active.leaseOwner, fencingToken: active.fencingToken, nowMs: now,
          ...(commit === saved?.baseCommit ? {} : { landed: {
            baseCommit: saved?.baseCommit ?? '', headCommit: head, branch: task.defaultBranch,
          } }) });
        for (const eventType of ['reconcile.merge_recovered', 'merge.completed']) {
          this.ledger.appendEvent({ entityType: 'task', entityId: task.taskId, taskId: task.taskId, ts: now,
            fencingToken: active.fencingToken, eventType, payload: { commit, integratedHead: head, recovered: true } });
        }
        return true;
      });
      if (!unpublished || task.status !== 'ready_to_merge') return recovered;
    } finally { writer.release(); }

    // A verified but unpublished candidate must still pass normal integration under the coordinator's own lock.
    const current = this.state.getTask(task.taskId);
    if (current.status !== 'ready_to_merge' || current.fencingToken !== task.fencingToken) return false;
    const contract = projectContract(this.ledger, task.projectId);
    if (!contract?.commands.length) {
      this.requeueMerge(task, 'project_contract_missing');
      return false;
    }
    const result = await new MergeCoordinator(this.ledger, this.state).mergeTask({
      taskId: task.taskId, projectId: task.projectId, targetWorktreePath: task.repoPath, sourceCommit: commit,
      ownerId, leaseDurationMs: 600_000, nowMs: this.clock(), verifyContract: contract,
      ...(this.options.tempRoot ? { tempRoot: this.options.tempRoot } : {}),
    });
    return result.outcome === 'completed';
  }

  private async repairPublishedCheckout(git: KernelGit, path: string, ref: string, head: string): Promise<void> {
    if (await git.isClean(path)) return;
    const checkedOut = (await git.run(path, ['symbolic-ref', '-q', 'HEAD']).catch(() => '')).trim();
    if (checkedOut !== ref || realpathSync((await git.run(path, ['rev-parse', '--show-toplevel'])).trim()) !== realpathSync(path)) return;
    if (await git.run(path, ['diff-files', '--name-only', '-z']) || await git.run(path, ['ls-files', '--others', '--exclude-standard', '-z'])) return;
    const subject = (await git.run(path, ['reflog', 'show', '-1', '--format=%gs', ref])).trim();
    if (subject !== 'Publish verified agent integration') return;
    const before = await git.commitOid(path, `${ref}@{1}`);
    if ((await git.run(path, ['write-tree'])).trim() === (await git.run(path, ['rev-parse', `${before}^{tree}`])).trim()) {
      await git.run(path, ['read-tree', '-m', '-u', before, head]);
    }
  }
}
