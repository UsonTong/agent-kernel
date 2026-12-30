import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { withKernelGit } from '../handoff/git.js';
import type { KernelPolicy } from '../policy/policy.js';
import { seedDependencySnapshot } from '../verify/dependency-snapshot.js';
import { isInside, VerificationGit } from '../verify/git.js';

type Project = { id: string; repo: string; defaultBranch: string };
type Slot = { path: string; commit: string; seeded: boolean };
type Bucket = { repo: string; ref: string; size: number; slots: Slot[]; filling: number };

/** Only detached, never-dispatched worktrees live here. A claimed path belongs to the execution reconciler. */
export class WarmWorktreePool {
  private readonly pools = new Map<string, Bucket>();
  private readonly jobs = new Set<Promise<void>>();
  constructor(private readonly tempRoot?: string, private readonly onError?: (error: unknown) => void) {}

  private track(job: Promise<void>) {
    this.jobs.add(job);
    void job.catch(error => this.onError?.(error)).finally(() => this.jobs.delete(job));
  }

  maintain(config: KernelPolicy['warmWorktreePool'], projects: Project[]) {
    const keep = new Set<string>();
    for (const project of projects) {
      const entry = config.enabled && config.projects && Object.hasOwn(config.projects, project.id) && config.projects[project.id];
      if (!entry || !entry.size || !config.maxPerProject) continue;
      const ref = entry.baseRef ?? project.defaultBranch;
      const size = Math.min(config.maxPerProject, entry.size);
      const old = this.pools.get(project.id);
      const pool = old && old.repo === project.repo && old.ref === ref ? old
        : { repo: project.repo, ref, size, slots: [], filling: 0 };
      if (old && old !== pool) this.retire(old);
      pool.size = size;
      this.pools.set(project.id, pool);
      keep.add(project.id);
      while (pool.slots.length > size) this.discard(pool, pool.slots.pop()!.path);
      this.refill(pool);
    }
    for (const [id, pool] of this.pools) {
      if (!keep.has(id)) { this.retire(pool); this.pools.delete(id); }
    }
  }

  private discard(pool: Bucket, path: string) {
    this.track(withKernelGit(this.tempRoot, async git => {
      await git.run(pool.repo, ['worktree', 'remove', path], true);
    }));
  }

  private retire(pool: Bucket) {
    pool.size = 0;
    for (const slot of pool.slots.splice(0)) this.discard(pool, slot.path);
  }

  private refill(pool: Bucket) {
    while (pool.slots.length + pool.filling < pool.size) {
      pool.filling++;
      this.track(this.create(pool).finally(() => { pool.filling--; }));
    }
  }

  private async create(pool: Bucket) {
    const root = join(this.tempRoot ?? tmpdir(), 'kernel-warm');
    await mkdir(root, { recursive: true });
    const path = join(await realpath(root), `ak-${randomUUID()}-0`);
    if (isInside(await realpath(pool.repo), path)) throw new Error('Warm pool must be outside the repository');
    await withKernelGit(this.tempRoot, async git => {
      const commit = await git.commitOid(pool.repo, pool.ref);
      await git.run(pool.repo, ['worktree', 'add', '--detach', path, commit], true);
      try {
        let seeded = false;
        if (process.env.KERNEL_VERIFY_PNPM_SNAPSHOT) {
          const tree = await new VerificationGit(path, git.hooksDir).tree(commit);
          seeded = await seedDependencySnapshot(path, git.directory, tree, commit);
        }
        if (pool.slots.length < pool.size) { pool.slots.push({ path, commit, seeded }); return; }
      } catch (error) { this.onError?.(error); }
      this.discard(pool, path);
    });
  }

  async claim(projectId: string, repo: string, branch: string, baseCommit: string): Promise<string | undefined> {
    const pool = this.pools.get(projectId);
    if (!pool || resolve(repo) !== resolve(pool.repo) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit)) return;
    const slot = pool.slots.shift(); // Reserve before the first await.
    if (!slot) return;
    this.refill(pool);
    const { path } = slot;
    try {
      return await withKernelGit(this.tempRoot, async git => {
        const common = async (dir: string) => realpath((await git.run(dir,
          ['rev-parse', '--path-format=absolute', '--git-common-dir'], true)).trim());
        if ((slot.seeded && baseCommit !== slot.commit) || (await lstat(path)).isSymbolicLink()
          || !(await lstat(join(path, '.git'))).isFile() || await common(path) !== await common(repo)
          || await git.commitOid(path, 'HEAD') !== slot.commit || !(await git.isClean(path))) {
          throw new Error('Warm worktree changed');
        }
        await git.run(path, ['switch', '--no-track', '-c', branch, baseCommit], true);
        return path;
      });
    } catch (error) {
      this.onError?.(error);
      this.discard(pool, path);
      return;
    }
  }

  async idle() { while (this.jobs.size) await Promise.allSettled(this.jobs); }
  async close() {
    for (const pool of this.pools.values()) this.retire(pool);
    this.pools.clear();
    await this.idle();
  }
}
