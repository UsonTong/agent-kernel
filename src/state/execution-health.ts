import type { Ledger } from '../ledger/ledger.js';
import { providerFault } from '../orca/observation.js';

type Execution = {
  executionId: string | null; dispatchId: string | null; fencingToken: number; current: number;
  startedAt: number | null; finishedAt: number | null; leaseExpiresAt: number | null;
  status: string; failureClass: string | null;
};

function messageFault(payload: Record<string, unknown>) {
  if (payload.type !== 'escalation' && !(payload.type === 'worker_done' && payload.outcome === 'failed')) return;
  for (const value of [payload.stopReason, payload.body, payload.subject]) {
    if (typeof value !== 'string') continue;
    const fault = providerFault(value);
    if (!fault) continue;
    // A warning quoted by a billing or example report is not a provider signal.
    if ('fault' in fault && [payload.subject, payload.body].some((field) => typeof field === 'string'
      && /\b(?:order|payment|checkout|invoice|example|quote|quoted)\b|订单|支付|引用|示例/i.test(field))) continue;
    return fault;
  }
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
  const seen = new Set<string>();
  let fault: ReturnType<typeof providerFault>;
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
      lastProgress = lastProgressAt = null;
      seen.clear();
      fault = undefined;
      waiting = false;
      continue;
    }
    if (payload.dispatchId !== dispatchId) continue;
    if (event.type === 'reconcile.execution_reconciled') {
      const state = (payload.evidence as { orcaState?: unknown } | null)?.orcaState;
      if (state === 'exited' || state === 'missing') exit = state;
    } else if (event.type === 'autopilot.message_received') {
      fault = messageFault(payload) ?? fault;
    } else if (event.type === 'execution.progress') {
      if (payload.fingerprint === null) waiting = true;
      if (typeof payload.fingerprint !== 'string' || !payload.fingerprint) continue;
      waiting = false;
      if (payload.fault === 'insufficient_balance') {
        fault = { fault: payload.fault };
        continue;
      }
      if (typeof payload.httpStatus === 'number' && [401, 429, 502].includes(payload.httpStatus)) {
        fault = { httpStatus: payload.httpStatus };
        continue;
      }
      // A legacy activity fingerprint cannot establish progress, even after a wait.
      if (typeof payload.contentHash !== 'string' || !/^[a-f0-9]{64}$/.test(payload.contentHash)
        || seen.has(payload.contentHash)) continue;
      seen.add(payload.contentHash);
      lastProgress = payload.fingerprint;
      lastProgressAt = ts;
      fault = undefined;
    }
  }

  const active = row.current && row.status === 'running' && row.finishedAt === null;
  const httpStatus = fault && 'httpStatus' in fault ? fault.httpStatus : null;
  const failureClass = fault && 'fault' in fault ? fault.fault : row.failureClass;
  const health = exit ?? (fault || ['auth_invalid', 'rate_limited', 'model_failure'].includes(row.failureClass ?? '')
    ? 'model_failure'
    : leaseExpiresAt !== null && leaseExpiresAt <= now ? 'heartbeat_expired'
    : !active || !dispatchId ? 'unknown'
    : waiting ? 'waiting'
    : now - (lastProgressAt ?? roundStart) >= reportTimeoutMs ? 'report_stale'
    : lastProgressAt === null ? 'unknown' : 'progressing');
  return { executionId, dispatchId, fencingToken, current: Boolean(row.current), health, httpStatus,
    failureClass, lastHeartbeatAt, leaseExpiresAt, lastProgress, lastProgressAt };
}
