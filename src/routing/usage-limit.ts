// Adapted from Enderfga/claw-orchestrator src/usage-limit.ts, bf42e42981f18c09654501d4f20d7adbcac05aac (MIT).
// Copyright (c) 2026 enderfga. See THIRD_PARTY_NOTICES.md.

const RATE_RE = /rate[ _-]?limit|too many requests|\b429\b|resource[ _-]?exhausted|ratelimited/i;
const USAGE_RE = new RegExp([
  'usage[ _-]?limit',
  'hit your (?:\\w+ )?limit',
  '\\b(?:weekly|daily|monthly|session|hourly|5-hour|opus|sonnet) limit\\b',
  'free[ _-]?usage[ _-]?exhausted',
  'exhausted your (?:quota|capacity)',
  '(?<!dis[ck] )quota (?:exceeded|exhausted|reached)',
  'insufficient_quota|exceeded your current quota',
  'out of credits|insufficient credits|credit balance is too low|prepaid balance is insufficient',
  'spend (?:cap|limit)|\\b(?:plan|credits?|spend(?:ing)?|quota) limit reached',
].join('|'), 'i');
const NOT_ACCOUNT_RE = /context (?:window|length|limit)|prompt is too long|max(?:imum)?[-_ ](?:number of )?turns|step limit|file (?:size )?limit/i;

export function usageLimitKind(text: string): 'usage' | 'rate' | undefined {
  if (USAGE_RE.test(text)) return 'usage';
  if (RATE_RE.test(text) && !NOT_ACCOUNT_RE.test(text)) return 'rate';
  return undefined;
}

const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const durationUnits: readonly [RegExp, number][] = [
  [/^(?:d|days?)$/i, 86_400_000], [/^(?:h|hrs?|hours?)$/i, 3_600_000],
  [/^(?:m|mins?|minutes?)$/i, 60_000], [/^(?:s|secs?|seconds?)$/i, 1_000], [/^ms$/i, 1],
];

export function resetTimestamp(value: unknown): string | undefined {
  const secondsOrMs = typeof value === 'number' || (typeof value === 'string' && /^\d{10,13}$/.test(value));
  const milliseconds = secondsOrMs ? Number(value) : typeof value === 'string' ? Date.parse(value) : NaN;
  const date = new Date(secondsOrMs && milliseconds < 1e12 ? milliseconds * 1000 : milliseconds);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function clockHours(hours: string, amPm: string): number {
  return Number(hours) % 12 + (/pm/i.test(amPm) ? 12 : 0);
}

export function parseResetTime(text: string, nowMs = Date.now()): string | undefined {
  const epoch = /limit reached\|(\d{10,13})\b/i.exec(text);
  if (epoch) return resetTimestamp(epoch[1]);
  const iso = /\b(?:resets?|reset_at|resets_at|until|again at)\b[^0-9]{0,8}(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)/i.exec(text);
  if (iso) return resetTimestamp(iso[1]);
  const dated = /(?:try again|resets?) at ([a-z]{3})[a-z]* (\d{1,2})(?:st|nd|rd|th)?(?:,? (\d{4}))?,? (\d{1,2}):(\d{2})\s*([ap]m)/i.exec(text);
  if (dated) {
    const [, month = '', day, year, hours = '', minutes, amPm = ''] = dated;
    const index = months.indexOf(month.toLowerCase());
    const baseYear = year ? Number(year) : new Date(nowMs).getFullYear();
    const at = new Date(baseYear, index, Number(day), clockHours(hours, amPm), Number(minutes));
    if (!year && at.getTime() <= nowMs) at.setFullYear(baseYear + 1);
    if (index >= 0 && Number.isFinite(at.getTime())) return at.toISOString();
  }
  const timed = /(?:try again|resets?) at (\d{1,2}):(\d{2})\s*([ap]m)/i.exec(text);
  if (timed) {
    const [, hours = '', minutes, amPm = ''] = timed;
    const at = new Date(nowMs);
    at.setHours(clockHours(hours, amPm), Number(minutes), 0, 0);
    if (at.getTime() <= nowMs) at.setDate(at.getDate() + 1);
    if (Number.isFinite(at.getTime())) return at.toISOString();
  }
  const span = /\b(?:try again|retry|resets?|available again)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*[a-z]+(?:,?\s+(?:and\s+)?|\b|(?=\d)))+)/i.exec(text);
  if (span?.[1]) {
    let delayMs = 0;
    for (const [, amount, suffix = ''] of span[1].matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
      const unit = durationUnits.find(([format]) => format.test(suffix));
      if (!unit) break;
      delayMs += Number(amount) * unit[1];
    }
    const at = new Date(nowMs + delayMs);
    if (delayMs > 0 && Number.isFinite(at.getTime())) return at.toISOString();
  }
  return undefined;
}
