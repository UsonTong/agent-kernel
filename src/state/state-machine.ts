import { randomUUID } from 'node:crypto';
import type { JsonValue } from '../ledger/events.js';
import type { Ledger } from '../ledger/ledger.js';
import { writeTransaction } from '../ledger/transaction.js';
import type { WorkerDiagnostic } from '../orca/observation.js';
import { settleImpossibleDagTasks } from '../v2/dag.js';
import type { TaskLane } from '../scheduler/express.js';
import { OPTION_FAIL, OPTION_PAUSE, OPTION_RETRY_LOST, reconcileLostCard } from './decision-options.js';
import {
  ExecutionLeaseConflictError, InvalidStateTransitionError, LeaseExpiredError,
  StaleFencingTokenError, TaskNotClaimableError, TaskNotFoundError,
} from './errors.js';
import { holdsLease, TASK_TRANSITIONS, type TaskStatus } from './status.js';

export interface TaskLeaseState {
  id: string;
  status: TaskStatus;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  fencingToken: number;
  updatedAt: number;
}

export interface LeaseWriteOptions {
  ownerId: string;
  fencingToken: number;
  nowMs?: number;
}

export interface TransitionOptions {
  ownerId?: string;
  fencingToken?: number;
  leaseDurationMs?: number;
  nowMs?: number;
  landed?: { baseCommit: string; headCommit: string; branch: string };
}

export interface ExecutionInput {
  executionEnvironment?: string;
  id: string;
  provider: string;
  model?: string | null;
  dispatchId?: string | null;
  orcaRunId?: string | null;
  worktreePath?: string | null;
  baseCommit?: string | null;
  wipCommit?: string | null;
  status: string;
  failureClass?: string | null;
  startedAt: number;
  finishedAt?: number | null;
  summary?: JsonValue;
}

export type Verdict = 'verified' | 'falsified' | 'unverified';

export interface DecisionCardInput {
  id: string;
  kind: string;
  title: string;
  contextMd: string;
  question: string;
  options: readonly string[];
  recommendedOption?: string | null;
  /** Extra event payload, such as the Orca message a worker question came from. */
  details?: JsonValue;
}

export const SIGNAL_KINDS = ['follow_up', 'steer', 'cancel', 'pause', 'resume', 'reprioritize'] as const;
export type SignalKind = (typeof SIGNAL_KINDS)[number];

export const SIGNAL_STATUSES = ['pending', 'delivered', 'applied', 'failed'] as const;
export type SignalStatus = (typeof SIGNAL_STATUSES)[number];

export interface TaskSignalRecord {
  id: string;
  taskId: string;
  kind: SignalKind;
  payload: JsonValue;
  status: SignalStatus;
  createdAt: number;
  deliveredAt: number | null;
  result: JsonValue;
}

export interface ForceCancelReceipt {
  terminatedPids: number[];
  lockReleased: boolean;
  indexLockCleaned: boolean;
  worktreePreserved: boolean;
  elapsedMs: number;
}

export interface ForceCancelResult extends TaskLeaseState, ForceCancelReceipt {
  reason: string;
  signalId: string;
}

export interface ReprioritizeResult {
  taskId: string;
  projectId: string;
  status: TaskStatus;
  previousPriority: number;
  priority: number;
  previousQueueOrder: number;
  queueOrder: number;
  pinToTop: boolean;
  position: number;
  signalId: string;
}

const taskFields = `id, status, lease_owner AS leaseOwner, lease_expires_at AS leaseExpiresAt,
  fencing_token AS fencingToken, updated_at AS updatedAt`;
const signalFields = `id, task_id AS taskId, kind, payload_json AS payloadJson, status,
  created_at AS createdAt, delivered_at AS deliveredAt, result_json AS resultJson`;

function timestamp(nowMs = Date.now()): number {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new RangeError('Timestamp must be a non-negative safe integer in milliseconds');
  }
  return nowMs;
}

function leaseDeadline(ownerId: string | undefined, leaseDurationMs: number | undefined, nowMs: number): number {
  if (!ownerId?.trim()) throw new TypeError('A lease requires an owner ID');
  if (leaseDurationMs === undefined || !Number.isSafeInteger(leaseDurationMs) || leaseDurationMs <= 0
    || !Number.isSafeInteger(nowMs + leaseDurationMs)) {
    throw new RangeError('Lease duration must be positive and its deadline a safe integer in milliseconds');
  }
  return nowMs + leaseDurationMs;
}

function assertLease(task: TaskLeaseState, opts: TransitionOptions, nowMs: number): number {
  if (!holdsLease(task.status) || task.leaseOwner !== opts.ownerId || task.fencingToken !== opts.fencingToken
    || task.leaseExpiresAt === null) {
    throw new StaleFencingTokenError(task.id);
  }
  if (task.leaseExpiresAt <= nowMs) throw new LeaseExpiredError(task.id, task.leaseExpiresAt);
  return task.leaseExpiresAt;
}

export class TaskStateMachine {
  constructor(private readonly ledger: Ledger, private readonly maxConsecutiveReconcileLost = 3) {}

  enqueue(input: { id: string; projectId: string; title: string; spec: string; priority: number; maxRework: number; fanoutParentId?: string }, now: number) {
    const { id, projectId, title, spec, priority, maxRework, fanoutParentId } = input;
    writeTransaction(this.ledger.db, () => {
      this.ledger.db.prepare(`INSERT INTO tasks
        (id,project_id,title,spec_json,priority,queue_order,max_rework,created_at,updated_at,fanout_parent_id,fanout_depth)
        VALUES (?,?,?,?,?,(SELECT COALESCE(MAX(queue_order),0)+1 FROM tasks),?,?,?,?,?)`)
        .run(id, projectId, title, spec, priority, maxRework, now, now, fanoutParentId ?? null, fanoutParentId ? 1 : 0);
      this.ledger.appendEvent({ ts: now, entityType: 'task', entityId: id, taskId: id, fencingToken: 0,
        eventType: 'task.enqueued', payload: { projectId, title, priority, ...(fanoutParentId ? { fanoutParentId, fanoutDepth: 1 } : {}) } });
    });
  }

  getTask(taskId: string): TaskLeaseState {
    const task = this.ledger.db.prepare(`SELECT ${taskFields} FROM tasks WHERE id = ?`).get(taskId);
    if (!task) throw new TaskNotFoundError(taskId);
    return { ...task } as unknown as TaskLeaseState;
  }

  claimTask(taskId: string, ownerId: string, leaseDurationMs: number, nowMs: number): TaskLeaseState {
    return writeTransaction(this.ledger.db, () => {
      const expiresAt = leaseDeadline(ownerId, leaseDurationMs, timestamp(nowMs));
      const task = this.getTask(taskId);
      const hasExpiredLease = task.leaseExpiresAt !== null && task.leaseExpiresAt <= nowMs;
      if (task.status !== 'queued' && task.status !== 'rework_queued' && !hasExpiredLease) {
        throw new TaskNotClaimableError(taskId, task.status);
      }
      const updated = this.setTaskState(taskId, 'claimed', ownerId, expiresAt, true, nowMs);
      this.appendTaskEvent(updated, 'task.claimed', {
        fromStatus: task.status, ownerId, expiresAt, previousFencingToken: task.fencingToken,
      });
      return updated;
    });
  }

  heartbeatLease(taskId: string, ownerId: string, fencingToken: number, leaseDurationMs: number, nowMs: number): TaskLeaseState {
    return writeTransaction(this.ledger.db, () => {
      const task = this.getTask(taskId);
      const currentExpiresAt = assertLease(task, { ownerId, fencingToken }, timestamp(nowMs));
      const expiresAt = Math.max(currentExpiresAt, leaseDeadline(ownerId, leaseDurationMs, nowMs));
      const updated = this.setTaskState(taskId, task.status, ownerId, expiresAt, false, nowMs);
      this.appendTaskEvent(updated, 'lease.heartbeat', { ownerId, expiresAt });
      return updated;
    });
  }

