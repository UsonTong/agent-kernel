import type { DatabaseSync } from 'node:sqlite';
import { isNotificationTarget } from './send.js';
import { appendEvent, type EventInput, type LedgerEvent } from '../ledger/events.js';
import { afterCommit, writeTransaction } from '../ledger/transaction.js';

export const outboxStatuses = ['pending', 'sending', 'sent', 'superseded', 'dead'];
export type NotificationType = 'task.completed' | 'task.failed' | 'task.circuit_broken' | 'decision.opened'
  | 'request.failed' | 'request.answered' | 'autopilot.dispatch_blocked' | 'batch.settled' | 'dag.interrupted';
type Trigger = Exclude<NotificationType, 'batch.settled'> | 'task.cancelled';

// Only actionable dispatch failures warrant a notification. Scheduler waits remain in the event log.
export function dispatchBlockHint(reason: unknown): string | undefined {
  switch (reason) {
    case 'project_contract_missing': return '请补齐项目验收合约和命令';
    case 'model_settings_provider_unmapped': return '请检查模型配置中的提供方映射';
    case 'model_settings_unavailable': return '请检查模型配置文件是否可读且格式正确';
    case 'no_available_provider': return '请检查提供方路由、额度与冷却状态';
  }
}

export function notificationType(input: EventInput): Trigger | undefined {
  switch (input.eventType) {
    case 'circuit.tripped': return 'task.circuit_broken';
    case 'decision.unparsed': return 'decision.opened';
    case 'request.failed':
    case 'request.answered':
    case 'autopilot.dispatch_blocked':
    case 'dag.interrupted':
    case 'task.cancelled':
    case 'task.circuit_broken':
    case 'task.completed':
    case 'task.failed':
    case 'decision.opened': return input.eventType;
  }
}

const columns = `id, event_id AS eventId, entity_key AS entityKey, event_type AS eventType,
  target, channel, dedupe_key AS dedupeKey, status, attempts, max_attempts AS maxAttempts,
  next_attempt_at AS nextAttemptAt, claimed_at AS claimedAt, last_error AS lastError,
  last_error_code AS lastErrorCode, created_at AS createdAt, sent_at AS sentAt,
  task_id AS taskId, project_id AS projectId, decision_id AS decisionId, title, superseded_reason AS supersededReason`;

export interface Claim {
  id: number;
  eventId: string;
  eventType: NotificationType;
  target: string;
  taskId: string | null;
  projectId: string;
  decisionId: string | null;
  attempts: number;
  maxAttempts: number;
  claimedAt: string;
}

export const iso = (ms: number) => new Date(ms).toISOString();

export class OutboxStore {
  private readonly target: string;
  notify = () => {};

  constructor(readonly db: DatabaseSync, env: NodeJS.ProcessEnv) {
    this.target = env.KERNEL_OUTBOX_ENABLED === 'false' ? '' : env.KERNEL_NOTIFY_TARGET?.trim() ?? '';
  }

  get enabled(): boolean { return !!this.target; }

  enqueue(event: LedgerEvent, type: Trigger): void {
    if (!this.enabled) return;
    const { entityId: id, taskId } = event;
    const payload = event.payload as Record<string, unknown> | null;
    if (type === 'request.failed' || type === 'request.answered') {
      const request = this.db.prepare(`SELECT project_id, status, json_array_length(enqueued_task_ids_json) AS count
        FROM plan_requests WHERE id=?`).get(id);
      if (!request || request.status !== (type === 'request.failed' ? 'failed' : 'answered') || (type === 'request.answered' && request.count !== 0)) return;
      this.insert(event, type, 'request:' + id, id, String(request.project_id), type);
      return;
    }
    if (type === 'decision.opened') {
      const card = this.db.prepare(`SELECT project_id, title FROM decision_cards
        WHERE id=? AND task_id IS ? AND status='open'`).get(id, taskId);
      if (!card) return;
      let key = id;
      if (event.eventType === 'decision.unparsed') {
        const count = Number(this.db.prepare(`SELECT count(*) AS n FROM events WHERE entity_type='decision'
          AND entity_id=? AND event_type='decision.unparsed'`).get(id)!.n);
        if (count > 3) return;
        key += ':retry:' + count;
      }
      const entity = taskId ?? (payload?.volume ? 'system:disk:' + payload.volume : 'decision:' + id);
      this.insert(event, type, entity, key, String(card.project_id), String(card.title), id);
      return;
    }
    if (!taskId || (type === 'autopilot.dispatch_blocked' && !dispatchBlockHint(payload?.reason))) return;
    const task = this.db.prepare(`SELECT project_id, title, fencing_token, fanout_parent_id,
      json_extract(spec_json,'$.lane') AS lane, json_extract(spec_json,'$.waveRole') AS role
      FROM tasks WHERE id=?`).get(taskId);
    if (!task) return;
    const project = String(task.project_id);
    const grouped = task.fanout_parent_id !== null || task.role === 'intermediate'
      || (task.role === 'join' && type === 'task.cancelled');
    if (grouped && (type === 'task.completed' || type === 'task.failed' || type === 'task.cancelled')) {
      this.settleBatch(event, task.fanout_parent_id as string | null, project);
      if (type === 'task.completed' && task.role !== 'join' && task.lane !== 'express') return;
    }
    if (type === 'task.cancelled') return;
    let key = taskId;
    if (type === 'task.circuit_broken') {
      // Releasing a lease advances the fence. The escalation belongs to the attempt that just ended.
      const attempt = payload?.previousFencingToken ?? event.fencingToken ?? task.fencing_token;
      key += payload?.role === 'reviewer' ? ':review:' + event.eventId : ':attempt:' + attempt;
    }
    if (type === 'autopilot.dispatch_blocked') key = JSON.stringify([taskId, payload?.reason]);
    this.insert(event, type, taskId, key, project, String(task.title));
  }

