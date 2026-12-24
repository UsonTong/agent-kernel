export function verifyLimits() {
  const global = process.env.KERNEL_VERIFY_MAX_CONCURRENT?.trim();
  const perProject = process.env.KERNEL_VERIFY_MAX_PER_PROJECT?.trim();
  const parsed = perProject && /^\d+$/.test(perProject) ? Number(perProject) : 0;
  return {
    maxConcurrentVerify: global && /^\d+$/.test(global) ? Math.min(16, Math.max(1, Number(global))) : 4,
    maxConcurrentVerifyPerProject: Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1,
  };
}

interface Waiter {
  projectId: string | undefined;
  grant: () => void;
}

let active = 0;
const activeByProject = new Map<string, number>();
const waiters: Waiter[] = [];

function drain(): void {
  const limits = verifyLimits();
  while (active < limits.maxConcurrentVerify) {
    const index = waiters.findIndex(({ projectId }) => projectId === undefined
      || (activeByProject.get(projectId) ?? 0) < limits.maxConcurrentVerifyPerProject);
    if (index < 0) return;
    const [waiter] = waiters.splice(index, 1);
    waiter!.grant();
  }
}

export function acquireVerifySlot(projectId?: string, signal?: AbortSignal): Promise<() => void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const onAbort = () => {
      waiters.splice(waiters.indexOf(waiter), 1);
      reject(signal?.reason);
    };
    const waiter: Waiter = { projectId, grant: () => {
      signal?.removeEventListener('abort', onAbort);
      active += 1;
      if (projectId !== undefined) activeByProject.set(projectId, (activeByProject.get(projectId) ?? 0) + 1);
      resolve(() => {
        active -= 1;
        if (projectId !== undefined) {
          const count = activeByProject.get(projectId)! - 1;
          if (count === 0) activeByProject.delete(projectId);
          else activeByProject.set(projectId, count);
        }
        drain();
      });
    } };
    signal?.addEventListener('abort', onAbort, { once: true });
    waiters.push(waiter);
    drain();
  });
}
