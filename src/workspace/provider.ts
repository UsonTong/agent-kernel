import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { defaultScratchBaseDir, type WorkspaceKind } from '../v2/workflow-modes.js';

const execFileAsync = promisify(execFile);

export interface WorkspacePrepareRequest {
  taskId: string;
  projectId: string;
  workspaceKind: WorkspaceKind;
  repoPath?: string;
  baseBranch?: string;
  branchName?: string;
  cwd?: string;
  baseDir?: string;
  readOnly?: boolean;
}

export interface PreparedWorkspace {
  kind: WorkspaceKind;
  path: string;
  repoPath?: string;
  branch?: string;
  snapshotRef?: string;
  baseCommit?: string;
  readOnly?: boolean;
  rollback?: () => Promise<void>;
  cleanup?: () => Promise<void>;
}

export interface WorkspaceProvider {
  readonly kind: WorkspaceKind;
  prepare(request: WorkspacePrepareRequest): Promise<PreparedWorkspace>;
}

function sanitizeSegment(value: string): string {
  const cleaned = value.trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`Invalid workspace identifier segment: ${value}`);
  }
  return cleaned;
}

export function defaultWorktreesBaseDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.KERNEL_WORKTREES_DIR?.trim()) return env.KERNEL_WORKTREES_DIR.trim();
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local');
    return join(localAppData, 'agent-kernel', 'worktrees');
  }
  return join(homedir(), '.local', 'share', 'agent-kernel', 'worktrees');
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  return String(stdout).trim();
}

export function snapshotRefName(taskId: string): string {
  return `refs/ak-snapshots/${sanitizeSegment(taskId)}`;
}

/**
 * Native Git worktree provider (Windows + Linux, zero WSL mirror sync).
 * Creates an isolated worktree directly from the real repository and records a lightweight
 * rollback snapshot ref (`refs/ak-snapshots/<taskId>`) before any edits occur.
 */
export class GitWorktreeWorkspaceProvider implements WorkspaceProvider {
  readonly kind = 'git-worktree' as const;

  constructor(private readonly defaultBaseDir?: string) {}

