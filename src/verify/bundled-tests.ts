import { mkdtemp, readFile, readdir, realpath } from 'node:fs/promises';
import type { Profiler } from 'node:inspector';
import { join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isInside, isRepoPath, type TreeEntry } from './git.js';

/**
 * A bundled test entry can run a custom suite without a framework reporter. For
 * unminified bundles with esbuild module boundaries, require V8 to have entered
 * a function in the new module in the same generated script as the approved entry.
 * Merely importing, bundling or mentioning a test does not count.
 */
export async function prepareBundleCoverage(env: NodeJS.ProcessEnv, tree: string, entries: ReadonlyMap<string, TreeEntry>,
  appended: readonly string[], tests: ReadonlySet<string>) {
  const directory = await mkdtemp(join(env.HOME!, 'test-coverage-'));
  env.NODE_V8_COVERAGE = directory;
  async function inspect(script: Profiler.ScriptCoverage, passed: Set<string>) {
    if (!script.url.startsWith('file:') || !/\.[cm]?js$/.test(script.url)) return;
    const path = fileURLToPath(script.url);
    if (!isInside(tree, path) || entries.has(relative(tree, path).split(sep).join('/'))
      || !isInside(tree, await realpath(path))) return;
    const code = await readFile(path, 'utf8');
    const sections = [...code.matchAll(/^\/\/ ([^\r\n]+\.[cm]?[jt]sx?)\r?$/gm)];
    const roots = new Set<string>();
    for (const [, name] of sections) {
      if (!name || !isRepoPath(name)) continue;
      for (const entry of appended) {
        if (entry === name || entry.endsWith('/' + name)) roots.add(entry.slice(0, -name.length));
      }
    }
    if (roots.size !== 1) return;
    const [root] = roots;
    for (const [i, section] of sections.entries()) {
      if (!isRepoPath(section[1]!)) continue;
      const file = posix.join(root!, section[1]!);
      if (!tests.has(file)) continue;
      const end = sections[i + 1]?.index ?? code.length;
      if (script.functions.some(({ ranges: [range] }) => range && range.count > 0
        && range.startOffset > section.index && range.endOffset <= end)) passed.add(file);
    }
  }
  return async () => {
    const passed = new Set<string>();
    for (const name of await readdir(directory)) {
      if (!/^coverage-.*\.json$/.test(name)) continue;
      const { result } = JSON.parse(await readFile(join(directory, name), 'utf8')) as { result: Profiler.ScriptCoverage[] };
      for (const script of result) await inspect(script, passed).catch(() => undefined);
    }
    return [...passed].sort();
  };
}
