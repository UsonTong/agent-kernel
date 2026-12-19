import { spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, statSync, writeFileSync, lstatSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { guidance } from '../src/autopilot/token-budget.js';
import { constants } from 'node:os';

// Only expose a log line number. Never reflect a diagnostic, path or command.
function locate(log: string) {
  const fd = openSync(log, 'r');
  const buf = Buffer.alloc(65536);
  let line = 1, carry = '';
  try {
    for (;;) {
      const size = readSync(fd, buf, 0, buf.length, null);
      if (!size) return null;
      const parts = (carry + buf.toString('latin1', 0, size)).split('\n');
      carry = parts.at(-1)!.slice(-32);
      for (const part of parts) {
        if (/\b(?:[a-z]*error|fail(?:ed|ure)?|fatal|not ok)\b/i.test(part)) return line;
        line++;
      }
      line--;
    }
  } finally { closeSync(fd); }
}

async function main() {
  const [duration, separator, file, ...args] = process.argv.slice(2);
  const timeout = Number(duration);
  if (!file || separator !== '--' || !Number.isInteger(timeout) || timeout <= 0 || timeout > 2147483647)
    throw new Error();
  const base = join(homedir(), '.agent-kernel-logs');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  if (lstatSync(base).isSymbolicLink()) throw new Error();
  const dir = mkdtempSync(join(base, 'run-'));
  const log = join(dir, 'output.log');
  const fd = openSync(log, 'wx', 0o600);
  const windows = process.platform === 'win32';
  const started = Date.now();
  const child = spawn(file, args, { stdio: ['ignore', fd, fd], windowsHide: true, detached: !windows });
  closeSync(fd);
  let reason = 'exit';
  const stop = (kind: string) => {
    if (reason !== 'exit' || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
    reason = kind;
    if (windows) {
      const kill = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore', timeout: 5000 });
      if (kill.status !== 0) child.kill('SIGKILL');
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
  };
  const timer = setTimeout(() => stop('timeout'), timeout);
  const pulse = setInterval(() => console.error(JSON.stringify({
    runningMs: Date.now() - started, bytes: statSync(log).size,
  })), 60000);
  process.once('SIGINT', () => stop('interrupt'));
  process.once('SIGTERM', () => stop('cancel'));
  if (process.env.KERNEL_CANCEL_STDIN === '1') {
    process.stdin.once('data', data => { if (String(data).trim() === 'cancel') stop('cancel'); });
  }
  child.once('error', () => { reason = 'launch'; });
  child.once('close', (code, signal) => {
    clearTimeout(timer);
    clearInterval(pulse);
    if (process.env.KERNEL_CANCEL_STDIN === '1') process.stdin.pause();
    const status = reason === 'timeout' ? 124 : reason === 'interrupt' ? 130 : reason === 'cancel' ? 143
      : reason === 'launch' ? 127 : code ?? (signal ? 128 + constants.signals[signal] : 1);
    const guide = guidance(Number(process.env.KERNEL_SESSION_TOKENS), process.env.KERNEL_SAFE_POINT === '1' && status === 0);
    const firstError = status ? locate(log) : null;
    const evidence = { status, reason, code, signal, bytes: statSync(log).size, elapsedMs: Date.now() - started, firstError };
    writeFileSync(join(dir, 'result.json'), JSON.stringify(evidence), { mode: 0o600 });
    if (guide.handoff) {
      writeFileSync(join(dir, 'handoff.json'), JSON.stringify({
        phase: 'command', completed: status === 0, evidence, risk: status ? reason : 'review-required',
        next: status ? 'diagnose-local-log' : 'verify-remaining-criteria', ...guide,
      }), { mode: 0o600 });
    }
    const summary = JSON.stringify({ ...evidence, run: dir.slice(-10), ...(guide.suggestNewSession ? { switch: true } : {}) });
    const compact = JSON.stringify({ status, reason, run: dir.slice(-10), firstError, switch: guide.suggestNewSession });
    console.log(summary.length <= guide.maxChars ? summary : compact);
    process.exitCode = status;
  });
}
main().catch(() => { console.error('local runner unavailable'); process.exitCode = 125; });
