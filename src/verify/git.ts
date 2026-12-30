import { execFile } from 'node:child_process';
import { lstat, mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const decoder = new TextDecoder('utf-8', { fatal: true });

async function statIfPresent(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export interface TreeEntry {
  path: string;
  id: string;
  mode: string;
  type: 'blob' | 'commit';
}

export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

export function isRepoPath(path: string): boolean {
  return !path.includes('\\') && !path.includes('\0') && !path.includes(':')
    && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

// Permit only a single named sibling below a non-root ancestor of the link.
export function isPinnedDependencyLink(path: string, target: unknown): boolean {
  if (!isRepoPath(path) || !path.endsWith('/node_modules') || typeof target !== 'string') return false;
  const match = /^((?:\.\.\/)+)([a-zA-Z0-9_-]+)\/node_modules$/.exec(target);
  return !!match && path.split('/').length - 1 > match[1]!.length / 3;
}

export class GitCommandError extends Error {
  constructor(command: string, readonly exitCode: number | string | undefined, stderr: string, cause?: unknown) {
    super(`Git ${command} failed (exitCode=${exitCode ?? 'none'}, stderr=${stderr.trim().slice(-500) || '(empty)'})`, { cause });
    this.name = 'GitCommandError';
  }
}

export class VerificationGit {
  constructor(private readonly repoPath: string, private readonly hooksDir: string,
    readonly pinnedGitlinks: Readonly<Record<string, string>> = {},
    readonly pinnedDependencyLinks: Readonly<Record<string, string>> = {}) {}

  async assertDependencyLinks(entries: ReadonlyMap<string, TreeEntry>): Promise<void> {
    for (const [path, target] of Object.entries(this.pinnedDependencyLinks)) {
      const entry = entries.get(path);
      if (!isPinnedDependencyLink(path, target) || entry?.path !== path || entry.type !== 'blob'
        || entry.mode !== '120000' || !(await this.blob(entry)).equals(Buffer.from(target))) {
        throw new Error(`Missing or mismatched pinned dependency link: ${path}`);
      }
    }
  }

  assertGitlinks(entries: ReadonlyMap<string, TreeEntry>): void {
    const pins = Object.entries(this.pinnedGitlinks);
    if (pins.length && entries.get('.gitmodules')?.mode !== '100644') {
      throw new Error('Pinned gitlinks require a regular .gitmodules file');
    }
    for (const [path, oid] of pins) {
      const entry = entries.get(path);
      if (!isRepoPath(path) || !/^[0-9a-f]{40}$/.test(oid) || entry?.type !== 'commit'
        || entry.mode !== '160000' || entry.id !== oid || entry.path !== path) {
        throw new Error(`Missing or mismatched pinned gitlink: ${path}`);
      }
    }
    for (const entry of entries.values()) {
      if ((entry.type === 'commit' || entry.mode === '160000') && !Object.hasOwn(this.pinnedGitlinks, entry.path)) {
        throw new Error(`Unapproved gitlink: ${entry.path}`);
      }
    }
  }

  async resolveCommit(revision: string): Promise<string> {
    return (await this.run(['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`])).toString('ascii').trim();
  }

  async isAncestor(base: string, head: string): Promise<boolean> {
    try {
      await this.run(['merge-base', '--is-ancestor', base, head]);
      return true;
    } catch (error) {
      if (error instanceof GitCommandError && error.exitCode === 1) return false;
      throw error;
    }
  }

  async tree(commit: string): Promise<Map<string, TreeEntry>> {
    const output = decoder.decode(await this.run(['ls-tree', '-rz', '--full-tree', commit]));
    const entries = new Map<string, TreeEntry>();
    for (const line of output.split('\0')) {
      if (!line) continue;
      const match = /^(\d{6}) (blob|commit) ([\da-f]+)\t([\s\S]+)$/.exec(line);
      if (!match) throw new Error('Git returned an invalid tree entry');
      const [, mode, type, id, path] = match;
      if (!mode || !id || !path || (type !== 'blob' && type !== 'commit') || !isRepoPath(path) || entries.has(path)) {
        throw new Error('Git returned a tree path that cannot be exported safely');
      }
      entries.set(path, { mode, type, id, path });
    }
    return entries;
  }

  async historyPaths(base: string, head: string): Promise<string[]> {
    const output = decoder.decode(await this.run([
      'log', '-m', '--format=', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', `${base}..${head}`, '--',
    ]));
    return output.split('\0').map((path) => path.replace(/^\n+/, '')).filter(Boolean);
  }

  async blob(entry: TreeEntry): Promise<Buffer> {
    return (await this.readBlobBatch([entry]))[0]!;
  }

  async *blobs(entries: readonly TreeEntry[]): AsyncGenerator<[TreeEntry, Buffer]> {
    for (let offset = 0; offset < entries.length; offset += 64) {
      const batch = entries.slice(offset, offset + 64);
      const buffers = await this.readBlobBatch(batch);
      for (const [index, entry] of batch.entries()) yield [entry, buffers[index]!];
    }
  }

  private async readBlobBatch(entries: readonly TreeEntry[]): Promise<Buffer[]> {
    for (const entry of entries) {
      if (entry.type !== 'blob' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(entry.id)) {
        throw new Error(`Invalid Git blob for ${entry.path}`);
      }
    }
    const input = entries.map(({ id }) => id + '\n').join('');
    let output: Buffer;
    for (let attempt = 0; ; attempt++) {
      try {
        output = await this.run(['cat-file', '--batch'], input);
        break;
      } catch (error) {
        if (error instanceof GitCommandError && error.exitCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && entries.length > 1) {
          const midpoint = Math.floor(entries.length / 2);
          return [...await this.readBlobBatch(entries.slice(0, midpoint)), ...await this.readBlobBatch(entries.slice(midpoint))];
        }
        if (attempt === 2) {
          const label = entries.length === 1 ? entries[0]!.path
            : `${entries[0]!.path} through ${entries.at(-1)!.path} (${entries.length} paths)`;
          throw new Error(`Git blob batch for ${label}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
        await delay(attempt === 0 ? 300 : 750);
      }
    }
    let offset = 0;
    const buffers = entries.map((entry) => {
      const newline = output.indexOf(10, offset);
      const header = newline < 0 ? '' : output.toString('ascii', offset, newline);
      const [id, type, size, extra] = header.split(' ');
      const length = Number(size);
      const end = newline + 1 + length;
      if (id !== entry.id || type !== 'blob' || !size || !/^\d+$/.test(size)
        || extra !== undefined || output[end] !== 10) throw new Error(`Invalid Git cat-file response for ${entry.path} (${entry.id})`);
      const content = output.subarray(newline + 1, end);
      offset = end + 1;
      return content;
    });
    if (offset !== output.length) throw new Error('Unexpected trailing Git cat-file batch output');
    return buffers;
  }

  async diff(base: string, head: string): Promise<string> {
    return (await this.run(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--binary', base, head, '--'])).toString('utf8');
  }

  /** NUL records preserve arbitrary paths. Count both sides of renames, as in the protected tree comparison. */
  async diffStats(base: string, head: string): Promise<{ paths: string[]; lines: number; binary: boolean }> {
    const output = await this.run(['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', `${base}..${head}`, '--']);
    let lines = 0;
    let binary = false;
    const paths = decoder.decode(output).split('\0').filter(Boolean).map(record => {
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
      if (!match) throw new Error('Invalid Git numstat record');
      if (match[1] !== '-') lines += Number(match[1]) + Number(match[2]);
      else binary = true;
      return match[3]!;
    });
    return { paths, lines, binary };
  }

  async changedTestCandidates(base: string, head: string): Promise<string[]> {
    const output = await this.run(['diff', '--name-only', '-z', '--no-renames', '--diff-filter=AMT',
      '--no-ext-diff', '--no-textconv', `${base}..${head}`, '--']);
    return decoder.decode(output).split('\0').filter(Boolean);
  }

  async filesMatching(pathspec: readonly string[]): Promise<string[]> {
    const output = await this.run(['ls-files', '-z', '--cached', '--others', '--', ...pathspec]);
    return [...new Set(decoder.decode(output).split('\0').filter(Boolean))];
  }

  async seedChangedTestGit(directory: string, base: string, head: string): Promise<void> {
    const git = new VerificationGit(directory, this.hooksDir);
    const format = head.length === 64 ? 'sha256' : 'sha1';
    // Vitest diffs base...HEAD, which requires the parent chain as well as both endpoints.
    const count = Number((await this.run(['rev-list', '--count', `${base}..${head}`])).toString('ascii').trim());
    await git.run(['init', '--template=', `--object-format=${format}`]);
    await git.run(['-c', 'protocol.file.allow=always', 'fetch', `--depth=${count + 1}`, '--no-tags',
      '--no-recurse-submodules', '--no-write-fetch-head', '--', this.repoPath, base, head]);
    await git.run(['update-ref', '--no-deref', 'HEAD', head]);
    await git.run(['-c', 'core.autocrlf=false', 'read-tree', head]);
  }

  async exportTree(entries: ReadonlyMap<string, TreeEntry>, directory: string): Promise<void> {
    this.assertGitlinks(entries);
    await this.assertDependencyLinks(entries);
    const links: TreeEntry[] = [];
    const files: TreeEntry[] = [];
    for (const entry of entries.values()) {
      if (entry.mode === '120000') {
        links.push(entry);
        continue;
      }
      const absolute = join(directory, entry.path);
      if (entry.type === 'commit') {
        await mkdir(absolute, { recursive: true });
        continue;
      }
      files.push(entry);
    }
    for await (const [entry, content] of this.blobs(files)) {
      const absolute = join(directory, entry.path);
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, content, { flag: 'wx', mode: entry.mode === '100755' ? 0o755 : 0o644 });
    }
    if (!links.length) return;
    const root = await realpath(directory);
    const pending = [];
    const dependencies = new Set<string>();
    const missingParents = new Set<string>();
    for await (const [entry, content] of this.blobs(links)) {
      const absolute = join(directory, entry.path);
      const target = decoder.decode(content);
      if (!target || target.includes('\0') || target.includes('\\') || target.includes(':') || isAbsolute(target)
        || !isInside(directory, resolve(dirname(absolute), target))) {
        throw new Error(`Commit symlink ${entry.path} points outside the clean checkout`);
      }
      pending.push({ absolute, target });
      // Workspaces can link to an install directory absent from Git. Check
      // every parent before creating any directories or following any links.
      if (/^(?:\.\.?\/)*(?:(?!\.\.?\/)[^/]+\/)*node_modules$/.test(target)) {
        const destination = resolve(root, dirname(entry.path), target);
        const parent = dirname(destination);
        if (Object.hasOwn(this.pinnedDependencyLinks, entry.path)) {
          const ancestor = dirname(parent);
          const parentPath = relative(root, parent).split(sep).join('/');
          const existing = await statIfPresent(parent);
          if (ancestor === root || !isInside(root, ancestor) || !(await lstat(ancestor)).isDirectory()
            || await realpath(ancestor) !== ancestor || entries.has(parentPath)
            || (existing && (!existing.isDirectory() || await realpath(parent) !== parent))
            || await statIfPresent(destination)
            || links.some(link => link !== entry && isInside(parent, resolve(root, link.path)))) {
            throw new Error(`Unsafe pinned dependency directory: ${entry.path}`);
          }
          if (!existing) missingParents.add(parent);
          dependencies.add(destination);
          continue;
        }
        if (parent === root || !isInside(root, parent)
          || Object.hasOwn(this.pinnedGitlinks, relative(root, parent).split(sep).join('/'))) continue;
        const stat = await statIfPresent(parent);
        if (stat?.isDirectory() && await realpath(parent) === parent
          && !(await statIfPresent(destination))) dependencies.add(destination);
      }
    }
    for (const { absolute, target } of pending) {
      const path = relative(directory, absolute).split(sep).join('/');
      if (Object.hasOwn(this.pinnedDependencyLinks, path)) continue;
      const destination = resolve(root, dirname(path), target);
      if ([...missingParents].some(parent => isInside(parent, destination))) {
        throw new Error(`Unpinned link to a missing dependency directory: ${path}`);
      }
    }
    for (const parent of missingParents) await mkdir(parent);
    for (const destination of dependencies) await mkdir(destination);
    for (const { absolute, target } of pending) {
      await mkdir(dirname(absolute), { recursive: true });
      await symlink(target, absolute);
    }
    for (const entry of links) {
      if (!isInside(root, await realpath(join(directory, entry.path)))) {
        throw new Error(`Commit symlink ${entry.path} resolves outside the clean checkout`);
      }
    }
  }

  protected run(args: readonly string[], input?: string): Promise<Buffer> {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
    env.GIT_NO_REPLACE_OBJECTS = '1';
    return new Promise((resolve, reject) => {
      const child = execFile('git', ['-c', `core.hooksPath=${this.hooksDir}`, '-c', 'core.fsmonitor=false', '-C', this.repoPath, ...args], {
        env, timeout: 30_000, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer', windowsHide: true,
      }, (error, stdout, stderr) => {
        if (error) reject(new GitCommandError(args[0] ?? 'command', error.code ?? error.signal ?? undefined, stderr.toString('utf8'), error));
        else resolve(stdout);
      });
      child.stdin?.on('error', () => { /* execFile reports the process failure. */ });
      child.stdin?.end(input);
    });
  }
}
