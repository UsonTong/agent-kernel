import { constants, cp, lstat, mkdir, mkdtemp, readlink, readdir, realpath, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, resolve } from 'node:path';
import type { VerificationCommand } from './contract.js';
import { isInside, type TreeEntry } from './git.js';

const dependencyInput = /(?:^|\/)(?:package\.json|[^/]*lock[^/]*|npm-shrinkwrap\.json|pnpm-workspace\.ya?ml|\.npmrc|\.pnpmfile\.[^/]+|\.yarnrc[^/]*|patches\/)|\.patch$/i;

export function dependencyInputsUnchanged(changedPaths: readonly string[]): boolean {
  return !changedPaths.some(path => dependencyInput.test(path));
}

export function isSnapshotInstall(command: VerificationCommand): boolean {
  const args = command.args ?? [];
  return /^pnpm(?:\.cmd|\.exe)?$/i.test(command.file) && (command.cwd ?? '.') === '.'
    && args[0] === 'install' && args.includes('--ignore-scripts') && args.includes('--frozen-lockfile')
    && args.slice(1).every(arg => ['--ignore-scripts', '--frozen-lockfile', '--offline',
      '--package-import-method=hardlink', '--package-import-method=clone-or-copy'].includes(arg));
}

/** Copy an operator-prepared frozen install. Candidate processes only see private copies. */
export async function seedDependencySnapshot(tree: string, scratch: string, entries: ReadonlyMap<string, TreeEntry>,
  baseCommit: string): Promise<boolean> {
  const cache = process.env.KERNEL_VERIFY_PNPM_SNAPSHOT;
  if (!cache || !isAbsolute(cache) || !/^[0-9a-f]{40,64}$/.test(baseCommit)
    || !entries.has('pnpm-lock.yaml')) return false;
  const source = resolve(cache, `${process.platform}-${process.arch}-${process.versions.node}`, baseCommit);
  const staging = await mkdtemp(join(scratch, 'dependencies-'));
  const moved: string[] = [];
  try {
    if (await realpath(source) !== source || isInside(tree, source) || isInside(source, tree)) return false;
    const layouts = [...entries.keys()].filter(path => posix.basename(path) === 'package.json')
      .map(path => posix.join(posix.dirname(path), 'node_modules'));
    const installed: string[] = [];
    for (const layout of layouts) {
      const from = join(source, layout);
      const stat = await lstat(from).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!stat) continue;
      if (!stat.isDirectory() || await realpath(from) !== from) return false;
      const target = join(tree, layout);
      if (await realpath(dirname(target)) !== dirname(target)) return false;
      const destination = join(staging, layout);
      await mkdir(dirname(destination), { recursive: true });
      await cp(from, destination, {
        recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true, mode: constants.COPYFILE_FICLONE,
        async filter(path) {
          const item = await lstat(path);
          if (item.isSymbolicLink()) {
            const link = await readlink(path);
            if (isAbsolute(link) || !isInside(source, resolve(dirname(path), link))) throw new Error('External dependency snapshot link');
          } else if (!item.isDirectory() && !item.isFile()) {
            throw new Error('Unsupported dependency snapshot entry');
          }
          return true;
        },
      });
      installed.push(layout);
    }
    if (!installed.includes('node_modules')) return false;
    for (const layout of installed) {
      const destination = join(tree, layout);
      const existing = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (existing) throw new Error('Dependency snapshot collides with export');
      await rename(join(staging, layout), destination);
      moved.push(destination);
    }
    // Check final symlink chains against the export, including workspace links.
    for (const destination of moved) {
      for (const entry of await readdir(destination, { recursive: true, withFileTypes: true })) {
        if (entry.isSymbolicLink() && !isInside(tree, await realpath(join(entry.parentPath, entry.name)))) {
          throw new Error('Dependency snapshot link resolves outside the export');
        }
      }
    }
    return true;
  } catch {
    for (const directory of moved) await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    return false;
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 3 });
  }
}
