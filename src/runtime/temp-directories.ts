import { mkdtempSync } from 'node:fs';
import { lstat, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep, win32 } from 'node:path';

const managedName = /^agent-kernel-(?:verify|review|git|baseline)-[A-Za-z0-9_-]{4,}$/;
const activeDirectories = new Set<string>();
const removeOptions = { recursive: true, force: true, maxRetries: 5, retryDelay: 250 };

function filesystemPath(directory: string): string {
  return process.platform === 'win32' ? win32.toNamespacedPath(directory) : directory;
}

export function removeTempTree(directory: string): Promise<void> {
  return rm(filesystemPath(directory), removeOptions);
}

export async function createKernelTempDir(kind: 'verify' | 'review' | 'git' | 'baseline', root = tmpdir()): Promise<string> {
  const canonicalRoot = await realpath(root);
  // Register in the same turn as creation so a reconciliation scan cannot see an unregistered directory.
  const directory = mkdtempSync(join(canonicalRoot, `agent-kernel-${kind}-`));
  activeDirectories.add(directory);
  return directory;
}

export async function removeKernelTempDir(directory: string): Promise<void> {
  try {
    await removeTempTree(directory);
  } finally {
    activeDirectories.delete(directory);
  }
}

export async function pruneOrphanTempDirs(
  tempRoot: string | undefined, olderThanMs: number, onError: (error: unknown) => void,
): Promise<number> {
  let pruned = 0;
  const roots = new Set<string>();
  const reportError = (error: unknown): void => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') onError(error);
  };
  const systemRoot = tmpdir();
  for (const root of new Set([tempRoot ?? systemRoot, systemRoot])) {
    try {
      roots.add(await realpath(root));
    } catch (error) {
      reportError(error);
    }
  }
  for (const root of roots) {
    try {
      for (const name of await readdir(filesystemPath(root))) {
        if (!managedName.test(name)) continue;
        const directory = join(root, name);
        // A configured root can itself sit underneath a matching name in the system root.
        if ([...roots].some(other => {
          const path = relative(directory, other);
          return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
        })) continue;
        try {
          const stat = await lstat(filesystemPath(directory));
          if (!stat.isDirectory() || stat.isSymbolicLink() || !(stat.mtimeMs < olderThanMs)
            || activeDirectories.has(directory)) continue;
          await removeTempTree(directory);
          pruned++;
        } catch (error) {
          reportError(error);
        }
      }
    } catch (error) {
      reportError(error);
    }
  }
  return pruned;
}
