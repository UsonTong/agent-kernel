import { execFile } from 'node:child_process';
import { lstat, rm } from 'node:fs/promises';
import { dirname, posix, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Ledger } from '../ledger/ledger.js';
import { withKernelGit } from '../handoff/git.js';
import type { TaskStatus } from '../state/status.js';

export const MANAGED_WORKTREE_NAME_RE = /^ak-[0-9a-f-]{36}-\d+$/;
export const MANAGED_SCRATCH_NAME_RE = /^(?:[a-z0-9][a-z0-9._-]{0,31}-)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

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

export interface WorkspaceProcessInfo {
  pid: number;
  parentPid?: number;
  commandLine?: string | null;
  executablePath?: string | null;
}

export interface TerminateWorkspaceProcessesOptions {
  platform?: NodeJS.Platform;
  selfPid?: number;
  registeredRepos?: ReadonlySet<string>;
  listProcesses?: () => Promise<readonly WorkspaceProcessInfo[]>;
  killProcess?: (pid: number) => Promise<void>;
  settleDelayMs?: number;
  onError?: (error: unknown) => void;
}

export interface TerminateWorkspaceProcessesResult {
  eligible: boolean;
  matchedPids: number[];
  terminatedPids: number[];
}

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
  processCleanup?: TerminateWorkspaceProcessesOptions;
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
  terminatedOrphanProcesses: number;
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

const WIN_DRIVE_RE = /^[a-z]:[\\/]/i;

function isWindowsPathString(value: string): boolean {
  return WIN_DRIVE_RE.test(value) || /^\\\\\?\\[a-z]:\\/i.test(value);
}

function normalizeForProcessMatch(value: string, caseInsensitive: boolean): string {
  const cleaned = value
    .replace(/^\\\\\?\\UNC\\/i, '//')
    .replace(/^\\\\\?\\/, '')
    .replaceAll('\\', '/')
    .replace(/\/+$/, '');
  return caseInsensitive ? cleaned.toLowerCase() : cleaned;
}

function isManagedScratchDirectory(normalized: string, isWin: boolean): boolean {
  const pathLib = isWin ? win32 : posix;
  const base = pathLib.basename(normalized);
  if (!base || base === '.' || base === '..') return false;
  const parent = pathLib.dirname(normalized);
  if (!parent || parent === normalized) return false;
  const parentBase = pathLib.basename(parent).toLowerCase();
  if (parentBase !== 'scratch') return false;
  const grandParent = pathLib.dirname(parent);
  const grandParentBase = pathLib.basename(grandParent).toLowerCase();
  return grandParentBase === 'agent-kernel' || (base.length > 36 && MANAGED_SCRATCH_NAME_RE.test(base));
}

/**
 * Code-level guardrail: returns true ONLY when `targetPath` is an absolute kernel-managed
 * `ak-*` worktree or managed scratch directory, and never a main checkout, parent dir, or kernel dir.
 */
