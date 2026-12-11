import type { TaskStatus } from './status.js';

export class TaskNotFoundError extends Error {
  constructor(readonly taskId: string) {
    super(`Task ${taskId} does not exist`);
    this.name = 'TaskNotFoundError';
  }
}

export class TaskNotClaimableError extends Error {
  constructor(readonly taskId: string, readonly status: TaskStatus) {
    super(`Task ${taskId} cannot be claimed in status ${status}`);
    this.name = 'TaskNotClaimableError';
  }
}

export class InvalidStateTransitionError extends Error {
  constructor(readonly taskId: string, readonly from: TaskStatus, readonly to: TaskStatus) {
    super(`Task ${taskId} cannot transition from ${from} to ${to}`);
    this.name = 'InvalidStateTransitionError';
  }
}

export class StaleFencingTokenError extends Error {
  constructor(readonly taskId: string) {
    super(`Task ${taskId} lease credentials do not match an active owner and fencing token`);
    this.name = 'StaleFencingTokenError';
  }
}

export class LeaseExpiredError extends Error {
  constructor(readonly taskId: string, readonly expiresAt: number) {
    super(`Task ${taskId} lease expired at ${expiresAt}`);
    this.name = 'LeaseExpiredError';
  }
}

export class ExecutionLeaseConflictError extends Error {
  constructor(readonly executionId: string) {
    super(`Execution ${executionId} already belongs to another task or lease`);
    this.name = 'ExecutionLeaseConflictError';
  }
}
