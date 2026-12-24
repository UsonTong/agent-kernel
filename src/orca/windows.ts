import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { CommandEvidence, VerificationCommand } from '../verify/contract.js';
import { ExecFileOrcaCommandRunner, record, string, type OrcaCommandRunner } from './runner.js';

export type WindowsJob = { repo: string } & (
  | { action: 'inspect' }
  | { action: 'accept'; commit: string; commands: readonly VerificationCommand[]; addedTests: readonly string[]; dependencySnapshotBase?: string }
);
export type Inspection = { branch: string; head: string; clean: boolean; files: number };
export interface HostRunner {
  readonly reviewExchange?: Pick<WindowsConfig, 'exchange' | 'distro'>;
  inspect(repo: string): Promise<Inspection>;
  accept(repo: string, commit: string, commands: readonly VerificationCommand[], addedTests: readonly string[],
    dependencySnapshotBase?: string, signal?: AbortSignal): Promise<CommandEvidence[]>;
}

export type WindowsConfig = {
  entry: string; exchange: string; distro: string; mailboxWorktree: string;
  javaHome?: string; androidHome?: string; gradleHome?: string;
};

/** Only trusted deployment configuration reaches a shell. Contracts and results travel
 * as JSON through a private WSL directory shared with the Windows account. */
export class WindowsRunner implements HostRunner {
  get reviewExchange() { return this.config; }

  constructor(readonly config: WindowsConfig, private readonly cli: OrcaCommandRunner = new ExecFileOrcaCommandRunner('orca-ide'),
    private readonly environment = 'win-local') {}

  async inspect(repo: string): Promise<Inspection> {
    const result = await this.run({ action: 'inspect', repo }) as Inspection;
    if (typeof result.clean !== 'boolean' || typeof result.branch !== 'string' || !Number.isSafeInteger(result.files)
      || result.files < 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.head)) throw new Error('Invalid Windows inspection');
    return result;
  }

  async accept(repo: string, commit: string, commands: readonly VerificationCommand[], addedTests: readonly string[],
    dependencySnapshotBase?: string, signal?: AbortSignal) {
    const result = await this.run({ action: 'accept', repo, commit, commands, addedTests,
      ...(dependencySnapshotBase ? { dependencySnapshotBase } : {}) }, signal) as { commit: string; commands: CommandEvidence[] };
    if (result.commit !== commit || !Array.isArray(result.commands) || !result.commands.length ||
      result.commands.some((c, i) => typeof c.timedOut !== 'boolean' || (c.exitCode !== null && !Number.isInteger(c.exitCode))
        || c.file !== commands[i]?.file || c.cwd !== (commands[i]?.cwd ?? '.')
        || JSON.stringify(c.args) !== JSON.stringify(commands[i]?.args ?? []))) throw new Error('Invalid Windows command evidence');
    return result.commands;
  }

  private async run(job: WindowsJob, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const { entry, exchange, distro, mailboxWorktree, javaHome, androidHome, gradleHome } = this.config;
    if (!/^[a-z]:[\\/][\w./\\ -]+\.js$/i.test(entry) || !/^[\w.-]+$/.test(distro) || !exchange.startsWith('/')) {
      throw new Error('Invalid Windows runner configuration');
    }
    const dir = await mkdtemp(join(exchange, 'job-'));
    const call = (...args: string[]) => this.cli.run(['terminal', ...args, '--environment', this.environment, '--json']);
    let handle: string | undefined;
    try {
      await chmod(dir, 0o770); // inherit only the trusted host user's ACL from exchange
      await writeFile(join(dir, 'request.json'), JSON.stringify({ job, javaHome, androidHome, gradleHome }), { mode: 0o640 });
      const path = Buffer.from('\\\\wsl.localhost\\' + distro + dir.replaceAll('/', '\\')).toString('base64url');
      const command = 'node "' + entry + '" ' + path;
      signal?.throwIfAborted();
      const response = await call('create', '--worktree', mailboxWorktree, '--title', 'kernel-windows-runner', '--command', command);
      handle = string(record(response.terminal)?.handle);
      if (!handle) throw new Error('Missing Windows runner terminal');
      const deadline = Date.now() + 60_000 + (job.action === 'accept'
        ? job.commands.reduce((total, c) => total + (c.timeoutMs ?? 120_000), 0) : 0);
      while (Date.now() < deadline) {
        signal?.throwIfAborted();
        const text = await readFile(join(dir, 'result.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (text) {
          const reply = JSON.parse(text);
          if (reply.error) throw new Error(String(reply.error));
          return reply.result;
        }
        await delay(500, undefined, { signal });
      }
      throw new Error('Windows runner timed out');
    } finally {
      if (handle) await call('close', '--terminal', handle).catch(() => undefined);
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
