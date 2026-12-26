import type { TaskKind } from './spec.js';
import { TASK_KINDS } from './spec.js';
import type { Route } from '../routing/router.js';
import { networkRetryDelays } from './network-retry.js';

export const DEFAULT_AUTOPILOT_PROJECTS = ['proj-e2e-sandbox', 'adhoc'] as const;
/** Default reviewer exclusions. The live reviewer chain also enforces the Grok exclusion. */
export const DEFAULT_REVIEWER_EXCLUDE = ['grok'] as const;
export const DEFAULT_WORKER_START_TIMEOUT_MS = 90_000;

export interface AutopilotConfig {
  projectIds: string[];
  intervalMs: number;
  leaseDurationMs: number;
  workerStartTimeoutMs: number;
  reviewTimeoutMs: number;
  workerStallMs: number;
  networkRetryDelaysMs: readonly number[];
  maxConsecutiveReconcileLost: number;
  plannerMaxStallRetries: number;
  reviewerProviders: string[];
  reviewerExclude: string[];
  allowSameProviderReviewFallback: boolean;
  fallbackProviders: string[];
  defaultRoutes: Partial<Record<TaskKind, Route>>;
  maxPerProvider: number;
  maxGlobalCoding: number;
  maxPendingReview: number;
  mailboxWorktree: string | undefined;
}

export const DEFAULT_ROUTES: Readonly<Record<TaskKind, Route>> = {
  backend: { provider: 'codex' }, test: { provider: 'codex' }, frontend: { provider: 'claude' }, research: { provider: 'claude' },
};

function csv(value: string): string[] {
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

function milliseconds(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new Error(`Invalid ${key}`);
  return Number(raw);
}

function booleanFlag(env: NodeJS.ProcessEnv, key: string): boolean {
  const raw = env[key]?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/**
 * KERNEL_AUTOPILOT_PROJECTS lists the projects the kernel dispatches by itself. Unset enables proj-e2e-sandbox and adhoc;
 * "off", "none" or an empty value disables the autopilot.
 */
export function readAutopilotConfig(env: NodeJS.ProcessEnv): AutopilotConfig {
  const raw = env.KERNEL_AUTOPILOT_PROJECTS;
  const projectIds = raw === undefined ? [...DEFAULT_AUTOPILOT_PROJECTS]
    : /^\s*(?:off|none|false|0)?\s*$/i.test(raw) ? [] : csv(raw);
  if (projectIds.some((id) => id.length > 200 || /\s/.test(id))) throw new Error('Invalid KERNEL_AUTOPILOT_PROJECTS');
  let defaultRoutes: Partial<Record<TaskKind, Route>> = { ...DEFAULT_ROUTES };
  if (env.KERNEL_AUTOPILOT_DEFAULT_ROUTES) {
    const parsed = JSON.parse(env.KERNEL_AUTOPILOT_DEFAULT_ROUTES) as Record<string, unknown>;
    for (const [kind, value] of Object.entries(parsed)) {
      const route = value as Partial<Route> | null;
      if (!TASK_KINDS.some((item) => item === kind) || typeof route?.provider !== 'string' || !route.provider.trim()) {
        throw new Error('Invalid KERNEL_AUTOPILOT_DEFAULT_ROUTES');
      }
      defaultRoutes = { ...defaultRoutes, [kind]: { provider: route.provider,
        ...(typeof route.model === 'string' ? { model: route.model } : {}), ...(typeof route.effort === 'string' ? { effort: route.effort } : {}) } };
    }
  }
  const maxPerProvider = milliseconds(env, 'KERNEL_AUTOPILOT_MAX_PER_PROVIDER', 24, 1, 64);
  return {
    projectIds,
    intervalMs: milliseconds(env, 'KERNEL_AUTOPILOT_INTERVAL_MS', 20_000, 1000, 3_600_000),
    leaseDurationMs: milliseconds(env, 'KERNEL_AUTOPILOT_LEASE_MS', 15 * 60_000, 60_000, 24 * 3_600_000),
    workerStartTimeoutMs: milliseconds(env, 'KERNEL_WORKER_START_TIMEOUT_MS', DEFAULT_WORKER_START_TIMEOUT_MS, 1000, 600_000),
    workerStallMs: milliseconds(env, 'KERNEL_AUTOPILOT_WORKER_STALL_MS', 20 * 60_000, 1000, 24 * 3_600_000),
    networkRetryDelaysMs: networkRetryDelays(env.KERNEL_NETWORK_RETRY_DELAYS_MS),
    maxConsecutiveReconcileLost: milliseconds(env, 'KERNEL_MAX_CONSECUTIVE_RECONCILE_LOST', 3, 1, Number.MAX_SAFE_INTEGER),
    plannerMaxStallRetries: milliseconds(env, 'KERNEL_PLANNER_MAX_STALL_RETRIES', 3, 1, Number.MAX_SAFE_INTEGER),
    reviewTimeoutMs: milliseconds(env, 'KERNEL_AUTOPILOT_REVIEW_TIMEOUT_MS', 20 * 60_000, 60_000, 3 * 3_600_000),
    reviewerProviders: csv(env.KERNEL_AUTOPILOT_REVIEWERS ?? 'claude,antigravity,codex'),
    reviewerExclude: csv(env.KERNEL_AUTOPILOT_REVIEWER_EXCLUDE ?? DEFAULT_REVIEWER_EXCLUDE.join(',')),
    allowSameProviderReviewFallback: booleanFlag(env, 'KERNEL_AUTOPILOT_ALLOW_SAME_PROVIDER_REVIEW_FALLBACK'),
    fallbackProviders: csv(env.KERNEL_AUTOPILOT_FALLBACK_PROVIDERS ?? 'codex,claude,antigravity'),
    defaultRoutes, maxPerProvider,
    maxGlobalCoding: milliseconds(env, 'KERNEL_AUTOPILOT_MAX_GLOBAL_CODING', 48, 1, 128),
    maxPendingReview: milliseconds(env, 'KERNEL_AUTOPILOT_MAX_PENDING_REVIEW', 48, 1, 128),
    mailboxWorktree: env.KERNEL_ORCA_MAILBOX_WORKTREE?.trim() || undefined,
  };
}