  transitionTask(taskId: string, nextStatus: TaskStatus, opts: TransitionOptions = {}): TaskLeaseState {
    const result = writeTransaction(this.ledger.db, () => {
      const nowMs = timestamp(opts.nowMs);
      const task = this.getTask(taskId);
      const leased = holdsLease(task.status);
      const takeOverMerge = task.status === 'merging' && nextStatus === 'merging'
        && task.leaseExpiresAt !== null && task.leaseExpiresAt <= nowMs;
      const acquireMerge = nextStatus === 'merging' && (task.status === 'ready_to_merge' || takeOverMerge);

      if (opts.fencingToken !== undefined || (leased && !takeOverMerge) || (!acquireMerge && opts.ownerId !== undefined)) {
        assertLease(task, opts, nowMs);
      }
      if (!takeOverMerge && !TASK_TRANSITIONS[task.status].includes(nextStatus)) {
        throw new InvalidStateTransitionError(taskId, task.status, nextStatus);
      }

      let ownerId: string | null = null;
      let expiresAt: number | null = null;
      if (acquireMerge) {
        expiresAt = leaseDeadline(opts.ownerId, opts.leaseDurationMs, nowMs);
        ownerId = opts.ownerId ?? null;
      } else if (holdsLease(nextStatus)) {
        ownerId = task.leaseOwner;
        expiresAt = task.leaseExpiresAt;
      }

      const released = leased && !holdsLease(nextStatus);
      const updated = this.setTaskState(taskId, nextStatus, ownerId, expiresAt, acquireMerge || released, nowMs);
      if (task.status === 'paused' && nextStatus === 'queued') {
        this.supersedeDecisions(taskId, updated.fencingToken, nowMs, 'task_resumed');
      }
      const transition = this.appendTaskEvent(updated, 'task.transitioned', {
        fromStatus: task.status, toStatus: nextStatus, ownerId, expiresAt,
        previousFencingToken: task.fencingToken,
        ...(opts.landed ? { headCommit: opts.landed.headCommit } : {}),
      });
      // Generic transitions (including merges) have no separate terminal task event.
      if (nextStatus === 'done' || nextStatus === 'failed') {
        this.ledger.outbox.enqueue(transition, nextStatus === 'done' ? 'task.completed' : 'task.failed');
      }
      if (nextStatus === 'cancelled') this.ledger.outbox.enqueue(transition, 'task.cancelled');
      if (nextStatus === 'done' && opts.landed) {
        this.appendExpressLanded(updated, opts.landed.headCommit, opts.landed.baseCommit, opts.landed.branch);
      }
      return updated;
    });
    if (nextStatus === 'failed' || nextStatus === 'cancelled') {
      settleImpossibleDagTasks(this.ledger, timestamp(opts.nowMs));
    }
    return result;
  }

  closeTask(taskId: string, status: 'cancelled' | 'failed', reason: string, nowMs = Date.now()): TaskLeaseState {
    if (!reason.trim() || reason.length > 4000 || reason.includes('\0')) throw new TypeError('Invalid reason');
    const result = writeTransaction(this.ledger.db, () => {
      const task = this.getTask(taskId);
      if (task.status === status) {
        const previous = this.ledger.db.prepare(`SELECT json_extract(payload_json, '$.reason') AS reason FROM events
          WHERE task_id = ? AND event_type = ? ORDER BY seq DESC LIMIT 1`).get(taskId, `task.${status}`);
        if (previous?.reason === reason) return task;
      }
      if (task.status !== 'queued' && task.status !== 'paused' && task.status !== 'needs_decision') {
        throw new InvalidStateTransitionError(taskId, task.status, status);
      }
      const updated = this.setTaskState(taskId, status, null, null, true, timestamp(nowMs));
      this.supersedeDecisions(taskId, updated.fencingToken, nowMs, `task_${status}`);
      const payload = { fromStatus: task.status, toStatus: status, reason, previousFencingToken: task.fencingToken };
      this.appendTaskEvent(updated, 'task.transitioned', payload);
      this.appendTaskEvent(updated, `task.${status}`, payload);
      return updated;
    });
    settleImpossibleDagTasks(this.ledger, timestamp(nowMs));
    return result;
  }

  reclaimExpiredLeases(nowMs: number): TaskLeaseState[] {
    return writeTransaction(this.ledger.db, () => {
      timestamp(nowMs);
      // The schema requires a deadline exactly when the task is in a leased status.
      const expired = this.ledger.db.prepare(`
        SELECT ${taskFields} FROM tasks WHERE lease_expires_at <= ? ORDER BY lease_expires_at, id
      `).all(nowMs) as unknown as TaskLeaseState[];

      return expired.map((task) => {
        const status = task.status === 'merging' ? 'ready_to_merge' : 'queued';
        const updated = this.setTaskState(task.id, status, null, null, true, nowMs);
        this.appendTaskEvent(updated, 'lease.reclaimed', {
          fromStatus: task.status, toStatus: status, previousOwnerId: task.leaseOwner,
          expiredAt: task.leaseExpiresAt, previousFencingToken: task.fencingToken,
        });
        return updated;
      });
    });
  }

  /** Writes a complete execution snapshot. Each execution ID belongs to one task lease. */
  recordExecution(taskId: string, execution: ExecutionInput, opts: LeaseWriteOptions): void {
    writeTransaction(this.ledger.db, () => {
      const nowMs = timestamp(opts.nowMs);
      assertLease(this.getTask(taskId), opts, nowMs);
      const result = this.ledger.db.prepare(`
        INSERT INTO executions (
          id, task_id, fencing_token, provider, model, dispatch_id, orca_run_id, worktree_path,
          base_commit, wip_commit, status, failure_class, started_at, finished_at, summary_json, execution_environment
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, (
          SELECT p.execution_environment FROM projects p JOIN tasks t ON t.project_id=p.id WHERE t.id=?
        )))
        ON CONFLICT(id) DO UPDATE SET
          provider = excluded.provider, model = excluded.model, dispatch_id = excluded.dispatch_id,
          orca_run_id = excluded.orca_run_id, worktree_path = excluded.worktree_path,
          base_commit = excluded.base_commit, wip_commit = excluded.wip_commit, status = excluded.status,
          failure_class = excluded.failure_class, started_at = excluded.started_at,
          finished_at = excluded.finished_at, summary_json = excluded.summary_json
        WHERE executions.task_id = excluded.task_id AND executions.fencing_token = excluded.fencing_token
      `).run(execution.id, taskId, opts.fencingToken, execution.provider, execution.model ?? null,
        execution.dispatchId ?? null, execution.orcaRunId ?? null, execution.worktreePath ?? null,
        execution.baseCommit ?? null, execution.wipCommit ?? null, execution.status, execution.failureClass ?? null,
        execution.startedAt, execution.finishedAt ?? null, JSON.stringify(execution.summary ?? null), execution.executionEnvironment ?? null, taskId);
      if (result.changes === 0) throw new ExecutionLeaseConflictError(execution.id);

      this.ledger.appendEvent({
        entityType: 'execution', entityId: execution.id, taskId, ts: nowMs,
        fencingToken: opts.fencingToken, eventType: 'execution.recorded',
        payload: { status: execution.status, failureClass: execution.failureClass ?? null },
      });
    });
  }

  recordLeasedTaskEvent(taskId: string, eventType: string, payload: JsonValue, opts: LeaseWriteOptions): void {
    writeTransaction(this.ledger.db, () => {
      const nowMs = timestamp(opts.nowMs);
      const task = this.getTask(taskId);
      assertLease(task, opts, nowMs);
      this.appendTaskEvent({ ...task, updatedAt: nowMs }, eventType, payload);
    });
  }

