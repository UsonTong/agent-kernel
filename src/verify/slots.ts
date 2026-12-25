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
}

interface Waiter extends VerifySlotOptions {
  projectId: string | undefined;
  grant: () => void;
}

const active = { fast: 0, heavy: 0 };
const activeByProject = { fast: new Map<string, number>(), heavy: new Map<string, number>() };
const waiters: Waiter[] = [];

function rank(waiter: Waiter): number {
  const express = typeof waiter.express === 'function' ? waiter.express() : waiter.express;
  return express ? (waiter.guarded ? 2 : 1) : 0;
}

function drain(): void {
  const limits = verifyLimits();
  while (active.fast + active.heavy < limits.global) {
    const reserveHeavy = active.heavy === 0 && waiters.some(waiter => waiter.lane === 'heavy');
    const next = waiters.filter(({ lane, projectId }) =>
      !(reserveHeavy && lane === 'fast' && active.fast + 1 >= limits.global)
      && (projectId === undefined || (activeByProject[lane].get(projectId) ?? 0)
        < (lane === 'heavy' ? limits.perProjectHeavy : limits.perProjectFast)))
      .sort((a, b) => rank(b) - rank(a) || (b.priority ?? 0) - (a.priority ?? 0))[0];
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
      waiters.splice(waiters.indexOf(waiter), 1);
      reject(signal?.reason);
      drain();
    };
    const waiter: Waiter = { ...options, lane, projectId, grant: () => {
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
    } };
    signal?.addEventListener('abort', onAbort, { once: true });
    waiters.push(waiter);
    drain();
  });
}
