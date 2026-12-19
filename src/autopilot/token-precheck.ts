import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { TASK_STATUSES, holdsLease } from '../state/status.js';

const count = z.int().nonnegative();
const id = z.string().min(1);
export const targets = {
  'aidou-ev-platform': ['bee48dff', '5ee0b3dc', 'a3ea4269', '3036dda4'],
  'aigc-canvas-studio': ['59413254', '016c9b91', '9747acfa', '2569d3a3'],
  'halo-sfc': ['6001de6e', '5564f701', '1cbe6a37', 'bf83f8d8'],
};
const cursor = z.strictObject({ seq: count, fingerprint: z.string().regex(/^[a-f0-9]{64}$/) });
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const start = { seq: 0, fingerprint: hash(0) };
const snapshot = z.object({
  health: z.looseObject({
    status: z.literal('ok'), now: z.iso.datetime(), runtimeMode: id, platform: id,
    activeTasks: count, pendingDecisions: count, projects: z.array(z.looseObject({ id })),
    autopilotProjects: z.array(id), planRequests: z.record(id, count),
  }),
  cards: z.array(z.looseObject({ id, status: z.literal('open'), title: id, question: id })),
  tasks: z.array(z.looseObject({
    id, projectId: id, title: id, status: z.enum(TASK_STATUSES), updatedAt: count, spec: z.record(id, z.unknown()),
    executionHealth: z.looseObject({ current: z.boolean(), health: id }).nullish(),
  })),
  freeGiB: z.number().nonnegative(), processes: z.array(id).min(1),
  port5037: z.boolean(), events: cursor,
});
const danger = /adb|scrcpy|接[\s_-]*单|抢单|派单|自动下单|accept[\s_-]*order|order[\s_-]*(?:accept|grab)/iu;

// Re-read the anchor to catch ledger resets. Keep only sequence and a digest.
export async function readEvents(get: (path: string) => Promise<unknown>, previous = start) {
  let after = Math.max(0, previous.seq - 1);
  let anchor = previous.seq > 0;
  let latest = previous;
  const page = z.array(z.object({ seq: count, eventId: id, eventType: id, payload: z.json() })).max(1000);
  for (;;) {
    const batch = page.parse(await get('/api/events?limit=1000&afterSeq=' + after));
    for (const event of batch) {
      if (event.seq !== after + 1) throw new Error('invalid sequence');
      after = event.seq;
      const fingerprint = hash(event);
      if (anchor && (after !== previous.seq || fingerprint !== previous.fingerprint)) throw new Error('ledger changed');
      anchor = false;
      // Include ALL new non-renewals, even transient risks absent from the next snapshot.
      if (event.eventType !== 'lease.heartbeat' || danger.test(JSON.stringify(event.payload)))
        latest = { seq: after, fingerprint };
    }
    if (anchor) throw new Error('missing anchor');
    if (batch.length < 1000) return latest;
  }
}

export function inspectSnapshot(value: unknown, now: number) {
  const { health, cards, tasks, freeGiB, processes, port5037, events } = snapshot.parse(value);
  const { now: sampled, ...stable } = health;
  const active = tasks.filter(t => holdsLease(t.status));
  if (Math.abs(Date.parse(sampled) - now) > 60_000 || health.pendingDecisions !== cards.length ||
      active.length !== health.activeTasks || new Set(cards.map(c => c.id)).size !== cards.length ||
      new Set(tasks.map(t => t.id)).size !== tasks.length || !health.autopilotProjects.length ||
      !health.autopilotProjects.every(p => health.projects.some(project => project.id === p))) return 'uncertain';
  if (freeGiB < 10) return 'disk';
  for (const [projectId, prefixes] of Object.entries(targets)) {
    if (!health.projects.some(p => p.id === projectId) || !health.autopilotProjects.includes(projectId)) return 'uncertain';
    for (const prefix of prefixes) {
      const matches = tasks.filter(t => t.id.startsWith(prefix));
      if (matches.length !== 1 || matches[0]?.projectId !== projectId) return 'uncertain';
    }
  }
  if (port5037 || danger.test(JSON.stringify([processes, cards.map(c => [c.title, c.question, c.contextMd])]).normalize('NFKC')))
    return 'device-or-order';
  // Prior to #332 a running task has no trusted progress projection.
  if (active.some(t => !t.executionHealth?.current || t.executionHealth.health !== 'progressing' ||
      t.executionHealth.failureClass || t.executionHealth.httpStatus ||
      typeof t.executionHealth.lastProgressAt !== 'number' || t.executionHealth.lastProgressAt > now ||
      typeof t.executionHealth.leaseExpiresAt !== 'number' || t.executionHealth.leaseExpiresAt <= now)) return 'execution';
  const rows = tasks.map(({ executionHealth, updatedAt, ...task }) => {
    if (!executionHealth) return task;
    const { lastHeartbeatAt, leaseExpiresAt, ...progress } = executionHealth;
    return { ...task, progress };
  });
  return { digest: hash([stable, cards, rows, events]), events };
}

const state = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/), pending: z.uuid().nullable(), at: count,
  events: cursor.default(start),
});
export function readCheckpoint(dir: string) {
  try {
    return state.parse(JSON.parse(readFileSync(join(dir, 'v1.json'), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}
export const handoffMs = 2 * 60 * 60_000;

// A launch is not evidence that a worker completed the inspection.
export function checkpoint(dir: string, now: number, observed: { digest: string; events: typeof start } | { ack: string } | { risk: true }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, 'lock');
  mkdirSync(lock);
  try {
    const file = join(dir, 'v1.json');
    const last = readCheckpoint(dir);
    const events = 'events' in observed ? observed.events : last?.events ?? start;
    if (last && events.seq < last.events.seq) throw new Error('stale observation');
    const save = (digest: string, pending: string | null) => {
      const temp = join(dir, randomUUID());
      writeFileSync(temp, JSON.stringify(state.parse({ digest, pending, at: now, events })), { flag: 'wx', mode: 0o600 });
      renameSync(temp, file);
    };
    if ('risk' in observed) {
      save(hash('unresolved'), randomUUID());
      return 'risk';
    }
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
