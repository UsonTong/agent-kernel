import { lstat, rm } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import type { Ledger } from '../ledger/ledger.js';
import { withKernelGit } from '../handoff/git.js';
import type { TaskStatus } from '../state/status.js';

export const MANAGED_WORKTREE_NAME_RE = /^ak-[0-9a-f-]{36}-\d+$/;

const TERMINAL_STATUSES = new Set<TaskStatus>(['done', 'failed', 'cancelled']);
const FORBIDDEN_ROOTS = [
  '/opt/kernel-pilots',
  '/srv/kernel',
  '/dev/shm',
  '/proc',
  '/sys',
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/boot',
  '/dev',
  '/run',
] as const;

export interface WorktreeRemover {
  removeWorktree?(selector: string, options: { force: boolean; deleteBranch: boolean }): Promise<unknown>;
}

export interface PruneWorktreesOptions {
  taskId?: string;
  environment?: string;
  protectedWorktrees?: ReadonlySet<string>;
  /** When set, only executions with fencing_token < onlySupersededBelowToken are eligible. */
  onlySupersededBelowToken?: number;
  orca?: WorktreeRemover;
  clock?: () => number;
  tempRoot?: string;
  onError?: (error: unknown) => void;
}

export interface PrunedWorktreeRecord {
  taskId: string;
  executionId: string;
  fencingToken: number;
  repoPath: string;
  worktreePath: string;
  reason: 'task_done' | 'task_terminal' | 'superseded_attempt';
  removedDirectory: boolean;
}

type CandidateRow = {
  executionId: string;
  taskId: string;
  executionToken: number;
  executionStatus: string;
  worktreePath: string;
  summaryJson: string | null;
  taskStatus: TaskStatus;
  taskToken: number;
  repoPath: string;
};

function isInsidePosix(root: string, target: string): boolean {
  const normRoot = posix.resolve(root);
  const normTarget = posix.resolve(target);
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
}

/**
 * Validates that a candidate path is a kernel-managed `wsl-local` worktree directory
 * strictly matching `^ak-[0-9a-f-]{36}-\d+$` and outside all forbidden roots and project mirrors.
 */
export function isSafeManagedWorktreePath(
  worktreePath: string,
  repoPath: string,
  registeredRepos: ReadonlySet<string> = new Set(),
): boolean {
  if (!worktreePath || !worktreePath.startsWith('/') || worktreePath.includes('\0') || worktreePath.includes('\\')) {
    return false;
  }
  const segments = worktreePath.split('/');
  if (segments.some((segment) => segment === '..' || segment === '.')) return false;
  const normalized = posix.normalize(worktreePath).replace(/\/+$/, '');
  if (!normalized || normalized === '/') return false;
  const base = posix.basename(normalized);
  if (!MANAGED_WORKTREE_NAME_RE.test(base)) return false;
  const parent = posix.dirname(normalized);
  if (!parent || parent === '/' || parent === '/tmp' || parent === '/var/tmp') return false;
  if (segments.some((segment) => segment.startsWith('systemd-private-'))) return false;
  for (const forbidden of FORBIDDEN_ROOTS) {
    if (isInsidePosix(forbidden, normalized)) return false;
  }
  if (repoPath && isInsidePosix(repoPath, normalized)) return false;
  for (const repo of registeredRepos) {
    if (repo && isInsidePosix(repo, normalized)) return false;
  }
  return true;
}

