import type { DatabaseSync } from 'node:sqlite';
import type { EventInput, LedgerEvent } from '../ledger/events.js';
import { afterCommit, writeTransaction } from '../ledger/transaction.js';

export const outboxStatuses = ['pending', 'sending', 'sent', 'superseded', 'dead'];
export type NotificationType = 'task.completed' | 'task.failed' | 'task.circuit_broken' | 'decision.opened';

export function notificationType(input: EventInput): NotificationType | undefined {
  switch (input.eventType) {
    case 'circuit.tripped': return 'task.circuit_broken';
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
  task_id AS taskId, project_id AS projectId, decision_id AS decisionId, title`;

export interface Claim {
  id: number;
  eventId: string;
  eventType: NotificationType;
  target: string;
  taskId: string;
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

  enqueue(event: LedgerEvent, type: NotificationType): void {
    if (!this.enabled || !event.taskId) return;
    const decision = type === 'decision.opened' ? event.entityId : null;
    const now = iso(event.ts);
    const result = this.db.prepare(`INSERT OR IGNORE INTO notification_outbox
        (event_id, entity_key, event_type, target, dedupe_key, task_id, project_id, decision_id,
         title, payload_json, next_attempt_at, created_at)
      SELECT ?, id, ?, ?, ?, id, project_id, ?, title, json_object('seq', ?), ?, ?
      FROM tasks WHERE id=? AND (? != 'task.completed' OR
        json_extract(spec_json,'$.lane')='express' OR json_extract(spec_json,'$.waveRole')='join'
        OR (fanout_parent_id IS NULL AND coalesce(json_extract(spec_json,'$.waveRole'),'')!='intermediate'))
        AND (? IS NULL OR EXISTS (SELECT 1 FROM decision_cards WHERE id=? AND task_id=tasks.id AND status='open'))`)
      .run(event.eventId, type, this.target, `${type}:${decision ?? event.taskId}:home`, decision,
        event.seq, now, now, event.taskId, type, decision, decision);
    if (result.changes) afterCommit(this.db, this.notify);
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

  replay(ids?: number[], limit = -1) {
    return writeTransaction(this.db, () => {
      const filter = ids ? JSON.stringify(ids) : null;
      const rows = this.db.prepare(`UPDATE notification_outbox SET status='pending', attempts=0, claimed_at=NULL,
        next_attempt_at=?, last_error=NULL, last_error_code=NULL, payload_json=json_remove(payload_json,'$.failedAt')
        WHERE id IN (SELECT id FROM notification_outbox WHERE status='dead'
          AND (? IS NULL OR id IN (SELECT value FROM json_each(?))) ORDER BY id LIMIT ?) RETURNING id`)
        .all(iso(Date.now()), filter, filter, limit);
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

  finish(row: Claim, status: 'sent' | 'superseded', now: number) {
    return this.db.prepare(`UPDATE notification_outbox SET status=?, sent_at=?, claimed_at=NULL,
      last_error=NULL, last_error_code=NULL WHERE id=? AND status='sending' AND claimed_at=? AND attempts=?`)
      .run(status, iso(now), row.id, row.claimedAt, row.attempts);
  }

  fail(row: Claim, code: string, message: string, now: number, retryAt: number | null) {
    const status = retryAt === null ? 'dead' : 'pending';
    return this.db.prepare(`UPDATE notification_outbox SET status=?, claimed_at=NULL, next_attempt_at=?,
      last_error=?, last_error_code=?, payload_json=json_set(payload_json,'$.failedAt',?)
      WHERE id=? AND status='sending' AND claimed_at=? AND attempts=? RETURNING id, attempts, status`)
      .get(status, iso(retryAt ?? now), message, code, iso(now), row.id, row.claimedAt, row.attempts);
  }
}
