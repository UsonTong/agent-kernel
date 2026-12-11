import type { Ledger } from '../ledger/ledger.js';
import { InvalidStateTransitionError, LeaseExpiredError, StaleFencingTokenError, TaskNotFoundError } from '../state/errors.js';
import type { TaskLeaseState, TaskStateMachine } from '../state/state-machine.js';
import type { TaskStatus } from '../state/status.js';
import type { WriterCredentials } from './writer-lock.js';

export function operationClock(nowMs = Date.now()): () => number {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new RangeError('nowMs must be a non-negative safe integer');
  const start = performance.now();
  return () => nowMs + Math.floor(performance.now() - start);
}

export function assertTaskLease(state: TaskStateMachine, taskId: string, credentials: WriterCredentials, nowMs: number,
  statuses: readonly TaskStatus[], nextStatus: TaskStatus): TaskLeaseState {
  const task = state.getTask(taskId);
  if (task.leaseOwner !== credentials.ownerId || task.fencingToken !== credentials.fencingToken || task.leaseExpiresAt === null) {
    throw new StaleFencingTokenError(taskId);
  }
  if (task.leaseExpiresAt <= nowMs) throw new LeaseExpiredError(taskId, task.leaseExpiresAt);
  if (!statuses.includes(task.status)) throw new InvalidStateTransitionError(taskId, task.status, nextStatus);
  return task;
}

export function taskProject(ledger: Ledger, taskId: string, projectId?: string): { id: string; defaultBranch: string } {
  const result = ledger.db.prepare(`
    SELECT p.id, p.default_branch AS defaultBranch FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = ?
  `).get(taskId) as { id: string; defaultBranch: string } | undefined;
  if (!result) throw new TaskNotFoundError(taskId);
  if (projectId !== undefined && result.id !== projectId) throw new Error(`Task ${taskId} does not belong to project ${projectId}`);
  return result;
}
