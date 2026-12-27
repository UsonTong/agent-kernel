import { lstat, readdir, realpath } from 'node:fs/promises';
import { join, parse, resolve, win32 } from 'node:path';
import type { Ledger } from '../ledger/ledger.js';
import { filesystemPath, removeScratchTree } from '../runtime/temp-directories.js';
import { MANAGED_SCRATCH_NAME_RE } from './worktree-cleanup.js';

function key(path: string): string {
  return win32.normalize(path.replaceAll('/', '\\').replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, ''))
    .replace(/\\+$/, '').toLowerCase();
}

// A path can have multiple attempts, including executions without a dispatch ID.
// Every reference must allow removal. Re-read after ledger changes during a long sweep.
function scratchIndex(ledger: Ledger, roots: string[], live: ReadonlySet<string>) {
  const entries = new Map<string, number>();
  const protectedPaths = [...roots, ...live, ledger.path, ledger.docsDir].map(key);
  for (const row of ledger.db.prepare('SELECT repo_path FROM projects').all()) {
    protectedPaths.push(key(String(row.repo_path)));
  }
  for (const row of ledger.db.prepare(`
    SELECT e.worktree_path AS path, MAX(t.updated_at, COALESCE(e.finished_at, 0)) AS lastUse,
      t.project_id = 'adhoc' AND t.status IN ('done','failed','cancelled')
        AND e.status NOT IN ('starting','running','reverifying') AS settled
    FROM executions e LEFT JOIN tasks t ON t.id=e.task_id WHERE e.worktree_path IS NOT NULL
  `).iterate()) {
    const path = key(String(row.path));
    entries.set(path, row.settled ? Math.max(entries.get(path) ?? 0, Number(row.lastUse)) : Infinity);
    if (!row.settled) protectedPaths.push(path);
  }
  return (directory: string, name: string, cutoff: number) => {
    const path = key(directory);
    if (protectedPaths.some(p => p === path || p.startsWith(path + '\\'))) return false;
    const lastUse = entries.get(path);
    // Restrict unrecorded children to generated names, including historical bare UUIDs.
    return lastUse === undefined ? MANAGED_SCRATCH_NAME_RE.test(name) : lastUse < cutoff;
  };
}

export async function pruneScratchDirs(ledger: Ledger, configured: readonly string[], cutoff: number,
  live: ReadonlySet<string>, onError: (error: unknown) => void): Promise<string[]> {
  const removed: string[] = [];
  const roots = [...new Set(configured.map(root => resolve(root)))];
  let version: string | undefined;
  let eligible: ReturnType<typeof scratchIndex> | undefined;
  const changes = ledger.db.prepare('SELECT total_changes() AS writes, data_version AS version FROM pragma_data_version');
  for (const root of roots) {
    try {
      const fsRoot = filesystemPath(root);
      if (root === parse(root).root || (await lstat(fsRoot)).isSymbolicLink()
        || key(await realpath(fsRoot)) !== key(root)) continue;
      for (const name of await readdir(fsRoot)) {
        if (name.toLowerCase() === 'kernel-mailbox') continue;
        const directory = join(root, name);
        try {
          const stat = await lstat(filesystemPath(directory));
          if (!stat.isDirectory() || stat.isSymbolicLink() || !(stat.mtimeMs < cutoff)) continue;
          const current = JSON.stringify(changes.get());
          if (!eligible || current !== version) {
            eligible = scratchIndex(ledger, roots, live);
            version = current;
          }
          if (!eligible(directory, name, cutoff)) continue;
          await removeScratchTree(directory);
          removed.push(directory);
        } catch (error) {
          onError(error);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') onError(error);
    }
  }
  return removed;
}
