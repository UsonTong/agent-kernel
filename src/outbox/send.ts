import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { resolveOrcaBin } from '../runtime/windows-native.js';

export interface Notification {
  target: string;
  subject: string;
  body: string;
}

const diagnostics = {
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
  constructor(readonly code: keyof typeof diagnostics) {
    super(diagnostics[code]);
  }
}

function checkPaths(bin: string, cwd: string) {
  if (!existsSync(cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new DeliveryError('ENOENT_CWD');
  if ((isAbsolute(bin) || /[\\/]/.test(bin)) && !existsSync(bin)) throw new DeliveryError('ENOENT_BINARY');
}

export async function sendNotification(message: Notification, env = process.env, cwd = tmpdir(), timeout = 30_000) {
  const { target, subject } = message;
  if (!/^bot:[\p{L}\p{M}\p{N}_.-]+$/u.test(target)) throw new DeliveryError('INVALID_TARGET');
  const command = resolveOrcaBin(env);
  const bin = /[\\/]/.test(command) ? resolve(command) : command;
  checkPaths(bin, cwd);
  const file = join(cwd, 'kernel-notify-' + randomUUID() + '.txt');
  const args = ['orchestration', 'send', '--to', target, '--type', 'handoff', '--subject', subject, '--body-file', file];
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
        // Never persist child output, command lines, paths or environment values in the ledger or logs.
        const code = error.code === 'ENOENT' ? (existsSync(cwd) ? 'ENOENT_BINARY' : 'ENOENT_CWD')
          : error.killed ? 'TIMEOUT'
          : /invalid[ _-]target|unknown target/i.test(diagnostic) ? 'INVALID_TARGET'
          : /invalid[ _-]argument|config_error|unknown option/i.test(diagnostic) ? 'CONFIG_ERROR'
          : error.code === 'ECONNREFUSED' || /ECONNREFUSED|connection refused/i.test(diagnostic) ? 'ECONNREFUSED'
          : 'EXIT_NONZERO';
        reject(new DeliveryError(code));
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
