import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withKernelGit } from '../handoff/git.js';
import type { WindowsConfig, WindowsJob } from '../orca/windows.js';
import type { CommandEvidence } from './contract.js';
import { VerificationGit } from './git.js';
import { runCleanCommands } from './runner.js';

async function execute(directory: string) {
  const { job, javaHome, androidHome, gradleHome } = JSON.parse(await readFile(join(directory, 'request.json'), 'utf8')) as WindowsConfig & { job: WindowsJob };
  if (javaHome) process.env.JAVA_HOME = javaHome;
  if (androidHome) process.env.ANDROID_HOME = androidHome;
  if (gradleHome) process.env.GRADLE_USER_HOME = gradleHome;
  return withKernelGit(undefined, async (git) => {
    if (job.action === 'inspect') {
      const branch = (await git.run(job.repo, ['symbolic-ref', '--short', 'HEAD'])).trim();
      const head = await git.commitOid(job.repo, 'HEAD');
      const clean = !(await git.run(job.repo, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']));
      const files = (await git.run(job.repo, ['ls-files', '-z'])).split('\0').length - 1;
      return { branch, head, clean, files };
    }
    const source = new VerificationGit(job.repo, git.hooksDir);
    const commit = await source.resolveCommit(job.commit);
    if (commit !== job.commit) throw new Error('Windows commit mismatch');
    const commands: CommandEvidence[] = [];
    await runCleanCommands(source, await source.tree(commit), job.commands, git.directory, git.hooksDir,
      commands, new Set(job.addedTests), undefined,
      job.dependencySnapshotBase ? { dependencySnapshotBase: job.dependencySnapshotBase } : undefined);
    return { commit, commands };
  });
}

if (process.platform !== 'win32' || !process.argv[2]) throw new Error('Expected a Windows runner job');
const directory = Buffer.from(process.argv[2], 'base64url').toString();
const reply = await execute(directory).then((result) => ({ result }), (error: unknown) => ({
  error: error instanceof Error ? error.message : 'Windows job failed',
}));
await writeFile(join(directory, 'pending.json'), JSON.stringify(reply), { flag: 'wx' });
await rename(join(directory, 'pending.json'), join(directory, 'result.json'));
