import type { Ledger } from '../ledger/ledger.js';

type Execution = {
  executionId: string | null; dispatchId: string | null; fencingToken: number; current: number;
  startedAt: number | null; finishedAt: number | null; leaseExpiresAt: number | null;
  status: string; failureClass: string | null;
};

function providerStatus(payload: Record<string, unknown>): number | null {
  if (payload.type !== 'escalation' && !(payload.type === 'worker_done' && payload.outcome === 'failed')) return null;
  for (const value of [payload.stopReason, payload.body, payload.subject]) {
    if (typeof value !== 'string') continue;
    const tail = value.trim().split(/\r?\n/).at(-1) ?? '';
    const code = /^(?:Last error:\s*)?(?:API Error:\s*|HTTP(?:\/\d(?:\.\d)?)?\s+)(401|429|502)\b/i.exec(tail);
    if (code) return Number(code[1]);
  }
  return null;
}

/** Ledger projection only. Lease renewal says nothing about worker output.
 * Release increments the token, so a settled execution is historical even before redispatch. */
export function readExecutionHealth(ledger: Ledger, taskId: string, now = Date.now(), reportTimeoutMs = 20 * 60_000) {
  const row = ledger.db.prepare(`
    SELECT e.id AS executionId, e.dispatch_id AS dispatchId, t.lease_expires_at AS leaseExpiresAt,
      e.started_at AS startedAt, e.finished_at AS finishedAt, t.status, e.failure_class AS failureClass,
      COALESCE(e.fencing_token,t.fencing_token) AS fencingToken, t.lease_owner IS NOT NULL AS current
    FROM tasks t LEFT JOIN executions e ON e.task_id=t.id
      AND e.fencing_token=t.fencing_token - (t.lease_owner IS NULL)
    WHERE t.id=? ORDER BY e.started_at DESC, e.rowid DESC LIMIT 1
  `).get(taskId) as Execution | undefined;
  if (!row || (!row.current && !row.executionId)) return null;
  const { executionId, dispatchId, fencingToken, leaseExpiresAt } = row;
  let lastHeartbeatAt: number | null = null;
  let lastProgressAt: number | null = null;
  let lastProgress: string | null = null;
  let httpStatus: number | null = null;
  let exit: 'exited' | 'missing' | null = null;
  let waiting = false;
  let roundStart = row.startedAt ?? now;
  const events = ledger.db.prepare(`
    SELECT ts, event_type AS type, payload_json AS payload FROM events
    WHERE task_id=? AND fencing_token=? AND ts<=? AND (
      (entity_type='task' AND entity_id=task_id AND event_type IN ('lease.heartbeat','task.rework_requested'))
      OR (entity_type='execution' AND entity_id=? AND event_type IN
          ('execution.progress','execution.handed_on','reconcile.execution_reconciled'))
      OR (entity_type='orca_message' AND event_type='autopilot.message_received'))
    ORDER BY ts, seq
  `).iterate(taskId, fencingToken, now, executionId);
  for (const event of events) {
    const ts = Number(event.ts);
    const payload = JSON.parse(String(event.payload)) as Record<string, unknown> | null;
    if (!payload) continue;
    if (event.type === 'lease.heartbeat') {
      if (payload.expiresAt === leaseExpiresAt) lastHeartbeatAt = ts;
      continue;
    }
    if (!dispatchId || ts < roundStart || (row.finishedAt !== null && ts > row.finishedAt)) continue;
    if (event.type === 'task.rework_requested' || (event.type === 'execution.handed_on' && payload.to === dispatchId)) {
      roundStart = ts;
      lastProgress = lastProgressAt = httpStatus = null;
      waiting = false;
      continue;
    }
    if (payload.dispatchId !== dispatchId) continue;
    if (event.type === 'reconcile.execution_reconciled') {
      const state = (payload.evidence as { orcaState?: unknown } | null)?.orcaState;
      if (state === 'exited' || state === 'missing') exit = state;
    } else if (event.type === 'autopilot.message_received') {
      httpStatus = providerStatus(payload) ?? httpStatus;
    } else if (event.type === 'execution.progress') {
      if (payload.fingerprint === null) waiting = true;
      if (typeof payload.fingerprint !== 'string' || !payload.fingerprint) continue;
      lastProgress = payload.fingerprint;
      lastProgressAt = ts;
      waiting = false;
      httpStatus = null;
    }
  }

  const active = row.current && row.status === 'running' && row.finishedAt === null;
  const health = exit ?? (httpStatus !== null || ['auth_invalid', 'rate_limited', 'model_failure'].includes(row.failureClass ?? '')
    ? 'model_failure'
    : leaseExpiresAt !== null && leaseExpiresAt <= now ? 'heartbeat_expired'
    : !active || !dispatchId ? 'unknown'
    : waiting ? 'waiting'
    : now - (lastProgressAt ?? roundStart) >= reportTimeoutMs ? 'report_stale'
    : lastProgressAt === null ? 'unknown' : 'progressing');
  return { executionId, dispatchId, fencingToken, current: Boolean(row.current), health, httpStatus,
    failureClass: row.failureClass, lastHeartbeatAt, leaseExpiresAt, lastProgress, lastProgressAt };
}