  private insert(event: LedgerEvent, type: NotificationType, entity: string, key: string,
    project: string, title: string, decision: string | null = null) {
    const now = iso(event.ts);
    const result = this.db.prepare(`INSERT INTO notification_outbox
      (event_id, entity_key, event_type, target, dedupe_key, task_id, project_id, decision_id,
       title, payload_json, next_attempt_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,json_object('seq',?),?,?)
      ON CONFLICT(dedupe_key) DO NOTHING`)
      .run(event.eventId, entity, type, this.target, `${type}:${key}:home`, event.taskId, project, decision,
        title, event.seq, now, now);
    if (result.changes) afterCommit(this.db, this.notify);
  }

  private settleBatch(event: LedgerEvent, parent: string | null, project: string) {
    // A join may anchor a Planner batch. Follow hard edges in both directions for unanchored groups
    // so a cancelled join cannot turn its siblings into separate one-branch summaries.
    const members = this.db.prepare(`WITH RECURSIVE members(id) AS (
      SELECT id FROM tasks WHERE fanout_parent_id=?
      UNION SELECT ? WHERE ? IS NULL
      UNION SELECT t.id FROM members m JOIN task_edges e ON e.kind='depends_on'
        AND (e.from_task_id=m.id OR e.to_task_id=m.id)
        JOIN tasks t ON t.id=CASE WHEN e.from_task_id=m.id THEN e.to_task_id ELSE e.from_task_id END
        WHERE ? IS NULL AND json_extract(t.spec_json,'$.waveRole') IN ('intermediate','join')
    )
    SELECT id, title, status, fanout_parent_id AS parent, json_extract(spec_json,'$.waveRole') AS role
    FROM tasks WHERE id IN members
      OR id IN (SELECT t.id FROM task_edges e JOIN tasks t ON t.id=e.to_task_id
        WHERE e.kind='depends_on' AND e.from_task_id IN members AND json_extract(t.spec_json,'$.waveRole')='join')
    ORDER BY id`).all(parent, event.taskId, parent, parent) as { id: string; title: string; status: string; role: string | null; parent: string | null }[];
    if (members.some(m => m.role === 'join' ? m.status !== 'cancelled'
      : !['done', 'failed', 'cancelled'].includes(m.status))) return;
    const branches = members.filter(m => m.role !== 'join').map(({ id, title, status }) => ({ id, title, status }));
    if (!branches.length) return;
    const root = parent ?? members.find(m => m.parent)?.parent ?? branches[0]!.id;
    if (this.db.prepare('SELECT 1 FROM notification_outbox WHERE dedupe_key=?').get(`batch.settled:${root}:home`)) return;
    const summary = appendEvent(this.db, { entityType: 'workflow', entityId: root, ts: event.ts,
      eventType: 'batch.settled', payload: { branches } });
    this.insert(summary, 'batch.settled', 'batch:' + root, root, project, '批次收官');
  }

