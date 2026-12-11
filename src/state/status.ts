export const LEASED_TASK_STATUSES = ['claimed', 'running', 'verifying', 'merging'] as const;

export const TASK_STATUSES = [
  'queued', 'claimed', 'running', 'verifying', 'needs_decision', 'rework_queued',
  'ready_to_merge', 'merging', 'done', 'failed', 'cancelled', 'paused',
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

// Claim and expiry have their own eligibility checks outside the regular transitions.
export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  queued: ['paused', 'cancelled'],
  claimed: ['running', 'failed', 'cancelled', 'paused'],
  running: ['verifying', 'needs_decision', 'rework_queued', 'failed', 'cancelled', 'paused'],
  verifying: ['needs_decision', 'rework_queued', 'ready_to_merge', 'failed', 'cancelled', 'paused'],
  needs_decision: ['queued', 'rework_queued', 'ready_to_merge', 'failed', 'cancelled', 'paused'],
  rework_queued: ['paused', 'cancelled'],
  ready_to_merge: ['merging', 'rework_queued', 'failed', 'cancelled', 'paused'],
  merging: ['done', 'rework_queued', 'failed', 'cancelled', 'paused'],
  done: [],
  failed: [],
  cancelled: [],
  paused: ['queued', 'cancelled'],
};

export function holdsLease(status: TaskStatus): boolean {
  return LEASED_TASK_STATUSES.some((leasedStatus) => leasedStatus === status);
}
