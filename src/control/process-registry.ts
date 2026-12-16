import { execFile, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export type ProcessKind = 'execution' | 'verify' | 'review';

export interface RegisteredProcessInput {
  id?: string;
  taskId: string;
  kind: ProcessKind;
  pid?: number;
  pgid?: number;
  child?: ChildProcess;
  worktreePath?: string;
  dispatchId?: string;
  abortController?: AbortController;
  onProtocolCancel?: () => Promise<void> | void;
  startedAt?: number;
}

export interface RegisteredProcess {
  id: string;
  taskId: string;
  kind: ProcessKind;
  pid: number | undefined;
  pgid: number | undefined;
  child: ChildProcess | undefined;
  worktreePath: string | undefined;
  dispatchId: string | undefined;
  abortController: AbortController | undefined;
  onProtocolCancel: (() => Promise<void> | void) | undefined;
  startedAt: number;
}

export interface TerminateTaskOptions {
  kinds?: readonly ProcessKind[];
  worktreePaths?: readonly string[];
  onProtocolCancel?: () => Promise<void> | void;
  /** Elapsed ms from T=0 before Stage 1 (SIGTERM). Default 2500ms. */
  stage1AtMs?: number;
  /** Elapsed ms from T=0 before Stage 2 (SIGKILL / taskkill /T /F). Default 5000ms (leaves 1.5s headroom inside the 6.5s SLA). */
  stage2AtMs?: number;
  /** Max wait after Stage 2 force kill for OS reap confirmation. Default 600ms. */
  hardWaitMs?: number;
}

export interface TerminationReport {
  terminatedPids: number[];
  indexLockCleaned: boolean;
  worktreePreserved: boolean;
  elapsedMs: number;
  stagesExecuted: number[];
}

function signalPid(target: number, sig: NodeJS.Signals | 0): boolean {
  try {
    process.kill(target, sig);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    return false;
  }
}

function readLinuxProcStat(pid: number): { state: string; pgrp: number } | null {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = raw.lastIndexOf(')');
    if (closeParen === -1) return null;
    const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
    const state = fields[0];
    const pgrp = Number(fields[2]);
    if (!state || !Number.isInteger(pgrp)) return null;
    return { state, pgrp };
  } catch {
    return null;
  }
}

function collectLinuxGroupPids(pgid: number, fallbackPid?: number): number[] {
  const found = new Set<number>();
  try {
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid) continue;
      const stat = readLinuxProcStat(pid);
      if (!stat || stat.state === 'Z' || stat.state === 'X') continue;
      if (stat.pgrp === pgid) found.add(pid);
    }
  } catch {
    // Fallback if /proc is unavailable.
  }
  if (fallbackPid !== undefined && fallbackPid !== process.pid && !found.has(fallbackPid)) {
    const stat = readLinuxProcStat(fallbackPid);
    if (stat && stat.state !== 'Z' && stat.state !== 'X') found.add(fallbackPid);
  }
  return [...found];
}

function isProcessAlive(pid: number, pgid?: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 2 || pid === process.pid) return false;
  if (process.platform === 'linux') {
    const groupId = pgid ?? pid;
    return collectLinuxGroupPids(groupId, pid).length > 0;
  }
  if (process.platform !== 'win32') {
    const groupId = pgid ?? pid;
    return signalPid(-groupId, 0) || signalPid(pid, 0);
  }
  return signalPid(pid, 0);
}

