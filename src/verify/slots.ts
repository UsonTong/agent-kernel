import { expressLimits } from '../scheduler/express.js';

export type VerifyLane = 'fast' | 'heavy';

export function verifyLimits() {
  const read = (key: string, min: number, fallback: number) => {
    const value = process.env[key]?.trim();
    const parsed = value && /^\d+$/.test(value) ? Number(value) : NaN;
    return Number.isSafeInteger(parsed) && parsed >= min ? parsed : fallback;
  };
  const global = Math.min(16, Math.max(1, read('KERNEL_VERIFY_MAX_CONCURRENT', 0, 4)));
  const perProjectHeavy = read('KERNEL_VERIFY_MAX_PER_PROJECT_HEAVY', 1, read('KERNEL_VERIFY_MAX_PER_PROJECT', 1, 1));
  const perProjectFast = read('KERNEL_VERIFY_MAX_PER_PROJECT_FAST', 0, 1);
  return {
    global, perProject: perProjectHeavy, perProjectHeavy, perProjectFast,
    maxConcurrentVerify: global, maxConcurrentVerifyPerProject: perProjectHeavy,
  };
}

export function effectiveVerifyLane(lane: VerifyLane): VerifyLane {
  return verifyLimits().perProjectFast === 0 ? 'heavy' : lane;
}

export interface VerifySlotOptions {
  lane: VerifyLane;
  priority?: number;
  express?: boolean | (() => boolean);
  guarded?: boolean;
  agingMs?: number;
  now?: () => number;
}

interface Waiter extends VerifySlotOptions {
  projectId: string | undefined;
  enqueuedAt: number;
  seq: number;
  cancel: (error: unknown) => void;
  grant: () => void;
}

interface RankedWaiter {
  waiter: Waiter;
  rank: number;
  aged: boolean;
}

const active = { fast: 0, heavy: 0 };
const activeByProject = { fast: new Map<string, number>(), heavy: new Map<string, number>() };
const waiters: Waiter[] = [];
let nextWaiterSeq = 0;
let draining = false;

function rank(waiter: Waiter): number {
  const express = typeof waiter.express === 'function' ? waiter.express() : waiter.express;
  return express ? (waiter.guarded ? 2 : 1) : 0;
}

function agingThresholdMs(waiter: Waiter, defaultAgingMs: number): number {
  if (waiter.agingMs === undefined || Number.isNaN(waiter.agingMs)) return defaultAgingMs;
  return Math.max(0, waiter.agingMs);
}

function compareWaiters(a: RankedWaiter, b: RankedWaiter): number {
  const rankDiff = b.rank - a.rank;
  if (rankDiff !== 0) return rankDiff;
  if (a.rank === 0) {
    if (a.aged !== b.aged) return a.aged ? -1 : 1;
    if (a.aged) return a.waiter.seq - b.waiter.seq;
  }
  return ((b.waiter.priority ?? 0) - (a.waiter.priority ?? 0))
    || (a.waiter.seq - b.waiter.seq);
}

function drain(): void {
  if (draining) return;
  draining = true;
  try {
    grantAvailableSlots();
  } finally {
    draining = false;
  }
}

function grantAvailableSlots(): void {
  const limits = verifyLimits();
  const defaultAgingMs = expressLimits().agingBoostMinutes * 60_000;
  const drainNow = performance.now();
  while (active.fast + active.heavy < limits.global) {
    const waiting = waiters.length;
    const sequence = nextWaiterSeq;
    const reserveHeavy = active.heavy === 0 && waiters.some(waiter => waiter.lane === 'heavy');
    const next = waiters.filter(({ lane, projectId }) =>
      !(reserveHeavy && lane === 'fast' && active.fast + 1 >= limits.global)
      && (projectId === undefined || (activeByProject[lane].get(projectId) ?? 0)
        < (lane === 'heavy' ? limits.perProjectHeavy : limits.perProjectFast)))
      .flatMap((waiter): RankedWaiter[] => {
        try {
          const waiterRank = rank(waiter);
          const currentNow = waiter.now ? waiter.now() : drainNow;
          const aged = waiterRank === 0 && (currentNow - waiter.enqueuedAt) >= agingThresholdMs(waiter, defaultAgingMs);
          return [{ waiter, rank: waiterRank, aged }];
        } catch (error) {
          // A failed live priority lookup must not strand other projects or break release().
          waiter.cancel(error);
          return [];
        }
      })
      .sort(compareWaiters)[0]?.waiter;
    // A callback may abort a waiter, including the one reserving the last heavy slot.
    if (waiters.length !== waiting || nextWaiterSeq !== sequence) continue;
    if (!next) return;
    waiters.splice(waiters.indexOf(next), 1);
    next.grant();
  }
}

export function acquireVerifySlot(projectId?: string, signal?: AbortSignal,
  options: VerifySlotOptions = { lane: 'heavy' }): Promise<() => void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const lane = effectiveVerifyLane(options.lane);
    const projects = activeByProject[lane];
    const onAbort = () => {
      waiter.cancel(signal?.reason);
      drain();
    };
    const enqueuedAt = options.now ? options.now() : performance.now();
    signal?.throwIfAborted();
    const waiter: Waiter = {
      ...options, lane, projectId, enqueuedAt, seq: nextWaiterSeq++,
      cancel: (error) => {
        const index = waiters.indexOf(waiter);
        if (index < 0) return;
        waiters.splice(index, 1);
        signal?.removeEventListener('abort', onAbort);
        reject(error);
      },
      grant: () => {
        signal?.removeEventListener('abort', onAbort);
        active[lane]++;
        if (projectId !== undefined) projects.set(projectId, (projects.get(projectId) ?? 0) + 1);
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          active[lane]--;
          if (projectId !== undefined) {
            const count = projects.get(projectId)! - 1;
            if (count === 0) projects.delete(projectId);
            else projects.set(projectId, count);
          }
          drain();
        });
      },
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    waiters.push(waiter);
    drain();
  });
}
