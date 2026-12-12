import type { Ledger } from '../ledger/ledger.js';
import { writeTransaction } from '../ledger/transaction.js';
import type { ProviderQuota } from './quota.js';

export interface ProviderBudgetLimit {
  dailyLimit: number;
  weeklyLimit: number;
  reserveRatio?: number;
}

export interface BudgetOptions {
  providers: Readonly<Record<string, ProviderBudgetLimit>>;
  maxGlobalHandoffs: number;
  maxTaskHandoffs: number;
}

export interface DispatchBudgetOptions {
  nowMs?: number;
  liveQuota?: ProviderQuota;
  quotaGroup?: string;
  estimatedCost?: number;
}

export type DispatchBudgetBlock = 'provider_budget_missing' | 'provider_cooldown' | 'daily_budget_reserved'
  | 'weekly_budget_reserved' | 'live_quota_unavailable' | 'live_quota_reserved';

export type HandoffBlock = 'global_handoff_limit' | 'task_handoff_limit' | 'same_provider';

type GateDecision<Reason extends string> = { allowed: true; reason: null } | { allowed: false; reason: Reason };

const dayMs = 86_400_000;
const usageEvent = 'routing.usage_recorded';
const cooldownEvent = 'routing.cooldown_set';
const cooldownClearedEvent = 'routing.cooldown_cleared';
const handoffEvent = 'routing.provider_handoff';

function providerName(provider: string): string {
  const name = provider.trim().toLowerCase();
  return name === 'agy' ? 'antigravity' : name;
}

function amount(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${label} must be finite and non-negative`);
  return value;
}

function time(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 8.64e15) throw new RangeError(`${label} must be an epoch timestamp in milliseconds`);
  return value;
}

function countLimit(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${label} must be a non-negative safe integer`);
  return value;
}

/** Records a provider cooldown. Dispatch gates refuse the provider until the time passes. */
export function recordProviderCooldown(ledger: Ledger, provider: string, cooldownUntil: number, nowMs = Date.now(),
  details: Record<string, string | number | null> = {}): void {
  const id = providerName(provider);
  if (!id) throw new TypeError('provider must be non-empty');
  ledger.appendEvent({ ts: time(nowMs, 'nowMs'), entityType: 'provider', entityId: id, eventType: cooldownEvent,
    payload: { ...details, cooldownUntil: time(cooldownUntil, 'cooldownUntil') } });
}

/** Cooldowns recorded before the provider's latest manual clear no longer apply. */
const afterLastClear = `seq > COALESCE((SELECT MAX(c.seq) FROM events c WHERE c.entity_type = 'provider'
  AND c.entity_id = events.entity_id AND c.event_type = '${cooldownClearedEvent}' AND c.ts <= :now), 0)`;

/** Returns the end of the active cooldown for a provider, or null when it may be dispatched. */
export function providerCooldownUntil(ledger: Ledger, provider: string, nowMs = Date.now()): number | null {
  const row = ledger.db.prepare(`SELECT MAX(json_extract(payload_json, '$.cooldownUntil')) AS until FROM events
    WHERE entity_type = 'provider' AND entity_id = :provider AND event_type = :cooldown AND ts <= :now AND ${afterLastClear}`)
    .get({ provider: providerName(provider), cooldown: cooldownEvent, now: time(nowMs, 'nowMs') }) as { until: number | null };
  return row.until !== null && row.until > nowMs ? row.until : null;
}

/**
 * Operator-only: ends a provider's active cooldowns after the operator confirmed the provider works again.
 * It is not exposed through the HTTP or MCP API. Later cooldowns apply as usual.
 */
export function clearProviderCooldown(ledger: Ledger, provider: string, audit: { reason: string; evidence: string; operator: string },
  nowMs = Date.now()) {
  const id = providerName(provider);
  const reason = audit.reason.trim();
  const evidence = audit.evidence.trim();
  const operator = audit.operator.trim();
  if (!id || !reason || !evidence || !operator || reason.length > 1000 || evidence.length > 4000 || operator.length > 200) {
    throw new RangeError('Clearing a cooldown requires a provider, a reason, evidence and an operator');
  }
  return writeTransaction(ledger.db, () => {
    const previous = providerCooldownUntil(ledger, id, nowMs);
    if (previous === null) throw new Error(`Provider ${id} has no active cooldown`);
    return ledger.appendEvent({ ts: time(nowMs, 'nowMs'), entityType: 'provider', entityId: id, eventType: cooldownClearedEvent,
      payload: { clearedCooldownUntil: previous, reason, evidence, operator } });
  });
}

export class ProviderBudget {
  private readonly providers: ReadonlyMap<string, Required<ProviderBudgetLimit>>;
  private readonly maxGlobalHandoffs: number;
  private readonly maxTaskHandoffs: number;

  constructor(private readonly ledger: Ledger, options: BudgetOptions) {
    this.maxGlobalHandoffs = countLimit(options.maxGlobalHandoffs, 'maxGlobalHandoffs');
    this.maxTaskHandoffs = countLimit(options.maxTaskHandoffs, 'maxTaskHandoffs');
    this.providers = new Map(Object.entries(options.providers).map(([provider, limit]) => {
      const reserveRatio = limit.reserveRatio ?? 0.2;
      if (!Number.isFinite(reserveRatio) || reserveRatio < 0 || reserveRatio > 1) throw new RangeError('reserveRatio must be between 0 and 1');
      return [providerName(provider), {
        dailyLimit: amount(limit.dailyLimit, 'dailyLimit'), weeklyLimit: amount(limit.weeklyLimit, 'weeklyLimit'), reserveRatio,
      }];
    }));
  }

