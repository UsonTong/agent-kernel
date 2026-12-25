import { constants, cp, lstat, mkdir, mkdtemp, readFile, readlink, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { parse } from 'yaml';
import type { VerificationCommand } from './contract.js';
import { isInside, VerificationGit, type TreeEntry } from './git.js';

const inputNames = ['package.json', '*lock*', 'npm-shrinkwrap.json', 'pnpm-workspace.y*ml',
  '.npmrc', '.pnpmrc', '*pnpmfile.*', '.yarnrc*', 'patches/**', '*.patch', '.node-version', '.nvmrc'];
export const dependencyPathspec = [
  ...inputNames.map(pattern => `:(glob,icase)**/${pattern}`),
  ':(glob,exclude,icase)**/node_modules/**',
];
const dependencyInput = /(?:^|\/)(?:package\.json|[^/]*lock[^/]*|npm-shrinkwrap\.json|pnpm-workspace\.ya?ml|\.npmrc|\.pnpmrc|[^/]*pnpmfile\.[^/]+|\.yarnrc[^/]*|patches\/|\.node-version|\.nvmrc)|\.patch$/i;

export function isDependencyInput(path: string): boolean {
  return dependencyInput.test(path);
}

export function dependencyInputsUnchanged(changedPaths: readonly string[]): boolean {
  return !changedPaths.some(isDependencyInput);
}

export async function matchingTrustedInstall(repo: string, tree: string, hooks: string, entries: ReadonlyMap<string, TreeEntry>) {
  try {
    const source = await realpath(repo);
    const files = (await new VerificationGit(source, hooks).filesMatching(dependencyPathspec)).filter(isDependencyInput);
    const expected = [...entries.keys()].filter(path => isDependencyInput(path) && !path.split('/').includes('node_modules'));
    if (files.length !== expected.length || expected.some(file => !files.includes(file))) return undefined;
    for (const file of expected) {
      const from = join(source, file);
      if (await realpath(from) !== from || !(await lstat(from)).isFile() || entries.get(file)?.mode === '120000') return undefined;
      const [working, exported] = await Promise.all([readFile(from, 'latin1'), readFile(join(tree, file), 'latin1')]);
      if (working.replaceAll('\r\n', '\n') !== exported.replaceAll('\r\n', '\n')) return undefined;
    }
    return source;
  } catch {
    return undefined;
  }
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
  baseCommit: string, trustedSource?: string, requireHealthy = false): Promise<boolean> {
  const cache = process.env.KERNEL_VERIFY_PNPM_SNAPSHOT;
  if (!/^[0-9a-f]{40,64}$/.test(baseCommit) || !entries.has('pnpm-lock.yaml')) return false;
  const published = cache && isAbsolute(cache)
    ? resolve(cache, `${process.platform}-${process.arch}-${process.versions.node}`, baseCommit) : undefined;
  for (const source of [published, trustedSource]) {
    if (source && await copyDependencyLayouts(source, tree, scratch, entries, requireHealthy)) return true;
  }
  return false;
}

async function copyDependencyLayouts(source: string, tree: string, scratch: string, entries: ReadonlyMap<string, TreeEntry>,
  requireHealthy: boolean): Promise<boolean> {
  const staging = await mkdtemp(join(scratch, 'dependencies-'));
  const moved: string[] = [];
  try {
    if (await realpath(source) !== source || isInside(tree, source) || isInside(source, tree)) return false;
    const layouts = [...entries.keys()].filter(path => posix.basename(path) === 'package.json')
      .map(path => posix.join(posix.dirname(path), 'node_modules'));
    const installed: string[] = [];
    const links: { path: string; target: string }[] = [];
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
            const target = resolve(dirname(path), link);
            if (!isInside(source, target) || !isInside(source, await realpath(target))) throw new Error('External dependency snapshot link');
            if (isAbsolute(link)) {
              if (process.platform !== 'win32' || !requireHealthy) throw new Error('Absolute dependency snapshot link');
              links.push({ path: relative(source, path), target: relative(source, target) });
              return false;
            }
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
    for (const link of links) {
      await symlink(join(tree, link.target), join(tree, link.path), 'junction');
    }
    // Check final symlink chains against the export, including workspace links.
    for (const destination of moved) {
      for (const entry of await readdir(destination, { recursive: true, withFileTypes: true })) {
        const file = join(entry.parentPath, entry.name);
        if (entry.isSymbolicLink() && !isInside(tree, await realpath(file))) {
          throw new Error('Dependency snapshot link resolves outside the export');
        }
        if (requireHealthy && entry.isFile() && basename(entry.parentPath) === '.bin') {
          const original = await readFile(file, 'utf8');
          const updated = original.replaceAll(source, () => tree)
            .replaceAll(source.replaceAll('\\', '/'), () => tree.replaceAll('\\', '/'));
          if (updated !== original) await writeFile(file, updated);
        }
      }
    }
    if (requireHealthy) await assertHealthyInstall(tree, entries);
    return true;
  } catch {
    for (const directory of moved) await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    return false;
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 3 });
  }
}