function execTaskkill(args: readonly string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolveDone) => {
    execFile('taskkill.exe', [...args], { windowsHide: true, timeout: timeoutMs }, (error, stdout, stderr) => {
      resolveDone({ ok: !error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

function parseTaskkillPids(output: string): number[] {
  const pids = new Set<number>();
  for (const match of output.matchAll(/PID[^\d]{0,12}(\d+)/gi)) {
    const pid = Number(match[1]);
    if (Number.isSafeInteger(pid) && pid >= 2 && pid !== process.pid) pids.add(pid);
  }
  return [...pids];
}

async function sendGentleStop(pid: number, pgid: number | undefined, timeoutMs: number): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid < 2 || pid === process.pid) return;
  if (process.platform === 'win32') {
    await execTaskkill(['/PID', String(pid), '/T'], Math.min(timeoutMs, 1500));
    return;
  }
  const groupId = pgid ?? pid;
  if (!signalPid(-groupId, 'SIGINT')) {
    signalPid(pid, 'SIGINT');
  }
}

async function sendTermStop(pid: number, pgid: number | undefined, timeoutMs: number): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid < 2 || pid === process.pid) return;
  if (process.platform === 'win32') {
    await execTaskkill(['/PID', String(pid), '/T'], Math.min(timeoutMs, 1500));
    return;
  }
  const groupId = pgid ?? pid;
  if (!signalPid(-groupId, 'SIGTERM')) {
    signalPid(pid, 'SIGTERM');
  }
}

async function sendForceKill(pid: number, pgid: number | undefined, killedPids: Set<number>): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid < 2 || pid === process.pid) return;
  if (process.platform === 'win32') {
    const res = await execTaskkill(['/PID', String(pid), '/T', '/F'], 5000);
    killedPids.add(pid);
    for (const parsed of parseTaskkillPids(`${res.stdout}\n${res.stderr}`)) {
      killedPids.add(parsed);
    }
    return;
  }
  const groupId = pgid ?? pid;
  if (process.platform === 'linux') {
    for (const member of collectLinuxGroupPids(groupId, pid)) {
      killedPids.add(member);
      signalPid(member, 'SIGKILL');
    }
  }
  killedPids.add(pid);
  signalPid(-groupId, 'SIGKILL');
  signalPid(pid, 'SIGKILL');
}

function resolveGitIndexLockPath(worktreePath: string): string | null {
  const dotGit = join(worktreePath, '.git');
  if (!existsSync(dotGit)) return null;
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) {
      return join(dotGit, 'index.lock');
    }
    if (st.isFile()) {
      const content = readFileSync(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+)$/im.exec(content);
      if (!match?.[1]) return null;
      const rawDir = match[1].trim();
      const gitDir = isAbsolute(rawDir) ? rawDir : resolve(worktreePath, rawDir);
      return join(gitDir, 'index.lock');
    }
  } catch {
    return null;
  }
  return null;
}

export async function cleanupWorktreeIndexLocks(worktreePaths: readonly string[]): Promise<{
  indexLockCleaned: boolean;
  worktreePreserved: boolean;
}> {
  const unique = [...new Set(worktreePaths.filter((p) => Boolean(p?.trim())).map((p) => resolve(p)))];
  let indexLockCleaned = false;
  let existingCount = 0;

  for (const wt of unique) {
    if (!existsSync(wt)) continue;
    existingCount += 1;
    const lockPath = resolveGitIndexLockPath(wt);
    if (lockPath && existsSync(lockPath)) {
      try {
        await rm(lockPath, { force: true });
        indexLockCleaned = true;
      } catch {
        // Best-effort idempotent cleanup.
      }
    }
  }

  return {
    indexLockCleaned,
    worktreePreserved: unique.length === 0 ? true : existingCount > 0,
  };
}

export class ProcessRegistry {
  private readonly entries = new Map<string, RegisteredProcess>();

  register(input: RegisteredProcessInput): () => void {
    const id = input.id ?? randomUUID();
    const pid = input.pid ?? input.child?.pid;
    const pgid = input.pgid ?? (process.platform !== 'win32' ? pid : undefined);
    const entry: RegisteredProcess = {
      id,
      taskId: input.taskId,
      kind: input.kind,
      pid,
      pgid,
      child: input.child,
      worktreePath: input.worktreePath,
      dispatchId: input.dispatchId,
      abortController: input.abortController,
      onProtocolCancel: input.onProtocolCancel,
      startedAt: input.startedAt ?? Date.now(),
    };
    this.entries.set(id, entry);
    return () => {
      this.entries.delete(id);
    };
  }

  getByTask(taskId: string, kinds?: readonly ProcessKind[]): RegisteredProcess[] {
    const allowed = kinds ? new Set(kinds) : null;
    return [...this.entries.values()].filter((entry) =>
      entry.taskId === taskId && (!allowed || allowed.has(entry.kind)));
  }

  listAll(): RegisteredProcess[] {
    return [...this.entries.values()];
  }