  recordUsage(provider: string, units: number, nowMs = Date.now()): void {
    const id = providerName(provider);
    if (!id) throw new TypeError('provider must be non-empty');
    this.ledger.appendEvent({
      ts: time(nowMs, 'nowMs'), entityType: 'provider', entityId: id, eventType: usageEvent,
      payload: { units: amount(units, 'usage units') },
    });
  }

  recordCooldown(provider: string, cooldownUntil: string | number, nowMs = Date.now()): void {
    recordProviderCooldown(this.ledger, provider, typeof cooldownUntil === 'string' ? Date.parse(cooldownUntil) : cooldownUntil, nowMs);
  }

  canDispatchProvider(provider: string, options: DispatchBudgetOptions = {}): GateDecision<DispatchBudgetBlock> {
    const id = providerName(provider);
    const limit = this.providers.get(id);
    if (!limit) return { allowed: false, reason: 'provider_budget_missing' };
    const nowMs = time(options.nowMs ?? Date.now(), 'nowMs');
    const expected = amount(options.estimatedCost ?? 0, 'estimatedCost');
    const day = Math.floor(nowMs / dayMs) * dayMs;
    const week = day - (new Date(day).getUTCDay() + 6) % 7 * dayMs;
    const usage = this.ledger.db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN event_type = :usage AND ts >= :day THEN json_extract(payload_json, '$.units') END), 0) AS daily,
        COALESCE(SUM(CASE WHEN event_type = :usage AND ts >= :week THEN json_extract(payload_json, '$.units') END), 0) AS weekly,
        COALESCE(MAX(CASE WHEN event_type = :cooldown AND ${afterLastClear} THEN json_extract(payload_json, '$.cooldownUntil') END), 0) AS cooldownUntil
      FROM events WHERE entity_type = 'provider' AND entity_id = :provider AND ts <= :now
        AND ((event_type = :usage AND ts >= :week) OR event_type = :cooldown)
    `).get({ usage: usageEvent, cooldown: cooldownEvent, provider: id, day, week, now: nowMs }) as {
      daily: number; weekly: number; cooldownUntil: number;
    };
    if (usage.cooldownUntil > nowMs) return { allowed: false, reason: 'provider_cooldown' };
    const dailyCap = limit.dailyLimit * (1 - limit.reserveRatio);
    const weeklyCap = limit.weeklyLimit * (1 - limit.reserveRatio);
    if (usage.daily >= dailyCap || usage.daily + expected > dailyCap) return { allowed: false, reason: 'daily_budget_reserved' };
    if (usage.weekly >= weeklyCap || usage.weekly + expected > weeklyCap) return { allowed: false, reason: 'weekly_budget_reserved' };

    if (id === 'antigravity' || id === 'codex') {
      const quota = options.liveQuota;
      const windows = quota?.provider === id && quota.liveProbeSupported ? quota.windows.filter((window) =>
        options.quotaGroup === undefined || window.group === options.quotaGroup) : [];
      if (!windows.length || windows.some(({ remainingPercent }) => !Number.isFinite(remainingPercent)
        || remainingPercent < 0 || remainingPercent > 100)) return { allowed: false, reason: 'live_quota_unavailable' };
      if (windows.some(({ remainingPercent }) => remainingPercent / 100 <= limit.reserveRatio)) {
        return { allowed: false, reason: 'live_quota_reserved' };
      }
    }
    return { allowed: true, reason: null };
  }

  canHandoff(taskId: string): GateDecision<HandoffBlock> {
    const { total, taskTotal } = this.ledger.db.prepare(`
      SELECT COUNT(*) AS total, COUNT(CASE WHEN task_id = ? THEN 1 END) AS taskTotal
      FROM events WHERE event_type = ?
    `).get(taskId, handoffEvent) as { total: number; taskTotal: number };
    if (total >= this.maxGlobalHandoffs) return { allowed: false, reason: 'global_handoff_limit' };
    if (taskTotal >= this.maxTaskHandoffs) return { allowed: false, reason: 'task_handoff_limit' };
    return { allowed: true, reason: null };
  }

  recordHandoff(taskId: string, from: string, to: string, nowMs = Date.now()): GateDecision<HandoffBlock> {
    time(nowMs, 'nowMs');
    const fromProvider = providerName(from);
    const toProvider = providerName(to);
    if (!fromProvider || !toProvider) throw new TypeError('Handoff providers must be non-empty');
    if (fromProvider === toProvider) return { allowed: false, reason: 'same_provider' };
    return writeTransaction(this.ledger.db, () => {
      const decision = this.canHandoff(taskId);
      if (decision.allowed) {
        this.ledger.appendEvent({ ts: nowMs, entityType: 'task', entityId: taskId, taskId, eventType: handoffEvent,
          payload: { fromProvider, toProvider } });
      }
      return decision;
    });
  }
}
