import type { JsonValue } from '../ledger/events.js';
import type { Ledger } from '../ledger/ledger.js';
import { TaskStateMachine, type ExecutionInput } from '../state/state-machine.js';
import { LEASED_TASK_STATUSES } from '../state/status.js';
import { withKernelGit, type KernelGit } from './git.js';
import { assertTaskLease, operationClock } from './lease.js';
import { worktreeKey, WorktreeWriterLock, type WorktreeWriteLease, type WriterCredentials } from './writer-lock.js';

export interface CheckpointPersistence {
  ledger: Ledger;
  taskId: string;
  executionId?: string;
  stateMachine?: TaskStateMachine;
}

export interface WipCheckpointOptions extends WriterCredentials {
  worktreePath: string;
  writer?: WorktreeWriteLease;
  persistence?: CheckpointPersistence;
  message?: string;
  nowMs?: number;
  tempRoot?: string;
}

export interface WipCheckpoint {
  wipCommit: string;
  created: boolean;
}

export async function assertWorktreeRoot(git: KernelGit, worktree: string): Promise<void> {
  const root = (await git.run(worktree, ['rev-parse', '--show-toplevel'])).trim();
  if (worktreeKey(root) !== worktreeKey(worktree)) throw new Error(`Expected the root of the Git worktree at ${worktree}`);
}

function findExecution(persistence: CheckpointPersistence, fencingToken: number): ExecutionInput {
  const rows = persistence.ledger.db.prepare(`
    SELECT id, provider, model, dispatch_id AS dispatchId, orca_run_id AS orcaRunId, worktree_path AS worktreePath,
      base_commit AS baseCommit, status, failure_class AS failureClass, started_at AS startedAt,
      finished_at AS finishedAt, summary_json AS summaryJson
    FROM executions WHERE task_id = ? AND fencing_token = ? AND (? IS NULL OR id = ?) LIMIT 2
  `).all(persistence.taskId, fencingToken, persistence.executionId ?? null, persistence.executionId ?? null) as unknown as
    (ExecutionInput & { summaryJson: string | null })[];
  const execution = rows[0];
  if (!execution || rows.length !== 1) throw new Error(`Expected exactly one execution for the lease of task ${persistence.taskId}`);
  const { summaryJson, ...row } = execution;
  return { ...row, ...(summaryJson === null ? {} : { summary: JSON.parse(summaryJson) as JsonValue }) };
}

export async function writeWipCheckpoint(git: KernelGit, options: WipCheckpointOptions, writer: WorktreeWriteLease,
  clock: () => number, stoppedForQuota = false): Promise<WipCheckpoint> {
  const persistence = options.persistence;
  const state = persistence && (persistence.stateMachine ?? new TaskStateMachine(persistence.ledger));
  const world = new WorktreeWriterLock();
  const assertWriter = () => {
    world.assertHeld(options.worktreePath, options, writer);
    if (state && persistence) assertTaskLease(state, persistence.taskId, options, clock(), LEASED_TASK_STATUSES, 'running');
  };
  assertWriter();
  if (persistence) findExecution(persistence, options.fencingToken);
  await assertWorktreeRoot(git, writer.worktreePath);
  const created = !(await git.isClean(writer.worktreePath));
  if (created) {
    assertWriter();
    await git.run(writer.worktreePath, ['add', '-A']);
    assertWriter();
  }
  // Git status can report dirt that did not stage a new tree, such as submodule-local changes.
  const staged = created && Boolean(await git.run(writer.worktreePath, ['diff', '--cached', '--name-only', '-z', '--no-ext-diff']));
  if (staged) {
    assertWriter();
    await git.run(writer.worktreePath, ['commit', '--no-gpg-sign', '-m', options.message ?? 'WIP checkpoint']);
  }
  const wipCommit = await git.commitOid(writer.worktreePath, 'HEAD');
  assertWriter();
  if (persistence && state) {
    const nowMs = clock();
    const execution = findExecution(persistence, options.fencingToken);
    const ended = stoppedForQuota && (execution.status === 'starting' || execution.status === 'running');
    state.recordExecution(persistence.taskId, { ...execution, wipCommit,
      ...(ended ? { status: 'finished', failureClass: 'quota_exhausted', finishedAt: nowMs } : {}) },
      { ownerId: options.ownerId, fencingToken: options.fencingToken, nowMs });
    persistence.ledger.appendEvent({
      entityType: 'task', entityId: persistence.taskId, taskId: persistence.taskId, ts: nowMs,
      fencingToken: options.fencingToken, eventType: 'handoff.wip_committed',
      payload: { wipCommit, created: staged, worktreePath: writer.worktreePath },
    });
  }
  return { wipCommit, created: staged };
}

export async function createWipCheckpoint(options: WipCheckpointOptions): Promise<WipCheckpoint> {
  const clock = operationClock(options.nowMs);
  const locks = new WorktreeWriterLock();
  const writer = options.writer ?? locks.acquire(options.worktreePath, options);
  try {
    return await withKernelGit(options.tempRoot, (git) => writeWipCheckpoint(git, options, writer, clock));
  } finally {
    if (!options.writer) writer.release();
  }
}
