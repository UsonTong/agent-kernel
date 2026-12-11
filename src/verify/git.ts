import { execFile } from 'node:child_process';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const decoder = new TextDecoder('utf-8', { fatal: true });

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

class GitCommandError extends Error {
  constructor(command: string, readonly exitCode: number | undefined, cause: unknown) {
    super(`Git ${command} failed${exitCode === undefined ? '' : ` with exit ${exitCode}`}`, { cause });
    this.name = 'GitCommandError';
  }
}

export class VerificationGit {
  constructor(private readonly repoPath: string, private readonly hooksDir: string) {}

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

  blob(entry: TreeEntry): Promise<Buffer> {
    if (entry.type !== 'blob') throw new Error(`Git submodule ${entry.path} requires an explicitly materialized checkout`);
    return this.run(['cat-file', 'blob', entry.id]);
  }

  async diff(base: string, head: string): Promise<string> {
    return (await this.run(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--binary', base, head, '--'])).toString('utf8');
  }

  async exportTree(entries: ReadonlyMap<string, TreeEntry>, directory: string): Promise<void> {
    const links: TreeEntry[] = [];
    for (const entry of entries.values()) {
      if (entry.mode === '120000') {
        links.push(entry);
        continue;
      }
      const absolute = join(directory, entry.path);
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, await this.blob(entry), { flag: 'wx', mode: entry.mode === '100755' ? 0o755 : 0o644 });
    }
    for (const entry of links) {
      const absolute = join(directory, entry.path);
      const target = decoder.decode(await this.blob(entry));
      if (!target || target.includes('\0') || target.includes('\\') || target.includes(':') || isAbsolute(target)
        || !isInside(directory, resolve(dirname(absolute), target))) {
        throw new Error(`Commit symlink ${entry.path} points outside the clean checkout`);
      }
      await mkdir(dirname(absolute), { recursive: true });
      await symlink(target, absolute);
    }
    if (links.length) {
      const root = await realpath(directory);
      for (const entry of links) {
        if (!isInside(root, await realpath(join(directory, entry.path)))) {
          throw new Error(`Commit symlink ${entry.path} resolves outside the clean checkout`);
        }
      }
    }
  }

  private run(args: readonly string[]): Promise<Buffer> {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
    env.GIT_NO_REPLACE_OBJECTS = '1';
    return new Promise((resolve, reject) => {
      execFile('git', ['-c', `core.hooksPath=${this.hooksDir}`, '-c', 'core.fsmonitor=false', '-C', this.repoPath, ...args], {
        env, timeout: 30_000, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer', windowsHide: true,
      }, (error, stdout) => {
        if (error) reject(new GitCommandError(args[0] ?? 'command', typeof error.code === 'number' ? error.code : undefined, error));
        else resolve(stdout);
      });
    });
  }
}