  /** Settles a prior outcome-unknown starting execution and adopts its live worker under the current lease. */
  adoptExecution(
    taskId: string,
    previousExecutionId: string,
    execution: ExecutionInput,
    opts: LeaseWriteOptions,
  ): TaskLeaseState {
    return writeTransaction(this.ledger.db, () => {
      const nowMs = timestamp(opts.nowMs);
      assertLease(this.getTask(taskId), opts, nowMs);
      this.ledger.db.prepare(`
        UPDATE executions
        SET status = 'adopted', finished_at = COALESCE(finished_at, ?), dispatch_id = NULL
        WHERE id = ? AND task_id = ? AND status = 'starting' AND fencing_token < ?
      `).run(nowMs, previousExecutionId, taskId, opts.fencingToken);
      this.recordExecution(taskId, execution, { ...opts, nowMs });
      const running = this.transitionTask(taskId, 'running', { ...opts, nowMs });
      this.ledger.appendEvent({
        entityType: 'execution',
        entityId: execution.id,
        taskId,
        ts: nowMs,
        fencingToken: running.fencingToken,
        eventType: 'execution.adopted',
        payload: {
          previousExecutionId,
          dispatchId: execution.dispatchId ?? null,
          runId: execution.orcaRunId ?? null,
          worktreePath: execution.worktreePath ?? null,
        },
      });
      return running;
    });
  }

  dispatchHistory(executionId: string): string[] {
    return this.ledger.db.prepare(`SELECT json_extract(payload_json,'$.from') AS id FROM events
      WHERE entity_type='execution' AND entity_id=? AND event_type='execution.handed_on' ORDER BY seq`)
      .all(executionId).map((row) => String(row.id));
  }

  followWorker(taskId: string, executionId: string, ids: string[], opts: LeaseWriteOptions): void {
    writeTransaction(this.ledger.db, () => {
      const nowMs = timestamp(opts.nowMs);
      assertLease(this.getTask(taskId), opts, nowMs);
      const history = new Set(this.dispatchHistory(executionId));
      for (const [index, to] of ids.entries()) {
        if (!index) continue;
        const from = ids[index - 1]!;
        history.add(from);
        if (history.has(to) || this.ledger.db.prepare(`SELECT 1 FROM executions WHERE dispatch_id=?
          AND execution_environment=(SELECT execution_environment FROM executions WHERE id=?)`).get(to, executionId)) {
          throw new ExecutionLeaseConflictError(executionId);
        }
        const result = this.ledger.db.prepare(`UPDATE executions SET dispatch_id=?
          WHERE id=? AND task_id=? AND fencing_token=? AND dispatch_id=? AND status IN ('starting','running')`)
          .run(to, executionId, taskId, opts.fencingToken, from);
        if (!result.changes) throw new ExecutionLeaseConflictError(executionId);
        this.ledger.appendEvent({ entityType: 'execution', entityId: executionId, taskId, ts: nowMs,
          fencingToken: opts.fencingToken, eventType: 'execution.handed_on', payload: { from, to } });
      }
    });
  }

  /** Compare only successful observations of this live lease. A human wait starts a fresh grace period. */
  observeWorker(taskId: string, executionId: string, dispatchId: string, fingerprint: string | null, opts: LeaseWriteOptions,
    evidence?: WorkerDiagnostic, firstObservedSince?: number): number {
    return writeTransaction(this.ledger.db, () => {
      const nowMs = timestamp(opts.nowMs);
      const task = this.getTask(taskId);
      assertLease(task, opts, nowMs);
      if (task.status !== 'running' || !this.ledger.db.prepare(`SELECT 1 FROM executions WHERE id=? AND task_id=?
        AND fencing_token=? AND dispatch_id=? AND status='running'`).get(executionId, taskId, opts.fencingToken, dispatchId)) {
        throw new ExecutionLeaseConflictError(executionId);
      }
      const last = this.ledger.db.prepare(`SELECT ts, json_extract(payload_json,'$.fingerprint') AS fingerprint
        FROM events WHERE task_id=? AND fencing_token=? AND (event_type='task.rework_requested'
          OR (event_type='execution.progress' AND entity_id=?)) ORDER BY seq DESC LIMIT 1`).get(taskId, opts.fencingToken, executionId);
      if (last && last.fingerprint === fingerprint) return fingerprint === null ? 0 : Math.max(0, nowMs - Number(last.ts));
      const payload: Record<string, JsonValue> = { dispatchId, fingerprint };
      // Whitelist diagnostic fields so the ledger never receives the sampled output.
      if (evidence && 'contentHash' in evidence && /^[a-f0-9]{64}$/.test(evidence.contentHash)) {
        payload.contentHash = evidence.contentHash;
      } else if (evidence && 'fault' in evidence && evidence.fault === 'insufficient_balance') {
        payload.fault = evidence.fault;
      } else if (evidence && 'httpStatus' in evidence && [401, 429, 502].includes(evidence.httpStatus)) {
        payload.httpStatus = evidence.httpStatus;
      }
      this.ledger.appendEvent({ entityType: 'execution', entityId: executionId, taskId, ts: nowMs,
        fencingToken: opts.fencingToken, eventType: 'execution.progress', payload });
      return !last && fingerprint !== null && firstObservedSince !== undefined ? Math.max(0, nowMs - firstObservedSince) : 0;
    });
  }

  /** Recheck after Orca I/O. Never stop an adopted dispatch or a writer under a current lease. */
  isOrphanWorker(row: { executionId: string; taskId: string; executionToken: number; dispatchId: string },
    target: string, nowMs: number): boolean {
    return Boolean(this.ledger.db.prepare(`SELECT 1 FROM executions e JOIN tasks t ON t.id=e.task_id
      WHERE e.id=? AND e.task_id=? AND e.fencing_token=? AND e.dispatch_id=?
        AND json_extract(e.summary_json,'$.workerCleanupAbandoned') IS NOT 1
        AND (e.fencing_token<t.fencing_token OR (e.fencing_token=t.fencing_token AND
          (t.lease_expires_at IS NULL OR t.lease_expires_at<=?)))
        AND NOT EXISTS (SELECT 1 FROM executions other WHERE other.execution_environment=e.execution_environment
          AND other.dispatch_id=? AND other.id<>e.id)`)
      .get(row.executionId, row.taskId, row.executionToken, row.dispatchId, nowMs, target));
  }

  abandonWorker(row: { executionId: string; taskId: string; executionToken: number; dispatchId: string },
    target: string, reason: 'stop_unknown' | 'not_found' | 'already_released' | 'release_after_stop', nowMs: number): boolean {
    return writeTransaction(this.ledger.db, () => {
      if (!this.isOrphanWorker(row, target, timestamp(nowMs))) return false;
      this.ledger.db.prepare(`UPDATE executions SET
        status=CASE WHEN status IN ('starting','running') THEN 'reconciled_lost' ELSE status END,
        finished_at=CASE WHEN status IN ('starting','running') THEN COALESCE(finished_at,?) ELSE finished_at END,
        failure_class=CASE WHEN status IN ('starting','running') THEN 'unknown' ELSE failure_class END,
        summary_json=json_set(CASE WHEN json_type(summary_json)='object' THEN summary_json ELSE '{}' END,
          '$.workerCleanupAbandoned', json('true')) WHERE id=?`).run(nowMs, row.executionId);
      this.ledger.appendEvent({ ts: nowMs, entityType: 'dispatch', entityId: target, taskId: row.taskId,
        fencingToken: row.executionToken, eventType: 'reconcile.worker_abandoned',
        payload: { executionId: row.executionId, dispatchId: target, reason } });
      return true;
    });
  }

