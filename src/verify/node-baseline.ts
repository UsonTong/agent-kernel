import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join, posix, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { VerificationCommand } from './contract.js';
import { isInside, isRepoPath, type TreeEntry } from './git.js';
import { compareTestReport, type TestReport, type TestRun } from './vitest-baseline.js';

// Keep JSON strings intact in both passes. Never evaluate a config or resolve extends.
function compilerDirectories(contents: string) {
  const json = contents.replace(/^\uFEFF/, '')
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, token => token.startsWith('/') ? ' ' : token)
    .replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, token => token === ',' ? '' : token);
  const options = JSON.parse(json)?.compilerOptions;
  function directory(value: unknown) {
    if (typeof value !== 'string' || !value) return;
    const path = value.replace(/^\.\//, '').replace(/\/$/, '');
    if (path === '.' || value === './') return '.';
    if (isRepoPath(path)) return path;
  }
  const root = directory(options?.rootDir);
  const out = directory(options?.outDir);
  if (root && out) return { root, out };
}

// Check every component before descending. A link back into the tree is also unsafe.
async function regularFile(tree: string, file: string) {
  const parts = file.split('/');
  let path = tree;
  for (const [i, part] of parts.entries()) {
    path = join(path, part);
    const stat = await lstat(path);
    if (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) return false;
  }
  return await realpath(path) === path;
}

function nearestConfig(file: string, entries: ReadonlyMap<string, TreeEntry>) {
  for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
    const config = entries.get(posix.join(dir, 'tsconfig.json'));
    if (config) return config;
    if (dir === '.' || entries.has(posix.join(dir, 'package.json'))) return;
  }
}

async function compiledSource(tree: string, file: string, entries: ReadonlyMap<string, TreeEntry>,
  newTests: ReadonlySet<string>) {
  const ext = posix.extname(file);
  const extensions = ext === '.js' ? ['.ts', '.tsx'] : ext === '.mjs' ? ['.mts'] : ext === '.cjs' ? ['.cts'] : [];
  if (!extensions.length || !isRepoPath(file) || entries.has(file) || newTests.has(file)) return;
  const config = nearestConfig(file, entries);
  if (!config || config.mode === '120000' || !await regularFile(tree, config.path)) return;
  // Only trust the protected Git blob, even if a command rewrote the exported config.
  const bytes = await readFile(join(tree, config.path));
  const hash = createHash(config.id.length === 64 ? 'sha256' : 'sha1');
  if (hash.update('blob ' + bytes.length + '\0').update(bytes).digest('hex') !== config.id) return;
  const dirs = compilerDirectories(bytes.toString('utf8'));
  if (!dirs) return;
  const pkg = posix.dirname(config.path);
  const out = posix.join(pkg, dirs.out);
  if (out !== '.' && !file.startsWith(out + '/')) return;
  const rel = out === '.' ? file : file.slice(out.length + 1);
  const stem = posix.join(pkg, dirs.root, rel).slice(0, -ext.length);
  const sources = extensions.map(suffix => stem + suffix).filter(path => entries.has(path));
  const source = sources[0];
  if (sources.length !== 1 || !source || !newTests.has(source) || nearestConfig(source, entries) !== config) return;
  if (await regularFile(tree, file) && await regularFile(tree, source)) return source;
}

// pnpm test:agents starts a separate node --test process for every compiled test file.
// Use Node's native reporter so the project script still controls discovery and execution.
export async function prepareNodeReporter(scratch: string, tree: string, sequence: number,
  baseline: VerificationCommand['nodeTestBaseline'], newTests: ReadonlySet<string>, entries: ReadonlyMap<string, TreeEntry>) {
  let expected: Set<string> | undefined;
  if (baseline) {
    const directory = join(tree, baseline.directory);
    if (!isRepoPath(baseline.directory) || !isInside(await realpath(tree), await realpath(directory))) {
      throw new Error('Invalid Node test directory');
    }
    expected = new Set((await readdir(directory, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.test.js'))
      .map((entry) => relative(tree, join(entry.parentPath, entry.name)).split(sep).join('/')));
    if (!expected.size) throw new Error('No compiled Node tests');
  }
  const reports = join(scratch, `node-reports-${sequence}`);
  const reporter = join(scratch, `node-reporter-${sequence}.mjs`);
  await mkdir(reports);
  await writeFile(reporter, `
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { relative, resolve, sep, join } from 'node:path';
export default async function* kernelReporter(source) {
  const tests = [];
  const names = [];
  const files = [];
  let fault = false;
  let complete = false;
  const pathOf = file => relative(${JSON.stringify(tree)}, resolve(file.split(String.fromCharCode(92)).join('/'))).split(sep).join('/');
  for await (const { type, data } of source) {
    if (type === 'test:start') names[data.nesting] = data.name;
    if (type === 'test:summary') {
      if (data.file) files.push(pathOf(data.file));
      else {
        complete = true;
        if (data.counts.cancelled || data.counts.failed !== tests.filter(test => test.state === 'fail').length
          || data.counts.tests !== tests.length) fault = true;
      }
    }
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    if (data.details?.type === 'suite') {
      if (type === 'test:fail' && data.details.error?.failureType !== 'subtestsFailed') fault = true;
      continue;
    }
    if (type === 'test:fail' && data.details?.error?.failureType !== 'testCodeFailure') fault = true;
    const state = data.skip ? 'skip' : data.todo ? 'todo' : type === 'test:pass' ? 'pass' : 'fail';
    // Node also emits a passing file wrapper when the file registered no test cases.
    const fileOnly = data.nesting === 0 && data.line === 1 && data.column === 1
      && pathOf(data.name) === pathOf(data.file);
    tests.push({ file: pathOf(data.file), title: [...names.slice(0, data.nesting), data.name].join(' '), state, fileOnly });
  }
  await writeFile(join(${JSON.stringify(reports)}, process.pid + '-' + randomUUID() + '.json'),
    JSON.stringify({ tests, files, fault: fault || !complete }), { flag: 'wx' });
}
`, { flag: 'wx' });
  return {
    nodeOptions: `--test-reporter=${pathToFileURL(reporter).href}`,
    async read(exitCode: number | null): Promise<TestRun> {
      const aggregate: TestReport = { tests: [], fault: false };
      for (const name of await readdir(reports)) {
        const report = JSON.parse(await readFile(join(reports, name), 'utf8')) as TestReport & { files: string[] };
        for (const file of report.files) if (expected && !expected.delete(file)) aggregate.fault = true;
        if (report.fault !== false) aggregate.fault = true;
        aggregate.tests.push(...report.tests);
      }
      if (expected?.size) aggregate.fault = true;
      const sources = new Map<string, string>();
      if (newTests.size && !aggregate.fault && (await lstat(tree)).isDirectory() && await realpath(tree) === tree) {
        for (const file of new Set(aggregate.tests.map(test => test.file))) {
          // Missing, malformed or unsafe mappings cannot contribute evidence.
          const source = await compiledSource(tree, file, entries, newTests).catch(() => undefined);
          if (source) sources.set(file, source);
        }
      }
      return compareTestReport(aggregate, exitCode, baseline?.failures ?? [], newTests, sources);
    },
    async produced() { return (await readdir(reports)).length > 0; },
  };
}
