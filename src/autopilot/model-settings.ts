import { readFileSync } from 'node:fs';
import type { Route } from '../routing/router.js';

type Role = 'backend' | 'frontend';
type Roles = Record<Role, Route> & { planner?: Route; fast?: Route; council: Route[] };

export interface ModelSettings {
  roles: Roles;
  projectOverrides: Map<string, Partial<Roles>>;
}

const token = /^[A-Za-z0-9][\w.:/@+-]{0,99}$/;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid model settings object');
  return value as Record<string, unknown>;
}

function route(value: unknown): Route {
  const { agent, model, effort } = object(value);
  if (typeof agent !== 'string' || !token.test(agent) || typeof model !== 'string' || !token.test(model)
    || (effort !== undefined && effort !== null && (typeof effort !== 'string' || !token.test(effort)))) {
    throw new Error('Invalid agent, model or effort in model settings');
  }
  return { provider: agent, model, ...(typeof effort === 'string' && effort !== 'default' ? { effort } : {}) };
}

function council(value: unknown): Route[] {
  if (!Array.isArray(value)) throw new Error('Invalid council in model settings');
  return value.map(route);
}

export function readModelSettings(path: string, plannerFallback?: string): ModelSettings {
  const data = object(JSON.parse(readFileSync(path, 'utf8')));
  const roles = object(data.roles);
  function model(value: unknown): Route {
    if (value === undefined && plannerFallback) return { provider: plannerFallback };
    return route(value);
  }
  const projectOverrides = new Map<string, Partial<Roles>>();
  for (const [projectId, entry] of Object.entries(object(data.projectOverrides ?? {}))) {
    const override = object(entry);
    const selected = { ...override, ...object(override.roles ?? {}) };
    projectOverrides.set(projectId, {
      ...(selected.fast === undefined ? {} : { fast: route(selected.fast) }),
      ...(selected.planner === undefined ? {} : { planner: route(selected.planner) }),
      ...(selected.backend === undefined ? {} : { backend: route(selected.backend) }),
      ...(selected.frontend === undefined ? {} : { frontend: route(selected.frontend) }),
      ...(selected.council === undefined ? {} : { council: council(selected.council) }),
    });
  }
  return { roles: { ...(roles.planner === undefined ? {} : { planner: route(roles.planner) }),
    ...(roles.fast === undefined ? {} : { fast: route(roles.fast) }),
    backend: model(roles.backend), frontend: model(roles.frontend), council: council(roles.council ?? []) }, projectOverrides };
}

function findProjectOverride(overrides: ReadonlyMap<string, Partial<Roles>>, projectId: string): Partial<Roles> | undefined {
  const exact = overrides.get(projectId);
  if (exact) return exact;
  const target = projectId.trim().toLowerCase();
  if (!target) return undefined;
  let parenMatch: Partial<Roles> | undefined;
  let prefixMatch: Partial<Roles> | undefined;
  for (const [key, override] of overrides) {
    if (key.trim().toLowerCase() === target) return override;
    if (!parenMatch) {
      for (const match of key.matchAll(/[（(]\s*([^（）()]+?)\s*[）)]/g)) {
        if (match[1]?.trim().toLowerCase() === target) {
          parenMatch = override;
          break;
        }
      }
    }
    if (!prefixMatch && /[（(]/.test(key)) {
      const prefix = key.split(/[（(]/, 1)[0]?.trim().toLowerCase();
      if (prefix === target) prefixMatch = override;
    }
  }
  return parenMatch ?? prefixMatch;
}

export function projectModels(settings: ModelSettings, projectId: string): Roles {
  return { ...settings.roles, ...findProjectOverride(settings.projectOverrides, projectId) };
}