  /** Kernel-only settlement after the exact dispatch was confirmed missing or exited. */
  reconcileLostExecution(observed: { taskId: string; executionId: string; fencingToken: number; dispatchId: string },
    outcome: 'reconciled_lost' | 'completed', evidence: JsonValue, nowMs: number): boolean {
    return writeTransaction(this.ledger.db, () => {
      timestamp(nowMs);
      const task = this.getTask(observed.taskId);
      const result = this.ledger.db.prepare(`
        UPDATE executions SET status = ?, finished_at = ?, failure_class = ?
        WHERE id = ? AND task_id = ? AND fencing_token = ? AND dispatch_id = ? AND status IN ('starting', 'running')
      `).run(outcome, nowMs, outcome === 'reconciled_lost' ? 'unknown' : null,
        observed.executionId, observed.taskId, observed.fencingToken, observed.dispatchId);
      if (result.changes === 0) return false;

      let active = task;
      const ownsCurrent = task.fencingToken === observed.fencingToken && task.leaseExpiresAt !== null
        && task.leaseExpiresAt > nowMs && task.leaseOwner !== null;
      const move = (status: TaskStatus, release = false) => {
        const previous = active;
        active = this.setTaskState(task.id, status, release ? null : previous.leaseOwner,
          release ? null : previous.leaseExpiresAt, release, nowMs);
        return this.appendTaskEvent(active, 'task.transitioned', {
          fromStatus: previous.status, toStatus: status, previousFencingToken: previous.fencingToken,
          reason: 'worker_reconciliation',
        });
      };
      // Expiry can return the task to the queue before the exact dispatch is inspected.
      const justReclaimed = active.status === 'queued' && task.fencingToken === observed.fencingToken + 1
        && this.ledger.db.prepare(`SELECT 1 FROM events WHERE task_id=? AND fencing_token=?
          AND event_type='lease.reclaimed'`).get(task.id, task.fencingToken);
      const canSettle = ownsCurrent && (active.status === 'claimed' || active.status === 'running' || active.status === 'verifying');
      const card = outcome === 'reconciled_lost' && (canSettle || justReclaimed)
        ? this.lostCircuitCard(task.id, 1, observed.fencingToken) : undefined;
      if (card) {
        this.supersedeWorkerQuestions(task.id, task.fencingToken, nowMs, card.kind);
        const transition = move('needs_decision', true);
        this.ledger.outbox.enqueue(transition, 'task.circuit_broken');
        this.insertDecisionCard(task.id, card, nowMs, active.fencingToken);
      } else if (canSettle) {
        if (outcome === 'completed') {
          if (active.status === 'claimed') move('running');
          if (active.status === 'running') move('verifying');
          move('ready_to_merge', true);
        } else {
          // A vanished worker in claimed has never begun work and returns to the primary queue.
          this.supersedeWorkerQuestions(task.id, task.fencingToken, nowMs, 'worker_reconciliation');
          move(active.status === 'claimed' ? 'queued' : 'rework_queued', true);
        }
      }
      this.ledger.appendEvent({ entityType: 'execution', entityId: observed.executionId, taskId: task.id,
        ts: nowMs, fencingToken: observed.fencingToken, eventType: 'reconcile.execution_reconciled',
        payload: { dispatchId: observed.dispatchId, outcome, evidence, taskStatus: active.status } });
      return true;
    });
  }

  private lostCircuitCard(taskId: string, pendingLost = 0, pendingToken?: number): DecisionCardInput | undefined {
    // Use attempt order so a late reconciliation cannot extend a newer streak.
    const streak = this.ledger.db.prepare(`
      WITH boundary AS (
        SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE task_id=? AND (
          event_type='task.reconcile_lost_reset' OR event_type='task.completed'
          OR (event_type='task.transitioned' AND json_extract(payload_json,'$.toStatus')='verifying'))
      ), outcomes AS (
        SELECT e.fencing_token, e.seq, CASE e.event_type WHEN 'execution.recorded'
          THEN json_extract(e.payload_json,'$.status') ELSE json_extract(e.payload_json,'$.outcome') END AS outcome,
          CASE e.event_type WHEN 'execution.recorded' THEN json_extract(e.payload_json,'$.failureClass') END AS failure_class
        FROM events e CROSS JOIN boundary b WHERE e.task_id=? AND e.seq>b.seq
          AND e.event_type IN ('execution.recorded','reconcile.execution_reconciled')
          AND e.fencing_token>=COALESCE((SELECT fencing_token FROM events WHERE seq=b.seq),0)
      )
      SELECT fencing_token, outcome, failure_class FROM outcomes
      WHERE outcome IN ('reconciled_lost','completed','failed','unverified','cancelled')
      ORDER BY fencing_token DESC, seq DESC
    `).iterate(taskId, taskId);
    let lostCount = pendingLost;
    let stalledCount = 0;
    // Only the latest terminal event per lease counts. Reconciliation appends its event after this check.
    let lastToken = pendingToken;
    for (const row of streak) {
      const token = Number(row.fencing_token);
      if (token === lastToken) continue;
      lastToken = token;
      if (row.outcome === 'reconciled_lost') lostCount++;
      else if (row.outcome === 'failed' && row.failure_class === 'stalled') stalledCount++;
      else break;
    }
    const totalCount = lostCount + stalledCount;
    if (lostCount === 0 || totalCount < this.maxConsecutiveReconcileLost) return;
    const options = [OPTION_RETRY_LOST, OPTION_PAUSE, OPTION_FAIL];
    const summary = stalledCount
      ? `已连续失联/卡死 ${totalCount} 次（失联回收 ${lostCount} 次、卡死 ${stalledCount} 次）`
      : `已连续失联回收 ${lostCount} 次`;
    return { id: randomUUID(), kind: reconcileLostCard, title: stalledCount ? '任务连续失联/卡死熔断' : '任务连续失联熔断',
      contextMd: `任务 ${taskId} ${summary}，已停止自动重派。`,
      question: `${summary}。请选择继续重试（清零失联计数）、暂停任务或结案为失败。`,
      options, recommendedOption: OPTION_PAUSE,
      details: stalledCount ? { count: totalCount, reconciledLostCount: lostCount, stalledCount } : { count: lostCount } };
  }

  recordVerdict(taskId: string, verdict: Verdict, evidence: JsonValue, opts: LeaseWriteOptions): void {
    writeTransaction(this.ledger.db, () => {
      const nowMs = timestamp(opts.nowMs);
      assertLease(this.getTask(taskId), opts, nowMs);
      this.ledger.db.prepare(`
        UPDATE tasks SET verdict = ?, verdict_evidence_json = ?, updated_at = ? WHERE id = ?
      `).run(verdict, JSON.stringify(evidence), nowMs, taskId);
      this.ledger.appendEvent({
        entityType: 'task', entityId: taskId, taskId, ts: nowMs,
        fencingToken: opts.fencingToken, eventType: 'task.verdict_recorded', payload: { verdict, evidence },
      });
    });
  }

