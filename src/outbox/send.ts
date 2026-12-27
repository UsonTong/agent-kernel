import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { resolveOrcaBin } from '../runtime/windows-native.js';

export interface Notification {
  target: string;
  subject: string;
  body: string;
}

const diagnostics = {
  NO_ACTIVE_SENDER_TERMINAL: '无法识别 Orca 发送端',
  INVALID_TARGET: '通知目标无效',
  CONFIG_ERROR: '通知参数或配置无效',
  ENOENT_BINARY: '找不到 Orca 可执行文件',
  ENOENT_CWD: '通知工作目录不存在',
  TIMEOUT: 'Orca 发送超时',
  ECONNREFUSED: 'Orca 连接被拒绝',
  EXIT_NONZERO: 'Orca 发送进程异常退出',
  SEND_ERROR: '通知发送失败',
};

export class DeliveryError extends Error {
  constructor(readonly code: keyof typeof diagnostics, detail = '') {
    super((diagnostics[code] + (detail ? '：' + detail : '')).slice(0, 240));
  }
}

function firstDiagnostic(output: string, secret?: string) {
  const line = stripVTControlCharacters(output).trim().split(/[\r\n\u2028\u2029]/, 1)[0] ?? '';
  // Mask before truncating. Paths and credentials can include spaces, so discard the remaining suffix.
  return (secret ? line.replaceAll(secret, '[redacted]') : line)
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\b(?:bearer|[\w-]{0,64}(?:token|password|secret|api[_-]?key|authorization))\b["']?[:= ].*$/i, '[redacted]')
    .replace(/(?:[a-z]:|~|\.\.?)?[\\/].*$/i, '[redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]');
}

function checkPaths(bin: string, cwd: string) {
  if (!existsSync(cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new DeliveryError('ENOENT_CWD');
  if ((isAbsolute(bin) || /[\\/]/.test(bin)) && !existsSync(bin)) throw new DeliveryError('ENOENT_BINARY');
}

export function isNotificationTarget(target: string): boolean {
  return /^bot:[\p{L}\p{M}\p{N}_.-]+$/u.test(target);
}

export async function sendNotification(message: Notification, env = process.env, cwd = tmpdir(), timeout = 30_000) {
  const { target, subject } = message;
  if (!isNotificationTarget(target)) throw new DeliveryError('INVALID_TARGET');
  const command = resolveOrcaBin(env);
  const bin = /[\\/]/.test(command) ? resolve(command) : command;
  checkPaths(bin, cwd);
  const file = join(cwd, 'kernel-notify-' + randomUUID() + '.txt');
  const from = env.KERNEL_NOTIFY_FROM?.trim() || 'agent-kernel';
  if (!/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.:-]*$/u.test(from)) throw new DeliveryError('CONFIG_ERROR');
  const args = ['orchestration', 'send', '--from', from, '--to', target, '--type', 'handoff', '--subject', subject, '--body-file', file];
  const batch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
  if (batch && [bin, ...args].some(arg => /["%\r\n\0]/.test(arg))) throw new DeliveryError('CONFIG_ERROR');
  const executable = batch ? env.ComSpec || join(env.SystemRoot || process.env.SystemRoot!, 'System32', 'cmd.exe') : bin;
  // Only fixed subjects and validated arguments enter cmd. The body never passes through a shell.
  const argv = batch ? ['/d', '/v:off', '/s', '/c', '"' + [bin, ...args].map(arg => '"' + arg + '"').join(' ') + '"'] : args;
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !/^(KERNEL_|ORCA_|AGENT_KERNEL_)/i.test(name)));
  const secret = env.KERNEL_TOKEN;
  try {
    writeFileSync(file, secret ? message.body.replaceAll(secret, '[redacted]') : message.body, { flag: 'wx', mode: 0o600 });
    await new Promise<void>((accept, reject) => {
      let expired = false;
      const child = execFile(executable, argv, { cwd, env: childEnv, windowsHide: true, windowsVerbatimArguments: batch,
        timeout: batch ? timeout + 5000 : timeout, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 }, (error, stdout, stderr) => {
        clearTimeout(timer);
        if (expired) { reject(new DeliveryError('TIMEOUT')); return; }
        if (!error) { accept(); return; }
        const diagnostic = stderr + '\n' + stdout;
        const code = error.code === 'ENOENT' ? (existsSync(cwd) ? 'ENOENT_BINARY' : 'ENOENT_CWD')
          : error.killed ? 'TIMEOUT'
          : /no_active_sender_terminal/i.test(diagnostic) ? 'NO_ACTIVE_SENDER_TERMINAL'
          : /invalid[ _-]target|unknown target/i.test(diagnostic) ? 'INVALID_TARGET'
          : /invalid[ _-]argument|config_error|unknown option/i.test(diagnostic) ? 'CONFIG_ERROR'
          : error.code === 'ECONNREFUSED' || /ECONNREFUSED|connection refused/i.test(diagnostic) ? 'ECONNREFUSED'
          : 'EXIT_NONZERO';
        reject(new DeliveryError(code, typeof error.code === 'number' ? firstDiagnostic(diagnostic, secret) : ''));
      });
      // Killing cmd alone leaves the actual CLI running, potentially sending after a timeout.
      const timer = batch ? setTimeout(() => {
        if (!child.pid || child.exitCode !== null) return;
        expired = true;
        execFile(join(process.env.SystemRoot!, 'System32', 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 4000 },
          error => { if (error && child.exitCode === null) child.kill('SIGKILL'); });
      }, timeout) : undefined;
    });
  } finally {
    rmSync(file, { force: true });
  }
}
