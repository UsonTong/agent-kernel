import type { DatabaseSync } from 'node:sqlite';

/** Autopilot project list: either fixed, or re-read before every use so a hot switch takes effect without a restart. */
export type AutopilotProjectList = readonly string[] | (() => readonly string[]);

export function resolveProjectList(list: AutopilotProjectList): readonly string[] {
  return typeof list === 'function' ? list() : list;
}

/** Projects whose persistent autopilot switch (projects.autopilot_enabled) is on. */
export function persistedAutopilotProjects(db: DatabaseSync): string[] {
  return db.prepare('SELECT id FROM projects WHERE autopilot_enabled = 1 ORDER BY created_at, id').all().map((row) => String(row.id));
}

/** Effective autopilot list: the environment list united with the persistent database switch (environment ids first). */
export function effectiveAutopilotProjects(db: DatabaseSync, environmentIds: Iterable<string>): string[] {
  return [...new Set([...environmentIds, ...persistedAutopilotProjects(db)])];
}