  async prepare(request: WorkspacePrepareRequest): Promise<PreparedWorkspace> {
    if (!request.repoPath?.trim()) {
      throw new Error('git-worktree workspace requires repoPath');
    }
    const repoPath = resolve(request.repoPath);
    if (!existsSync(repoPath)) {
      throw new Error(`Repository path does not exist: ${repoPath}`);
    }

    const safeProject = sanitizeSegment(request.projectId);
    const safeTask = sanitizeSegment(request.taskId);
    const baseDir = resolve(request.baseDir ?? this.defaultBaseDir ?? defaultWorktreesBaseDir());
    const projectDir = join(baseDir, safeProject);
    const worktreePath = join(projectDir, safeTask);
    await mkdir(projectDir, { recursive: true });

    const baseTarget = request.baseBranch?.trim() || 'HEAD';
    const baseCommit = await runGit(repoPath, ['rev-parse', '--verify', `${baseTarget}^{commit}`]);
    const snapshotRef = snapshotRefName(request.taskId);
    await runGit(repoPath, ['update-ref', snapshotRef, baseCommit]);

    const branch = request.branchName?.trim() || `ak/${safeTask}`;
    if (existsSync(worktreePath)) {
      await runGit(repoPath, ['worktree', 'remove', '--force', worktreePath]).catch(() => undefined);
      await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
    }

    const branchExists = await runGit(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
      .then(() => true)
      .catch(() => false);
    if (branchExists) {
      await runGit(repoPath, ['worktree', 'add', worktreePath, branch]);
    } else {
      await runGit(repoPath, ['worktree', 'add', '-b', branch, worktreePath, baseCommit]);
    }

    return {
      kind: 'git-worktree',
      path: worktreePath,
      repoPath,
      branch,
      snapshotRef,
      baseCommit,
      readOnly: false,
      rollback: async () => {
        const snapCommit = await runGit(repoPath, ['rev-parse', '--verify', `${snapshotRef}^{commit}`]);
        await runGit(worktreePath, ['reset', '--hard', snapCommit]);
        await runGit(worktreePath, ['clean', '-fd']);
      },
      cleanup: async () => {
        await runGit(repoPath, ['worktree', 'remove', '--force', worktreePath]).catch(() => undefined);
        await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  }
}

/**
 * First-class scratch workspace for non-coding / zero-Git tasks.
 * The reconciler owns retention after completion or cancellation.
 */
export class ScratchWorkspaceProvider implements WorkspaceProvider {
  readonly kind = 'scratch' as const;

  constructor(private readonly defaultBaseDir?: string) {}

  pathFor(request: WorkspacePrepareRequest): string {
    const safeTask = sanitizeSegment(request.taskId);
    const baseDir = resolve(request.baseDir ?? this.defaultBaseDir ?? defaultScratchBaseDir());
    return join(baseDir, safeTask);
  }

  async prepare(request: WorkspacePrepareRequest): Promise<PreparedWorkspace> {
    const scratchPath = this.pathFor(request);
    await mkdir(scratchPath, { recursive: true });
    return {
      kind: 'scratch',
      path: scratchPath,
      readOnly: false,
    };
  }
}

const FORBIDDEN_HOST_PREFIXES = ['/srv/kernel', '/etc', '/root'];

/**
 * Read-only / ops host workspace backed by an explicit directory (guarded by policy redlines).
 */
export class HostWorkspaceProvider implements WorkspaceProvider {
  readonly kind = 'host' as const;

  async prepare(request: WorkspacePrepareRequest): Promise<PreparedWorkspace> {
    const rawCwd = request.cwd?.trim() || request.repoPath?.trim();
    if (!rawCwd) throw new Error('host workspace requires cwd or repoPath');
    const normalizedPosix = rawCwd.replaceAll('\\', '/').toLowerCase();
    if (FORBIDDEN_HOST_PREFIXES.some((prefix) => normalizedPosix === prefix || normalizedPosix.startsWith(`${prefix}/`))) {
      throw new Error(`Host workspace path is forbidden: ${rawCwd}`);
    }
    const targetPath = resolve(rawCwd);
    if (!existsSync(targetPath) || !statSync(targetPath).isDirectory()) {
      throw new Error(`Host workspace directory does not exist: ${targetPath}`);
    }
    return {
      kind: 'host',
      path: targetPath,
      readOnly: request.readOnly ?? true,
    };
  }
}

/**
 * Explicit opt-in WSL2 sandbox plugin (L1 compatibility backend; no longer the default).
 */
export class WslSandboxWorkspaceProvider implements WorkspaceProvider {
  readonly kind = 'wsl-sandbox' as const;

  async prepare(request: WorkspacePrepareRequest): Promise<PreparedWorkspace> {
    const path = request.cwd?.trim() || request.repoPath?.trim();
    if (!path) throw new Error('wsl-sandbox workspace requires repoPath or cwd');
    return {
      kind: 'wsl-sandbox',
      path,
      ...(request.repoPath ? { repoPath: request.repoPath } : {}),
      ...(request.baseBranch ? { branch: request.baseBranch } : {}),
      readOnly: request.readOnly ?? false,
    };
  }
}

export class WorkspaceManager {
  private readonly providers = new Map<WorkspaceKind, WorkspaceProvider>();

  constructor(options: { worktreesDir?: string; scratchDir?: string; providers?: readonly WorkspaceProvider[] } = {}) {
    const defaults: WorkspaceProvider[] = [
      new GitWorktreeWorkspaceProvider(options.worktreesDir),
      new ScratchWorkspaceProvider(options.scratchDir),
      new HostWorkspaceProvider(),
      new WslSandboxWorkspaceProvider(),
    ];
    for (const provider of [...defaults, ...(options.providers ?? [])]) {
      this.providers.set(provider.kind, provider);
    }
  }

  register(provider: WorkspaceProvider): void {
    this.providers.set(provider.kind, provider);
  }

  get(kind: WorkspaceKind): WorkspaceProvider {
    const provider = this.providers.get(kind);
    if (!provider) throw new Error(`Unsupported workspace provider kind: ${kind}`);
    return provider;
  }

  prepare(request: WorkspacePrepareRequest): Promise<PreparedWorkspace> {
    return this.get(request.workspaceKind).prepare(request);
  }
}

export function ensureWorkspaceDirs(worktreesDir: string, scratchDir: string): void {
  mkdirSync(worktreesDir, { recursive: true });
  mkdirSync(scratchDir, { recursive: true });
}