  settleReadOnlyProbe(taskId: string, execution: ExecutionInput, receipt: { id: string; count: number | null },
    passed: boolean, opts: LeaseWriteOptions): TaskLeaseState {
    return writeTransaction(this.ledger.db, () => {
      const task = this.getTask(taskId);
      assertLease(task, opts, timestamp(opts.nowMs));
      const probe = this.ledger.db.prepare(`SELECT 1 FROM tasks WHERE id=? AND json_extract(spec_json, '$.kind')='read_only_probe'`).get(taskId);
      if (task.status !== 'running' || !probe || !execution.dispatchId || !receipt.id) {
        throw new Error('A running read-only probe and a dispatch receipt are required');
      }
      const evidence = { ...receipt, dispatchId: execution.dispatchId, passed };
      this.recordExecution(taskId, { ...execution, status: passed ? 'completed' : 'failed', summary: evidence }, opts);
      this.appendTaskEvent({ ...task, updatedAt: timestamp(opts.nowMs) }, 'pilot.probe_returned', evidence);
      if (!passed) this.recordVerdict(taskId, 'falsified', { ...evidence, reason: 'read_only_probe_mismatch' }, opts);
      const updated = this.setTaskState(taskId, passed ? 'done' : 'failed', null, null, true, timestamp(opts.nowMs));
      const probeEvent = this.appendTaskEvent(updated, passed ? 'task.completed' : 'task.transitioned',
        { fromStatus: task.status, toStatus: updated.status, previousFencingToken: task.fencingToken, ...evidence });
      if (!passed) this.ledger.outbox.enqueue(probeEvent, 'task.failed');
      return updated;
    });
  }

  /** Returns a verifying task to the same leased worker for another attempt. */
  requestRework(taskId: string, feedback: JsonValue, opts: LeaseWriteOptions): { task: TaskLeaseState; reworkCount: number } {
    return writeTransaction(this.ledger.db, () => {
      const nowMs = timestamp(opts.nowMs);
      const task = this.getTask(taskId);
      assertLease(task, opts, nowMs);
      if (task.status !== 'verifying') throw new InvalidStateTransitionError(taskId, task.status, 'running');
      const { reworkCount } = this.ledger.db.prepare(`UPDATE tasks SET rework_count = rework_count + 1 WHERE id = ?
        RETURNING rework_count AS reworkCount`).get(taskId) as { reworkCount: number };
      const updated = this.setTaskState(taskId, 'running', task.leaseOwner, task.leaseExpiresAt, false, nowMs);
      this.appendTaskEvent(updated, 'task.rework_requested', { fromStatus: task.status, toStatus: 'running', reworkCount, feedback });
      return { task: updated, reworkCount };
    });
  }

  /** Releases a leased task to the rework queue so a new worker (possibly another provider) can take it. */
  releaseForRetry(taskId: string, release: { reason: string; countRework: boolean; execution?: ExecutionInput; details?: JsonValue },
    opts: LeaseWriteOptions): TaskLeaseState {
    return writeTransaction(this.ledger.db, () => {
      const nowMs = timestamp(opts.nowMs);
      const task = this.getTask(taskId);
      assertLease(task, opts, nowMs);
      if (task.status !== 'claimed' && task.status !== 'running' && task.status !== 'verifying') {
        throw new InvalidStateTransitionError(taskId, task.status, 'rework_queued');
      }
      if (release.execution) this.recordExecution(taskId, release.execution, opts);
      if (release.execution?.status === 'reconciled_lost'
        || (release.execution?.status === 'failed' && release.execution.failureClass === 'stalled')) {
        const card = this.lostCircuitCard(taskId);
        if (card) return this.escalateTask(taskId, card, opts);
      }
      if (release.countRework) this.ledger.db.prepare('UPDATE tasks SET rework_count = rework_count + 1 WHERE id = ?').run(taskId);
      this.supersedeWorkerQuestions(taskId, task.fencingToken, nowMs, release.reason);
      const updated = this.setTaskState(taskId, 'rework_queued', null, null, true, nowMs);
      this.appendTaskEvent(updated, 'task.transitioned', { fromStatus: task.status, toStatus: 'rework_queued',
        previousFencingToken: task.fencingToken, reason: release.reason, countRework: release.countRework,
        ...(release.details === undefined ? {} : { details: release.details }) });
      return updated;
    });
  }

  retryAfterReconcileLost(taskId: string, nowMs: number): void {
    writeTransaction(this.ledger.db, () => {
      const task = this.transitionTask(taskId, 'rework_queued', { nowMs });
      this.appendTaskEvent(task, 'task.reconcile_lost_reset', {});
    });
  }

  /** Moves a leased task to needs_decision and opens the card that explains why. */
  escalateTask(taskId: string, card: DecisionCardInput, opts: LeaseWriteOptions, execution?: ExecutionInput,
    event?: { type: string; payload: JsonValue }): TaskLeaseState {
    return writeTransaction(this.ledger.db, () => {
      const nowMs = timestamp(opts.nowMs);
      const task = this.getTask(taskId);
      assertLease(task, opts, nowMs);
      if (task.status !== 'claimed' && task.status !== 'running' && task.status !== 'verifying') {
        throw new InvalidStateTransitionError(taskId, task.status, 'needs_decision');
      }
      if (execution) this.recordExecution(taskId, execution, opts);
      this.supersedeWorkerQuestions(taskId, task.fencingToken, nowMs, card.kind);
      const updated = this.setTaskState(taskId, 'needs_decision', null, null, true, nowMs);
      const transition = this.appendTaskEvent(updated, 'task.transitioned', { fromStatus: task.status, toStatus: 'needs_decision',
        previousFencingToken: task.fencingToken, reason: card.kind, decisionId: card.id });
      if (card.kind === 'circuit_tripped' || card.kind === reconcileLostCard) {
        this.ledger.outbox.enqueue(transition, 'task.circuit_broken');
      }
      if (event) this.appendTaskEvent(updated, event.type, event.payload);
      this.insertDecisionCard(taskId, card, nowMs, updated.fencingToken);
      return updated;
    });
  }

  replaceSkippedDecision(taskId: string, card: DecisionCardInput, nowMs: number): void {
    writeTransaction(this.ledger.db, () => {
      const task = this.getTask(taskId);
      if (task.status !== 'needs_decision' || this.ledger.db.prepare(`SELECT 1 FROM decision_cards
        WHERE task_id=? AND status='open' AND kind NOT IN ('worker_question','worker_escalation')`).get(taskId)) return;
      this.insertDecisionCard(taskId, card, nowMs, task.fencingToken);
    });
  }

  /** Opens a card for a running worker's question without releasing its lease. Returns false when it already exists. */
  openTaskQuestion(taskId: string, card: DecisionCardInput, opts: LeaseWriteOptions): boolean {
    return writeTransaction(this.ledger.db, () => {
      const nowMs = timestamp(opts.nowMs);
      assertLease(this.getTask(taskId), opts, nowMs);
      if (this.ledger.db.prepare('SELECT 1 FROM decision_cards WHERE id = ?').get(card.id)) return false;
      this.insertDecisionCard(taskId, card, nowMs, opts.fencingToken);
      return true;
    });
  }

  /** Settles a verified delivery without merging it. The branch stays for the owner to review. */
  completeVerifiedTask(taskId: string, execution: ExecutionInput, summary: { [key: string]: JsonValue }, opts: LeaseWriteOptions,
    publish?: () => JsonValue): TaskLeaseState {
    return writeTransaction(this.ledger.db, () => {
      const nowMs = timestamp(opts.nowMs);
      const task = this.getTask(taskId);
      assertLease(task, opts, nowMs);
      const verdict = this.ledger.db.prepare('SELECT verdict FROM tasks WHERE id = ?').get(taskId)?.verdict;
      const pendingApproved = verdict === 'unverified' && publish && typeof summary.pendingDecisionId === 'string'
        && this.ledger.db.prepare(`SELECT 1 FROM events WHERE task_id=? AND fencing_token=? AND event_type='decision.applied'
          AND json_extract(payload_json,'$.pendingDecisionId')=?
          AND json_extract(payload_json,'$.action') IN ('deliver_external_pending','redeliver')`)
          .get(taskId, task.fencingToken, summary.pendingDecisionId);
      if (task.status !== 'verifying' || (verdict !== 'verified' && !pendingApproved)) {
        throw new InvalidStateTransitionError(taskId, task.status, 'done');
      }
      const receipt = publish?.();
      this.recordExecution(taskId, execution, opts);
      this.supersedeWorkerQuestions(taskId, task.fencingToken, nowMs, 'task_completed');
      const updated = this.setTaskState(taskId, 'done', null, null, true, nowMs);
      this.appendTaskEvent(updated, 'task.transitioned', { fromStatus: task.status, toStatus: 'done', previousFencingToken: task.fencingToken });
      this.appendTaskEvent(updated, 'task.completed', receipt === undefined ? summary : { ...summary, delivery: receipt });
      const deliveredBranch = receipt && typeof receipt === 'object' && !Array.isArray(receipt) ? receipt.branch : undefined;
      this.appendExpressLanded(updated, summary.commit, summary.baseCommit, deliveredBranch ?? summary.branch);
      return updated;
    });
  }