export function isEligibleWorkspaceForProcessCleanup(
  targetPath: string,
  registeredRepos: ReadonlySet<string> = new Set(),
): boolean {
  if (!targetPath || targetPath.includes('\0')) return false;
  const rawSegments = targetPath.split(/[\\/]/);
  if (rawSegments.some((segment) => segment === '.' || segment === '..')) return false;

  const isWin = isWindowsPathString(targetPath);
  if (isWin) {
    const normalized = windowsPath(targetPath);
    if (!/^[a-z]:\\/i.test(normalized)) return false;
    const root = win32.parse(normalized).root;
    const segments = normalized.slice(root.length).split('\\').filter(Boolean);
    if (segments.length < 2 || segments.some((segment) => /[.: ]$|[:*?"<>|\x00-\x1f]/.test(segment))) return false;
    const base = win32.basename(normalized);
    if (!MANAGED_WORKTREE_NAME_RE.test(base) && !isManagedScratchDirectory(normalized, true)) return false;
    const key = pathKey(normalized);
    for (const repo of registeredRepos) {
      if (!repo) continue;
      const repoKey = pathKey(repo);
      if (key === repoKey || key.startsWith(`${repoKey}\\`) || repoKey.startsWith(`${key}\\`)) return false;
    }
    for (const selfDir of [process.cwd(), dirname(process.execPath)]) {
      if (!selfDir || !isWindowsPathString(selfDir)) continue;
      const selfKey = pathKey(selfDir);
      if (key === selfKey || selfKey.startsWith(`${key}\\`)) return false;
    }
    return true;
  }

  if (!targetPath.startsWith('/') || targetPath.includes('\\')) return false;
  const normalized = posix.normalize(targetPath).replace(/\/+$/, '');
  if (!normalized || normalized === '/') return false;
  const base = posix.basename(normalized);
  const parent = posix.dirname(normalized);
  if (!parent || parent === '/' || parent === '/tmp' || parent === '/var/tmp') return false;
  if (rawSegments.some((segment) => segment.startsWith('systemd-private-'))) return false;
  for (const forbidden of FORBIDDEN_ROOTS) {
    if (isInsidePosix(forbidden, normalized)) return false;
  }
  if (!MANAGED_WORKTREE_NAME_RE.test(base) && !isManagedScratchDirectory(normalized, false)) return false;
  for (const repo of registeredRepos) {
    if (!repo || !repo.startsWith('/')) continue;
    if (isInsidePosix(repo, normalized) || isInsidePosix(normalized, repo)) return false;
  }
  for (const selfDir of [process.cwd(), dirname(process.execPath)]) {
    if (!selfDir || !selfDir.startsWith('/')) continue;
    if (isInsidePosix(normalized, selfDir)) return false;
  }
  return true;
}

export function extractWorktreePathFromSelector(selector: string): string | undefined {
  const trimmed = selector.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('path:')) {
    const extracted = trimmed.slice(5).trim();
    return extracted || undefined;
  }
  if (trimmed.startsWith('id:')) {
    const rest = trimmed.slice(3);
    const sep = rest.indexOf('::');
    if (sep >= 0) {
      const extracted = rest.slice(sep + 2).trim();
      return extracted || undefined;
    }
  }
  return undefined;
}

export function isBusyFsError(error: unknown): boolean {
  if (!error) return false;
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : '';
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY') return true;
  const parts: string[] = [];
  if (error instanceof Error) {
    parts.push(error.message);
    if (error.cause && typeof error.cause === 'object') {
      const cause = error.cause as { message?: unknown; stderr?: unknown; code?: unknown };
      if (typeof cause.code === 'string') parts.push(cause.code);
      if (typeof cause.message === 'string') parts.push(cause.message);
      if (typeof cause.stderr === 'string') parts.push(cause.stderr);
    }
  } else {
    parts.push(String(error));
  }
  if (typeof error === 'object' && error !== null && 'stderr' in error && typeof (error as { stderr?: unknown }).stderr === 'string') {
    parts.push((error as { stderr: string }).stderr);
  }
  const combined = parts.join('\n');
  return /\b(?:EBUSY|EPERM|EACCES|ENOTEMPTY)\b|being used by another process|access is denied|permission denied|directory not empty|device or resource busy/i.test(combined);
}

const PRE_BOUNDARY_RE = /[\s"'=;(\[,]/;
const POST_BOUNDARY_RE = /[\/\s"';,)\]=]/;

function matchesWorkspaceBoundary(candidate: string | null | undefined, needle: string, caseInsensitive: boolean): boolean {
  if (!candidate) return false;
  const haystack = normalizeForProcessMatch(candidate, caseInsensitive);
  if (!haystack || !needle) return false;
  let fromIndex = 0;
  while (fromIndex <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, fromIndex);
    if (idx < 0) return false;
    const before = idx === 0 ? '' : haystack[idx - 1]!;
    const afterIdx = idx + needle.length;
    const after = afterIdx >= haystack.length ? '' : haystack[afterIdx]!;
    const beforeOk = idx === 0
      || PRE_BOUNDARY_RE.test(before)
      || (idx >= 4 && haystack.slice(idx - 4, idx) === '//?/');
    const afterOk = afterIdx === haystack.length || POST_BOUNDARY_RE.test(after);
    if (beforeOk && afterOk) return true;
    fromIndex = idx + 1;
  }
  return false;
}

function protectedPidChain(selfPid: number, processes: readonly WorkspaceProcessInfo[]): Set<number> {
  const parentByPid = new Map<number, number>();
  for (const proc of processes) {
    if (Number.isSafeInteger(proc.pid) && proc.pid > 0 && Number.isSafeInteger(proc.parentPid) && proc.parentPid! > 0) {
      parentByPid.set(proc.pid, proc.parentPid!);
    }
  }
  const protectedPids = new Set<number>();
  let cursor: number | undefined = selfPid;
  for (let depth = 0; depth < 64 && cursor !== undefined && cursor > 0; depth += 1) {
    if (protectedPids.has(cursor)) break;
    protectedPids.add(cursor);
    const parent: number | undefined = parentByPid.get(cursor)
      ?? (depth === 0 && selfPid === process.pid && process.ppid > 0 ? process.ppid : undefined);
    cursor = parent;
  }
  return protectedPids;
}

async function defaultListProcesses(platform: NodeJS.Platform): Promise<WorkspaceProcessInfo[]> {
  if (platform === 'win32') {
    const script = '@(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine) | ConvertTo-Json -Compress';
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        timeout: 10_000,
        maxBuffer: 16 * 1024 * 1024,
      }, (error, out) => {
        if (error) reject(error);
        else resolve(String(out ?? ''));
      });
    });
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed) as unknown;
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const results: WorkspaceProcessInfo[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const item = row as { ProcessId?: unknown; ParentProcessId?: unknown; ExecutablePath?: unknown; CommandLine?: unknown };
      const pid = Number(item.ProcessId);
      if (!Number.isSafeInteger(pid) || pid <= 1) continue;
      const parentPid = Number(item.ParentProcessId);
      results.push({
        pid,
        ...(Number.isSafeInteger(parentPid) && parentPid > 0 ? { parentPid } : {}),
        commandLine: typeof item.CommandLine === 'string' ? item.CommandLine : null,
        executablePath: typeof item.ExecutablePath === 'string' ? item.ExecutablePath : null,
      });
    }
    return results;
  }

  const stdout = await new Promise<string>((resolve, reject) => {
    execFile('ps', ['-eo', 'pid=,ppid=,args='], {
      timeout: 10_000,
      maxBuffer: 8 * 1024 * 1024,
    }, (error, out) => {
      if (error) reject(error);
      else resolve(String(out ?? ''));
    });
  });
  const results: WorkspaceProcessInfo[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const parentPid = Number(match[2]);
    if (!Number.isSafeInteger(pid) || pid <= 1) continue;
    results.push({
      pid,
      ...(Number.isSafeInteger(parentPid) && parentPid > 0 ? { parentPid } : {}),
      commandLine: match[3] ?? null,
      executablePath: null,
    });
  }
  return results;
}

