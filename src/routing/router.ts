import type { TaskKind, TaskSpec } from '../autopilot/spec.js';
import type { JsonValue } from '../ledger/events.js';

export interface Route {
  provider: string;
  model?: string;
  effort?: string;
}

export type RouteSource = 'spec' | 'project' | 'default' | 'model_settings';

export interface RouteChoice extends Route {
  source: RouteSource;
  fallbackFrom?: string;
}

export type ProviderAvailability = (provider: string) => { allowed: boolean; reason: string | null };

export interface RouterOptions {
  fastRoute?: Route;
  /** Used when the project has no route for the task kind. */
  defaultRoutes?: Partial<Record<TaskKind, Route>>;
  /** Providers tried in order when the routed provider is unavailable. */
  fallbackProviders?: readonly string[];
  availability?: ProviderAvailability;
}

export type RouteDecision = { route: RouteChoice; blocked: { provider: string; reason: string }[] }
  | { route: null; blocked: { provider: string; reason: string }[] };

function readRoute(value: JsonValue | undefined): Route | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.provider !== 'string' || !value.provider.trim()) {
    return undefined;
  }
  return {
    provider: value.provider.trim(),
    ...(typeof value.model === 'string' && value.model.trim() ? { model: value.model.trim() } : {}),
    ...(typeof value.effort === 'string' && value.effort.trim() ? { effort: value.effort.trim() } : {}),
  };
}

/** Orca only accepts --effort together with --model. */
function launchable(route: Route): Route {
  return { provider: route.provider, ...(route.model ? { model: route.model, ...(route.effort ? { effort: route.effort } : {}) } : {}) };
}

/** Project route for the kind, then the project's backend route, then the configured defaults. */
export function baseRoute(kind: TaskKind, projectRoutes: JsonValue | null, defaults: RouterOptions['defaultRoutes'] = {}):
  { route: Route; source: RouteSource } {
  const routes = projectRoutes && typeof projectRoutes === 'object' && !Array.isArray(projectRoutes) ? projectRoutes : {};
  const project = readRoute(routes[kind]) ?? (kind === 'backend' ? undefined : readRoute(routes.backend));
  if (project) return { route: project, source: 'project' };
  return { route: defaults[kind] ?? defaults.backend ?? { provider: 'codex' }, source: 'default' };
}

/** Explicit spec fields win over the project route; unavailable providers fall back unless the spec named one. */
export function chooseRoute(spec: TaskSpec, projectRoutes: JsonValue | null, options: RouterOptions = {}): RouteDecision {
  const base = baseRoute(spec.kind, projectRoutes, options.defaultRoutes);
  if (spec.executionProfile === 'readonly_fast' && !spec.provider) {
    const fast = options.fastRoute ?? { provider: 'antigravity', model: 'gemini-helium', effort: 'medium' };
    const available = options.availability?.(fast.provider);
    if (!available || available.allowed) {
      return { route: { ...launchable(fast), source: options.fastRoute ? 'model_settings' : 'default' }, blocked: [] };
    }
    const { executionProfile, ...standard } = spec;
    const fallback = chooseRoute(standard, projectRoutes, options);
    if (!fallback.blocked.some(item => item.provider === fast.provider)) {
      fallback.blocked.unshift({ provider: fast.provider, reason: available.reason ?? 'unavailable' });
    }
    if (fallback.route) fallback.route.fallbackFrom = fast.provider;
    return fallback;
  }
  let route: RouteChoice;
  if (spec.provider) {
    const same = spec.provider.toLowerCase() === base.route.provider.toLowerCase();
    route = { ...launchable({ provider: spec.provider, ...(spec.model ? { model: spec.model } : same && base.route.model ? { model: base.route.model } : {}),
      ...(spec.effort ? { effort: spec.effort } : same && base.route.effort ? { effort: base.route.effort } : {}) }), source: 'spec' };
  } else if (spec.model || spec.effort) {
    route = { ...launchable({ provider: base.route.provider, ...(spec.model ?? base.route.model ? { model: (spec.model ?? base.route.model)! } : {}),
      ...(spec.effort ?? base.route.effort ? { effort: (spec.effort ?? base.route.effort)! } : {}) }), source: 'spec' };
  } else {
    route = { ...launchable(base.route), source: base.source };
  }
  const availability = options.availability ?? (() => ({ allowed: true, reason: null }));
  const blocked: { provider: string; reason: string }[] = [];
  const first = availability(route.provider);
  if (first.allowed) return { route, blocked };
  blocked.push({ provider: route.provider, reason: first.reason ?? 'unavailable' });
  if (spec.provider) return { route: null, blocked };
  for (const provider of options.fallbackProviders ?? []) {
    if (provider.toLowerCase() === route.provider.toLowerCase() || blocked.some((entry) => entry.provider === provider)) continue;
    const decision = availability(provider);
    if (decision.allowed) return { route: { provider, source: route.source, fallbackFrom: route.provider }, blocked };
    blocked.push({ provider, reason: decision.reason ?? 'unavailable' });
  }
  return { route: null, blocked };
}
