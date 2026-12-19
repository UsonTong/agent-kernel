import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { TASK_STATUSES, holdsLease } from '../state/status.js';

const count = z.int().nonnegative();
const id = z.string().min(1);
const snapshot = z.object({
  health: z.looseObject({
    status: z.literal('ok'), now: z.iso.datetime(), runtimeMode: id, platform: id,
    activeTasks: count, pendingDecisions: count, projects: z.array(z.looseObject({ id })),
    autopilotProjects: z.array(id), planRequests: z.record(id, count),
  }),
  cards: z.array(z.looseObject({ id, status: z.literal('open'), title: id, question: id })),
  tasks: z.array(z.looseObject({
    id, projectId: id, title: id, status: z.enum(TASK_STATUSES), updatedAt: count, spec: z.record(id, z.unknown()),
    executionHealth: z.looseObject({ current: z.boolean(), health: id }).optional(),
  })),
  freeGiB: z.number().nonnegative(), processes: z.array(id).min(1),
});
const danger = /adb|接[\s_-]*单|抢单|派单|自动下单|accept[\s_-]*order|order[\s_-]*(?:accept|grab)/iu;

export function inspectSnapshot(value: unknown, now: number) {
  const { health, cards, tasks, freeGiB, processes } = snapshot.parse(value);
  const { now: sampled, ...stable } = health;
  const active = tasks.filter(t => holdsLease(t.status));
  if (Math.abs(Date.parse(sampled) - now) > 60_000 || health.pendingDecisions !== cards.length ||
      active.length !== health.activeTasks || new Set(cards.map(c => c.id)).size !== cards.length ||
      new Set(tasks.map(t => t.id)).size !== tasks.length || !health.autopilotProjects.length ||
      !health.autopilotProjects.every(p => health.projects.some(project => project.id === p))) return 'uncertain';
  if (freeGiB < 10) return 'disk';
  const live = tasks.filter(t => !['done', 'failed', 'cancelled'].includes(t.status) || t.updatedAt >= now - handoffMs);
  if (danger.test(JSON.stringify([processes, live, cards, stable]).normalize('NFKC'))) return 'device-or-order';
  // Prior to #332 a running task has no trusted progress projection.
  if (active.some(t => !t.executionHealth?.current || t.executionHealth.health !== 'progressing' ||
      typeof t.executionHealth.leaseExpiresAt !== 'number' || t.executionHealth.leaseExpiresAt <= now)) return 'execution';
  const rows = tasks.map(({ executionHealth, ...task }) => {
    if (!executionHealth) return task;
    const { lastHeartbeatAt, leaseExpiresAt, ...progress } = executionHealth;
    return { ...task, progress };
  });
  return { digest: createHash('sha256').update(JSON.stringify([stable, cards, rows])).digest('hex') };
}

const state = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/), pending: z.uuid().nullable(), at: count,
});
export const handoffMs = 2 * 60 * 60_000;

// A launch is not evidence that a worker completed the inspection.
export function checkpoint(dir: string, now: number, observed: { digest: string } | { ack: string }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, 'lock');
  mkdirSync(lock);
  try {
    const file = join(dir, 'v1.json');
    let last;
    try {
      last = state.parse(JSON.parse(readFileSync(file, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const save = (digest: string, pending: string | null) => {
      const temp = join(dir, randomUUID());
      writeFileSync(temp, JSON.stringify(state.parse({ digest, pending, at: now })), { flag: 'wx', mode: 0o600 });
      renameSync(temp, file);
    };
    if ('ack' in observed) {
      if (!last?.pending || last.pending !== observed.ack || now < last.at || now - last.at >= handoffMs)
        throw new Error('stale acknowledgement');
      save(last.digest, null);
      return 'acknowledged';
    }
    const same = last && last.at <= now && now - last.at < handoffMs && last.digest === observed.digest;
    if (last && same) return last.pending ? 'pending' : 'stable';
    save(observed.digest, randomUUID());
    return !last ? 'first' : last.digest !== observed.digest ? 'changed' : 'handoff';
  } finally {
    rmdirSync(lock);
  }
}