async function defaultKillProcess(pid: number, platform: NodeJS.Platform): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  if (platform === 'win32') {
    await new Promise<void>((resolve, reject) => {
      execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 10_000,
      }, (error, _stdout, stderr) => {
        if (!error) { resolve(); return; }
        const code = (error as { code?: unknown }).code;
        const msg = `${error.message}\n${String(stderr ?? '')}`;
        // Exit code 128 ("not found") means the process already exited (e.g. via parent tree kill).
        if (code === 128 || code === '128' || /not found|no running instance/i.test(msg)) { resolve(); return; }
        reject(error);
      });
    });
    return;
  }
  const sendSignal = (sig: NodeJS.Signals | 0): boolean => {
    try {
      process.kill(pid, sig);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw error;
    }
  };
  if (!sendSignal('SIGTERM')) return;
  const deadline = performance.now() + 300;
  while (sendSignal(0) && performance.now() < deadline) {
    await delay(25);
  }
  sendSignal('SIGKILL');
}

/**
 * Safely terminates orphan process trees whose command line or executable path references
 * a kernel-managed `ak-*` worktree or managed scratch directory. Refuses all non-managed paths
 * and always excludes the current process and its ancestor chain.
 */
export async function terminateWorkspaceProcesses(
  worktreePath: string,
  options: TerminateWorkspaceProcessesOptions = {},
): Promise<TerminateWorkspaceProcessesResult> {
  if (!isEligibleWorkspaceForProcessCleanup(worktreePath, options.registeredRepos)) {
    return { eligible: false, matchedPids: [], terminatedPids: [] };
  }
  const platform = options.platform ?? process.platform;
  const selfPid = options.selfPid ?? process.pid;
  const caseInsensitive = platform === 'win32' || isWindowsPathString(worktreePath);
  const needle = normalizeForProcessMatch(worktreePath, caseInsensitive);

  let processes: readonly WorkspaceProcessInfo[];
  try {
    processes = options.listProcesses
      ? await options.listProcesses()
      : await defaultListProcesses(platform);
  } catch (error) {
    options.onError?.(error);
    return { eligible: true, matchedPids: [], terminatedPids: [] };
  }

  const protectedPids = protectedPidChain(selfPid, processes);
  const matchedPids: number[] = [];
  const seen = new Set<number>();
  for (const proc of processes) {
    if (!Number.isSafeInteger(proc.pid) || proc.pid <= 1) continue;
    if (protectedPids.has(proc.pid) || seen.has(proc.pid)) continue;
    if (
      matchesWorkspaceBoundary(proc.commandLine, needle, caseInsensitive)
      || matchesWorkspaceBoundary(proc.executablePath, needle, caseInsensitive)
    ) {
      seen.add(proc.pid);
      matchedPids.push(proc.pid);
    }
  }

  if (!matchedPids.length) {
    return { eligible: true, matchedPids: [], terminatedPids: [] };
  }

  const killFn = options.killProcess ?? ((pid: number) => defaultKillProcess(pid, platform));
  const terminatedPids: number[] = [];
  for (const pid of matchedPids) {
    try {
      await killFn(pid);
      terminatedPids.push(pid);
    } catch (error) {
      options.onError?.(error);
    }
  }

  const settleDelayMs = options.settleDelayMs ?? (platform === 'win32' ? 250 : 50);
  if (terminatedPids.length > 0 && settleDelayMs > 0) {
    await delay(settleDelayMs);
  }

  return { eligible: true, matchedPids, terminatedPids };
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
    let terminatedOrphanProcesses = 0;

    if (stat) {
      const cleanupOptions: TerminateWorkspaceProcessesOptions = {
        registeredRepos,
        ...(options.onError ? { onError: options.onError } : {}),
        ...(options.processCleanup ?? {}),
      };
      const preCleanup = await terminateWorkspaceProcesses(normalizedPath, cleanupOptions);
      terminatedOrphanProcesses += preCleanup.terminatedPids.length;

      const selector = worktreeSelectorFromSummary(row.summaryJson, normalizedPath);
      if (!native && options.orca?.removeWorktree) {
        try {
          await options.orca.removeWorktree(selector, { force: true, deleteBranch: false });
        } catch (error) {
          if (isBusyFsError(error)) {
            const retryCleanup = await terminateWorkspaceProcesses(normalizedPath, cleanupOptions);
            terminatedOrphanProcesses += retryCleanup.terminatedPids.length;
            await options.orca.removeWorktree(selector, { force: true, deleteBranch: false }).catch(() => undefined);
          }
        }
      }
      const remaining = await statPath(fsPath).catch(() => undefined);
      if (remaining?.isDirectory()) {
        try {
          await rm(fsPath, { recursive: true, force: true, maxRetries: 3 });
        } catch (error) {
          if (isBusyFsError(error)) {
            const retryCleanup = await terminateWorkspaceProcesses(normalizedPath, cleanupOptions);
            terminatedOrphanProcesses += retryCleanup.terminatedPids.length;
            try {
              await rm(fsPath, { recursive: true, force: true, maxRetries: 3 });
            } catch (retryError) {
              options.onError?.(retryError);
              continue;
            }
          } else {
            options.onError?.(error);
            continue;
          }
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
      terminatedOrphanProcesses,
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
        terminatedOrphanProcesses,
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
