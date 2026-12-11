import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { resetTimestamp } from './usage-limit.js';

export type QuotaProvider = 'antigravity' | 'codex' | 'claude' | 'grok';

export interface QuotaWindow {
  group: string;
  bucket: string;
  remainingPercent: number;
  resetAt: string | null;
  windowDurationMins?: number;
}

export interface ProviderQuota {
  provider: QuotaProvider;
  liveProbeSupported: boolean;
  windows: QuotaWindow[];
}

export interface QuotaCommandOptions {
  timeoutMs?: number;
  rpcMethod?: 'account/rateLimits/read';
}

export interface QuotaCommandRunner {
  run(file: string, args: readonly string[], options?: QuotaCommandOptions): Promise<string>;
}

export interface QuotaProbeOptions {
  runner?: QuotaCommandRunner;
  agyExecutable?: string;
  codexExecutable?: string;
  timeoutMs?: number;
}

type Row = Record<string, unknown>;

function record(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function parseLine(line: string): Row | undefined {
  try {
    return record(JSON.parse(line));
  } catch {
    return undefined;
  }
}

export class ExecFileQuotaCommandRunner implements QuotaCommandRunner {
  run(file: string, args: readonly string[], options: QuotaCommandOptions = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      let gotResponse = false;
      const child = execFile(file, [...args], {
        timeout: options.timeoutMs ?? 30_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
      }, (error, stdout) => {
        if (error && !gotResponse) {
          reject(new Error(`Quota probe could not complete (${error.code ?? error.signal ?? 'process error'})`, { cause: error }));
        } else {
          resolve(stdout);
        }
      });

      const stdin = child.stdin;
      const stdout = child.stdout;
      if (!stdin || !stdout) return;
      stdin.on('error', (error) => {
        if (!gotResponse) reject(new Error('Quota probe could not write to the CLI', { cause: error }));
      });
      if (!options.rpcMethod) {
        stdin.end();
        return;
      }

      const send = (message: Row): void => { stdin.write(`${JSON.stringify(message)}\n`); };
      const lines = createInterface({ input: stdout, crlfDelay: Infinity });
      let requested = false;
      lines.on('line', (line) => {
        const message = parseLine(line);
        if (!message || (!('result' in message) && !('error' in message))) return;
        if (!requested && message.id === 1 && !message.error) {
          requested = true;
          send({ method: 'initialized' });
          send({ id: 2, method: options.rpcMethod });
        } else if ((!requested && message.id === 1) || (requested && message.id === 2)) {
          gotResponse = true;
          stdin.end();
          lines.close();
        }
      });
      send({
        id: 1, method: 'initialize',
        params: { clientInfo: { name: 'agent_kernel', title: 'Agent Kernel', version: '0.1.0' } },
      });
    });
  }
}

function percent(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
}

function requireQuotaWindows(provider: 'antigravity' | 'codex', windows: QuotaWindow[]): ProviderQuota {
  if (!windows.length) throw new Error(`${provider} reported no readable quota windows`);
  return { provider, liveProbeSupported: true, windows };
}

export function parseAgyUsage(stdout: string): ProviderQuota {
  const payload = parseLine(stdout.trim()) ?? parseLine(stdout.slice(stdout.indexOf('{')).trim());
  const groups = record(record(payload?.command)?.data)?.groups;
  if (payload?.status === 'ERROR' || !Array.isArray(groups)) throw new Error('Invalid agy usage response');
  const windows: QuotaWindow[] = [];
  for (const item of groups) {
    const group = record(item);
    const name = text(group?.name);
    if (!name || !Array.isArray(group?.buckets)) throw new Error('Invalid agy usage group');
    for (const value of group.buckets) {
      const bucket = record(value);
      const id = text(bucket?.id) ?? text(bucket?.name);
      const remainingPercent = typeof bucket?.remaining_fraction === 'number' ? percent(bucket.remaining_fraction * 100) : undefined;
      if (!id || remainingPercent === undefined) throw new Error(`Invalid agy quota bucket in ${name}`);
      windows.push({ group: name, bucket: id, remainingPercent, resetAt: resetTimestamp(bucket?.reset_time) ?? null });
    }
  }
  return requireQuotaWindows('antigravity', windows);
}

export function parseCodexRateLimits(stdout: string): ProviderQuota {
  const replies = stdout.split(/\r?\n/).map(parseLine);
  if (replies.some((reply) => reply?.id === 1 && reply.error)) throw new Error('Codex app-server initialize failed');
  const reply = replies.find((row) => row?.id === 2);
  const result = record(reply?.result);
  if (!result || reply?.error) throw new Error('Codex app-server account/rateLimits/read failed');

  const legacy = record(result.rateLimits);
  const byId = record(result.rateLimitsByLimitId) ?? {};
  const snapshots = new Map(Object.entries(byId));
  if (legacy) {
    const id = text(legacy.limitId) ?? 'codex';
    if (!snapshots.has(id)) snapshots.set(id, legacy);
  }
  const windows: QuotaWindow[] = [];
  for (const [group, value] of snapshots) {
    const snapshot = record(value);
    if (!snapshot) throw new Error(`Invalid Codex quota group ${group}`);
    for (const bucket of ['primary', 'secondary'] as const) {
      if (snapshot[bucket] == null) continue;
      const window = record(snapshot[bucket]);
      const used = percent(window?.usedPercent);
      if (used === undefined) throw new Error(`Invalid Codex quota window in ${group}`);
      const duration = window?.windowDurationMins;
      windows.push({ group, bucket, remainingPercent: 100 - used, resetAt: resetTimestamp(window?.resetsAt) ?? null,
        ...(typeof duration === 'number' ? { windowDurationMins: duration } : {}) });
    }
  }
  return requireQuotaWindows('codex', windows);
}

function defaultCodexExecutable(): string {
  if (process.platform !== 'win32') return 'codex';
  const architecture = process.arch;
  const target = architecture === 'x64' ? 'x86_64-pc-windows-msvc' : 'aarch64-pc-windows-msvc';
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const executable = join(directory, 'codex.exe');
    if (existsSync(executable)) return executable;
    const npmExecutable = join(directory, 'node_modules', '@openai', 'codex', 'node_modules', '@openai',
      `codex-win32-${architecture}`, 'vendor', target, 'bin', 'codex.exe');
    if (existsSync(npmExecutable)) return npmExecutable;
  }
  return 'codex.exe';
}

export async function probeAgyUsage(options: QuotaProbeOptions = {}): Promise<ProviderQuota> {
  const runner = options.runner ?? new ExecFileQuotaCommandRunner();
  return parseAgyUsage(await runner.run(options.agyExecutable ?? 'agy', ['usage', '--json'], {
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  }));
}

export async function probeCodexRateLimits(options: QuotaProbeOptions = {}): Promise<ProviderQuota> {
  const runner = options.runner ?? new ExecFileQuotaCommandRunner();
  return parseCodexRateLimits(await runner.run(options.codexExecutable ?? defaultCodexExecutable(), ['app-server'], {
    rpcMethod: 'account/rateLimits/read', ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  }));
}

export function probeProviderQuota(provider: QuotaProvider, options?: QuotaProbeOptions): Promise<ProviderQuota> {
  switch (provider) {
    case 'antigravity': return probeAgyUsage(options);
    case 'codex': return probeCodexRateLimits(options);
    case 'claude':
    case 'grok': return Promise.resolve({ provider, liveProbeSupported: false, windows: [] });
  }
}
