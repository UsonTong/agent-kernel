import type { Ledger } from '../ledger/ledger.js';
import type { OrcaWorkerEvent } from '../orca/adapter.js';

export const defaultNetworkRetryDelays = [120_000, 300_000, 900_000] as const;

export function networkRetryDelays(raw: string | undefined): readonly number[] {
  if (!raw?.trim()) return defaultNetworkRetryDelays;
  const parts = raw.split(',').map(value => value.trim());
  if (parts.length > 3 || parts.some(value => !/^\d+$/.test(value) || +value < 1 || +value > 86_400_000)) {
    throw new Error('Invalid KERNEL_NETWORK_RETRY_DELAYS_MS');
  }
  return parts.map(Number);
}

const transient = /\b(?:network issue connecting to the server|fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|EAI_AGAIN|network error|service temporarily unavailable)\b/i;
const upstream = /\b(?:HTTP(?:\/[\d.]+)?|status(?: code)?|API error|upstream|gateway)\s*[:=]?\s*50[234]\b|\b50[234]\s+(?:bad gateway|service (?:temporarily )?unavailable|gateway (?:time[- ]?out|error)|upstream)\b/i;
const rejected = /\b(?:401|403|429|unauthorized|forbidden|authentication|authorization|permission|policy|approval|approve|denied|question|decision|confirm|clarify|blocked|protected|tests?|testing|build|compil\w*|tsc|assertion|lint)\b|invalid[_ -]?api[_ -]?key|user location is not supported|unsupported (?:country|region)|quota|billing|usage limit|rate limit|insufficient (?:balance|credits)|[?？]|审批|批准|授权|权限|红线|拦截|确认|提问|编译|构建|测试|断言|余额|配额/i;

export function isTransientNetworkEscalation(event: OrcaWorkerEvent): boolean {
  if (event.type !== 'escalation' || event.payload.options || event.payload.question
    || (event.stopReason && !/^(?:error|agent-error|turn-error|provider-error)$/i.test(event.stopReason))) return false;
  const text = [event.subject, event.body].join('\n');
  const { status, statusCode, httpStatus, code, error, blockedReason, dispatchState, outcome } = event.payload;
  const diagnostic = [text, status, statusCode, httpStatus, code, JSON.stringify(error), blockedReason, dispatchState, outcome].join('\n');
  return /\bdispatch (?:is |remains )(?:still )?open\b/i.test(text)
    && !/\b(?:closed|settled|cancelled|stop_unknown)\b/i.test(diagnostic)
    && outcome !== 'failed' && dispatchState !== 'failed' && !blockedReason && !rejected.test(diagnostic)
    && (transient.test(text) || upstream.test(text));
}

type Retry = { attempt: number; nextRetryAt: number | null; messageId: string };

/** A changed fingerprint, handoff or human intervention invalidates earlier retry mail, including after restart. */
export function networkRetry(ledger: Ledger, execution: {
  taskId: string; executionId: string; executionToken: number; dispatchId: string | null;
}): Retry | undefined {
  const row = ledger.db.prepare(`SELECT event_type AS type, payload_json AS payload FROM events
    WHERE task_id=? AND fencing_token=? AND (event_type IN ('decision.opened','task.rework_requested') OR
      (entity_type='execution' AND entity_id=? AND json_extract(payload_json,'$.dispatchId')=? AND
        (event_type IN ('execution.network_retry_scheduled','execution.network_retry_sent')
          OR (event_type='execution.progress' AND length(trim(json_extract(payload_json,'$.fingerprint')))>0))))
    ORDER BY seq DESC LIMIT 1`).get(execution.taskId, execution.executionToken, execution.executionId, execution.dispatchId);
  if (row?.type !== 'execution.network_retry_scheduled' && row?.type !== 'execution.network_retry_sent') return undefined;
  return JSON.parse(String(row.payload)) as Retry;
}