  summary(now = Date.now()) {
    const counts = this.db.prepare(`SELECT count(*) FILTER (WHERE status='pending') AS pendingCount,
      count(*) FILTER (WHERE status='sending') AS sendingCount,
      count(*) FILTER (WHERE status='dead') AS deadCount,
      min(created_at) FILTER (WHERE status IN ('pending','sending')) AS oldest,
      max(sent_at) FILTER (WHERE status='sent') AS lastSuccessAt FROM notification_outbox`).get()!;
    const error = this.db.prepare(`SELECT last_error, last_error_code FROM notification_outbox
      WHERE status IN ('pending','sending','dead') AND last_error IS NOT NULL
      ORDER BY json_extract(payload_json,'$.failedAt') DESC, id DESC LIMIT 1`).get();
    return {
      enabled: this.enabled, pendingCount: counts.pendingCount, sendingCount: counts.sendingCount, deadCount: counts.deadCount,
      oldestPendingAgeMs: counts.oldest ? Math.max(0, now - Date.parse(String(counts.oldest))) : 0,
      lastError: error?.last_error ?? null, lastErrorCode: error?.last_error_code ?? null, lastSuccessAt: counts.lastSuccessAt,
    };
  }

  list(statuses: string[], limit: number) {
    return this.db.prepare(`SELECT ${columns} FROM notification_outbox
      WHERE status IN (SELECT value FROM json_each(?)) ORDER BY id DESC LIMIT ?`).all(JSON.stringify(statuses), limit);
  }

  replay(ids?: number[], limit = -1, useCurrentTarget = this.enabled) {
    const target = useCurrentTarget ? this.target : null;
    if (target !== null && !isNotificationTarget(target)) {
      throw new RangeError('INVALID_TARGET 请检查当前 KERNEL_NOTIFY_TARGET 配置');
    }
    return writeTransaction(this.db, () => {
      const filter = ids ? JSON.stringify(ids) : null;
      const rows = this.db.prepare(`UPDATE notification_outbox SET status='pending', attempts=0, claimed_at=NULL,
        target=coalesce(?,target), next_attempt_at=?, last_error=NULL, last_error_code=NULL, payload_json=json_remove(payload_json,'$.failedAt')
        WHERE id IN (SELECT id FROM notification_outbox WHERE status='dead'
          AND (? IS NULL OR id IN (SELECT value FROM json_each(?))) ORDER BY id LIMIT ?) RETURNING id`)
        .all(target, iso(Date.now()), filter, filter, limit);
      if (rows.length) afterCommit(this.db, this.notify);
      return { ok: true, replayed: rows.length, ids: rows.map(row => Number(row.id)).sort((a, b) => a - b) };
    });
  }

  sweep(now: number, leaseMs: number) {
    const time = iso(now);
    return this.db.prepare(`UPDATE notification_outbox SET
      status=CASE WHEN attempts>=max_attempts THEN 'dead' ELSE 'pending' END, claimed_at=NULL,
      next_attempt_at=?, last_error='投递租约超时', last_error_code='LEASE_TIMEOUT',
      payload_json=json_set(payload_json,'$.failedAt',?)
      WHERE status='sending' AND claimed_at<? RETURNING id, attempts, status`).all(time, time, iso(now - leaseMs));
  }

  claim(now: number, limit: number): Claim[] {
    const time = iso(now);
    // A replay can restore an earlier ID while a later notification is already in flight.
    return this.db.prepare(`UPDATE notification_outbox SET status='sending', claimed_at=?, attempts=attempts+1
      WHERE id IN (SELECT n.id FROM notification_outbox n WHERE n.status='pending' AND n.next_attempt_at<=?
        AND NOT EXISTS (SELECT 1 FROM notification_outbox other WHERE other.entity_key=n.entity_key
          AND (other.status='sending' OR (other.status='pending' AND other.id<n.id)))
        ORDER BY n.id LIMIT ?) RETURNING ${columns}`).all(time, time, limit) as unknown as Claim[];
  }

  finish(row: Claim, status: 'sent' | 'superseded', now: number, reason: string | null = null) {
    return this.db.prepare(`UPDATE notification_outbox SET status=?, sent_at=?, claimed_at=NULL,
      last_error=NULL, last_error_code=NULL, superseded_reason=? WHERE id=? AND status='sending' AND claimed_at=? AND attempts=?`)
      .run(status, iso(now), reason, row.id, row.claimedAt, row.attempts);
  }

  fail(row: Claim, code: string, message: string, now: number, retryAt: number | null) {
    const status = retryAt === null ? 'dead' : 'pending';
    return this.db.prepare(`UPDATE notification_outbox SET status=?, claimed_at=NULL, next_attempt_at=?,
      last_error=?, last_error_code=?, payload_json=json_set(payload_json,'$.failedAt',?)
      WHERE id=? AND status='sending' AND claimed_at=? AND attempts=? RETURNING id, attempts, status`)
      .get(status, iso(retryAt ?? now), message, code, iso(now), row.id, row.claimedAt, row.attempts);
  }
}
