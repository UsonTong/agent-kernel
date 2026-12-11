import { execFile, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export type WatchdogTimeout = 'no_output_timeout' | 'total_timeout';

export interface WatchdogOptions {
  noOutputTimeoutMs: number;
  maxTotalDurationMs: number;
  graceMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface WatchdogResult {
  pid: number;
  code: number | null;
  signal: NodeJS.Signals | null;
  reason: WatchdogTimeout | null;
  failureClass: 'stalled' | null;
  stdout: string;
  stderr: string;
}

function validMs(value: number, label: string, minimum = 1): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > 2_147_483_647) throw new RangeError(`Invalid ${label}`);
}

function signal(pid: number, sig: NodeJS.Signals | 0): boolean {
  try {
    process.kill(pid, sig);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

/** Only pass the PID of an owned process started in its own group. */
export async function killProcessGroup(pid: number, graceMs = 500): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid < 2 || pid === process.pid) throw new RangeError('Invalid owned process ID');
  validMs(graceMs, 'graceMs', 0);
  if (process.platform === 'win32') {
    await new Promise<void>((resolve, reject) => {
      execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }, (error) => {
        if (!error) resolve();
        else reject(new Error(`Could not terminate the Windows process tree rooted at ${pid}`, { cause: error }));
      });
    });
    return;
  }
  if (!signal(-pid, 'SIGTERM')) return;
  const deadline = performance.now() + graceMs;
  while (signal(-pid, 0) && performance.now() < deadline) await delay(Math.min(25, Math.max(1, deadline - performance.now())));
  if (!signal(-pid, 'SIGKILL')) return;
  const hardDeadline = performance.now() + 3000;
  while (signal(-pid, 0)) {
    if (performance.now() >= hardDeadline) throw new Error(`Process group ${pid} still exists after SIGKILL`);
    await delay(25);
  }
}

export async function runWithWatchdog(file: string, argv: readonly string[], options: WatchdogOptions): Promise<WatchdogResult> {
  validMs(options.noOutputTimeoutMs, 'noOutputTimeoutMs');
  validMs(options.maxTotalDurationMs, 'maxTotalDurationMs');
  validMs(options.graceMs ?? 500, 'graceMs', 0);
  const child = spawn(file, [...argv], { cwd: options.cwd, env: options.env, detached: process.platform !== 'win32',
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const pid = child.pid;
  let reason: WatchdogTimeout | null = null;
  let cleanup: Promise<void> | undefined;
  let idle: NodeJS.Timeout;
  let stdout: Buffer = Buffer.alloc(0);
  let stderr: Buffer = Buffer.alloc(0);
  const stop = (why: WatchdogTimeout): void => {
    if (cleanup || pid === undefined) return;
    reason = why;
    cleanup = killProcessGroup(pid, options.graceMs);
    // Observe cleanup promptly even if a descendant still holds one of the pipes.
    void cleanup.catch(() => { child.stdout.destroy(); child.stderr.destroy(); });
  };
  const resetIdle = () => {
    clearTimeout(idle);
    idle = setTimeout(() => stop('no_output_timeout'), options.noOutputTimeoutMs);
  };
  const total = setTimeout(() => stop('total_timeout'), options.maxTotalDurationMs);
  const recent = (prior: Buffer, chunk: Buffer): Buffer => Buffer.concat([prior, chunk]).subarray(-65_536);
  try {
    resetIdle();
    child.stdout.on('data', (chunk: Buffer) => {
      if (!cleanup) resetIdle();
      stdout = recent(stdout, chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (!cleanup) resetIdle();
      stderr = recent(stderr, chunk);
    });
    const terminal = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, stoppedBy) => resolve({ code, signal: stoppedBy }));
    });
    const result = await terminal;
    if (pid === undefined) throw new Error('The watchdog process failed to start');
    if (cleanup) await cleanup;
    else if (process.platform !== 'win32' && signal(-pid, 0)) await killProcessGroup(pid, options.graceMs);
    return { pid, ...result, reason, failureClass: reason ? 'stalled' : null,
      stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8') };
  } finally {
    clearTimeout(total);
    clearTimeout(idle!);
  }
}
