import { basename, join } from 'node:path';
import { KernelGitError, type KernelGit } from '../handoff/git.js';
import { runTrustedCommand, verifyCheckpoint } from '../handoff/verification.js';
import type { AcceptanceContract, CommandEvidence, VerificationResult } from '../verify/contract.js';
import { VerificationGit } from '../verify/git.js';

export type MergeStrategy = 'fast-forward' | 'merge-commit' | 'squash';

const manifestPattern = /^(?:package\.json|pnpm-workspace\.yaml|pyproject\.toml|requirements[^/]*\.txt|Pipfile|Cargo\.toml|go\.mod|composer\.json|Gemfile|pom\.xml)$/i;
const lockfilePattern = /^(?:pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|uv\.lock|poetry\.lock|Pipfile\.lock|Cargo\.lock|go\.sum|composer\.lock|Gemfile\.lock|gradle\.lockfile)$/i;

export class IntegrationError extends Error {
  constructor(readonly reason: string, message: string, readonly command?: CommandEvidence, cause?: unknown) {
    super(message, { cause });
    this.name = 'IntegrationError';
  }
}

type IntegrationOptions = {
  beforeHead: string;
  sourceCommit: string;
  strategy: MergeStrategy;
  contract: AcceptanceContract;
  authorProvider: string;
  regenerateLockfileCommand?: readonly [string, ...string[]];
};

export interface IntegratedCandidate {
  head: string;
  verification: VerificationResult;
  lockfileCommand?: CommandEvidence;
}

function paths(output: string): string[] {
  return output.split('\0').filter(Boolean);
}

function otherPackageFields(blob: Buffer): string {
  const parsed = JSON.parse(blob.toString('utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid package.json in the integration');
  const dependencyKeys = new Set(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies',
    'peerDependenciesMeta', 'overrides', 'resolutions']);
  const sortKeys = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (!value || typeof value !== 'object') return value;
    const entries = Object.entries(value).sort(([first], [second]) => first < second ? -1 : first > second ? 1 : 0);
    return Object.fromEntries(entries.map(([key, entry]) => [key, sortKeys(entry)]));
  };
  return JSON.stringify(sortKeys(Object.fromEntries(Object.entries(parsed).filter(([key]) => !dependencyKeys.has(key)))));
}

async function allowedDependencyChanges(git: KernelGit, path: string, before: string, head: string, manifests: readonly string[]): Promise<string[]> {
  const packagePaths = manifests.filter((file) => basename(file) === 'package.json');
  if (!packagePaths.length) return [];
  const reader = new VerificationGit(path, git.hooksDir);
  const [baseline, candidate] = await Promise.all([reader.tree(before), reader.tree(head)]);
  const approved: string[] = [];
  for (const file of packagePaths) {
    const oldEntry = baseline.get(file);
    const newEntry = candidate.get(file);
    if (oldEntry && newEntry && oldEntry.mode === newEntry.mode && oldEntry.mode === '100644'
      && otherPackageFields(await reader.blob(oldEntry)) === otherPackageFields(await reader.blob(newEntry))) approved.push(file);
  }
  return approved;
}

async function regenerateLockfile(git: KernelGit, worktree: string, argv: readonly [string, ...string[]]): Promise<CommandEvidence> {
  const headBefore = await git.commitOid(worktree, 'HEAD');
  const indexBefore = (await git.run(worktree, ['write-tree'])).trim();
  const command = await runTrustedCommand(git, worktree, { file: argv[0], args: argv.slice(1) });
  if (command.exitCode !== 0) throw new IntegrationError('lockfile_regeneration_failed', 'The lockfile command did not pass', command);
  if (await git.commitOid(worktree, 'HEAD') !== headBefore) {
    throw new IntegrationError('lockfile_regeneration_failed', 'The lockfile command moved the integration HEAD', command);
  }
  const changed = paths(await git.run(worktree, ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', indexBefore, '--']));
  const untracked = paths(await git.run(worktree, ['ls-files', '--others', '--exclude-standard', '-z']));
  if ([...changed, ...untracked].some((file) => !lockfilePattern.test(basename(file)))) {
    throw new IntegrationError('lockfile_regeneration_failed', 'The lockfile command changed files outside recognized lockfiles', command);
  }
  await git.run(worktree, ['add', '-A']);
  const stagedFiles = paths(await git.run(worktree, ['ls-files', '-z']));
  if (!stagedFiles.some((file) => lockfilePattern.test(basename(file)))) {
    throw new IntegrationError('lockfile_regeneration_failed', 'The lockfile command left no recognized lockfile in the index', command);
  }
  return command;
}

export async function integrateCandidate(git: KernelGit, target: string, options: IntegrationOptions): Promise<IntegratedCandidate> {
  const worktree = join(git.directory, 'integration');
  await git.run(target, ['worktree', 'add', '--detach', worktree, options.beforeHead]);
  try {
    const { strategy, sourceCommit, beforeHead } = options;
    const alreadyAncestor = await git.isAncestor(worktree, sourceCommit, beforeHead);
    if (!alreadyAncestor) {
      const args = strategy === 'fast-forward' ? ['--ff-only'] : strategy === 'squash' ? ['--squash', '--no-commit'] : ['--no-ff', '--no-commit'];
      try {
        await git.run(worktree, ['merge', '--no-edit', '--no-autostash', ...args, sourceCommit]);
      } catch (error) {
        const unmerged = await git.run(worktree, ['ls-files', '--unmerged', '-z']);
        if (!unmerged) throw error;
        await git.run(worktree, strategy === 'merge-commit' ? ['merge', '--abort'] : ['reset', '--hard', beforeHead]);
        throw new IntegrationError('conflict', 'Git found an integration conflict', undefined, error);
      }
    }

    const changed = paths(await git.run(worktree, ['diff', '--cached', '--name-only', '-z', '--no-renames', beforeHead, '--']));
    const manifests = changed.filter((file) => manifestPattern.test(basename(file)));
    if (manifests.length && !options.regenerateLockfileCommand) {
      throw new IntegrationError('lockfile_command_required', `Dependency manifests changed without a lockfile command: ${manifests.join(', ')}`);
    }
    const lockfileCommand = options.regenerateLockfileCommand
      ? await regenerateLockfile(git, worktree, options.regenerateLockfileCommand) : undefined;
    if ((strategy === 'merge-commit' && !alreadyAncestor)
      || await git.run(worktree, ['diff', '--cached', '--name-only', '-z', '--no-ext-diff'])) {
      await git.run(worktree, ['commit', '--no-gpg-sign', '-m', strategy === 'squash'
        ? 'Integrate agent task (squash)' : 'Integrate agent task']);
    }
    const head = await git.commitOid(worktree, 'HEAD');
    if (!(await git.isClean(worktree))) throw new IntegrationError('integration_not_clean', 'The detached integration worktree is dirty');
    const approved = lockfileCommand ? await allowedDependencyChanges(git, worktree, beforeHead, head, manifests) : [];
    const verification = await verifyCheckpoint(git, worktree, beforeHead, head, options.contract, options.authorProvider, approved);
    return { head, verification, ...(lockfileCommand ? { lockfileCommand } : {}) };
  } finally {
    await git.run(target, ['worktree', 'remove', '--force', worktree]);
  }
}

export function gitFailureDetail(error: unknown): string {
  if (error instanceof KernelGitError && error.stderr) return `${error.message}\n${error.stderr}`;
  return error instanceof Error ? error.message : String(error);
}