  /**
   * Deterministic 3-stage process-group termination (total budget <= 6.5s):
   * - Stage 0 (T=0s): Protocol cancel + abort + gentle stop signal
   * - Stage 1 (T~3s): SIGTERM to process group (gentle tree stop on Windows)
   * - Stage 2 (T~6s): SIGKILL to process group / taskkill /PID <pid> /T /F on Windows
   * Followed by idempotent .git/index.lock cleanup while preserving all workspace edits.
   */
  async terminateTask(taskId: string, options: TerminateTaskOptions = {}): Promise<TerminationReport> {
    const started = performance.now();
    const stage1AtMs = options.stage1AtMs ?? 2500;
    const stage2AtMs = options.stage2AtMs ?? 5000;
    const hardWaitMs = options.hardWaitMs ?? 600;

    const matched = this.getByTask(taskId, options.kinds);
    const allWorktrees = [
      ...(options.worktreePaths ?? []),
      ...matched.map((entry) => entry.worktreePath).filter((p): p is string => Boolean(p)),
    ];

    const killedPids = new Set<number>();
    const stagesExecuted: number[] = [];

    const trackedTargets = matched.filter((entry): entry is RegisteredProcess & { pid: number } =>
      typeof entry.pid === 'number' && Number.isSafeInteger(entry.pid) && entry.pid >= 2 && entry.pid !== process.pid);

    const snapshotAlivePids = (): void => {
      for (const target of trackedTargets) {
        if (process.platform === 'linux') {
          for (const member of collectLinuxGroupPids(target.pgid ?? target.pid, target.pid)) {
            killedPids.add(member);
          }
        } else if (isProcessAlive(target.pid, target.pgid)) {
          killedPids.add(target.pid);
        }
      }
    };

    const anyAlive = (): boolean => trackedTargets.some((target) => isProcessAlive(target.pid, target.pgid));

    const waitUntilDeadOr = async (deadlineMs: number): Promise<boolean> => {
      while (performance.now() - started < deadlineMs) {
        if (!anyAlive()) return true;
        const remaining = deadlineMs - (performance.now() - started);
        if (remaining <= 0) break;
        await delay(Math.min(40, Math.max(5, Math.floor(remaining))));
      }
      return !anyAlive();
    };

    snapshotAlivePids();

    // Stage 0 (T=0s): Abort controllers, protocol-level cancels, and gentle stop signals.
    stagesExecuted.push(0);
    for (const entry of matched) {
      try { entry.abortController?.abort(); } catch { /* ignore */ }
    }

    const protocolCancels: Promise<unknown>[] = [];
    if (options.onProtocolCancel) {
      protocolCancels.push(Promise.resolve().then(() => options.onProtocolCancel!()).catch(() => undefined));
    }
    for (const entry of matched) {
      if (entry.onProtocolCancel) {
        protocolCancels.push(Promise.resolve().then(() => entry.onProtocolCancel!()).catch(() => undefined));
      }
    }
    if (protocolCancels.length) {
      await Promise.race([
        Promise.allSettled(protocolCancels),
        delay(Math.min(1500, Math.max(100, stage1AtMs / 2))),
      ]);
    }

    if (anyAlive()) {
      await Promise.allSettled(
        trackedTargets
          .filter((target) => isProcessAlive(target.pid, target.pgid))
          .map((target) => sendGentleStop(target.pid, target.pgid, stage1AtMs)),
      );
      await waitUntilDeadOr(stage1AtMs);
    }

    // Stage 1 (T~3s): SIGTERM to entire process group (gentle tree stop on Windows).
    if (anyAlive()) {
      stagesExecuted.push(1);
      snapshotAlivePids();
      await Promise.allSettled(
        trackedTargets
          .filter((target) => isProcessAlive(target.pid, target.pgid))
          .map((target) => sendTermStop(target.pid, target.pgid, Math.max(500, stage2AtMs - stage1AtMs))),
      );
      await waitUntilDeadOr(stage2AtMs);
    }

    // Stage 2 (T~6s): Forceful SIGKILL / taskkill /PID <pid> /T /F.
    if (anyAlive()) {
      stagesExecuted.push(2);
      snapshotAlivePids();
      await Promise.allSettled(
        trackedTargets
          .filter((target) => isProcessAlive(target.pid, target.pgid))
          .map((target) => sendForceKill(target.pid, target.pgid, killedPids)),
      );
      await waitUntilDeadOr(performance.now() - started + hardWaitMs);
    }

    // Unregister terminated entries.
    for (const entry of matched) {
      this.entries.delete(entry.id);
    }

    // Idempotent cleanup of .git/index.lock without deleting any working tree edits.
    const { indexLockCleaned, worktreePreserved } = await cleanupWorktreeIndexLocks(allWorktrees);

    const elapsedMs = Math.max(0, Math.round(performance.now() - started));
    return {
      terminatedPids: [...killedPids].sort((a, b) => a - b),
      indexLockCleaned,
      worktreePreserved,
      elapsedMs,
      stagesExecuted,
    };
  }
}
