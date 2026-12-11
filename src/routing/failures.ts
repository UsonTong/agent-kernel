import { parseResetTime, resetTimestamp, usageLimitKind } from './usage-limit.js';

const actions = {
  auth_invalid: 'trip_circuit', quota_exhausted: 'handoff_or_cooldown', rate_limited: 'retry_backoff',
  stalled: 'retry_backoff', model_failure: 'fail_or_rework', unknown: 'trip_circuit',
} as const;

export type FailureCategory = keyof typeof actions;
export type FailureClassification = {
  [Category in FailureCategory]: { category: Category; action: (typeof actions)[Category]; resetAt?: string };
}[FailureCategory];

export interface FailureSignal {
  provider: string;
  authMode?: 'api_key' | 'subscription';
  exitCode?: number | null;
  httpStatus?: number;
  message?: string;
  stdout?: string;
  stderr?: string;
  event?: Readonly<Record<string, unknown>>;
  watchdog?: 'no_output' | 'total_timeout' | 'stalled';
  nowMs?: number;
}

type Row = Readonly<Record<string, unknown>>;

function asRow(value: unknown): Row | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
}

function inspectOutput(output: string | undefined, records: Row[], text: string[]): void {
  if (!output) return;
  try {
    const root = asRow(JSON.parse(output));
    if (root) records.push(root);
    return;
  } catch {
    // Provider CLIs often emit one event per line or mix structured events with stderr.
  }
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const root = asRow(JSON.parse(line));
      if (root) records.push(root);
    } catch {
      text.push(line);
    }
  }
}

function eventRows(records: readonly Row[], depth = 0): Row[] {
  if (depth >= 3) return [...records];
  const children = records.flatMap((record) => ['error', 'data', 'payload', 'lastError', 'rate_limit_info', 'rateLimitInfo']
    .flatMap((key) => {
      const child = asRow(record[key]);
      return child ? [child] : [];
    }));
  return [...records, ...eventRows(children, depth + 1)];
}

const AUTH_RE = /authentication[_ -]failed|invalid API key|incorrect API key|not logged in|not signed in|\b401\s+unauthorized/i;
const STALL_RE = /(?:no[-_ ]output|total (?:runtime|duration)) (?:timeout|timed out)|watchdog|\b(?:stalled|timed out|timeout)\b|无输出超时|总时长超时|卡死/i;
const MODEL_RE = /(?:model|task|tool(?: call)?|execution) (?:failed|error)|tool_error|model_not_found|turn\.failed|item\.failed|任务执行失败|工具报错/i;
const usageCodes = new Set(['usagelimitexceeded', 'apikeyspendlimitexceeded', 'projectspendlimitexceeded', 'organizationspendlimitexceeded']);

export function classifyFailure(signal: FailureSignal): FailureClassification {
  const records: Row[] = signal.event ? [signal.event] : [];
  const text: string[] = signal.message ? [signal.message] : [];
  inspectOutput(signal.stdout, records, text);
  inspectOutput(signal.stderr, records, text);
  const rows = eventRows(records);
  const failed = rows.some((row) => row.is_error === true || row.status === 'ERROR'
    || ['error', 'turn.failed', 'item.failed', 'tool.error'].some((type) => row.type === type));

  for (const row of rows) {
    for (const key of ['message', 'error', 'code', 'api_error', 'codexErrorInfo', 'blockedReason', 'stopReason']) {
      if (typeof row[key] === 'string') text.push(row[key]);
    }
    if (row.is_error === true || row.status === 'ERROR') {
      if (typeof row.result === 'string') text.push(row.result);
      if (typeof row.response === 'string') text.push(row.response);
    }
  }
  const words = text.join('\n').replaceAll('\u2019', "'");
  const hasHttp = (status: number): boolean => signal.httpStatus === status
    || rows.some((row) => ['status', 'statusCode', 'status_code', 'httpStatus', 'api_error_status'].some((key) => Number(row[key]) === status))
    || new RegExp(`\\b(?:HTTP(?:/\\d(?:\\.\\d)?)?\\s+|status(?: code)?\\s*[:=]?\\s*)${status}\\b`, 'i').test(words);
  if (AUTH_RE.test(words) || hasHttp(401) || /\b(?:agent-interactive-prompt|start-blocked)\b/.test(words)) {
    return { category: 'auth_invalid', action: actions.auth_invalid };
  }

  const limited = hasHttp(429) || /\b429\s+too many requests\b|rate_limit_error|rateLimitExceeded/i.test(words);
  if (signal.provider === 'claude' && signal.authMode === 'api_key' && limited) {
    return { category: 'rate_limited', action: actions.rate_limited };
  }
  const kind = usageLimitKind(words);
  const agyExhausted = ['agy', 'antigravity'].includes(signal.provider) && signal.exitCode === 3
    && rows.some((row) => row.status === 'ERROR') && !limited;
  if (kind === 'usage' || agyExhausted || /usage_limit_reached/i.test(words)
    || rows.some((row) => [row.code, row.codexErrorInfo].some((code) => typeof code === 'string' && usageCodes.has(code.toLowerCase())))) {
    const resets = rows.filter((row) => row.status !== 'accepted' && row.status !== 'allowed')
      .flatMap((row) => ['resetAt', 'resetsAt', 'reset_at', 'resets_at', 'reset_time'].map((key) => resetTimestamp(row[key])));
    const resetAt = resets.find((time) => time !== undefined) ?? parseResetTime(words, signal.nowMs);
    return { category: 'quota_exhausted', action: actions.quota_exhausted, ...(resetAt ? { resetAt } : {}) };
  }
  if (limited || kind === 'rate') return { category: 'rate_limited', action: actions.rate_limited };
  if (signal.watchdog || STALL_RE.test(words)) return { category: 'stalled', action: actions.stalled };
  if (failed || MODEL_RE.test(words)) return { category: 'model_failure', action: actions.model_failure };
  return { category: 'unknown', action: actions.unknown };
}
