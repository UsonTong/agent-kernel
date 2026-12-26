import { isAbsolute } from 'node:path';
import { taskBaseRevision } from '../handoff/base-ref.js';
import { KernelGitError, withKernelGit, type KernelGit } from '../handoff/git.js';

export interface ProjectOrigin {
  /** Original repository path shown to the owner. */
  repoPath: string;
  /** Local path to the original's Git directory as seen by the service. */
  gitDir: string;
  /** Integration ref already present in the original when it has no local integration branch. */
  fallbackRef?: string;
}

export interface BranchDelivery {
  repoPath: string;
  branch: string;
  commit: string;
}

export class BranchDeliveryError extends Error {
  constructor(readonly delivery: BranchDelivery, cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Git delivery failed', { cause });
  }
}

const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const bare = ['--git-dir=.', '-c', 'core.bare=true'];

export function readProjectOrigins(raw?: string): ReadonlyMap<string, ProjectOrigin> {
  const parsed: unknown = raw === undefined ? {} : JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid KERNEL_PROJECT_ORIGINS');
  const origins = new Map<string, ProjectOrigin>();
  for (const [id, value] of Object.entries(parsed)) {
    const origin = value as Partial<ProjectOrigin> | null;
    const { repoPath, gitDir, fallbackRef } = origin ?? {};
    if (!id.trim() || typeof repoPath !== 'string' || !repoPath.trim() || repoPath.includes('\0')
      || typeof gitDir !== 'string' || !isAbsolute(gitDir) || gitDir.includes('\0')
      || (fallbackRef !== undefined && (typeof fallbackRef !== 'string' || !fallbackRef.startsWith('refs/remotes/')))) {
      throw new Error(`Invalid KERNEL_PROJECT_ORIGINS entry for ${id}`);
    }
    origins.set(id, { repoPath, gitDir, ...(fallbackRef === undefined ? {} : { fallbackRef }) });
  }
  return origins;
}

function fetchCommit(git: KernelGit, target: string, gitOptions: readonly string[], source: string, commit: string) {
  if (!isAbsolute(source) || !oidPattern.test(commit)) throw new Error('Git transfer requires a local path and a full commit ID');
  return git.run(target, [...gitOptions, '-c', 'fetch.writeCommitGraph=false',
    'fetch', '--no-write-fetch-head', '--no-tags', '--no-prune', '--no-prune-tags',
    '--no-auto-maintenance', '--no-recurse-submodules', '--refmap=', '--', source, commit], true);
}

function createBranch(git: KernelGit, target: string, gitOptions: readonly string[], ref: string, commit: string): void {
  try {
    git.runLocalSync(target, [...gitOptions, 'symbolic-ref', '--quiet', ref]);
    throw new Error(`Cannot create ${ref} because it is already a symbolic reference`);
  } catch (error) {
    if (!(error instanceof KernelGitError && error.exitCode === 1)) throw error;
  }
  try {
    // An empty old OID requires a new ref. A concurrent ordinary branch creation cannot be overwritten.
    git.runLocalSync(target, [...gitOptions, '-c', 'core.logAllRefUpdates=false',
      'update-ref', '--no-deref', ref, commit, '']);
  } catch (error) {
    // The same verified commit is already delivered after a retry or an interrupted ledger write.
    const output = git.runLocalSync(target, [...gitOptions, 'for-each-ref', '--format=%(refname) %(objectname) %(symref)', ref]);
    if (output.split(/\r?\n/).includes(`${ref} ${commit} `)) return;
    if (output) throw new Error(`Cannot create ${ref} because the branch already exists at a different commit`, { cause: error });
    throw error;
  }
}

/** Import the Windows worktree branch by immutable OID, never checking out the host repository. */
export async function importHostBranch(repo: string, origin: ProjectOrigin, branch: string, tempRoot?: string) {
  return withKernelGit(tempRoot, async (git) => {
    const ref = 'refs/heads/' + branch;
    await git.run(repo, ['check-ref-format', ref]);
    const refs = await git.run(repo, ['ls-remote', '--refs', '--', origin.gitDir, ref], true);
    const commit = refs.trim().split('\t')[0]!;
    if (refs.trim() !== commit + '\t' + ref) throw new Error('Missing host branch');
    await fetchCommit(git, repo, [], origin.gitDir, commit);
    return commit;
  });
}