  private appendExpressLanded(task: TaskLeaseState, headCommit: JsonValue | undefined, baseCommit: JsonValue | undefined,
    branch: JsonValue | undefined): void {
    if (typeof headCommit !== 'string' || !headCommit || headCommit === baseCommit || typeof branch !== 'string' || !branch) return;
    const row = this.ledger.db.prepare(`SELECT project_id AS projectId FROM tasks
      WHERE id=? AND json_extract(spec_json, '$.lane')='express'`).get(task.id) as { projectId: string } | undefined;
    if (row) this.appendTaskEvent(task, 'express_landed', { projectId: row.projectId, taskId: task.id, headCommit, branch });
  }

  /** Owner-approved: reruns acceptance on a recorded submission under a new lease. */
  reopenForReverification(taskId: string, ownerId: string, leaseDurationMs: number, nowMs: number, details: JsonValue): TaskLeaseState {
    return writeTransaction(this.ledger.db, () => {
      const expiresAt = leaseDeadline(ownerId, leaseDurationMs, timestamp(nowMs));
      const task = this.getTask(taskId);
      if (task.status !== 'needs_decision' && task.status !== 'paused') {
        throw new InvalidStateTransitionError(taskId, task.status, 'verifying');
      }
      const updated = this.setTaskState(taskId, 'verifying', ownerId, expiresAt, true, nowMs);
      this.appendTaskEvent(updated, 'task.reverification_requested', { fromStatus: task.status, toStatus: 'verifying', ownerId,
        expiresAt, previousFencingToken: task.fencingToken, details });
      return updated;
    });
  }

  listSignals(taskId: string): TaskSignalRecord[] {
    this.getTask(taskId);
    const rows = this.ledger.db.prepare(`SELECT ${signalFields} FROM signals WHERE task_id = ? ORDER BY created_at ASC, rowid ASC`).all(taskId);
    return rows.map((row) => this.parseSignalRow(row));
  }

  updateSignalStatus(signalId: string, status: SignalStatus, result?: JsonValue, deliveredAt?: number | null): TaskSignalRecord {
    return writeTransaction(this.ledger.db, () => {
      const ts = deliveredAt === undefined ? (status === 'delivered' || status === 'applied' ? Date.now() : null) : deliveredAt;
      const row = this.ledger.db.prepare(`UPDATE signals SET status = ?, delivered_at = COALESCE(?, delivered_at),
        result_json = COALESCE(?, result_json) WHERE id = ? RETURNING ${signalFields}`)
        .get(status, ts, result === undefined ? null : JSON.stringify(result), signalId);
      if (!row) throw new Error(`Signal ${signalId} not found`);
      return this.parseSignalRow(row);
    });
  }