type Manifest = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  bin?: string | Record<string, string>;
};

type PlatformRestriction = { os?: string[]; cpu?: string[] };

function supportsHost(values: string[] | undefined, host: string): boolean {
  if (!values?.length) return true;
  return !values.includes(`!${host}`) && (values.includes(host) || values.every(value => value.startsWith('!')));
}

async function assertHealthyInstall(tree: string, entries: ReadonlyMap<string, TreeEntry>): Promise<void> {
  const metadata = join(tree, 'node_modules');
  const lock = (await readFile(join(tree, 'pnpm-lock.yaml'), 'utf8')).replaceAll('\r\n', '\n');
  const virtualLock = (await readFile(join(metadata, '.pnpm', 'lock.yaml'), 'utf8')).replaceAll('\r\n', '\n');
  const modules = parse(await readFile(join(metadata, '.modules.yaml'), 'utf8')) as {
    layoutVersion?: number; packageManager?: string; included?: Record<string, boolean>;
  } | null;
  if (lock !== virtualLock || modules?.layoutVersion !== 5 || !modules.packageManager?.startsWith('pnpm@')
    || !['dependencies', 'devDependencies', 'optionalDependencies'].every(key => modules.included?.[key] === true)) {
    throw new Error('Missing or mismatched pnpm install metadata');
  }
  const packages = (parse(lock) as { packages?: Record<string, PlatformRestriction> }).packages ?? {};
  const platformVersions = new Map<string, PlatformRestriction[]>();
  for (const [id, restriction] of Object.entries(packages)) {
    const version = id.indexOf('@', 1);
    if (version < 0) continue;
    const name = id.slice(0, version);
    const versions = platformVersions.get(name) ?? [];
    versions.push(restriction);
    platformVersions.set(name, versions);
  }
  const checked = new Set<string>();
  const readManifest = async (file: string): Promise<Manifest> => JSON.parse(await readFile(file, 'utf8')) as Manifest;
  const inspect = async (directory: string, workspace: boolean): Promise<void> => {
    if (checked.has(directory)) return;
    checked.add(directory);
    const manifest = await readManifest(join(directory, 'package.json'));
    const peers = Object.keys(manifest.peerDependencies ?? {}).filter(name => !manifest.peerDependenciesMeta?.[name]?.optional);
    const dependencies = { ...manifest.dependencies, ...(workspace ? manifest.devDependencies : {}),
      ...manifest.optionalDependencies };
    for (const name of new Set([...Object.keys(dependencies), ...peers])) {
      const optional = Object.hasOwn(manifest.optionalDependencies ?? {}, name);
      const versions = platformVersions.get(name);
      if (optional && versions?.length && versions.every(version =>
        !supportsHost(version.os, process.platform) || !supportsHost(version.cpu, process.arch))) continue;
      if (!/^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/.test(name)) throw new Error('Invalid dependency name');
      let parent = directory;
      for (;;) {
        const modules = basename(parent) === 'node_modules' ? parent : join(parent, 'node_modules');
        const installed = await realpath(join(modules, name)).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          return undefined;
        });
        if (installed) {
          if (!isInside(tree, installed)) throw new Error('Dependency resolves outside the export');
          const dependency = await readManifest(join(installed, 'package.json'));
          const bins = typeof dependency.bin === 'string' ? [dependency.bin] : Object.values(dependency.bin ?? {});
          for (const bin of bins) {
            if (!isInside(installed, resolve(installed, bin)) || !(await lstat(join(installed, bin))).isFile()) {
              throw new Error('Missing dependency executable');
            }
          }
          if (workspace && bins.length) {
            const names = typeof dependency.bin === 'string' ? [basename(name)] : Object.keys(dependency.bin ?? {});
            for (const executable of names) {
              const shim = process.platform === 'win32' ? `${executable}.cmd` : executable;
              await readFile(join(modules, '.bin', shim));
            }
          }
          await inspect(installed, false);
          break;
        }
        if ((workspace && !peers.includes(name)) || parent === tree) throw new Error(`Missing installed dependency: ${name}`);
        parent = dirname(parent);
      }
    }
  };
  for (const file of entries.keys()) {
    if (posix.basename(file) === 'package.json' && !file.split('/').includes('node_modules')) {
      const directory = dirname(join(tree, file));
      // A linked workspace may have been checked as a transitive package already.
      checked.delete(directory);
      await inspect(directory, true);
    }
  }
}
