import type { Ledger } from '../ledger/ledger.js';
import { writeTransaction } from '../ledger/transaction.js';
import { assertWorktreeRoot } from '../handoff/checkpoint.js';
import { withKernelGit, type KernelGit } from '../handoff/git.js';
import { assertTaskLease, operationClock, taskProject } from '../handoff/lease.js';
import { WorktreeWriterLock, type WorktreeWriteLease, type WriterCredentials } from '../handoff/writer-lock.js';
import { TaskStateMachine, type TaskLeaseState } from '../state/state-machine.js';
import type { AcceptanceContract, CommandEvidence, VerificationEvidence } from '../verify/contract.js';
import { projectContract, shrinkProjectBaseline } from '../verify/project-contract.js';
import { gitFailureDetail, integrateCandidate, IntegrationError, type IntegratedCandidate, type MergeStrategy } from './integration.js';

export class ProjectMergeBusyError extends Error {
  constructor(readonly projectId: string, readonly activeTaskId: string | undefined) {
    super(`Project ${projectId} already has an active merge${activeTaskId ? ` for task ${activeTaskId}` : ''}`);
    this.name = 'ProjectMergeBusyError';
  }
}

export interface MergeTaskOptions {
  taskId: string;
  projectId: string;
  targetWorktreePath: string;
  targetBranch?: string;
  sourceCommit: string;
  ownerId: string;
  leaseDurationMs: number;
  nowMs?: number;
  strategy?: MergeStrategy;
  verifyContract: AcceptanceContract;
  regenerateLockfileCommand?: readonly [string, ...string[]];
  failureStatus?: 'rework_queued' | 'failed';
  authorProvider?: string;
  tempRoot?: string;
}

export type MergeTaskResult = {
  outcome: 'completed' | 'conflict' | 'rolled_back';
  task: TaskLeaseState;
  beforeHead: string | null;
  integratedHead: string | null;
  reason?: string;
  detail?: string;
  verification?: VerificationEvidence;
  lockfileCommand?: CommandEvidence;
};

const busyMessage = 'agent-kernel: active merge on project';

export class MergeCoordinator {
  private readonly state: TaskStateMachine;
  private readonly locks = new WorktreeWriterLock();

  constructor(private readonly ledger: Ledger, stateMachine?: TaskStateMachine) {
    this.state = stateMachine ?? new TaskStateMachine(ledger);
    // Every coordinator connection guards its transition in the existing BEGIN IMMEDIATE transaction.
    this.ledger.db.exec(`
      CREATE TEMP TRIGGER IF NOT EXISTS agent_kernel_one_active_project_merge
      BEFORE UPDATE OF status ON main.tasks
      WHEN NEW.status = 'merging' AND EXISTS (
        SELECT 1 FROM tasks AS owner WHERE owner.project_id = NEW.project_id AND owner.id <> NEW.id
          AND owner.status = 'merging' AND owner.lease_expires_at > NEW.updated_at
      ) BEGIN
        SELECT RAISE(ABORT, '${busyMessage}');
      END;
    `);
  }

  async mergeTask(options: MergeTaskOptions): Promise<MergeTaskResult> {
    const clock = operationClock(options.nowMs);
    const project = taskProject(this.ledger, options.taskId, options.projectId);
    const branch = options.targetBranch ?? project.defaultBranch;
    const ref = branch.startsWith('refs/heads/') ? branch : `refs/heads/${branch}`;
    const contract = projectContract(this.ledger, project.id) ?? structuredClone(options.verifyContract);
    const lockfileArgv = options.regenerateLockfileCommand ? structuredClone(options.regenerateLockfileCommand) : undefined;
    const observed = this.state.getTask(options.taskId);
    const busy = this.activeMerge(project.id, clock());
    if (busy) throw new ProjectMergeBusyError(project.id, busy);
    const credentials = { ownerId: options.ownerId, fencingToken: observed.fencingToken + 1 };
    const writer = this.locks.acquire(options.targetWorktreePath, credentials);
    try {
      try {
        const leased = this.state.transitionTask(options.taskId, 'merging', {
          ownerId: options.ownerId, leaseDurationMs: options.leaseDurationMs, nowMs: clock(),
        });
        this.locks.assertHeld(writer.worktreePath, { ownerId: options.ownerId, fencingToken: leased.fencingToken }, writer);
      } catch (error) {
        if (error instanceof Error && error.message === busyMessage) throw new ProjectMergeBusyError(project.id, this.activeMerge(project.id, clock()));
        throw error;
      }

      const live = () => {
        this.locks.assertHeld(writer.worktreePath, credentials, writer);
        assertTaskLease(this.state, options.taskId, credentials, clock(), ['merging'], 'done');
      };
      const target = writer.worktreePath;
      let started = false;
      return await withKernelGit<MergeTaskResult>(options.tempRoot, async (git) => {
        started = true;
        let beforeHead: string | null = null;
        let candidate: IntegratedCandidate | undefined;
        let published = false;
        try {
          await assertWorktreeRoot(git, target);
          beforeHead = await git.commitOid(target, 'HEAD');
          await this.assertTarget(git, writer, ref, beforeHead);
          live();
          const sourceCommit = await git.commitOid(target, options.sourceCommit);
          candidate = await integrateCandidate(git, target, {
            beforeHead, sourceCommit, strategy: options.strategy ?? 'merge-commit', contract,
            authorProvider: options.authorProvider ?? 'agent-kernel',
            ...(lockfileArgv ? { regenerateLockfileCommand: lockfileArgv } : {}),
          });
          if (candidate.verification.verdict !== 'verified') {
            const check = candidate.verification.evidence.checks.find(({ status }) => status === 'failed' || status === 'unverified');
            throw new IntegrationError('integrated_verification_failed', check?.detail ?? 'Integrated HEAD failed verification');
          }

          await this.assertTarget(git, writer, ref, beforeHead);
          live();
          if (candidate.head !== beforeHead) {
            await git.run(target, ['update-ref', '-m', 'Publish verified agent integration', ref, candidate.head, beforeHead]);
            published = true;
            if ((await git.run(target, ['symbolic-ref', 'HEAD'])).trim() !== ref) {
              throw new IntegrationError('target_changed', 'The target branch is no longer checked out');
            }
            await git.run(target, ['read-tree', '-m', '-u', beforeHead, candidate.head]);
            await this.assertTarget(git, writer, ref, candidate.head);
          }
        } catch (error) {
          if (published && candidate && beforeHead) await this.rollbackPublished(git, target, ref, beforeHead, candidate.head, error);
          return this.recordFailure(options, credentials, clock, beforeHead, candidate, error);
        }

        let completed: TaskLeaseState;
        const nowMs = clock();
        try {
          const accepted = candidate;
          const complete = () => this.state.transitionTask(options.taskId, 'done', { ...credentials, nowMs,
            landed: { baseCommit: beforeHead, headCommit: accepted.head, branch } });
          if (branch === project.defaultBranch && contract.commands.some((command) => command.knownVitestFailures || command.nodeTestBaseline)) {
            completed = writeTransaction(this.ledger.db, () => {
              const registered = projectContract(this.ledger, project.id);
              if (registered) shrinkProjectBaseline(this.ledger, project.id, accepted.head, registered, accepted.verification.evidence.commands);
              return complete();
            });
          } else completed = complete();
        } catch (error) {
          if (published) await this.rollbackPublished(git, target, ref, beforeHead, candidate.head, error);
          throw error;
        }
        this.ledger.appendEvent({ entityType: 'task', entityId: options.taskId, taskId: options.taskId, ts: nowMs,
          fencingToken: credentials.fencingToken, eventType: 'merge.completed',
          payload: { projectId: project.id, beforeHead, integratedHead: candidate.head,
            verification: candidate.verification.evidence, lockfileCommand: candidate.lockfileCommand ?? null } });
        return { outcome: 'completed', task: completed, beforeHead, integratedHead: candidate.head,
          verification: candidate.verification.evidence, ...(candidate.lockfileCommand ? { lockfileCommand: candidate.lockfileCommand } : {}) };
      }).catch((error: unknown) => {
        if (started) throw error;
        return this.recordFailure(options, credentials, clock, null, undefined, error);
      });
    } finally {
      writer.release();
    }
  }