  /**
   * Cancels any non-terminal task inside a single transaction, releasing any active lease,
   * settling active executions, superseding open decisions, recording a cancel signal, and
   * emitting task.cancelled with the structured process-cleanup receipt.
   */
  forceCancelTask(
    taskId: string,
    input: {
      reason: string;
      receipt: Omit<ForceCancelReceipt, 'lockReleased'>;
      nowMs?: number;
      signalId?: string;
    },
  ): ForceCancelResult {
    const reason = input.reason.trim();
    if (!reason || reason.length > 4000 || reason.includes('\0')) throw new TypeError('Invalid reason');
    const cancelled = writeTransaction(this.ledger.db, () => {
      const nowMs = timestamp(input.nowMs);
      const task = this.getTask(taskId);
      if (task.status === 'cancelled') {
        const previous = this.ledger.db.prepare(`SELECT json_extract(payload_json, '$.reason') AS reason FROM events
          WHERE task_id = ? AND event_type = 'task.cancelled' ORDER BY seq DESC LIMIT 1`).get(taskId);
        if (previous?.reason === reason) {
          const existingSignal = this.ledger.db.prepare(`SELECT id FROM signals WHERE task_id = ? AND kind = 'cancel'
            ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(taskId) as { id: string } | undefined;
          return {
            ...task,
            terminatedPids: input.receipt.terminatedPids,
            lockReleased: false,
            indexLockCleaned: input.receipt.indexLockCleaned,
            worktreePreserved: input.receipt.worktreePreserved,
            elapsedMs: input.receipt.elapsedMs,
            reason,
            signalId: existingSignal?.id ?? input.signalId ?? randomUUID(),
          };
        }
        throw new InvalidStateTransitionError(taskId, task.status, 'cancelled');
      }
      if (task.status === 'done' || task.status === 'failed') {
        throw new InvalidStateTransitionError(taskId, task.status, 'cancelled');
      }

      const lockReleased = holdsLease(task.status) || task.leaseOwner !== null || task.leaseExpiresAt !== null;
      const updated = this.setTaskState(taskId, 'cancelled', null, null, true, nowMs);
      this.ledger.db.prepare(`UPDATE executions SET status = 'cancelled', finished_at = ?
        WHERE task_id = ? AND status IN ('starting', 'running', 'reverifying')`).run(nowMs, taskId);
      this.supersedeDecisions(taskId, updated.fencingToken, nowMs, 'task_cancelled');

      const receipt: ForceCancelReceipt = {
        terminatedPids: [...input.receipt.terminatedPids],
        lockReleased,
        indexLockCleaned: input.receipt.indexLockCleaned,
        worktreePreserved: input.receipt.worktreePreserved,
        elapsedMs: input.receipt.elapsedMs,
      };
      const signalId = input.signalId ?? randomUUID();
      this.insertSignal(taskId, {
        id: signalId,
        kind: 'cancel',
        payload: { reason, fromStatus: task.status },
        status: 'applied',
        createdAt: nowMs,
        deliveredAt: nowMs,
        result: receipt as unknown as JsonValue,
      });

      const payload = {
        fromStatus: task.status,
        toStatus: 'cancelled',
        reason,
        previousFencingToken: task.fencingToken,
        ...receipt,
      };
      this.appendTaskEvent(updated, 'task.transitioned', payload);
      this.appendTaskEvent(updated, 'task.cancelled', payload);
      return { ...updated, ...receipt, reason, signalId };
    });
    settleImpossibleDagTasks(this.ledger, timestamp(input.nowMs));
    return cancelled;
  }

  /** Completes a v0_direct / adhoc non-Git task directly without requiring a Git merge or cross-model review. */
  completeDirectTask(
    taskId: string,
    input: { summary?: JsonValue; ownerId?: string; fencingToken?: number; nowMs?: number } = {},
  ): TaskLeaseState {
    return writeTransaction(this.ledger.db, () => {
      const nowMs = timestamp(input.nowMs);
      const task = this.getTask(taskId);
      if (task.status === 'done') return task;
      if (task.status === 'failed' || task.status === 'cancelled') {
        throw new InvalidStateTransitionError(taskId, task.status, 'done');
      }
      if (holdsLease(task.status) && input.ownerId !== undefined && input.fencingToken !== undefined) {
        assertLease(task, { ownerId: input.ownerId, fencingToken: input.fencingToken }, nowMs);
      }
      const updated = this.setTaskState(taskId, 'done', null, null, true, nowMs);
      this.ledger.db.prepare(`UPDATE executions SET status = 'completed', finished_at = ?
        WHERE task_id = ? AND status IN ('starting', 'running', 'reverifying')`).run(nowMs, taskId);
      this.supersedeWorkerQuestions(taskId, task.fencingToken, nowMs, 'task_completed');
      this.appendTaskEvent(updated, 'task.transitioned', {
        fromStatus: task.status, toStatus: 'done', previousFencingToken: task.fencingToken, mode: 'v0_direct',
      });
      this.appendTaskEvent(updated, 'task.completed', input.summary ?? { mode: 'v0_direct', merged: false });
      return updated;
    });
  }

  /** Persists a follow_up or steer signal and appends a task.steered audit event. */
  recordSteerSignal(
    taskId: string,
    input: { message: string; mode: 'follow_up' | 'steer'; interruptVerify: boolean; nowMs?: number; signalId?: string },
  ): { task: TaskLeaseState; signal: TaskSignalRecord } {
    const message = input.message.trim();
    if (!message || message.length > 16_000 || message.includes('\0')) throw new TypeError('Invalid steer message');
    return writeTransaction(this.ledger.db, () => {
      const nowMs = timestamp(input.nowMs);
      const task = this.getTask(taskId);
      if (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled') {
        throw new InvalidStateTransitionError(taskId, task.status, task.status);
      }
      const signalId = input.signalId ?? randomUUID();
      const signal = this.insertSignal(taskId, {
        id: signalId,
        kind: input.mode,
        payload: { message, mode: input.mode, interruptVerify: input.interruptVerify },
        status: 'pending',
        createdAt: nowMs,
        deliveredAt: null,
        result: null,
      });
      this.ledger.appendEvent({
        entityType: 'task',
        entityId: taskId,
        taskId,
        ts: nowMs,
        fencingToken: task.fencingToken,
        eventType: 'task.steered',
        payload: {
          signalId,
          mode: input.mode,
          message,
          interruptVerify: input.interruptVerify,
          taskStatus: task.status,
        },
      });
      return { task, signal };
    });
  }

  /**
   * Transitions a verifying task back to rework_queued, releases its lease, pins it strictly
   * to the top of its project queue, and marks the triggering steer signal applied.
   */
  interruptVerifyForSteer(
    taskId: string,
    input: {
      signalId: string;
      message: string;
      termination: Omit<ForceCancelReceipt, 'lockReleased'>;
      nowMs?: number;
    },
  ): { task: TaskLeaseState; position: number; priority: number; queueOrder: number } {
    return writeTransaction(this.ledger.db, () => {
      const nowMs = timestamp(input.nowMs);
      const row = this.ledger.db.prepare(`SELECT id, project_id AS projectId, status, priority, queue_order AS queueOrder,
        lease_owner AS leaseOwner, lease_expires_at AS leaseExpiresAt, fencing_token AS fencingToken, updated_at AS updatedAt
        FROM tasks WHERE id = ?`).get(taskId) as
        | (TaskLeaseState & { projectId: string; priority: number; queueOrder: number })
        | undefined;
      if (!row) throw new TaskNotFoundError(taskId);
      if (row.status !== 'verifying') {
        throw new InvalidStateTransitionError(taskId, row.status, 'rework_queued');
      }

      const top = this.computePinnedOrder(row.projectId, taskId, row.priority, row.queueOrder);
      const updated = this.setTaskState(taskId, 'rework_queued', null, null, true, nowMs);
      this.ledger.db.prepare('UPDATE tasks SET priority = ?, queue_order = ?, updated_at = ? WHERE id = ?')
        .run(top.priority, top.queueOrder, nowMs, taskId);
      this.ledger.db.prepare(`UPDATE executions SET status = 'interrupted', finished_at = ?
        WHERE task_id = ? AND status IN ('starting', 'running', 'reverifying')`).run(nowMs, taskId);
      this.supersedeWorkerQuestions(taskId, row.fencingToken, nowMs, 'steer_interrupt_verify');

      const position = this.queuePosition(row.projectId, taskId);
      const receipt = {
        interruptedVerify: true,
        pinnedToTop: true,
        position,
        priority: top.priority,
        queueOrder: top.queueOrder,
        ...input.termination,
      };
      this.ledger.db.prepare(`UPDATE signals SET status = 'applied', delivered_at = ?, result_json = ? WHERE id = ?`)
        .run(nowMs, JSON.stringify(receipt), input.signalId);

      this.appendTaskEvent(updated, 'task.transitioned', {
        fromStatus: 'verifying',
        toStatus: 'rework_queued',
        previousFencingToken: row.fencingToken,
        reason: 'steer_interrupt_verify',
        signalId: input.signalId,
        message: input.message,
        ...receipt,
      });
      return { task: updated, position, priority: top.priority, queueOrder: top.queueOrder };
    });
  }

  setAllowedProtectedFiles(taskId: string, allowedProtectedFiles: string[], reason: string, nowMs: number): void {
    writeTransaction(this.ledger.db, () => {
      const task = this.getTask(taskId);
      if (!['queued', 'rework_queued', 'paused', 'needs_decision'].includes(task.status)) {
        throw new InvalidStateTransitionError(taskId, task.status, task.status);
      }
      if (!reason.trim()) throw new RangeError('A reason is required');
      const updated = this.ledger.db.prepare(`
        UPDATE tasks SET spec_json = json_set(spec_json, '$.allowedProtectedFiles', json(?)), updated_at = ?
        WHERE id = ? AND json_type(spec_json) = 'object'
      `).run(JSON.stringify(allowedProtectedFiles), nowMs, taskId);
      if (!updated.changes) throw new RangeError('File authorization requires an object spec');
      this.appendTaskEvent({ ...task, updatedAt: nowMs }, 'task.protected_files_updated', { allowedProtectedFiles, reason });
    });
  }

  /** Previously arbitrary spec fields must never become authorizations after an upgrade. */
  hasProtectedFileGrant(taskId: string, paths: string[]): boolean {
    const latest = this.ledger.db.prepare(`SELECT json_extract(payload_json, '$.allowedProtectedFiles') AS paths
      FROM events WHERE task_id=? AND event_type='task.protected_files_updated' ORDER BY seq DESC LIMIT 1`).get(taskId);
    return latest?.paths === JSON.stringify(paths);
  }

  /** Changes only admission metadata, leaving the lease and worker untouched. */
  setTaskLane(taskId: string, lane: TaskLane, nowMs: number, replacedBy?: string): void {
    writeTransaction(this.ledger.db, () => {
      const task = this.getTask(taskId);
      const updated = this.ledger.db.prepare(`
        UPDATE tasks SET spec_json = json_set(spec_json, '$.lane', ?), updated_at = ?
        WHERE id = ? AND json_type(spec_json) = 'object'
      `).run(lane, nowMs, taskId);
      if (!updated.changes) throw new RangeError('Express lane requires an object spec');
      this.appendTaskEvent({ ...task, updatedAt: nowMs }, 'task.lane_changed', { lane, ...(replacedBy ? { replacedBy } : {}) });
    });
  }

  /** Atomically updates priority / queue_order for queued, rework_queued, or paused tasks. */
  reprioritizeTask(
    taskId: string,
    input: { priority?: number; pinToTop?: boolean; nowMs?: number; signalId?: string },
  ): ReprioritizeResult {
    return writeTransaction(this.ledger.db, () => {
      const nowMs = timestamp(input.nowMs);
      const row = this.ledger.db.prepare(`SELECT id, project_id AS projectId, status, priority, queue_order AS queueOrder,
        fencing_token AS fencingToken FROM tasks WHERE id = ?`).get(taskId) as
        | { id: string; projectId: string; status: TaskStatus; priority: number; queueOrder: number; fencingToken: number }
        | undefined;
      if (!row) throw new TaskNotFoundError(taskId);
      if (row.status !== 'queued' && row.status !== 'rework_queued' && row.status !== 'paused') {
        throw new InvalidStateTransitionError(taskId, row.status, row.status);
      }

      const pinToTop = input.pinToTop === true;
      let nextPriority = input.priority ?? row.priority;
      let nextQueueOrder = row.queueOrder;
      if (pinToTop) {
        const pinned = this.computePinnedOrder(row.projectId, taskId, nextPriority, row.queueOrder);
        nextPriority = pinned.priority;
        nextQueueOrder = pinned.queueOrder;
      }

      this.ledger.db.prepare('UPDATE tasks SET priority = ?, queue_order = ?, updated_at = ? WHERE id = ?')
        .run(nextPriority, nextQueueOrder, nowMs, taskId);
      const position = this.queuePosition(row.projectId, taskId);

      const signalId = input.signalId ?? randomUUID();
      const payload = {
        projectId: row.projectId,
        previousPriority: row.priority,
        priority: nextPriority,
        previousQueueOrder: row.queueOrder,
        queueOrder: nextQueueOrder,
        pinToTop,
        position,
      };
      this.insertSignal(taskId, {
        id: signalId,
        kind: 'reprioritize',
        payload: {
          ...(input.priority === undefined ? {} : { priority: input.priority }),
          pinToTop,
        },
        status: 'applied',
        createdAt: nowMs,
        deliveredAt: nowMs,
        result: payload,
      });
      this.ledger.appendEvent({
        entityType: 'task',
        entityId: taskId,
        taskId,
        ts: nowMs,
        fencingToken: row.fencingToken,
        eventType: 'task.reprioritized',
        payload,
      });
      return {
        taskId,
        projectId: row.projectId,
        status: row.status,
        previousPriority: row.priority,
        priority: nextPriority,
        previousQueueOrder: row.queueOrder,
        queueOrder: nextQueueOrder,
        pinToTop,
        position,
        signalId,
      };
    });
  }

  private computePinnedOrder(projectId: string, taskId: string, basePriority: number, baseQueueOrder: number): { priority: number; queueOrder: number } {
    const siblings = this.ledger.db.prepare(`
      SELECT MAX(priority) AS maxPriority, MIN(queue_order) AS minQueueOrder, COUNT(*) AS siblingCount
      FROM tasks
      WHERE project_id = ? AND status IN ('queued', 'rework_queued', 'paused') AND id != ?
    `).get(projectId, taskId) as { maxPriority: number | null; minQueueOrder: number | null; siblingCount: number };
    if (!siblings.siblingCount || siblings.maxPriority === null || siblings.minQueueOrder === null) {
      return { priority: basePriority, queueOrder: baseQueueOrder };
    }
    return {
      priority: Math.max(basePriority, siblings.maxPriority + 1),
      queueOrder: Math.min(baseQueueOrder, siblings.minQueueOrder - 1),
    };
  }

  private queuePosition(projectId: string, taskId: string): number {
    const rows = this.ledger.db.prepare(`
      SELECT id FROM tasks
      WHERE project_id = ? AND status IN ('queued', 'rework_queued', 'paused')
      ORDER BY priority DESC, queue_order ASC, created_at ASC, id ASC
    `).all(projectId) as { id: string }[];
    const idx = rows.findIndex((item) => item.id === taskId);
    return idx === -1 ? 0 : idx + 1;
  }

  private parseSignalRow(row: Record<string, unknown>): TaskSignalRecord {
    return {
      id: String(row.id),
      taskId: String(row.taskId),
      kind: row.kind as SignalKind,
      payload: typeof row.payloadJson === 'string' ? JSON.parse(row.payloadJson) as JsonValue : null,
      status: row.status as SignalStatus,
      createdAt: Number(row.createdAt),
      deliveredAt: row.deliveredAt === null || row.deliveredAt === undefined ? null : Number(row.deliveredAt),
      result: typeof row.resultJson === 'string' ? JSON.parse(row.resultJson) as JsonValue : null,
    };
  }

  private insertSignal(
    taskId: string,
    input: {
      id: string;
      kind: SignalKind;
      payload: JsonValue;
      status: SignalStatus;
      createdAt: number;
      deliveredAt: number | null;
      result: JsonValue;
    },
  ): TaskSignalRecord {
    const row = this.ledger.db.prepare(`
      INSERT INTO signals (id, task_id, kind, payload_json, status, created_at, delivered_at, result_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING ${signalFields}
    `).get(
      input.id,
      taskId,
      input.kind,
      JSON.stringify(input.payload),
      input.status,
      input.createdAt,
      input.deliveredAt,
      input.result === null ? null : JSON.stringify(input.result),
    )!;
    return this.parseSignalRow(row);
  }

  /** Open worker questions belong to the attempt that is ending; nobody is left to receive their answers. */
  private supersedeWorkerQuestions(taskId: string, fencingToken: number, nowMs: number, reason: string): void {
    this.supersedeDecisions(taskId, fencingToken, nowMs, reason, true);
  }

  private supersedeDecisions(taskId: string, fencingToken: number, nowMs: number, reason: string, workerOnly = false): void {
    const cards = this.ledger.db.prepare(`UPDATE decision_cards SET status = 'superseded', answered_at = ?
      WHERE task_id = ? AND status = 'open' AND (? = 0 OR kind IN ('worker_question', 'worker_escalation')) RETURNING id`)
      .all(nowMs, taskId, Number(workerOnly)) as { id: string }[];
    for (const { id } of cards) {
      this.ledger.appendEvent({ entityType: 'decision', entityId: id, taskId, ts: nowMs, fencingToken,
        eventType: 'decision.superseded', payload: { reason } });
    }
  }

  private insertDecisionCard(taskId: string, card: DecisionCardInput, nowMs: number, fencingToken: number): void {
    const project = this.ledger.db.prepare('SELECT project_id AS projectId FROM tasks WHERE id = ?').get(taskId) as { projectId: string };
    this.ledger.db.prepare(`INSERT INTO decision_cards
      (id, project_id, task_id, kind, title, context_md, question, options_json, recommended_option, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(card.id, project.projectId, taskId, card.kind, card.title,
      card.contextMd, card.question, JSON.stringify(card.options), card.recommendedOption ?? null, nowMs);
    this.ledger.appendEvent({ entityType: 'decision', entityId: card.id, taskId, ts: nowMs, fencingToken,
      eventType: 'decision.opened', payload: { projectId: project.projectId, kind: card.kind, title: card.title,
        question: card.question, options: [...card.options], ...(card.details === undefined ? {} : { details: card.details }) } });
  }

  private setTaskState(taskId: string, status: TaskStatus, leaseOwner: string | null,
    leaseExpiresAt: number | null, advanceToken: boolean, nowMs: number): TaskLeaseState {
    const updated = this.ledger.db.prepare(`
      UPDATE tasks SET status = ?, lease_owner = ?, lease_expires_at = ?,
        fencing_token = fencing_token + ?, updated_at = ? WHERE id = ? RETURNING ${taskFields}
    `).get(status, leaseOwner, leaseExpiresAt, Number(advanceToken), nowMs, taskId);
    return { ...updated } as unknown as TaskLeaseState;
  }

  private appendTaskEvent(task: TaskLeaseState, eventType: string, payload: JsonValue) {
    return this.ledger.appendEvent({
      entityType: 'task', entityId: task.id, taskId: task.id, ts: task.updatedAt,
      fencingToken: task.fencingToken, eventType, payload,
    });
  }
}