function windowsPath(path: string): string {
  return win32.normalize(path.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')).replace(/[\\/]+$/, '');
}

function pathKey(path: string): string {
  return /^[a-z]:[\\/]|^\\\\/i.test(path) ? windowsPath(path).toLowerCase() : posix.normalize(path).replace(/\/+$/, '');
}

async function safeWindowsDirectory(path: string, repos: ReadonlySet<string>): Promise<boolean> {
  if (!/^[a-z]:\\/i.test(path) || !MANAGED_WORKTREE_NAME_RE.test(win32.basename(path))) return false;
  const root = win32.parse(path).root;
  const segments = path.slice(root.length).split('\\');
  if (segments.length < 2 || segments.some(segment => /[.: ]$|[:*?"<>|\x00-\x1f]/.test(segment))) return false;
  const key = pathKey(path);
  for (const repo of repos) {
    const repoKey = pathKey(repo);
    if (key === repoKey || key.startsWith(repoKey + '\\') || repoKey.startsWith(key + '\\')) return false;
  }
  let current = root;
  for (const segment of segments) {
    current = win32.join(current, segment);
    const stat = await statPath(win32.toNamespacedPath(current));
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) return false;
  }
  const git = await statPath(win32.toNamespacedPath(win32.join(path, '.git')));
  return !git || (git.isFile() && !git.isSymbolicLink());
}

async function statPath(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function worktreeSelectorFromSummary(summaryJson: string | null, worktreePath: string): string {
  if (summaryJson) {
    try {
      const parsed = JSON.parse(summaryJson) as { worktreeSelector?: unknown };
      if (typeof parsed?.worktreeSelector === 'string' && parsed.worktreeSelector.trim()) {
        return parsed.worktreeSelector;
      }
    } catch {
      // Fall back to path selector.
    }
  }
  return `path:${worktreePath}`;
}

/**
 * Safely prunes settled (`done`/`failed`/`cancelled`) or superseded local `ak-*` worktrees
 * recorded in SQLite, without deleting any Git branches or touching active/latest non-terminal worktrees.
 */
export async function pruneManagedWorktrees(
  ledger: Ledger,
  options: PruneWorktreesOptions = {},
): Promise<PrunedWorktreeRecord[]> {
  const clock = options.clock ?? Date.now;
  const environment = options.environment ?? (process.platform === 'win32' ? 'win-native' : 'wsl-local');
  if (environment !== 'wsl-local' && environment !== 'win-native') return [];
  const native = environment === 'win-native';
  if (native && process.platform !== 'win32') return [];
  const registeredRepos = new Set(
    (ledger.db.prepare('SELECT repo_path AS repoPath FROM projects').all() as { repoPath: string }[])
      .map((row) => row.repoPath)
      .filter((path) => typeof path === 'string'),
  );

  // Protect the latest attempt worktree of every non-terminal task across the entire ledger.
  const protectedPaths = new Set([...options.protectedWorktrees ?? []].map(pathKey));
  const activeLatest = ledger.db.prepare(`
    SELECT e.task_id AS taskId, e.worktree_path AS worktreePath
    FROM executions e
    JOIN tasks t ON t.id = e.task_id
    WHERE e.execution_environment = ?
      AND e.worktree_path IS NOT NULL
      AND t.status NOT IN ('done', 'failed', 'cancelled')
      AND e.fencing_token = (
        SELECT MAX(e2.fencing_token) FROM executions e2
        WHERE e2.task_id = e.task_id AND e2.worktree_path IS NOT NULL
      )
  `).all(environment) as { taskId: string; worktreePath: string }[];
  for (const row of activeLatest) protectedPaths.add(pathKey(row.worktreePath));

  // Also protect any worktree currently attached to a starting/running/reverifying execution.
  const inProgress = ledger.db.prepare(`
    SELECT worktree_path AS worktreePath FROM executions
    WHERE execution_environment = ?
      AND worktree_path IS NOT NULL
      AND status IN ('starting', 'running', 'reverifying')
  `).all(environment) as { worktreePath: string }[];
  for (const row of inProgress) protectedPaths.add(pathKey(row.worktreePath));

  const rows = ledger.db.prepare(`
    SELECT e.id AS executionId, e.task_id AS taskId, e.fencing_token AS executionToken,
      e.status AS executionStatus,
      e.worktree_path AS worktreePath, e.summary_json AS summaryJson,
      t.status AS taskStatus, t.fencing_token AS taskToken, p.repo_path AS repoPath
    FROM executions e
    JOIN tasks t ON t.id = e.task_id
    JOIN projects p ON p.id = t.project_id
    WHERE e.execution_environment = ?
      AND e.worktree_path IS NOT NULL
      AND json_extract(e.summary_json, '$.workspaceKind') IS NOT 'scratch'
      AND (? IS NULL OR e.task_id = ?)
    ORDER BY e.started_at ASC, e.id ASC
  `).all(environment, options.taskId ?? null, options.taskId ?? null) as unknown as CandidateRow[];

  const alreadyPruned = new Set<string>(
    (ledger.db.prepare(`
      SELECT task_id AS taskId, json_extract(payload_json, '$.worktreePath') AS worktreePath
      FROM events WHERE event_type = 'worktree.pruned' AND (? IS NULL OR task_id = ?)
    `).all(options.taskId ?? null, options.taskId ?? null) as { taskId: string; worktreePath: string | null }[])
      .filter((row) => typeof row.worktreePath === 'string')
      .map((row) => `${row.taskId}\0${pathKey(row.worktreePath!)}`),
  );

  const seenPaths = new Set<string>();
  const pruned: PrunedWorktreeRecord[] = [];
  const reposToPrune = new Set<string>();

  for (const row of rows) {
    const normalizedPath = native ? windowsPath(row.worktreePath) : posix.normalize(row.worktreePath).replace(/\/+$/, '');
    const key = pathKey(normalizedPath);
    if (seenPaths.has(key) || protectedPaths.has(key)) continue;
    if (!native && !isSafeManagedWorktreePath(row.worktreePath, row.repoPath, registeredRepos)) continue;

    const isTerminal = TERMINAL_STATUSES.has(row.taskStatus);
    if (options.onlySupersededBelowToken !== undefined && row.executionToken >= options.onlySupersededBelowToken) {
      continue;
    }
    if (!isTerminal) {
      if (row.executionStatus === 'starting' || row.executionStatus === 'running' || row.executionStatus === 'reverifying') {
        continue;
      }
      const latestRow = ledger.db.prepare(`
        SELECT MAX(fencing_token) AS maxToken FROM executions WHERE task_id = ? AND worktree_path IS NOT NULL
      `).get(row.taskId) as { maxToken: number | null } | undefined;
      const maxToken = latestRow?.maxToken ?? row.taskToken;
      if (row.executionToken >= maxToken) continue;
    }

    if (native && !(await safeWindowsDirectory(normalizedPath, registeredRepos).catch((error: unknown) => {
      options.onError?.(error);
      return false;
    }))) continue;
    const fsPath = native ? win32.toNamespacedPath(normalizedPath) : normalizedPath;
    const stat = await statPath(fsPath).catch((error: unknown) => {
      options.onError?.(error);
      return 'error' as const;
    });
    if (stat === 'error') continue;

    const prunedKey = `${row.taskId}\0${key}`;
    if (!stat && alreadyPruned.has(prunedKey)) continue;
    if (stat && !stat.isDirectory()) continue;

    seenPaths.add(key);
    let removedDirectory = false;

    if (stat) {
      const selector = worktreeSelectorFromSummary(row.summaryJson, normalizedPath);
      if (!native && options.orca?.removeWorktree) {
        await options.orca.removeWorktree(selector, { force: true, deleteBranch: false }).catch(() => undefined);
      }
      const remaining = await statPath(fsPath).catch(() => undefined);
      if (remaining?.isDirectory()) {
        try {
          await rm(fsPath, { recursive: true, force: true, maxRetries: 3 });
        } catch (error) {
          options.onError?.(error);
          continue;
        }
      }
      const stillThere = await statPath(fsPath).catch(() => undefined);
      if (stillThere) {
        options.onError?.(new Error(`Failed to remove managed worktree directory ${normalizedPath}`));
        continue;
      }
      removedDirectory = true;
    }

    reposToPrune.add(row.repoPath);
    const reason: PrunedWorktreeRecord['reason'] = row.taskStatus === 'done'
      ? 'task_done'
      : isTerminal ? 'task_terminal' : 'superseded_attempt';
    const record: PrunedWorktreeRecord = {
      taskId: row.taskId,
      executionId: row.executionId,
      fencingToken: row.executionToken,
      repoPath: row.repoPath,
      worktreePath: normalizedPath,
      reason,
      removedDirectory,
    };
    pruned.push(record);
    alreadyPruned.add(prunedKey);
    ledger.appendEvent({
      ts: clock(),
      entityType: 'task',
      entityId: row.taskId,
      taskId: row.taskId,
      fencingToken: row.executionToken,
      eventType: 'worktree.pruned',
      payload: {
        executionId: row.executionId,
        repoPath: row.repoPath,
        worktreePath: normalizedPath,
        reason,
        removedDirectory,
      },
    });
  }

  if (reposToPrune.size) {
    await withKernelGit(options.tempRoot, async (git) => {
      for (const repoPath of reposToPrune) {
        await git.run(repoPath, ['worktree', 'prune']).catch((error: unknown) => {
          options.onError?.(error);
        });
      }
    }).catch((error: unknown) => {
      options.onError?.(error);
    });
  }

  return pruned;
}