async function projectBaseline(git: KernelGit, repo: string, integrationBranch: string, origin: ProjectOrigin) {
  const primary = `refs/heads/${integrationBranch}`;
  const refs = origin.fallbackRef ? [primary, origin.fallbackRef] : [primary];
  for (const ref of refs) await git.run(repo, ['check-ref-format', ref]);
  const output = await git.run(repo, ['ls-remote', '--refs', '--', origin.gitDir, ...refs], true);
  const found = new Map(output.trim().split(/\r?\n/).map((line) => {
    const [commit, ref] = line.split('\t');
    return [ref, commit] as const;
  }));
  const sourceRef = refs.find((ref) => found.has(ref));
  const commit = sourceRef && found.get(sourceRef);
  if (!sourceRef || !commit) throw new Error(`Integration ref ${refs.join(' or ')} is missing from ${origin.repoPath}`);
  return { repoPath: origin.repoPath, sourceRef, branch: `kernel-baseline/${commit}`, commit };
}

export async function syncProjectBaseline(repo: string, integrationBranch: string, origin: ProjectOrigin, tempRoot?: string) {
  return withKernelGit(tempRoot, async (git) => {
    const baseline = await projectBaseline(git, repo, integrationBranch, origin);
    await fetchCommit(git, repo, [], origin.gitDir, baseline.commit);
    createBranch(git, repo, [], `refs/heads/${baseline.branch}`, baseline.commit);
    return baseline;
  });
}

export function checkTaskBaseRef(git: KernelGit, repo: string, ref: string, origin?: ProjectOrigin): void {
  const revision = taskBaseRevision(ref);
  git.runLocalSync(origin?.gitDir ?? repo, origin ? [...bare, ...revision] : revision);
}

export async function prepareTaskBase(repo: string, ref: string, origin?: ProjectOrigin, tempRoot?: string): Promise<string> {
  const revision = taskBaseRevision(ref);
  return withKernelGit(tempRoot, async (git) => {
    try {
      const commit = (await git.run(origin?.gitDir ?? repo, origin ? [...bare, ...revision] : revision, true)).trim();
      if (origin) await fetchCommit(git, repo, [], origin.gitDir, commit);
      return commit;
    } catch (error) {
      throw new Error(`Could not resolve or import baseRef ${ref}`, { cause: error });
    }
  });
}

/** A report may target the current imported integration commit even if the mirror's default branch is older. */
export async function readSyncedProjectBaseline(repo: string, integrationBranch: string, origin: ProjectOrigin) {
  return withKernelGit(undefined, async (git) => {
    const baseline = await projectBaseline(git, repo, integrationBranch, origin);
    const synced = await git.commitOid(repo, `refs/heads/${baseline.branch}`).catch((error: unknown) => {
      if (!(error instanceof KernelGitError)) throw error;
      throw new Error('Run sync-baseline before recording the current integration commit', { cause: error });
    });
    if (synced !== baseline.commit) throw new Error('The synchronized baseline branch does not match the original integration commit');
    return baseline;
  });
}

/** Native projects already hold the verified objects. Publish under the same lease in either case. */
export async function deliverVerifiedBranch<T>(origin: ProjectOrigin | undefined, mirror: string, taskId: string, commit: string,
  settle: (publish: () => BranchDelivery) => T, tempRoot?: string): Promise<T> {
  const delivery = { repoPath: origin?.repoPath ?? mirror, branch: `kernel/${taskId}`, commit };
  const target = origin?.gitDir ?? mirror;
  // Pin the native repository root so Git cannot discover an enclosing repository.
  const options = origin ? bare : ['--git-dir=.git'];
  const ref = `refs/heads/${delivery.branch}`;
  let settling = false;
  try {
    return await withKernelGit(tempRoot, async (git) => {
      if (!isAbsolute(target) || !oidPattern.test(commit)) throw new Error('Invalid delivery path or commit');
      await git.run(target, [...options, 'check-ref-format', ref]);
      if (origin) await fetchCommit(git, target, options, mirror, commit);
      settling = true;
      return settle(() => {
        try { createBranch(git, target, options, ref, commit); }
        catch (error) { throw new BranchDeliveryError(delivery, error); }
        return delivery;
      });
    });
  } catch (error) {
    if (settling) throw error;
    throw new BranchDeliveryError(delivery, error);
  }
}