  private activeMerge(projectId: string, nowMs: number): string | undefined {
    return (this.ledger.db.prepare(`
      SELECT id FROM tasks WHERE project_id = ? AND status = 'merging' AND lease_expires_at > ? LIMIT 1
    `).get(projectId, nowMs) as { id: string } | undefined)?.id;
  }

  private async assertTarget(git: KernelGit, writer: WorktreeWriteLease, ref: string, expected: string): Promise<void> {
    this.locks.assertHeld(writer.worktreePath, writer, writer);
    const path = writer.worktreePath;
    if ((await git.run(path, ['symbolic-ref', 'HEAD'])).trim() !== ref || await git.commitOid(path, 'HEAD') !== expected) {
      throw new IntegrationError('target_changed', 'The target worktree is no longer at the expected branch HEAD');
    }
    if (!(await git.isClean(path))) throw new IntegrationError('target_not_clean', 'The target worktree has local changes');
  }

  private async rollbackPublished(git: KernelGit, target: string, ref: string, before: string, published: string,
    originalError: unknown): Promise<void> {
    try {
      await git.run(target, ['update-ref', '-m', 'Roll back agent integration', ref, before, published]);
      if ((await git.run(target, ['symbolic-ref', 'HEAD'])).trim() === ref) {
        await git.run(target, ['read-tree', '-m', '-u', published, before]);
        if (await git.commitOid(target, 'HEAD') !== before || !(await git.isClean(target))) {
          throw new Error('The target worktree did not return to its original clean HEAD');
        }
      }
    } catch (error) {
      throw new AggregateError([originalError, error], 'Could not restore the published target safely');
    }
  }

  private recordFailure(options: MergeTaskOptions, credentials: WriterCredentials, clock: () => number,
    beforeHead: string | null, candidate: IntegratedCandidate | undefined, error: unknown): MergeTaskResult {
    const outcome = error instanceof IntegrationError && error.reason === 'conflict' ? 'conflict' : 'rolled_back';
    const reason = error instanceof IntegrationError ? error.reason : 'integration_failed';
    const detail = gitFailureDetail(error).slice(-8192);
    const lockfileCommand = candidate?.lockfileCommand ?? (error instanceof IntegrationError ? error.command : undefined);
    const nowMs = clock();
    const task = this.state.transitionTask(options.taskId, outcome === 'conflict' ? 'rework_queued' : options.failureStatus ?? 'rework_queued',
      { ...credentials, nowMs });
    const integratedHead = candidate?.head ?? null;
    this.ledger.appendEvent({ entityType: 'task', entityId: options.taskId, taskId: options.taskId, ts: nowMs,
      fencingToken: credentials.fencingToken, eventType: outcome === 'conflict' ? 'merge.conflict' : 'merge.rolled_back',
      payload: { projectId: options.projectId, beforeHead, integratedHead, reason, detail,
        verification: candidate?.verification.evidence ?? null, lockfileCommand: lockfileCommand ?? null } });
    return { outcome, task, beforeHead, integratedHead, reason, detail,
      ...(candidate ? { verification: candidate.verification.evidence } : {}), ...(lockfileCommand ? { lockfileCommand } : {}) };
  }
}
