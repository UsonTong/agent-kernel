import type { DatabaseSync } from 'node:sqlite';

export type TaskLane = 'normal' | 'express';

export function expressLimits(env: NodeJS.ProcessEnv = process.env) {
  const read = (key: string, fallback: number) => {
    const value = env[key]?.trim();
    return value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : fallback;
  };
  return {
    maxPerProject: read('KERNEL_EXPRESS_MAX_PER_PROJECT', 1),
    maxGlobal: read('KERNEL_EXPRESS_MAX_GLOBAL', 2),
    autoPriority: read('KERNEL_EXPRESS_AUTO_PRIORITY', 100),
    agingBoostMinutes: read('KERNEL_AGING_BOOST_MINUTES', 60),
  };
}

export interface ExpressTask {
  id: string;
  projectId: string;
  title: string;
  status: string;
  active: number;
}

/** Reserve queued admissions too, including tasks that can return from a pause or decision. */
export function expressTasks(db: DatabaseSync, now: number): ExpressTask[] {
  return db.prepare(`
    SELECT id, project_id AS projectId, title, status,
      COALESCE(status IN ('claimed','running','verifying') AND lease_expires_at > ?, 0) AS active
    FROM tasks WHERE status NOT IN ('done','failed','cancelled') AND json_extract(spec_json, '$.lane') = 'express'
    ORDER BY active DESC, created_at, id
  `).all(now) as unknown as ExpressTask[];
}
