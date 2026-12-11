import { realpathSync, statSync } from 'node:fs';

export interface WriterCredentials {
  ownerId: string;
  fencingToken: number;
}

export interface WorktreeWriteLease extends Readonly<WriterCredentials> {
  readonly worktreePath: string;
  readonly active: boolean;
  release(): void;
}

export class WorktreeBusyError extends Error {
  constructor(readonly worktreePath: string, readonly heldBy: Readonly<WriterCredentials>) {
    super(`Worktree ${worktreePath} already has writer ${heldBy.ownerId} (token ${heldBy.fencingToken})`);
    this.name = 'WorktreeBusyError';
  }
}

export class InvalidWorktreeWriterError extends Error {
  constructor(readonly worktreePath: string) {
    super(`Worktree ${worktreePath} is not locked by the supplied writer lease`);
    this.name = 'InvalidWorktreeWriterError';
  }
}

export function worktreeKey(path: string): string {
  const canonical = realpathSync.native(path);
  if (!statSync(canonical).isDirectory()) throw new TypeError(`Worktree ${canonical} is not a directory`);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

/** Every lock instance in a kernel process shares the same worktree ownership table. */
export class WorktreeWriterLock {
  private static readonly held = new Map<string, WorktreeWriteLease>();

  acquire(worktreePath: string, credentials: WriterCredentials): WorktreeWriteLease {
    if (!credentials.ownerId.trim() || !Number.isSafeInteger(credentials.fencingToken) || credentials.fencingToken < 1) {
      throw new TypeError('A worktree writer requires an owner ID and a positive fencing token');
    }
    const path = realpathSync.native(worktreePath);
    const key = worktreeKey(path);
    const held = WorktreeWriterLock.held;
    const existing = held.get(key);
    if (existing) throw new WorktreeBusyError(path, { ownerId: existing.ownerId, fencingToken: existing.fencingToken });
    const lease: WorktreeWriteLease = Object.freeze({
      worktreePath: path, ownerId: credentials.ownerId, fencingToken: credentials.fencingToken,
      get active() { return held.get(key) === lease; },
      release() {
        if (held.get(key) === lease) held.delete(key);
      },
    });
    held.set(key, lease);
    return lease;
  }

  assertHeld(worktreePath: string, credentials: WriterCredentials, lease: WorktreeWriteLease): void {
    if (WorktreeWriterLock.held.get(worktreeKey(worktreePath)) !== lease || lease.ownerId !== credentials.ownerId
      || lease.fencingToken !== credentials.fencingToken) throw new InvalidWorktreeWriterError(worktreePath);
  }
}
