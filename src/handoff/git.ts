import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export class KernelGitError extends Error {
  constructor(readonly command: string, readonly exitCode: number | null, readonly stderr: string, cause: unknown) {
    super(`Git ${command} failed${exitCode === null ? '' : ` (exit ${exitCode})`}`, { cause });
    this.name = 'KernelGitError';
  }
}

export class KernelGit {
  readonly hooksDir: string;

  constructor(readonly directory: string) {
    this.hooksDir = join(directory, 'empty-hooks');
  }

  private invocation(worktree: string, args: readonly string[], localOnly: boolean) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^git_/i.test(name)));
    env.GIT_TERMINAL_PROMPT = '0';
    env.GIT_NO_REPLACE_OBJECTS = '1';
    if (localOnly) env.GIT_ALLOW_PROTOCOL = 'file';
    const argv = ['-c', `core.hooksPath=${this.hooksDir}`, '-c', 'core.fsmonitor=false',
      '-c', 'commit.gpgsign=false', '-c', 'merge.gpgsign=false', '-c', 'rerere.enabled=false',
      '-c', 'user.name=agent-kernel', '-c', 'user.email=kernel@local', '-C', worktree, ...args];
    return { env, argv };
  }

  async run(worktree: string, args: readonly string[], localOnly = false): Promise<string> {
    if ((await readdir(this.hooksDir)).length) throw new Error('Kernel Git hook directory is no longer empty');
    const { env, argv } = this.invocation(worktree, args, localOnly);
    return new Promise((finish, fail) => {
      execFile('git', argv, {
        env, timeout: 60_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
      }, (error, stdout, stderr) => {
        if (error) fail(new KernelGitError(args[0] ?? 'command', typeof error.code === 'number' ? error.code : null,
          stderr.trimEnd().slice(-8192), error));
        else finish(stdout);
      });
    });
  }

  runLocalSync(directory: string, args: readonly string[]): string {
    const { env, argv } = this.invocation(directory, args, true);
    const result = spawnSync('git', argv, { env, encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (result.status !== 0) throw new KernelGitError(args[0]!, result.status, result.stderr?.trimEnd() ?? '', result.error);
    return result.stdout;
  }

  async commitOid(worktree: string, revision: string): Promise<string> {
    return (await this.run(worktree, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`])).trim();
  }

  async isAncestor(worktree: string, base: string, head: string): Promise<boolean> {
    try {
      await this.run(worktree, ['merge-base', '--is-ancestor', base, head]);
      return true;
    } catch (error) {
      if (error instanceof KernelGitError && error.exitCode === 1) return false;
      throw error;
    }
  }

  async isClean(worktree: string): Promise<boolean> {
    return !(await this.run(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all']));
  }
}

export async function withKernelGit<T>(tempRoot: string | undefined, operation: (git: KernelGit) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(resolve(tempRoot ?? tmpdir()), 'agent-kernel-git-'));
  const git = new KernelGit(directory);
  try {
    await mkdir(git.hooksDir);
    return await operation(git);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}
