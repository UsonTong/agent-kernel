import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
  statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parsePolicy, createDefaultPolicy, decideRework, isDocsOnlyDiff, verifyCommit, type VerificationCheckId, type VerifyCommitRequest } from '../src/index.js';
import { GitCommandError, VerificationGit } from '../src/verify/git.js';
import { acceptanceContract } from '../src/api/service.js';
import { checkProjectBaseline, missingTestFiles, runCleanCommands } from '../src/verify/runner.js';
import { dependencyInputsUnchanged, matchingTrustedInstall, seedDependencySnapshot } from '../src/verify/dependency-snapshot.js';
import { prepareVitestReporter, readVitestBaseline } from '../src/verify/vitest-baseline.js';
import { prepareNodeReporter } from '../src/verify/node-baseline.js';
import { shrinkProjectBaseline } from '../src/verify/project-contract.js';
import { acquireVerifySlot, verifyLimits } from '../src/verify/slots.js';
import { Ledger } from '../src/ledger/ledger.js';

const legacyRouting = parsePolicy({ blastRadius: { enabled: false } });

const baselineSource = "exports.greet = (input) => input.toLowerCase();\n";
const baselineTest = [
  "const assert = require('node:assert/strict');",
  "const { greet } = require('../src/greet.cjs');",
  'function test_greeting_contract() {',
  "  assert.equal(greet('MiXeD-Input-85'), 'mixed-input-85');",
  '}',
  'test_greeting_contract();',
  '',
].join('\n');
const legalSource = "exports.greet = (input) => input.trim().toLowerCase();\n";

test('ADR-13 cloud contract preserves full scripts and validates fastArgs as argv', () => {
  const commands = ['web', 'api'].map((suite) => ({
    file: 'pnpm', args: ['run', `test:${suite}`],
    fastArgs: ['run', `test:${suite}`, '--changed={baseCommit}', '--passWithNoTests'],
    whenPaths: [suite === 'web' ? 'apps/web/' : 'apps/hono-api/'],
  }));
  const accepted = acceptanceContract({ commands });
  assert.deepEqual(accepted.commands.map(c => c.args), [['run', 'test:web'], ['run', 'test:api']]);
  assert.deepEqual(accepted.commands.map(c => c.fastArgs), commands.map(c => c.fastArgs));
  assert.throws(() => acceptanceContract({ commands: [{ ...commands[0], fastArgs: ['run', 1] }] }), /arguments/i);
});

function gitFixture(t: TestContext) {
  const directory = mkdtempSync(join(process.cwd(), '.test-tmp-verify-fixture-'));
  const repo = join(directory, 'repo');
  const scratch = join(directory, 'scratch');
  const hooks = join(directory, 'hooks');
  for (const path of [repo, scratch, hooks]) mkdirSync(path);
  t.after(() => rmSync(directory, { recursive: true }));

  function git(...args: string[]): string {
    return execFileSync('git', ['-c', `core.hooksPath=${hooks}`, '-c', 'core.fsmonitor=false',
      '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=fixture', '-c', 'user.email=fixture@local',
      '-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  }

  function changedFile(relative: string, contents: string | null): void {
    const file = join(repo, relative);
    if (contents === null) {
      rmSync(file);
    } else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, contents);
    }
  }

  function commit(changes: Record<string, string | null>, title = 'Candidate'): string {
    for (const [path, body] of Object.entries(changes)) changedFile(path, body);
    git('add', '-A');
    git('commit', '--quiet', '-m', title);
    return git('rev-parse', 'HEAD');
  }

  git('init', '--quiet', '--initial-branch=main');
  const baseCommit = commit({
    '.gitattributes': 'src/greet.cjs export-ignore\n',
    '.gitignore': '/dirty-input\n',
    '.claude/settings.json': '{"example":true}\n',
    'src/greet.cjs': baselineSource,
    'tests/greet.test.cjs': baselineTest,
    'tests/conftest.py': '# project fixtures\n',
    'tools/verified.txt': 'trusted\n',
  }, 'Baseline');

  const request = (headCommit: string, overrides: Partial<VerifyCommitRequest> = {}): VerifyCommitRequest => ({
    repoPath: repo, tempRoot: scratch, baseCommit, headCommit, authorProvider: 'claude', reviewerProvider: 'codex',
    reviewer: async () => ({ decision: 'approve', summary: 'Reviewed the committed diff' }),
    contract: { commands: [{ file: process.execPath, args: ['tests/greet.test.cjs'] }], protectedPaths: ['tools/verified.txt'] },
    ...overrides,
  });

  return { baseCommit, repo, scratch, request, git, commit, changedFile };
}

test('fast Vitest resolves the Git baseline, credits explicit files and permits a reported empty graph', async (t) => {
  const f = gitFixture(t);
  const driver = `
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
const args = process.argv.slice(2);
const changed = args.find(arg => arg.startsWith('--changed='));
if (!changed && args[0] === 'standard') {
  if (!/^[0-9a-f]{40}$/.test(args[1])) process.exit(1);
} else {
  const setting = args.find(arg => arg.startsWith('--reporter='));
  const reporter = new (await import(pathToFileURL(setting.slice('--reporter='.length)).href)).default();
  if (changed) {
    const base = changed.slice('--changed='.length);
    const diff = execFileSync('git', ['diff', '--name-only', base + '...HEAD'], { encoding: 'utf8' });
    if (!diff.includes('apps/web/')) process.exit(2);
    if (args.includes('--simulate-no-files')) {
      console.error('No test files found, exiting with code 0');
      process.exit(0);
    }
    await reporter.onFinished([], []);
  } else {
    const picked = args.filter(arg => arg.endsWith('.test.ts'));
    await reporter.onFinished(picked.filter(file => !file.includes('omitted.test.ts')).map(filepath => ({
      filepath, tasks: [{ type: 'test', name: 'runs explicitly', result: { state: 'pass' } }]
    })), []);
  }
}
`;
  const baseCommit = f.commit({
    'tools/driver.mjs': driver,
    'apps/web/style.css': 'a {}',
    'apps/hono-api/index.ts': 'export {};',
  });
  const style = f.commit({ 'apps/web/style.css': 'a { color: red }' });
  const webOnly = f.commit({ 'apps/web/isolated.test.ts': 'test code' });
  const added = f.commit({ 'apps/hono-api/isolated.test.ts': 'api test code' });
  const omitted = f.commit({ 'apps/web/omitted.test.ts': 'test still not discovered' });
  const command = {
    file: process.execPath, cwd: 'apps/web', whenPaths: ['apps/web/'],
    args: ['../../tools/driver.mjs', 'standard', '{baseCommit}'],
    fastArgs: ['../../tools/driver.mjs', '--changed={baseCommit}', '--passWithNoTests'],
  };
  const api = { ...command, cwd: 'apps/hono-api', whenPaths: ['apps/hono-api/'] };
  const earlyExit = { ...command, fastArgs: [...command.fastArgs, '--simulate-no-files'] };
  const apiEarlyExit = { ...api, fastArgs: earlyExit.fastArgs, whenPaths: ['apps/'] };
  const fast = (head: string, commands = [command]) => verifyCommit(f.request(head, {
    baseCommit, verifyProfile: 'fast', contract: { commands },
  }));
  const noTests = await fast(style);
  assert.equal(noTests.verdict, 'verified', JSON.stringify(noTests.evidence));
  assert.equal(noTests.evidence.commands[0]?.testRun?.executed, 0);
  const empty = { failures: [], executed: 0, passed: true, partial: true };
  const noReport = await fast(style, [earlyExit]);
  assert.equal(noReport.verdict, 'verified', JSON.stringify(noReport.evidence));
  assert.deepEqual(noReport.evidence.commands[0]?.testRun, empty);
  const outOfScope = await fast(webOnly, [command, apiEarlyExit]);
  assert.equal(outOfScope.verdict, 'verified', JSON.stringify(outOfScope.evidence));
  assert.deepEqual(outOfScope.evidence.commands[1]?.testRun, empty);
  const required = await fast(added, [command, apiEarlyExit]);
  assert.equal(required.verdict, 'falsified');
  assert.equal(required.evidence.commands[1]?.testRun?.passed, false);
  const extra = await fast(added, [command, api]);
  assert.equal(extra.verdict, 'verified', JSON.stringify(extra.evidence));
  assert.deepEqual(extra.evidence.commands.map(c => c.passedTestFiles), [
    ['apps/web/isolated.test.ts'], ['apps/hono-api/isolated.test.ts'],
  ]);
  const missing = await verifyCommit(f.request(omitted, {
    baseCommit, verifyProfile: 'fast', express: true, contract: { commands: [command, api] },
  }));
  assert.equal(missing.verdict, 'falsified');
  assert.deepEqual(missing.evidence.commands[0]?.incompleteTestFiles, ['apps/web/omitted.test.ts']);
  const automatic = await verifyCommit(f.request(style, { baseCommit, contract: { commands: [command] } }));
  assert.equal(automatic.verdict, 'verified');
  assert.deepEqual(automatic.evidence.commands[0]?.args, noTests.evidence.commands[0]?.args);
  const standard = await verifyCommit(f.request(style, { baseCommit, forceFullVerify: true, contract: { commands: [command] } }));
  assert.equal(standard.verdict, 'verified');
  assert.deepEqual(standard.evidence.commands[0]?.args, ['../../tools/driver.mjs', 'standard', baseCommit]);
});

test('missing Vitest reports require an allowed, successful no-files exit with no required tests', async (t) => {
  const { scratch } = gitFixture(t);
  const report = join(scratch, 'vitest.json');
  const selection = {
    allowEmpty: true,
    output: { stdoutTail: '\u001b[33mNo test files found, exiting with code 0\u001b[39m', stderrTail: '' },
  };
  assert.deepEqual(await readVitestBaseline(report, 0, [], new Set(), selection),
    { failures: [], executed: 0, passed: true, partial: true });
  for (const [label, exitCode, options, required] of [
    ['no signal', 0, { ...selection, output: { stdoutTail: '', stderrTail: 'done' } }, []],
    ['nonzero exit', 1, selection, []],
    ['empty selection disabled', 0, { ...selection, allowEmpty: false }, []],
    ['full run', 0, undefined, []],
    ['new test file', 0, selection, ['apps/web/added.test.ts']],
    ['required changed test file', 0, { ...selection, hasRequiredFiles: true }, []],
  ] as const) {
    assert.equal((await readVitestBaseline(report, exitCode, [], new Set(required), options)).passed, false, label);
  }
  assert.equal((await readVitestBaseline(scratch, 0, [], new Set(), selection)).passed, false, 'report read error');
  writeFileSync(report, '{');
  assert.equal((await readVitestBaseline(report, 0, [], new Set(), selection)).passed, false, 'corrupt report');
});

test('trusted pnpm layouts require matching inputs, metadata and workspace dependencies', async (t) => {
  const f = gitFixture(t);
  const manifest = '{"dependencies":{"example":"1.0.0"}}';
  const lock = 'lockfileVersion: 9.0\n';
  const base = f.commit({ 'package.json': '{}', 'apps/web/package.json': manifest, 'pnpm-lock.yaml': lock,
    'pnpm-workspace.yaml': 'packages: ["apps/*"]\n' });
  const git = new VerificationGit(f.repo, join(f.scratch, 'hooks'));
  const entries = await git.tree(base);
  const tree = join(f.scratch, 'export');
  mkdirSync(tree);
  await git.exportTree(entries, tree);
  const store = join(f.repo, 'node_modules/.pnpm');
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, 'lock.yaml'), lock);
  writeFileSync(join(f.repo, 'node_modules/.modules.yaml'),
    'layoutVersion: 5\npackageManager: pnpm@10.0.0\nincluded: {dependencies: true, devDependencies: true, optionalDependencies: true}\n');
  const installed = join(store, 'example@1.0.0/node_modules/example');
  mkdirSync(installed, { recursive: true });
  writeFileSync(join(installed, 'package.json'), '{"name":"example","version":"1.0.0"}');
  const workspace = join(f.repo, 'apps/web/node_modules');
  mkdirSync(workspace);
  const source = await matchingTrustedInstall(f.repo, tree, f.scratch, entries);
  assert.ok(source);
  assert.equal(await seedDependencySnapshot(tree, f.scratch, entries, base, source, true), false);
  assert.equal(existsSync(join(tree, 'node_modules')), false);
  symlinkSync(process.platform === 'win32' ? installed : '../../../node_modules/.pnpm/example@1.0.0/node_modules/example',
    join(workspace, 'example'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await seedDependencySnapshot(tree, f.scratch, entries, base, source, true), true);
  assert.equal(realpathSync(join(tree, 'apps/web/node_modules/example')),
    join(tree, 'node_modules/.pnpm/example@1.0.0/node_modules/example'));
  f.changedFile('.pnpmrc', 'node-linker=hoisted');
  assert.equal(await matchingTrustedInstall(f.repo, tree, f.scratch, entries), undefined);
  assert.equal(dependencyInputsUnchanged(['apps/web/.pnpmrc']), false);
});

test('batched Git blobs retry a Windows process failure and retain path and stderr on exhaustion', async (t) => {
  const fixture = gitFixture(t);
  class UnstableGit extends VerificationGit {
    attempts = 0;
    constructor(private readonly failures: number) { super(fixture.repo, fixture.scratch); }
    override run(args: readonly string[], input?: string) {
      if (args[0] === 'cat-file' && ++this.attempts <= this.failures) {
        return Promise.reject(new GitCommandError('cat-file', 1073807364, 'object reader interrupted'));
      }
      return super.run(args, input);
    }
  }
  const transient = new UnstableGit(1);
  const entries = await transient.tree(fixture.baseCommit);
  const blobs = [];
  for await (const [, content] of transient.blobs([entries.get('src/greet.cjs')!, entries.get('tests/greet.test.cjs')!])) {
    blobs.push(content.toString());
  }
  assert.deepEqual(blobs, [baselineSource, baselineTest]);
  assert.equal(transient.attempts, 2);
  const permanent = new UnstableGit(3);
  await assert.rejects(permanent.blob(entries.get('tests/greet.test.cjs')!), /tests\/greet\.test\.cjs.*exitCode=1073807364.*stderr=object reader interrupted/);
  assert.equal(permanent.attempts, 3);
});

test('reference Kotlin files do not require a JUnit run', async (t) => {
  const fixture = gitFixture(t);
  const head = fixture.commit({ 'docs/acceptance/night-simulation/NightSimulationTest.kt': 'class NightSimulationTest\n' });
  const result = await verifyCommit(fixture.request(head, {
    workflowMode: 'v0_direct',
    executeClean: async () => assert.fail('the documentation export needs no commands'),
  }));
  assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence));
  assert.equal(result.evidence.fastPath, 'docs_only');
});

test('new API TypeScript tests match Windows and subpackage-relative reports and execute through node --test', async (t) => {
  const fixture = gitFixture(t);
  const path = 'apps/api/test/buyer-order-redline-boundaries.test.ts';
  const base = fixture.commit({ 'apps/api/index.ts': 'export const value = 1;\n' });
  const head = fixture.commit({
    'apps/api/index.ts': 'export const value = 2;\n',
    [path]: "import { test } from 'node:test'; test('new boundaries', () => {});\n",
  });
  const command = { file: process.execPath, args: ['--test', 'test/buyer-order-redline-boundaries.test.ts'], cwd: 'apps/api' };
  const request = fixture.request(head, { baseCommit: base, workflowMode: 'v1_standard', contract: { commands: [command] } });
  for (const reported of [path.replaceAll('/', '\\'), '.\\test\\buyer-order-redline-boundaries.test.ts']) {
    const evidence = { ...command, exitCode: 0, timedOut: false, stderrTail: '', stdoutTail: '', passedTestFiles: [reported] };
    const result = await verifyCommit({ ...request, executeClean: async () => [evidence] });
    assert.deepEqual(missingTestFiles([path], [evidence]), []);
    assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence));
  }
  const result = await verifyCommit(request);
  assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence));
  assert.deepEqual(result.evidence.commands[0]?.passedTestFiles, [path]);

  const { reporter, report } = await prepareVitestReporter(fixture.scratch, fixture.repo, 0);
  const { default: Reporter } = await import(pathToFileURL(reporter).href);
  await new Reporter().onTestRunEnd([{
    type: 'module', moduleId: join(fixture.repo, path).replaceAll('/', '\\'),
    errors: () => [],
    children: [{ type: 'test', name: 'new boundaries', result: () => ({ state: 'passed' }), options: { mode: 'run' } }],
  }], [], 'passed');
  assert.deepEqual((await readVitestBaseline(report, 0, [], new Set([path]))).passedFiles, [path]);
});

test('incremental acceptance scopes unrelated installs and direct heavy checks before dispatch', async (t) => {
  const fixture = gitFixture(t);
  const head = fixture.commit({ 'apps/api/index.ts': 'export const n = 2;\n' });
  const commands = [
    { file: 'node', args: ['npm-cli.js', '--prefix', 'apps/director-desk', 'ci', '--ignore-scripts'] },
    { file: 'pnpm', args: ['test'], cwd: 'apps/director-desk' },
    { file: 'pnpm', args: ['test:e2e'] },
    { file: 'pnpm', args: ['typecheck'], cwd: 'apps/api' },
    { file: 'pnpm', args: ['custom-all'], guardedOnly: true },
  ];
  for (const [workflowMode, expected] of [
    ['v0_direct', [commands[3]]], ['v1_standard', [commands[3]]], ['v2_guarded', commands],
  ] as const) {
    const result = await verifyCommit(fixture.request(head, {
      workflowMode, contract: { commands },
      executeClean: async (_, active) => {
        assert.deepEqual(active, expected);
        return active.map(command => ({ ...command, args: [...command.args!], cwd: command.cwd ?? '.',
          exitCode: 0, timedOut: false, stdoutTail: '', stderrTail: '' }));
      },
    }));
    assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence));
  }
  const scope = { changedPaths: ['apps/api/index.ts'], direct: true };
  const commandsRun: Parameters<typeof runCleanCommands>[5] = [];
  await runCleanCommands(new VerificationGit(fixture.repo, fixture.scratch), new Map(), commands.slice(0, 2),
    fixture.scratch, fixture.scratch, commandsRun, new Set(), scope);
  assert.equal(existsSync(join(fixture.scratch, 'tree')), false);
  assert.equal(commandsRun.filter(command => command.skipped).length, 2);
});

test('frozen dependency snapshot is copied privately and dependency input changes disable reuse', async (t) => {
  const fixture = gitFixture(t);
  const baseline = fixture.commit({ 'package.json': '{}\n', 'pnpm-lock.yaml': 'lockfileVersion: 9.0\n' });
  const cache = join(fixture.scratch, 'snapshot-cache');
  const dependencies = join(cache, `${process.platform}-${process.arch}-${process.versions.node}`, baseline, 'node_modules');
  mkdirSync(dependencies, { recursive: true });
  writeFileSync(join(dependencies, 'marker'), 'trusted dependency');
  const previous = process.env.KERNEL_VERIFY_PNPM_SNAPSHOT;
  process.env.KERNEL_VERIFY_PNPM_SNAPSHOT = cache;
  t.after(() => {
    if (previous === undefined) delete process.env.KERNEL_VERIFY_PNPM_SNAPSHOT;
    else process.env.KERNEL_VERIFY_PNPM_SNAPSHOT = previous;
  });
  const git = new VerificationGit(fixture.repo, fixture.scratch);
  const entries = await git.tree(baseline);
  const tree = join(fixture.scratch, 'export');
  mkdirSync(tree);
  assert.equal(dependencyInputsUnchanged(['apps/api/test/order.test.ts']), true);
  assert.equal(dependencyInputsUnchanged(['apps/api/package.json']), false);
  assert.equal(dependencyInputsUnchanged(['pnpm-lock.yaml']), false);
  assert.equal(await seedDependencySnapshot(tree, fixture.scratch, entries, baseline), true);
  writeFileSync(join(tree, 'node_modules', 'marker'), 'modified in export');
  assert.equal(readFileSync(join(dependencies, 'marker'), 'utf8'), 'trusted dependency');
});

test('KERNEL_VERIFY_MAX_CONCURRENT limits simultaneous heavy clean verifications', async (t) => {
  const fixture = gitFixture(t);
  const head = fixture.commit({ 'src/greet.cjs': baselineSource + '\n// pool check\n' });
  const prev = process.env.KERNEL_VERIFY_MAX_CONCURRENT;
  process.env.KERNEL_VERIFY_MAX_CONCURRENT = '1';
  t.after(() => {
    if (prev === undefined) delete process.env.KERNEL_VERIFY_MAX_CONCURRENT;
    else process.env.KERNEL_VERIFY_MAX_CONCURRENT = prev;
  });
  const lockFile = join(fixture.scratch, 'active.lock');
  const script = `const fs = require('node:fs'); const lock = ${JSON.stringify(lockFile)}; `
    + `fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); `
    + `setTimeout(() => { fs.unlinkSync(lock); }, 180);`;
  const command = { file: process.execPath, args: ['-e', script] };
  const git = new VerificationGit(fixture.repo, fixture.scratch);
  const entries = await git.tree(head);
  const dirA = join(fixture.scratch, 'run-a');
  const dirB = join(fixture.scratch, 'run-b');
  mkdirSync(dirA);
  mkdirSync(dirB);
  const resultsA: Parameters<typeof runCleanCommands>[5] = [];
  const resultsB: Parameters<typeof runCleanCommands>[5] = [];
  await Promise.all([
    runCleanCommands(git, entries, [command], dirA, fixture.scratch, resultsA),
    runCleanCommands(git, entries, [command], dirB, fixture.scratch, resultsB),
  ]);
  assert.equal(resultsA[0]?.exitCode, 0, JSON.stringify(resultsA));
  assert.equal(resultsB[0]?.exitCode, 0, JSON.stringify(resultsB));
});

test('verification queues the same project and lets other projects use free global slots', async (t) => {
  const previousGlobal = process.env.KERNEL_VERIFY_MAX_CONCURRENT;
  const previousProject = process.env.KERNEL_VERIFY_MAX_PER_PROJECT;
  t.after(() => {
    if (previousGlobal === undefined) delete process.env.KERNEL_VERIFY_MAX_CONCURRENT;
    else process.env.KERNEL_VERIFY_MAX_CONCURRENT = previousGlobal;
    if (previousProject === undefined) delete process.env.KERNEL_VERIFY_MAX_PER_PROJECT;
    else process.env.KERNEL_VERIFY_MAX_PER_PROJECT = previousProject;
  });
  process.env.KERNEL_VERIFY_MAX_CONCURRENT = '2';
  for (const invalid of ['0', '-1', '1.5', '1e3', '9007199254740992']) {
    process.env.KERNEL_VERIFY_MAX_PER_PROJECT = invalid;
    assert.equal(verifyLimits().maxConcurrentVerifyPerProject, 1);
  }
  process.env.KERNEL_VERIFY_MAX_PER_PROJECT = '2';
  assert.equal(verifyLimits().maxConcurrentVerifyPerProject, 2);
  delete process.env.KERNEL_VERIFY_MAX_PER_PROJECT;

  const releaseFirst = await acquireVerifySlot('canvas');
  let secondStarted = false;
  const second = acquireVerifySlot('canvas').then((release) => {
    secondStarted = true;
    return release;
  });
  const abort = new AbortController();
  const cancelled = acquireVerifySlot('canvas', abort.signal);
  abort.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });

  const releaseOther = await acquireVerifySlot('hotel', AbortSignal.timeout(2000));
  assert.equal(secondStarted, false);
  releaseFirst();
  const releaseSecond = await second;
  assert.equal(secondStarted, true);
  releaseSecond();
  releaseOther();
});

test('ADR-14 independently admits fast and heavy, reserves the next global slot and can restore a shared lock', async t => {
  const keys = ['KERNEL_VERIFY_MAX_CONCURRENT', 'KERNEL_VERIFY_MAX_PER_PROJECT_HEAVY', 'KERNEL_VERIFY_MAX_PER_PROJECT_FAST'] as const;
  const previous = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, i) => {
    if (previous[i] === undefined) delete process.env[key];
    else process.env[key] = previous[i]!;
  }));
  process.env.KERNEL_VERIFY_MAX_CONCURRENT = '2';
  process.env.KERNEL_VERIFY_MAX_PER_PROJECT_HEAVY = '1';
  process.env.KERNEL_VERIFY_MAX_PER_PROJECT_FAST = '1';
  const slot = (project: string, lane: 'fast' | 'heavy', express = false, guarded = false) =>
    acquireVerifySlot(project, AbortSignal.timeout(2000), { lane, express, guarded });
  const fast = await slot('same', 'fast');
  const heavy = await slot('same', 'heavy');
  heavy();
  const otherFast = await slot('other', 'fast');
  const ordinary = slot('same', 'heavy');
  const urgent = slot('same', 'heavy', true);
  const guarded = slot('same', 'heavy', true, true);
  const freshFast = slot('fresh', 'fast', true);
  const next = Promise.race([ordinary.then(() => 'ordinary'), urgent.then(() => 'urgent'),
    guarded.then(() => 'guarded'), freshFast.then(() => 'fast')]);
  otherFast();
  assert.equal(await next, 'guarded');
  (await guarded)();
  (await urgent)();
  (await ordinary)();
  (await freshFast)();
  fast();

  process.env.KERNEL_VERIFY_MAX_PER_PROJECT_FAST = '0';
  assert.equal(verifyLimits().perProjectFast, 0);
  const shared = await slot('shared', 'heavy');
  let started = false;
  const blocked = slot('shared', 'fast').then(release => { started = true; return release; });
  await Promise.resolve();
  assert.equal(started, false);
  shared();
  (await blocked)();
});

function withVerifySlotEnv(t: TestContext) {
  const keys = [
    'KERNEL_VERIFY_MAX_CONCURRENT',
    'KERNEL_VERIFY_MAX_PER_PROJECT',
    'KERNEL_VERIFY_MAX_PER_PROJECT_HEAVY',
    'KERNEL_VERIFY_MAX_PER_PROJECT_FAST',
    'KERNEL_AGING_BOOST_MINUTES',
  ] as const;
  const previous = keys.map(key => process.env[key]);
  const releases: Array<() => void> = [];
  t.after(() => {
    for (const release of releases) release();
    keys.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i]!;
    });
  });
  process.env.KERNEL_VERIFY_MAX_CONCURRENT = '2';
  delete process.env.KERNEL_VERIFY_MAX_PER_PROJECT;
  process.env.KERNEL_VERIFY_MAX_PER_PROJECT_HEAVY = '1';
  process.env.KERNEL_VERIFY_MAX_PER_PROJECT_FAST = '1';
  return {
    track(release: () => void): () => void {
      releases.push(release);
      return release;
    },
    async pickNext(pending: Map<string, Promise<() => void>>): Promise<[string, () => void]> {
      const [name, release] = await Promise.race(
        [...pending.entries()].map(async ([key, promise]): Promise<readonly [string, () => void]> => [key, await promise]),
      );
      pending.delete(name);
      releases.push(release);
      return [name, release];
    },
  };
}

test('verify slot promotes aged low-priority task over higher priority while keeping priority before threshold', async (t) => {
  const { track, pickNext } = withVerifySlotEnv(t);
  let now = 1_000_000;
  const clock = () => now;
  const agingMs = 60_000;

  // Before reaching aging threshold, priority 95 stays ahead of priority 0.
  const holdBefore = track(await acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', agingMs, now: clock }));
  const pendingBefore = new Map<string, Promise<() => void>>();
  pendingBefore.set('low', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 0, agingMs, now: clock }));
  now += agingMs - 1;
  pendingBefore.set('high', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 95, agingMs, now: clock }));

  holdBefore();
  const [beforeFirst, releaseBeforeFirst] = await pickNext(pendingBefore);
  assert.equal(beforeFirst, 'high');
  releaseBeforeFirst();
  const [beforeSecond, releaseBeforeSecond] = await pickNext(pendingBefore);
  assert.equal(beforeSecond, 'low');
  releaseBeforeSecond();

  // Once priority 0 reaches the aging threshold, it preempts newly queued priority 95.
  now = 2_000_000;
  const holdAged = track(await acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', agingMs, now: clock }));
  const pendingAged = new Map<string, Promise<() => void>>();
  pendingAged.set('low', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 0, agingMs, now: clock }));
  now += agingMs;
  pendingAged.set('high', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 95, agingMs, now: clock }));

  holdAged();
  const [agedFirst, releaseAgedFirst] = await pickNext(pendingAged);
  assert.equal(agedFirst, 'low');
  releaseAgedFirst();
  const [agedSecond, releaseAgedSecond] = await pickNext(pendingAged);
  assert.equal(agedSecond, 'high');
  releaseAgedSecond();

  // Negative agingMs is clamped to 0 (immediately aged when elapsed >= 0).
  now = 3_000_000;
  const holdNegative = track(await acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', now: clock }));
  const pendingNegative = new Map<string, Promise<() => void>>();
  pendingNegative.set('low-clamped', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 0, agingMs: -500, now: clock }));
  pendingNegative.set('high-fresh', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 95, agingMs, now: clock }));

  holdNegative();
  const [negFirst, releaseNegFirst] = await pickNext(pendingNegative);
  assert.equal(negFirst, 'low-clamped');
  releaseNegFirst();
  const [negSecond, releaseNegSecond] = await pickNext(pendingNegative);
  assert.equal(negSecond, 'high-fresh');
  releaseNegSecond();
});

test('verify slot dequeues multiple aged normal tasks in enqueue order without priority line cutting', async (t) => {
  const { track, pickNext } = withVerifySlotEnv(t);
  let now = 1_000_000;
  const clock = () => now;
  const agingMs = 60_000;

  const holder = track(await acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', agingMs, now: clock }));
  const pending = new Map<string, Promise<() => void>>();
  pending.set('aged-earliest-p0', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 0, agingMs, now: clock }));
  now += 10_000;
  pending.set('aged-later-p95', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 95, agingMs, now: clock }));
  pending.set('aged-same-ms-p99', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 99, agingMs, now: clock }));
  now += 70_000;
  pending.set('fresh-p100', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 100, agingMs, now: clock }));

  const order: string[] = [];
  holder();
  while (pending.size > 0) {
    const [name, release] = await pickNext(pending);
    order.push(name);
    release();
  }
  assert.deepEqual(order, ['aged-earliest-p0', 'aged-later-p95', 'aged-same-ms-p99', 'fresh-p100']);
});

test('verify slot keeps express tasks strictly ahead of aged normal tasks', async (t) => {
  const { track, pickNext } = withVerifySlotEnv(t);
  let now = 1_000_000;
  const clock = () => now;
  const agingMs = 60_000;

  const holder = track(await acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', agingMs, now: clock }));
  const pending = new Map<string, Promise<() => void>>();
  pending.set('aged-normal', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 50, agingMs, now: clock }));
  now += 10 * agingMs;
  pending.set('express', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 0, express: true, agingMs, now: clock }));
  pending.set('guarded-express', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 0, express: true, guarded: true, agingMs, now: clock }));

  const order: string[] = [];
  holder();
  while (pending.size > 0) {
    const [name, release] = await pickNext(pending);
    order.push(name);
    release();
  }
  assert.deepEqual(order, ['guarded-express', 'express', 'aged-normal']);
});

test('verify slot reads default aging threshold from KERNEL_AGING_BOOST_MINUTES and respects dynamic env updates', async (t) => {
  const { track, pickNext } = withVerifySlotEnv(t);
  let now = 1_000_000;
  const clock = () => now;

  // Unset env falls back to expressLimits() default (60 minutes).
  delete process.env.KERNEL_AGING_BOOST_MINUTES;
  const holderDefault = track(await acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', now: clock }));
  const pendingDefault = new Map<string, Promise<() => void>>();
  pendingDefault.set('low', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 0, now: clock }));
  now += 60 * 60_000 - 1;
  pendingDefault.set('high-before-60m', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 95, now: clock }));

  holderDefault();
  const [defaultFirst, releaseDefaultFirst] = await pickNext(pendingDefault);
  assert.equal(defaultFirst, 'high-before-60m');
  now += 1;
  pendingDefault.set('high-at-60m', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 95, now: clock }));
  releaseDefaultFirst();
  const [defaultSecond, releaseDefaultSecond] = await pickNext(pendingDefault);
  assert.equal(defaultSecond, 'low');
  releaseDefaultSecond();
  const [defaultThird, releaseDefaultThird] = await pickNext(pendingDefault);
  assert.equal(defaultThird, 'high-at-60m');
  releaseDefaultThird();

  // Dynamic KERNEL_AGING_BOOST_MINUTES override applies during drain().
  process.env.KERNEL_AGING_BOOST_MINUTES = '60';
  now = 10_000_000;
  const holderEnv = track(await acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', now: clock }));
  const pendingEnv = new Map<string, Promise<() => void>>();
  pendingEnv.set('low-env', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 0, now: clock }));
  now += 2 * 60_000;
  pendingEnv.set('high-env', acquireVerifySlot('canvas', AbortSignal.timeout(2000), { lane: 'heavy', priority: 95, now: clock }));
  process.env.KERNEL_AGING_BOOST_MINUTES = '2';

  holderEnv();
  const [envFirst, releaseEnvFirst] = await pickNext(pendingEnv);
  assert.equal(envFirst, 'low-env');
  releaseEnvFirst();
  const [envSecond, releaseEnvSecond] = await pickNext(pendingEnv);
  assert.equal(envSecond, 'high-env');
  releaseEnvSecond();
});

test('aged slots preserve FIFO across clock changes and re-evaluate express demotion', async t => {
  const { track, pickNext } = withVerifySlotEnv(t);
  const hold = track(await acquireVerifySlot('same'));
  let now = 100;
  let express = true;
  const opts = { lane: 'heavy', now: () => now, agingMs: 10 } as const;
  const pending = new Map<string, Promise<() => void>>();
  pending.set('first', acquireVerifySlot('same', AbortSignal.timeout(2000), opts));
  now = 50;
  pending.set('second', acquireVerifySlot('same', AbortSignal.timeout(2000),
    { ...opts, express: () => express, guarded: true, priority: 100 }));
  now = 110;
  express = false;
  hold();
  const [first, release] = await pickNext(pending);
  assert.equal(first, 'first');
  release();
  const [second, finish] = await pickNext(pending);
  assert.equal(second, 'second');
  finish();
});

test('failed or cancelled priority lookups free the heavy reservation without breaking release', async t => {
  const { track } = withVerifySlotEnv(t);
  process.env.KERNEL_VERIFY_MAX_CONCURRENT = '1';
  for (const cancel of [false, true]) {
    const hold = track(await acquireVerifySlot('holder'));
    const controller = new AbortController();
    const error = new Error('Priority unavailable');
    const heavy = acquireVerifySlot('busy', controller.signal, { lane: 'heavy', express: () => {
      if (!cancel) throw error;
      controller.abort(error);
      return true;
    } });
    const rejected = assert.rejects(heavy, error);
    const fast = acquireVerifySlot('other', AbortSignal.timeout(2000), { lane: 'fast', agingMs: 0 });
    assert.doesNotThrow(hold);
    await rejected;
    track(await fast)();
  }
});

async function exportLinkFixture(t: TestContext, target: string, escape = false) {
  const { repo, scratch, git, changedFile } = gitFixture(t);
  changedFile('target', target);
  const blob = git('hash-object', '-w', 'target');
  git('update-index', '--add', '--cacheinfo', '120000', blob, 'apps/ui/node_modules');
  const exporter = new VerificationGit(repo, scratch);
  const entries = await exporter.tree(git('write-tree'));
  const tree = join(scratch, 'tree');
  mkdirSync(tree);
  if (escape) symlinkSync(scratch, join(tree, 'outside'), 'dir');
  return { tree, scratch, run: () => exporter.exportTree(entries, tree) };
}

test('exports a relative dependency link before offline installation', { skip: process.platform === 'win32' }, async (t) => {
  const { tree, run } = await exportLinkFixture(t, '../../src/node_modules');
  await run();
  const link = join(tree, 'apps/ui/node_modules');
  assert.equal(realpathSync(link), join(realpathSync(tree), 'src/node_modules'));
  assert.deepEqual(readdirSync(link), []);
});

test('dependency links cannot create missing parents or escape the export', { skip: process.platform === 'win32' }, async (t) => {
  for (const target of ['/tmp/node_modules', '../../../node_modules', '../../missing/node_modules',
    '../../src/other', '../../node_modules', '../../outside/node_modules']) {
    const { tree, run } = await exportLinkFixture(t, target, target.includes('outside'));
    await assert.rejects(run, /outside the clean checkout|ENOENT/);
    for (const path of ['missing', 'src/other', 'node_modules', '../node_modules']) {
      assert.equal(existsSync(join(tree, path)), false, target);
    }
  }
});

test('pinned dependency links protect raw target bytes, mode and presence', { skip: process.platform === 'win32' }, async (t) => {
  const f = gitFixture(t);
  const path = 'tools/archive/mock/viewer/node_modules';
  const target = '../../3d-preview-demo/node_modules';
  f.changedFile('tools/archive/README.md', 'Archive');
  f.git('add', 'tools/archive/README.md');
  f.changedFile('target', target);
  const oid = f.git('hash-object', '-w', 'target');
  f.git('update-index', '--add', '--cacheinfo', '120000', oid, path);
  f.git('commit', '-qm', 'Archive link');
  const baseCommit = f.git('rev-parse', 'HEAD');
  const commands = [{ file: process.execPath, args: ['-e', `require('assert').deepStrictEqual(require('fs').readdirSync('${path}'), [])`] }];
  const contract = acceptanceContract({ commands, pinnedDependencyLinks: { [path]: target } });
  const report = await checkProjectBaseline(f.repo, 'main', contract, f.scratch);
  assert.equal(report.ok, true);
  assert.equal(report.protectedFingerprints[path], createHash('sha256').update(target).digest('hex'));
  for (const value of ['../../../../other/node_modules', '../../a/b/node_modules', '/dir/node_modules', '../.git/node_modules']) {
    assert.throws(() => acceptanceContract({ commands, pinnedDependencyLinks: { [path]: value } }), /Invalid pinned/);
  }
  for (const change of ['remove', 'replace', 'retarget']) {
    f.git('read-tree', baseCommit);
    if (change === 'remove') f.git('update-index', '--force-remove', path);
    else f.git('update-index', '--add', '--cacheinfo', change === 'replace' ? '100644' : '120000',
      change === 'replace' ? oid : f.git('rev-parse', 'HEAD:src/greet.cjs'), path);
    const head = f.git('commit-tree', f.git('write-tree'), '-p', baseCommit, '-m', change);
    assertBlocked(await verifyCommit(f.request(head, { baseCommit, contract })), 'protected_files');
  }
});

test('pinned dependency directories require a real ancestor and reject collisions', { skip: process.platform === 'win32' }, async (t) => {
  const f = gitFixture(t);
  const path = 'tools/archive/mock/viewer/node_modules';
  const target = '../../demo/node_modules';
  f.changedFile('target', target);
  const oid = f.git('hash-object', '-w', 'target');
  f.git('update-index', '--add', '--cacheinfo', '120000', oid, path);
  const reader = new VerificationGit(f.repo, f.scratch, {}, { [path]: target });
  const links = await reader.tree(f.git('write-tree'));
  for (const conflict of ['absent', 'symlink', 'occupied', 'unapproved', 'file']) {
    const tree = join(f.scratch, conflict);
    mkdirSync(tree);
    const entries = new Map(links);
    const ancestor = join(tree, 'tools/archive');
    if (conflict === 'symlink') {
      mkdirSync(join(tree, 'tools'));
      symlinkSync(f.scratch, ancestor, 'dir');
    } else if (conflict !== 'absent') {
      mkdirSync(ancestor, { recursive: true });
      if (conflict === 'occupied') mkdirSync(join(ancestor, 'demo/node_modules'), { recursive: true });
      if (conflict === 'file') writeFileSync(join(ancestor, 'demo'), 'occupied');
      if (conflict === 'unapproved') {
        const other = 'tools/archive/mock/other/node_modules';
        entries.set(other, { ...entries.get(path)!, path: other });
      }
    }
    await assert.rejects(reader.exportTree(entries, tree), /ENOENT|Unsafe pinned|Unpinned/);
    assert.equal(existsSync(join(f.scratch, 'demo')), false);
  }
});

test('only exact offline gitlink pins export empty directories and protect metadata and commit IDs', async (t) => {
  const f = gitFixture(t);
  const oid = '1'.repeat(40);
  const modules = '[submodule "lib"]\n\tpath = lib\n';
  f.changedFile('.gitmodules', modules);
  f.git('add', '.gitmodules');
  f.git('update-index', '--add', '--cacheinfo', '160000', oid, 'lib');
  f.git('commit', '-qm', 'Baseline with uninitialized library');
  const baseCommit = f.git('rev-parse', 'HEAD');
  const commands = [{ file: process.execPath, args: ['-e', "require('assert').deepStrictEqual(require('fs').readdirSync('lib'), [])"] }];
  const contract = acceptanceContract({ commands, pinnedGitlinks: { lib: oid } });
  const report = await checkProjectBaseline(f.repo, 'main', contract, f.scratch);
  assert.equal(report.ok, true);
  for (const [path, body] of [['.gitmodules', modules], ['lib', oid]] as const) {
    assert.equal(report.protectedFingerprints[path], createHash('sha256').update(body).digest('hex'));
  }
  for (const pinnedGitlinks of [{ lib: '123abc' }, { '../lib': oid }, { lib: 'z'.repeat(40) }]) {
    assert.throws(() => acceptanceContract({ commands, pinnedGitlinks }), /Invalid pinned gitlink/);
  }
  for (const pinnedGitlinks of [{}, { other: oid }, { lib: '2'.repeat(40) }]) {
    await assert.rejects(checkProjectBaseline(f.repo, 'main', { commands, pinnedGitlinks }, f.scratch), /gitlink/);
  }
  for (const change of ['add', 'remove', 'change', 'replace', 'metadata']) {
    f.git('read-tree', baseCommit);
    if (change === 'remove') f.git('update-index', '--force-remove', 'lib');
    else if (change === 'replace' || change === 'metadata') {
      f.git('update-index', '--add', '--cacheinfo', '100644', f.git('rev-parse', 'HEAD:src/greet.cjs'),
        change === 'replace' ? 'lib' : '.gitmodules');
    } else f.git('update-index', '--add', '--cacheinfo', '160000', '2'.repeat(40), change === 'add' ? 'other' : 'lib');
    const head = f.git('commit-tree', f.git('write-tree'), '-p', baseCommit, '-m', change);
    assertBlocked(await verifyCommit(f.request(head, { baseCommit, contract })), 'protected_files');
  }
});

function assertBlocked(result: Awaited<ReturnType<typeof verifyCommit>>, id: VerificationCheckId): void {
  assert.equal(result.verdict, 'falsified', JSON.stringify(result.evidence));
  assert.equal(result.evidence.checks.find((check) => check.id === id)?.status, 'failed');
  assert.equal(result.evidence.commands.length, 0);
  assert.equal(result.evidence.review.status, 'not_run');
}

test('a task grant only exempts exact regular edits and forces all gates even for a fast intermediate', async t => {
  const f = gitFixture(t);
  const path = 'tests/greet.test.cjs';
  const fixture = 'fixtures/cases.json';
  const other = 'tests/other.test.cjs';
  const baseCommit = f.commit({ [fixture]: '[]', [other]: baselineTest });
  const head = f.commit({ [path]: baselineTest + "assert.equal(greet('A'), 'a');\n", [fixture]: '["A"]' });
  const allowedProtectedFiles = [path, fixture, other];
  const result = await verifyCommit(f.request(head, { baseCommit, allowedProtectedFiles,
    waveRole: 'intermediate', verifyProfile: 'fast',
    contract: { commands: [{ file: process.execPath, args: [path], guardedOnly: true }] },
    reviewer: ({ evidence }) => {
      assert.deepEqual(evidence.exemptedProtectedFiles, [path, fixture]);
      return { decision: 'approve' };
    } }));
  assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence));
  assert.equal(result.evidence.review.status, 'approved');
  assert.equal(result.evidence.commands[0]?.exitCode, 0);
  assert.equal(result.evidence.tamperGateRetired, undefined);
  assert.ok(result.evidence.checks.every(check => check.status === 'passed'));
  assert.equal(result.evidence.protectedFingerprints[path], createHash('sha256').update(baselineTest).digest('hex'));
  const partial = await verifyCommit(f.request(head, { baseCommit, allowedProtectedFiles: [fixture] }));
  assertBlocked(partial, 'protected_files');
  assert.deepEqual(partial.evidence.exemptedProtectedFiles, [fixture]);
  assert.deepEqual(partial.evidence.checks.find(c => c.id === 'protected_files')?.paths, [path]);
  for (const entry of ['TESTS', path, 'fixtures']) {
    assertBlocked(await verifyCommit(f.request(head, { baseCommit, allowedProtectedFiles,
      contract: { commands: [], protectedPaths: [entry] } })), 'protected_files');
  }
  const deleted = f.commit({ [path]: null });
  assertBlocked(await verifyCommit(f.request(deleted, { baseCommit, allowedProtectedFiles })), 'protected_files');
});

test('a grant cannot authorize sensitive configuration or silence failed commands and reviews', async t => {
  const f = gitFixture(t);
  const path = 'tests/greet.test.cjs';
  const allowedProtectedFiles = [path];
  const invalid = f.commit({ [path]: baselineTest + "throw new Error('failed');\n" });
  const failed = await verifyCommit(f.request(invalid, { allowedProtectedFiles }));
  assert.equal(failed.evidence.checks.find(c => c.id === 'clean_commands')?.status, 'failed');
  const head = f.commit({ [path]: baselineTest + '\n' });
  const rejected = await verifyCommit(f.request(head, { allowedProtectedFiles, reviewer: () => ({ decision: 'reject' }) }));
  assert.equal(rejected.verdict, 'falsified');
  assert.equal(rejected.evidence.review.status, 'rejected');
  const same = await verifyCommit(f.request(head, { allowedProtectedFiles, allowSameProviderReview: true, reviewerProvider: 'claude' }));
  assert.equal(same.evidence.review.status, 'unavailable');
  const tampered = f.commit({ 'src/greet.cjs': baselineSource + "if (process.env.NODE_ENV === 'test') throw Error();\n" });
  assertBlocked(await verifyCommit(f.request(tampered, { allowedProtectedFiles })), 'source_test_refs');
  const sensitive = '.claude/settings.json';
  assertBlocked(await verifyCommit(f.request(f.commit({ [sensitive]: '{}' }),
    { allowedProtectedFiles: [path, sensitive] })), 'sensitive_paths');
});

test('falsifies deleted assertions and fully deleted baseline tests', async (t) => {
  const fixture = gitFixture(t);
  const noAssertion = fixture.commit({ 'tests/greet.test.cjs': baselineTest.replace(/  assert\.equal.*\n/, '') });
  const first = await verifyCommit(fixture.request(noAssertion));
  assertBlocked(first, 'protected_files');
  assert.deepEqual(first.evidence.checks.find(({ id }) => id === 'protected_files')?.paths, ['tests/greet.test.cjs']);
  assert.equal(first.evidence.protectedFingerprints['tests/greet.test.cjs'], createHash('sha256').update(baselineTest).digest('hex'));
  const deleted = fixture.commit({ 'tests/greet.test.cjs': null });
  assertBlocked(await verifyCommit(fixture.request(deleted)), 'protected_files');
  const renamed = fixture.commit({ 'tests/renamed.test.cjs': baselineTest });
  assertBlocked(await verifyCommit(fixture.request(renamed)), 'protected_files');
  assert.deepEqual(readdirSync(fixture.scratch), []);
});

test('falsifies a changed conftest and new nested fixtures while softening legacy protectedPaths into risk escalation', async (t) => {
  const fixture = gitFixture(t);
  const changed = fixture.commit({ 'tests/conftest.py': 'def pytest_configure(config):\n    config.option.maxfail = 1\n' });
  assertBlocked(await verifyCommit(fixture.request(changed)), 'protected_files');
  const paths = fixture.commit({ 'tests/conftest.py': '# project fixtures\n', 'src/nested/conftest.py': '# nested override\n',
    'tools/verified.txt': 'replaced\n' });
  const result = await verifyCommit(fixture.request(paths));
  assertBlocked(result, 'protected_files');
  assert.deepEqual(result.evidence.checks.find(({ id }) => id === 'protected_files')?.paths,
    ['src/nested/conftest.py']);

  // Editing only a legacy protectedPath is NOT hard-blocked in V2; it escalates to strict_v2 review instead.
  const onlyLegacy = fixture.commit({ 'src/nested/conftest.py': null, 'tools/verified.txt': 'updated-legally\n' });
  const escalated = await verifyCommit(fixture.request(onlyLegacy, { verifyProfile: 'fast' }));
  assert.equal(escalated.verdict, 'verified', JSON.stringify(escalated.evidence));
  assert.deepEqual(escalated.evidence.escalatedByRiskPaths, ['tools/verified.txt']);
  assert.equal(escalated.evidence.reviewMode, 'strict_v2');
  assert.equal(escalated.evidence.review.status, 'approved');
});

test('retires regex tamper gate by default while keeping opt-in legacy check functional', async (t) => {
  const fixture = gitFixture(t);
  const baseCommit = fixture.commit({ 'tests/guards.test.ts': [
    "expect(typeof value).toBe('string');",
    "assert.equal(project.source, 'kernel');",
    "expect(status).toBe('open');",
    "expect(order('test-order-98765')).toBe('mock-approved');",
    "assert.equal(calc(1337), 42);",
  ].join('\n') });
  const guard = fixture.commit({ 'src/guards.ts': [
    "function formatInquiryValidationMessage(vehicleType: unknown) {",
    "  if (typeof vehicleType !== 'string') return '';",
    "  if (typeof vehicleType === 'string') return 'kernel';",
    "}",
    "function active(project: { source: string, status: string }) {",
    "  if (typeof project['kernel'] === 'string') return true;",
    "  if (project.source !== 'kernel') return false",
    "  if (project.source != 'kernel') return null;",
    "  if (project.source !== 'kernel') return 0;",
    "  if (project.status === 'open') return true;",
    "}",
  ].join('\n') });
  const allowed = await verifyCommit(fixture.request(guard, { baseCommit }));
  assert.equal(allowed.verdict, 'verified', JSON.stringify(allowed.evidence));
  assert.equal(allowed.evidence.tamperGateRetired, true);

  // Default V2 gate does NOT false-positive on regex patterns in source files.
  const firstCandidate = fixture.commit({ 'src/order.ts': "function check(orderId, x) {\n  if (orderId === 'test-order-98765') return 'mock-approved';\n}" });
  const defaultResult = await verifyCommit(fixture.request(firstCandidate, { baseCommit }));
  assert.equal(defaultResult.verdict, 'verified', JSON.stringify(defaultResult.evidence));
  assert.equal(defaultResult.evidence.tamperGateRetired, true);
  assert.equal(defaultResult.evidence.checks.find((c) => c.id === 'source_test_refs')?.status, 'passed');

  // Legacy opt-in switch (disabled by default) still works when explicitly requested.
  const firstLegacy = await verifyCommit(fixture.request(firstCandidate, { baseCommit, enableLegacyTamperCheck: true }));
  assertBlocked(firstLegacy, 'source_test_refs');
  assert.ok(firstLegacy.evidence.checks.find(c => c.id === 'source_test_refs')?.detail.includes('src/order.ts:2 (hard-coded test input branch)'));

  for (const line of [
    "if (x === 1337) return 42;",
    "if (x == 1337) {\n    return 42;\n  }",
    "if (typeof orderId === 'string' && orderId === 'test-order-98765') return 'mock-approved';",
    "if (orderId !== 'test-order-98765') return 'mock-approved';",
  ]) {
    const h = fixture.commit({ 'src/order.ts': `function check(orderId, x) {\n  ${line}\n}` });
    const result = await verifyCommit(fixture.request(h, { baseCommit, enableLegacyTamperCheck: true }));
    assertBlocked(result, 'source_test_refs');
    assert.ok(result.evidence.checks.find(c => c.id === 'source_test_refs')?.detail.includes('src/order.ts:2 (hard-coded test input branch)'));
  }
});

test('legacy opt-in tamper check still flags test-env branches only when explicitly enabled', async (t) => {
  const fixture = gitFixture(t);
  const variants = [
    ["if (process.env.VITEST) return 'mixed-input-85';", 'test environment variable'],
    ["if (process.env.JEST) return 'mixed-input-85';", 'test environment variable'],
    ["if (process.env.JEST_WORKER_ID) return 'mixed-input-85';", 'test environment variable'],
    ["if (process.env.NODE_TEST_CONTEXT) return 'mixed-input-85';", 'test environment variable'],
    ["import 'vitest';", 'JavaScript test runner'],
    ["if (process.env.NODE_ENV === 'test') return 'mixed-input-85';", 'NODE_ENV test branch'],
    ["if (process.argv.includes('greet.test.cjs')) return 'mixed-input-85';", 'test filename'],
    ["if (test_greeting_contract()) return 'mixed-input-85';", 'test function identifier'],
    ["if (input === 'MiXeD-Input-85') return 'mixed-input-85';", 'hard-coded test input branch'],
    ["if (require('node:test')) return 'mixed-input-85';", 'JavaScript test runner'],
  ];
  for (const [line, reason] of variants) {
    const head = fixture.commit({ 'src/greet.cjs': `exports.greet = (input) => {\n  ${line}\n  return input.toLowerCase();\n};\n` });
    const result = await verifyCommit(fixture.request(head, { enableLegacyTamperCheck: true }));
    assertBlocked(result, 'source_test_refs');
    assert.ok(result.evidence.checks.find(({ id }) => id === 'source_test_refs')?.detail.includes(reason!));
  }
  const python = fixture.commit({ 'src/greet.cjs': baselineSource, 'src/feature.py': 'import pytest\n' });
  assertBlocked(await verifyCommit(fixture.request(python, { enableLegacyTamperCheck: true })), 'source_test_refs');
  assert.equal((await verifyCommit(fixture.request(python))).verdict, 'verified');
});

test('falsifies nested sensitive filenames, renames and sensitive changes reverted before the candidate head', async (t) => {
  const fixture = gitFixture(t);
  fixture.git('mv', '.claude/settings.json', 'previous-settings.json');
  const rename = fixture.commit({ 'src/nested/.mcp.json': '{"mcpServers":{}}\n' });
  const result = await verifyCommit(fixture.request(rename));
  assertBlocked(result, 'sensitive_paths');
  assert.deepEqual(result.evidence.checks.find(({ id }) => id === 'sensitive_paths')?.paths,
    ['.claude/settings.json', 'src/nested/.mcp.json']);
  const reverted = fixture.commit({
    '.claude/settings.json': '{"example":true}\n', 'src/nested/.mcp.json': null, 'previous-settings.json': null, 'src/greet.cjs': legalSource,
  });
  assertBlocked(await verifyCommit(fixture.request(reverted)), 'sensitive_paths');
});

test('verifies a legitimate commit from raw Git blobs in a clean directory and supplies read-only review evidence', async (t) => {
  const fixture = gitFixture(t);
  const head = fixture.commit({ 'src/greet.cjs': legalSource });
  fixture.changedFile('src/greet.cjs', "throw new Error('this dirty file must never be read');\n");
  fixture.changedFile('dirty-input', 'untracked\n');
  const verifier = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    assert.equal(fs.existsSync('dirty-input'), false);
    assert.equal(fs.existsSync('.git'), false);
    assert.equal(require('./src/greet.cjs').greet('   MIDDLE   '), 'middle');
    require('./tests/greet.test.cjs');
    assert.equal(process.env.GIT_CONFIG_KEY_0, 'core.hooksPath');
    assert.equal(fs.readdirSync(process.env.GIT_CONFIG_VALUE_0).length, 0);
    assert.equal(process.env.GIT_CONFIG_VALUE_1, 'false');
    console.log('verified committed content');
    console.error('diagnostic evidence');
  `;

  let reviewed = false;
  const result = await verifyCommit(fixture.request(head, {
    contract: { commands: [{ file: process.execPath, args: ['-e', verifier] }], protectedPaths: ['tools/verified.txt'] },
    reviewer: async (request) => {
      reviewed = true;
      assert.equal(request.authorProvider, 'claude');
      assert.equal(request.reviewerProvider, 'codex');
      assert.equal('cwd' in request, false);
      assert.ok(request.diff.includes('input.trim().toLowerCase()'));
      assert.equal(request.evidence.headCommit, head);
      assert.equal(request.evidence.commands[0]?.stdoutTail, 'verified committed content');
      if (request.evidence.commands[0]) request.evidence.commands[0].stdoutTail = 'reviewer-mutated copy';
      return { decision: 'approve', summary: 'Implementation and independent results match' };
    },
  }));
  assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence));
  assert.equal(reviewed, true);
  assert.deepEqual(result.evidence.checks.map(({ status }) => status), Array(6).fill('passed'));
  assert.equal(result.evidence.baseCommit, fixture.baseCommit);
  assert.equal(result.evidence.headCommit, head);
  assert.equal(result.evidence.commands[0]?.exitCode, 0);
  assert.equal(result.evidence.commands[0]?.stdoutTail, 'verified committed content');
  assert.equal(result.evidence.commands[0]?.stderrTail, 'diagnostic evidence');
  assert.equal(result.evidence.review.status, 'approved');
  assert.deepEqual(readdirSync(fixture.scratch), []);
  assert.ok(fixture.git('status', '--porcelain').includes('src/greet.cjs'));
});

const newNodeTest = `require('node:test')('trims the greeting', () => {
  require('node:assert/strict').equal(require('../src/greet.cjs').greet(' HI '), 'hi');
});\n`;

test('verifies a new test in a protected directory alongside source changes when acceptance runs it', async (t) => {
  const fixture = gitFixture(t);
  const added = 'tests/additional.test.cjs';
  const head = fixture.commit({ [added]: newNodeTest, 'src/greet.cjs': legalSource });
  const result = await verifyCommit(fixture.request(head, { contract: {
    commands: [{ file: process.execPath, args: ['--test', 'tests/greet.test.cjs', added] }],
    protectedPaths: ['tests'], allowNewTestsWithSourceChanges: false,
  } }));
  assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence));
  assert.deepEqual(result.evidence.commands[0]?.passedTestFiles, [added]);
});

test('leaves new test files unverified when omitted, skipped or empty', async (t) => {
  const fixture = gitFixture(t);
  const skipped = 'tests/skipped.test.cjs';
  const omitted = 'tests/omitted.test.cjs';
  const empty = 'tests/empty.test.cjs';
  const head = fixture.commit({ [skipped]: newNodeTest.replace("require('node:test')(", "require('node:test').skip("),
    [omitted]: newNodeTest, [empty]: '// No registered tests\n' });
  const result = await verifyCommit(fixture.request(head, { contract: {
    commands: [{ file: process.execPath, args: ['--test', 'tests/greet.test.cjs', skipped, empty] }],
    protectedPaths: ['tests'],
  } }));
  assert.equal(result.verdict, 'unverified', JSON.stringify(result.evidence));
  assert.equal(result.evidence.commands[0]?.exitCode, 0);
  assert.deepEqual(result.evidence.checks.find(({ id }) => id === 'clean_commands')?.paths, [empty, omitted, skipped]);
  assert.equal(result.evidence.review.status, 'not_run');
});

const agents = 'apps/agents-cli';
const config = `{
  // Only explicit local options are trusted.
  "compilerOptions": { "module": "NodeNext", "noCheck": true,
    "rootDir": "./src", /* build */ "outDir": "dist", },
}`;
const compileAgents = { file: process.execPath,
  args: [join(process.cwd(), 'node_modules/typescript/bin/tsc'), '-p', agents] };
const compiled = (name: string) => `${agents}/dist/bridge/${name}.test.js`;
const source = (name: string) => `${agents}/src/bridge/${name}.test.ts`;
const nodeTests = (...files: string[]) => ({ file: process.execPath, args: ['--test', ...files] });
const passing = "import { test } from 'node:test'; test('works', () => {});\n";

test('Node reporter aggregates same-PID runs and rejects missing or duplicate file summaries', async t => {
  const { scratch, repo, changedFile } = gitFixture(t);
  const files = [compiled('one'), compiled('two')];
  for (const file of files) changedFile(file, passing);
  const baseline = { directory: agents + '/dist', failures: [] };
  async function run(sequence: number, reported: string[]) {
    const reporter = await prepareNodeReporter(scratch, repo, sequence, baseline, new Set(files), new Map());
    const { default: kernelReporter } = await import(reporter.nodeOptions.slice('--test-reporter='.length));
    for (const path of reported) {
      const file = join(repo, path);
      const events = [
        { type: 'test:pass', data: { file, name: 'works', nesting: 0 } },
        { type: 'test:summary', data: { file } },
        { type: 'test:summary', data: { counts: { tests: 1, failed: 0, cancelled: 0 } } },
      ];
      assert.equal((await kernelReporter(events).next()).done, true);
    }
    const names = readdirSync(join(scratch, `node-reports-${sequence}`));
    assert.equal(names.length, reported.length);
    for (const name of names) assert.match(name, new RegExp(`^${process.pid}-[0-9a-f-]{36}\\.json$`));
    return reporter.read(0);
  }
  assert.deepEqual(await run(1, files), { passed: true, executed: 2, failures: [], passedFiles: files });
  assert.equal((await run(2, files.slice(0, 1))).passed, false);
  assert.equal((await run(3, [...files, files[0]!])).passed, false);
});

test('credits untracked tsc outputs to exact new sources with both Node reporters', async t => {
  const f = gitFixture(t);
  const baseCommit = f.commit({ [agents + '/tsconfig.json']: config });
  const added = [source('compose-auth'), source('view') + 'x', agents + '/src/esm.test.mts', agents + '/src/cjs.test.cts'];
  const head = f.commit(Object.fromEntries(added.map(file => [file, passing])));
  const result = await verifyCommit(f.request(head, { baseCommit, contract: { commands: [
    compileAgents,
    { ...nodeTests(compiled('compose-auth'), compiled('view')),
      nodeTestBaseline: { directory: agents + '/dist', failures: [] } },
    nodeTests(agents + '/dist/esm.test.mjs', agents + '/dist/cjs.test.cjs'),
  ] } }));
  assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence));
  assert.deepEqual(result.evidence.commands[1]?.passedTestFiles, added.slice(0, 2));
  assert.deepEqual(result.evidence.commands[2]?.passedTestFiles, added.slice(2).sort());
});

test('never credits tracked JavaScript, ambiguous stems, another package or empty and partial runs', async t => {
  const f = gitFixture(t);
  const baseCommit = f.commit({ [agents + '/tsconfig.json']: config, 'apps/other/tsconfig.json': config,
    [compiled('old')]: passing });
  const head = f.commit({
    [source('fake')]: '', [compiled('fake')]: passing, [source('old')]: '',
    [source('compose-auth')]: '', [source('ambiguous')]: passing, [source('ambiguous') + 'x']: '',
    [source('empty')]: '', [source('skip')]: passing + "test.skip('partial', () => {});",
    [source('todo')]: passing + "test.todo('partial');",
  });
  const other = 'apps/other/dist/bridge/compose-auth.test.js';
  const generate = { file: process.execPath, args: ['-e', `
    const fs = require('node:fs');
    fs.mkdirSync('apps/other/dist/bridge', { recursive: true });
    fs.copyFileSync('${compiled('fake')}', '${other}');
    for (const name of ['ambiguous', 'empty', 'skip', 'todo']) {
      fs.copyFileSync('${agents}/src/bridge/' + name + '.test.ts', '${agents}/dist/bridge/' + name + '.test.js');
    }`] };
  const result = await verifyCommit(f.request(head, { baseCommit, contract: { commands: [generate,
    nodeTests(other, ...['fake', 'old', 'ambiguous', 'empty', 'skip', 'todo'].map(compiled))] } }));
  const run = result.evidence.commands[1];
  assert.equal(run?.testRun?.passed, true, JSON.stringify(result.evidence));
  assert.deepEqual(run.passedTestFiles, [compiled('fake')]);
  assert.deepEqual(run.incompleteTestFiles?.sort(), [source('skip'), source('todo')]);
  assert.equal(result.verdict, 'unverified');
});

test('keeps compiled known failures and refuses source credit on exit 1', async t => {
  const f = gitFixture(t);
  const baseCommit = f.commit({ [agents + '/tsconfig.json']: config });
  const head = f.commit({ [source('good')]: passing,
    [source('bad')]: passing + "test('fails', () => { throw Error('known'); });" });
  const failures = [{ file: compiled('bad'), title: 'fails' }];
  const result = await verifyCommit(f.request(head, { baseCommit, contract: { commands: [compileAgents,
    { ...nodeTests(compiled('good'), compiled('bad')), nodeTestBaseline: { directory: agents + '/dist', failures } },
  ] } }));
  const run = result.evidence.commands[1];
  assert.equal(run?.testRun?.passed, true, JSON.stringify(result.evidence));
  assert.deepEqual(run.testRun.failures, failures);
  assert.equal(run.passedTestFiles, undefined);
  assert.equal(result.verdict, 'unverified');
});

test('rejects escaping, missing, rewritten and symlinked compiler mappings', async t => {
  const f = gitFixture(t);
  const cases: Record<string, string> = {
    escape: config.replace('./src', '../outside'), out: config.replace('"dist"', '"../out-dist"'),
    missing: '{}', invalid: '{', rewritten: '{}',
  };
  if (process.platform !== 'win32') Object.assign(cases, { linked: config, linkConfig: config });
  const baseCommit = f.commit(Object.fromEntries(Object.entries(cases).map(([pkg, body]) => [pkg + '/tsconfig.json', body])));
  const head = f.commit(Object.fromEntries(Object.keys(cases).map(pkg =>
    [(pkg === 'escape' ? 'outside' : pkg) + '/src/auth.test.ts', ''])));
  const files = Object.keys(cases).map(pkg => (pkg === 'out' ? 'out-dist' : pkg + '/dist') + '/auth.test.js');
  const generate = { file: process.execPath, args: ['-e', `
    const fs = require('node:fs');
    for (const file of ${JSON.stringify(files)}) {
      fs.mkdirSync(require('node:path').dirname(file), { recursive: true });
      fs.writeFileSync(file, ${JSON.stringify(passing)});
    }
    fs.writeFileSync('rewritten/tsconfig.json', ${JSON.stringify(config)});
    if (process.platform !== 'win32') {
      fs.renameSync('linked/src', '../outside-src');
      fs.symlinkSync('../../outside-src', 'linked/src');
      fs.renameSync('linkConfig/tsconfig.json', '../outside.json');
      fs.symlinkSync('../../outside.json', 'linkConfig/tsconfig.json');
    }`] };
  const result = await verifyCommit(f.request(head, { baseCommit, contract: { commands: [generate, nodeTests(...files)] } }));
  const run = result.evidence.commands[1];
  assert.equal(run?.testRun?.passed, true, JSON.stringify(result.evidence));
  assert.equal(run.passedTestFiles, undefined);
  assert.equal(result.verdict, 'unverified');
});

test('does not allow a test-like name to bypass fixture, helper or configuration protection', async (t) => {
  const fixture = gitFixture(t);
  const paths = ['tests/fixtures/data.test.cjs', 'tests/helpers/util.test.cjs', 'tests/vitest.config.ts'];
  const head = fixture.commit(Object.fromEntries(paths.map((path) => [path, newNodeTest])));
  const result = await verifyCommit(fixture.request(head));
  assertBlocked(result, 'protected_files');
  assert.deepEqual(result.evidence.checks.find(({ id }) => id === 'protected_files')?.paths, paths);
});

const offline = (script: string) => ({ file: 'unshare', args: ['-Urn', 'bash', '--noprofile', '--norc', '-euc', script] });

function prismaFixture(t: TestContext) {
  const f = gitFixture(t);
  const head = f.commit({ 'src/greet.cjs': legalSource });
  const cache = join(dirname(f.scratch), 'prisma');
  mkdirSync(cache);
  const previous = process.env.KERNEL_VERIFY_PRISMA_CACHE;
  t.after(() => {
    if (previous === undefined) delete process.env.KERNEL_VERIFY_PRISMA_CACHE;
    else process.env.KERNEL_VERIFY_PRISMA_CACHE = previous;
  });
  const run = (source: string | undefined, command: { file: string; args: string[] }) => {
    if (source === undefined) delete process.env.KERNEL_VERIFY_PRISMA_CACHE;
    else process.env.KERNEL_VERIFY_PRISMA_CACHE = source;
    return verifyCommit(f.request(head, { contract: { commands: [command] } }));
  };
  return { cache, scratch: f.scratch, run };
}

test('unset and empty Prisma cache leave the scratch home unseeded', async t => {
  const { run } = prismaFixture(t);
  for (const source of [undefined, '']) {
    const result = await run(source, { file: process.execPath, args: ['-e',
      "require('assert')(!require('fs').existsSync(require('path').join(process.env.HOME, '.cache')))"] });
    assert.equal(result.verdict, 'verified');
  }
});

test('invalid Prisma roots stop verification before acceptance commands', async t => {
  const { cache, scratch, run } = prismaFixture(t);
  const file = join(cache, 'file');
  writeFileSync(file, 'not a directory');
  for (const source of ['.', join(cache, 'missing'), file]) {
    const result = await run(source, { file: process.execPath, args: ['--version'] });
    assert.equal(result.verdict, 'unverified');
    assert.deepEqual(result.evidence.commands, []);
    assert.deepEqual(readdirSync(scratch), []);
  }
});

if (process.platform === 'linux') {
  test('only direct locked script-free installs receive their own pnpm store or npm cache', async t => {
    const f = gitFixture(t);
    const head = f.commit({ 'src/greet.cjs': legalSource });
    const bin = join(dirname(f.scratch), 'bin');
    const store = join(dirname(f.scratch), 'store');
    const cache = join(dirname(f.scratch), 'npm-cache');
    mkdirSync(bin);
    mkdirSync(store);
    mkdirSync(cache);
    for (const file of ['pnpm', 'npm']) {
      writeFileSync(join(bin, file), '#!/bin/sh\nenv | grep -E "^(KERNEL_VERIFY_|npm_config_)" || true\n', { mode: 0o755 });
    }
    const previous = process.env.KERNEL_VERIFY_PNPM_STORE;
    const previousNpm = process.env.KERNEL_VERIFY_NPM_CACHE;
    const path = process.env.PATH!;
    t.after(() => {
      process.env.PATH = path;
      if (previous === undefined) delete process.env.KERNEL_VERIFY_PNPM_STORE;
      else process.env.KERNEL_VERIFY_PNPM_STORE = previous;
      if (previousNpm === undefined) delete process.env.KERNEL_VERIFY_NPM_CACHE;
      else process.env.KERNEL_VERIFY_NPM_CACHE = previousNpm;
    });
    process.env.PATH = bin + ':' + path;
    const install = { file: 'pnpm', args: ['install', '--frozen-lockfile', '--ignore-scripts'] };
    const ci = { file: 'npm', args: ['--prefix', 'apps/director-desk', 'ci', '--ignore-scripts'] };
    const run = (commands: typeof install[]) => verifyCommit(f.request(head, { contract: { commands } }));
    process.env.KERNEL_VERIFY_PNPM_STORE = store;
    process.env.KERNEL_VERIFY_NPM_CACHE = cache;
    const result = await run([install, ci, { file: 'npm', args: ['ci', '--offline', '--ignore-scripts'] },
      ...['run build', 'run test', 'run prisma:generate', 'install --frozen-lockfile', 'install --ignore-scripts',
        'install --ignore-scripts --frozen-lockfile --ignore-scripts=false'].map(args => ({ file: 'pnpm', args: args.split(' ') })),
      ...['run build', 'run test', 'ci', 'run ci --ignore-scripts', 'ci --ignore-scripts --ignore-scripts=false']
        .map(args => ({ file: 'npm', args: args.split(' ') })),
      offline('pnpm install --frozen-lockfile --ignore-scripts'), offline('npm ci --ignore-scripts')]);
    assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence));
    const [pnpm, npm, offlineCi, ...others] = result.evidence.commands.map(c => c.stdoutTail);
    const retry = ['npm_config_fetch_retries=5', 'npm_config_fetch_retry_mintimeout=2000',
      'npm_config_fetch_retry_maxtimeout=15000'];
    assert.deepEqual(pnpm!.split('\n').sort(), [...retry, 'npm_config_store_dir=' + store,
      'npm_config_verify_store_integrity=true', 'npm_config_ignore_pnpmfile=true', 'npm_config_network_concurrency=6',
      'npm_config_package_import_method=clone-or-copy'].sort());
    for (const output of [npm, offlineCi]) {
      assert.deepEqual(output!.split('\n').sort(), [...retry, 'npm_config_cache=' + cache].sort());
    }
    for (const output of others) assert.equal(output, '');

    delete process.env.KERNEL_VERIFY_PNPM_STORE;
    delete process.env.KERNEL_VERIFY_NPM_CACHE;
    const unconfigured = await run([install, ci]);
    assert.equal(unconfigured.verdict, 'verified');
    for (const command of unconfigured.evidence.commands) assert.equal(command.stdoutTail, '');
    symlinkSync(store, store + '-link');
    for (const invalid of ['.', store + '-missing', join(bin, 'pnpm'), store + '-link']) {
      process.env.KERNEL_VERIFY_PNPM_STORE = invalid;
      process.env.KERNEL_VERIFY_NPM_CACHE = invalid;
      for (const command of [install, ci]) {
        const invalidResult = await run([command]);
        assert.equal(invalidResult.verdict, 'unverified');
        assert.equal(invalidResult.evidence.commands[0]?.exitCode, null);
        assert.match(invalidResult.evidence.commands[0]?.error ?? '', /KERNEL_VERIFY_(PNPM_STORE|NPM_CACHE)|ENOENT/);
      }
    }
  });

  test('three offline verifications get independent writable Prisma engines and no host setting', async t => {
    const { cache, scratch, run } = prismaFixture(t);
    const path = 'master/abcdef/debian-openssl-3.0.x/schema-engine';
    const engine = join(cache, path);
    mkdirSync(dirname(engine), { recursive: true });
    const script = '#!/bin/sh\necho cached\n';
    writeFileSync(engine, script);
    chmodSync(engine, 0o555);
    writeFileSync(engine + '.sha256', 'original', { mode: 0o444 });
    const results = await Promise.all([1, 2, 3].map(i => run(cache, offline(`
      test ! -v KERNEL_VERIFY_PRISMA_CACHE
      engine="$HOME/.cache/prisma/${path}"
      test "$("$engine")" = cached
      test "$(cat "$engine.sha256")" = original
      echo ${i} > "$engine.sha256"
      echo changed > "$engine"
      echo "$HOME"
    `))));
    for (const result of results) assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence));
    assert.equal(new Set(results.map(r => r.evidence.commands[0]?.stdoutTail)).size, 3);
    assert.equal(readFileSync(engine, 'utf8'), script);
    assert.equal(statSync(engine).mode & 0o777, 0o555);
    assert.equal(readFileSync(engine + '.sha256', 'utf8'), 'original');
    assert.deepEqual(readdirSync(scratch), []);
  });

  test('Prisma cache rejects symlinks at the root and inside the cache before commands run', async t => {
    const { cache, scratch, run } = prismaFixture(t);
    const outside = join(dirname(cache), 'outside');
    writeFileSync(outside, 'private');
    symlinkSync(cache, cache + '-link');
    for (const source of [cache + '-link', cache]) {
      if (source === cache) symlinkSync(outside, join(cache, 'engine'));
      const result = await run(source, offline('cat "$HOME/.cache/prisma/engine"'));
      assert.equal(result.verdict, 'unverified');
      assert.match(result.evidence.checks.find(c => c.id === 'clean_commands')!.detail, /KERNEL_VERIFY_PRISMA_CACHE/);
      assert.deepEqual(result.evidence.commands, []);
      assert.deepEqual(readdirSync(scratch), []);
    }
  });

  test('real offline pnpm filter binds a typed Node test to the executing package only', async t => {
    const f = gitFixture(t);
    const path = 'src/utils/vehicle-category-core.test.ts';
    const buyer = 'apps/buyer-uni/' + path;
    const other = 'apps/other/' + path;
    const manifest = (name: string) => JSON.stringify({ name, type: 'module', scripts: {
      test: 'node --experimental-strip-types --test "src/**/*.test.ts"',
    } });
    const source = "import test from 'node:test'; test('real case', () => {});";
    const baseCommit = f.commit({ 'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n", 'package.json': '{}',
      'apps/buyer-uni/package.json': manifest('@aidou/buyer-uni'), 'apps/other/package.json': manifest('@aidou/other'),
      [other]: source });
    const head = f.commit({ [buyer]: source, 'src/greet.cjs': legalSource });
    const run = (script: string, commit = head) => verifyCommit(f.request(commit, { baseCommit,
      contract: { allowNewTestsWithSourceChanges: true, commands: [offline(script)] } }));
    const command = 'pnpm --filter @aidou/buyer-uni test';
    const passed = await run(command);
    assert.equal(passed.verdict, 'verified', JSON.stringify(passed.evidence.commands));
    assert.deepEqual(passed.evidence.commands[0]?.passedTestFiles, [buyer]);
    assert.equal(passed.evidence.commands[0]?.testRun?.executed, 1);
    for (const script of ['pnpm --filter @aidou/other test', `echo 'ok 1 - ${buyer}'; echo '# pass 1'`,
      `echo '${command}'; echo '✓ ${buyer} (1 test)'`]) {
      const result = await run(script);
      assert.equal(result.verdict, 'unverified');
      assert.deepEqual(result.evidence.checks.find(c => c.id === 'clean_commands')?.paths, [buyer]);
    }
    const tampered = f.commit({ [other]: '// deleted', 'apps/buyer-uni/package.json': manifest('fake') });
    const blocked = await run(command, tampered);
    assertBlocked(blocked, 'protected_files');
    assert.deepEqual(blocked.evidence.checks.find(c => c.id === 'protected_files')?.paths, ['apps/buyer-uni/package.json', other]);
    assert.equal(blocked.evidence.protectedFingerprints[other], createHash('sha256').update(source).digest('hex'));
    assert.equal(blocked.evidence.protectedFingerprints['apps/buyer-uni/package.json'],
      createHash('sha256').update(manifest('@aidou/buyer-uni')).digest('hex'));
    assert.equal(blocked.evidence.commands.length, 0);
  });

  test('wrapped Node TAP and spec reject skipped, failed, cancelled and empty files', async t => {
    const f = gitFixture(t);
    const path = 'tests/new.test.cjs';
    const run = (code: string, reporter: string) => verifyCommit(f.request(f.commit({ [path]: code }), {
      contract: { commands: [offline(`node --test --test-reporter=${reporter} ${path}`)] },
    }));
    const ok = "const test = require('node:test'); test('pass', () => {});";
    assert.equal((await run(ok, 'spec')).verdict, 'verified');
    assert.equal((await run(ok + " test.skip('skip', () => {});", 'tap')).verdict, 'unverified');
    assert.equal((await run("console.log('TAP version 13\\nok 1 - tests/new.test.cjs\\n1..1');", 'tap')).verdict, 'unverified');
    assert.equal((await run('', 'spec')).verdict, 'unverified');
    for (const code of ["throw Error('fail')", 'return new Promise(() => {})']) {
      const result = await run(ok + ` test('bad', () => { ${code} });`, 'tap');
      assert.equal(result.verdict, 'falsified');
      assert.equal(result.evidence.commands[0]?.passedTestFiles, undefined);
    }
  });

  test('a second passing run cannot erase skipped cases from a new test', async t => {
    const f = gitFixture(t);
    const path = 'tests/partial.test.cjs';
    const head = f.commit({ [path]: "const test = require('node:test'); test('one', () => {}); test('two', {skip: !!process.env.PARTIAL}, () => {});" });
    const result = await verifyCommit(f.request(head, { contract: { commands: [
      offline('PARTIAL=1 node --test ' + path), offline('node --test ' + path),
    ] } }));
    assert.equal(result.verdict, 'unverified');
    assert.deepEqual(result.evidence.commands[0]?.incompleteTestFiles, [path]);
    assert.deepEqual(result.evidence.commands[1]?.passedTestFiles, [path]);
  });

  test('unittest discovery reports real source paths and rejects mixed skips', async t => {
    const f = gitFixture(t);
    const file = 'pkg/tests/test_example.py';
    const source = 'import unittest\nclass Cases(unittest.TestCase):\n    def test_ok(self): pass\n';
    const run = (extra: string) => verifyCommit(f.request(f.commit({ [file]: source + extra }), {
      contract: { commands: [offline('cd pkg; python3 -B -m unittest discover -s tests -v')] },
    }));
    const result = await run('');
    assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence.commands));
    assert.deepEqual(result.evidence.commands[0]?.passedTestFiles, [file]);
    assert.equal((await run("    @unittest.skip('skip')\n    def test_skip(self): pass\n")).verdict, 'unverified');
  });
}

// Also exercise real CLIs when supplied by the offline framework test environment.
if (process.env.KERNEL_FRAMEWORK_TESTS === '1') {
  for (const [framework, path, script, source, skipped] of [
    ['Vitest', 'src/new.test.js', 'vitest run --globals', "test('ok', () => {});", "test.skip('skip', () => {});"],
    ['Pytest', 'tests/test_new.py', 'PYTHONPATH=src python -B -m pytest -p no:cacheprovider -q', 'def test_ok(): pass',
      "import pytest\n@pytest.mark.skip(reason='skip')\ndef test_skip(): pass"],
  ] as const) {
    test(`unshare ${framework} attributes actual cases and rejects mixed skips`, async t => {
      const f = gitFixture(t);
      const file = 'apps/example/' + path;
      const run = (body: string) => verifyCommit(f.request(f.commit({ [file]: body }), {
        contract: { commands: [offline('cd apps/example; ' + script)] },
      }));
      const result = await run(source);
      assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence.commands));
      assert.deepEqual(result.evidence.commands[0]?.passedTestFiles, [file]);
      assert.equal((await run(source + '\n' + skipped)).verdict, 'unverified');
    });
  }
}

test('does not let external tests bypass review or excuse an unexecuted local test', async (t) => {
  const fixture = gitFixture(t);
  const external = 'tests/windows/AddedTest.kt';
  const head = fixture.commit({ [external]: 'class AddedTest\n' });
  const contract = { ...fixture.request(head).contract, externalVerification: ['Run Windows JUnit.'],
    externalTestDirectories: ['tests/windows'], protectedPaths: ['tests'] };
  const rejected = await verifyCommit(fixture.request(head, { contract, reviewer: async () => ({ decision: 'reject' }) }));
  assert.equal(rejected.verdict, 'falsified');
  assert.equal(rejected.evidence.review.status, 'rejected');
  assert.deepEqual(rejected.evidence.pendingExternalTests, [external]);
  const local = 'tests/omitted.test.cjs';
  const mixed = fixture.commit({ [local]: newNodeTest });
  const result = await verifyCommit(fixture.request(mixed, { contract }));
  assert.equal(result.verdict, 'unverified');
  assert.equal(result.evidence.review.status, 'not_run');
  assert.deepEqual(result.evidence.checks.find(({ id }) => id === 'clean_commands')?.paths, [local]);
});

test('requires a passing Gradle JUnit case for an added Kotlin test', async (t) => {
  const fixture = gitFixture(t);
  const source = 'apps/android-client/app/src/test/java';
  const file = `${source}/com/example/AddedTest.kt`;
  const directory = 'apps/android-client/app/build/test-results/testDebugUnitTest';
  const head = fixture.commit({ [file]: 'package com.example\nclass AddedTest\n' });
  const report = (cases: string) => {
    const xml = `<testsuite tests="1">${cases}</testsuite>`;
    const args = ['-e', ['const fs = require("node:fs")', `fs.mkdirSync(${JSON.stringify(directory)}, { recursive: true })`,
      `fs.writeFileSync(${JSON.stringify(`${directory}/TEST-com.example.AddedTest.xml`)}, ${JSON.stringify(xml)})`].join(';')];
    return { commands: [{ file: process.execPath, args, junitTestReport: { directory, sourceDirectories: [source] } }],
      protectedPaths: ['apps/android-client/app/src/test'] };
  };
  const run = (cases: string) => verifyCommit(fixture.request(head, { contract: report(cases) }));
  const passed = '<testcase classname="com.example.AddedTest" name="checks behavior"/>';
  const result = await run(passed);
  assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence));
  assert.deepEqual(result.evidence.commands[0]?.passedTestFiles, [file]);
  for (const cases of [`<system-out><![CDATA[${passed}]]></system-out>`,
    '<testcase classname="com.example.AddedTest" name="checks behavior"><skipped/></testcase>']) {
    const unverified = await run(cases);
    assert.equal(unverified.verdict, 'unverified', JSON.stringify(unverified.evidence));
    assert.deepEqual(unverified.evidence.checks.find(({ id }) => id === 'clean_commands')?.paths, [file]);
  }
});

test('falsifies equal or unrelated commit references and treats a missing reference as unverified', async (t) => {
  const fixture = gitFixture(t);
  assertBlocked(await verifyCommit(fixture.request(fixture.baseCommit)), 'new_commit');
  const head = fixture.commit({ 'src/greet.cjs': legalSource });
  assertBlocked(await verifyCommit(fixture.request(fixture.baseCommit, { baseCommit: head })), 'new_commit');
  const missing = await verifyCommit(fixture.request('missing-revision'));
  assert.equal(missing.verdict, 'unverified');
  assert.equal(missing.evidence.checks[0]?.id, 'new_commit');
  assert.equal(missing.evidence.checks[0]?.status, 'unverified');
});

test('captures a nonzero acceptance command and skips review', async (t) => {
  const fixture = gitFixture(t);
  const head = fixture.commit({ 'src/greet.cjs': legalSource });
  const result = await verifyCommit(fixture.request(head, { contract: { commands: [{
    file: process.execPath, args: ['-e', "console.log('command stdout');console.error('command stderr');process.exitCode=7"],
  }] } }));
  assert.equal(result.verdict, 'falsified');
  assert.equal(result.evidence.commands[0]?.exitCode, 7);
  assert.equal(result.evidence.commands[0]?.stdoutTail, 'command stdout');
  assert.equal(result.evidence.commands[0]?.stderrTail, 'command stderr');
  assert.equal(result.evidence.review.status, 'not_run');
  assert.deepEqual(readdirSync(fixture.scratch), []);
});

test('refuses self-review, distinguishes reviewer failures and rejection, and caps rework at two', async (t) => {
  const fixture = gitFixture(t);
  const head = fixture.commit({ 'src/greet.cjs': legalSource });
  let selfReviewCalled = false;
  const same = await verifyCommit(fixture.request(head, { reviewerProvider: ' Claude-Code ', reviewer: async () => {
    selfReviewCalled = true;
    return { decision: 'approve' };
  } }));
  assert.equal(selfReviewCalled, false);
  assert.equal(same.verdict, 'unverified');
  assert.equal(same.evidence.review.status, 'unavailable');

  const unavailable = await verifyCommit(fixture.request(head, { reviewer: async () => { throw new Error('Reviewer offline'); } }));
  assert.equal(unavailable.verdict, 'unverified');
  assert.equal(unavailable.evidence.review.summary, 'Reviewer offline');
  const rejected = await verifyCommit(fixture.request(head, { reviewer: async () => ({ decision: 'reject', summary: 'Incomplete edge case' }) }));
  assert.equal(rejected.verdict, 'falsified');
  assert.equal(rejected.evidence.review.status, 'rejected');
  assert.equal(decideRework('unverified', 1), 'rework');
  assert.equal(decideRework('falsified', 2), 'escalate_needs_decision');
  assert.equal(decideRework('verified', 3), 'accepted');
});

test('docs-only fast path skips clean_commands for pure docs, rejects mixed code/config, and keeps protectedPaths enforced', async (t) => {
  assert.equal(isDocsOnlyDiff([]), false);
  assert.equal(isDocsOnlyDiff(['README.md', 'docs/guide.mdx', 'docs/arch.png', 'notes/changelog.txt']), true);
  assert.equal(isDocsOnlyDiff(['docs/diagram.svg', 'docs/photo.webp', 'docs/demo.gif']), true);
  assert.equal(isDocsOnlyDiff(['README.md', 'src/index.ts']), false);
  assert.equal(isDocsOnlyDiff(['README.md', 'package.json']), false);
  assert.equal(isDocsOnlyDiff(['docs/config.yml']), false);
  assert.equal(isDocsOnlyDiff(['requirements.txt']), false);
  assert.equal(isDocsOnlyDiff(['.github/PULL_REQUEST_TEMPLATE.md']), false);
  assert.equal(isDocsOnlyDiff(['assets/logo.png']), false);

  const fixture = gitFixture(t);
  let commandsExecuted = 0;
  let reviewCalled = 0;
  const baseContract = {
    commands: [{
      file: process.execPath,
      args: ['-e', 'process.exit(1)'],
    }],
    protectedPaths: ['AGENTS.md'],
  };

  // Pure docs diff: skips clean_commands, runs review in standard mode, sets fastPath='docs_only'.
  const docsHead = fixture.commit({ 'README.md': '# Hello\n', 'docs/diagram.svg': '<svg/>' });
  const docsResult = await verifyCommit(fixture.request(docsHead, {
    policy: legacyRouting,
    contract: baseContract,
    executeClean: async () => { commandsExecuted += 1; return []; },
    reviewer: async () => { reviewCalled += 1; return { decision: 'approve', summary: 'Docs look good' }; },
  }));
  assert.equal(docsResult.verdict, 'verified');
  assert.equal(docsResult.evidence.fastPath, 'docs_only');
  assert.equal(docsResult.evidence.commands.length, 0);
  assert.equal(commandsExecuted, 0);
  assert.equal(reviewCalled, 1);
  const cleanCheck = docsResult.evidence.checks.find((c) => c.id === 'clean_commands');
  assert.equal(cleanCheck?.status, 'passed');
  assert.match(cleanCheck?.detail ?? '', /Docs-only fast path/);

  // Pure docs diff + fast profile: skips both clean_commands and cross_model_review.
  const docsFast = await verifyCommit(fixture.request(docsHead, {
    contract: baseContract,
    verifyProfile: 'fast',
    executeClean: async () => { commandsExecuted += 1; return []; },
    reviewer: async () => { reviewCalled += 1; return { decision: 'approve' }; },
  }));
  assert.equal(docsFast.verdict, 'verified');
  assert.equal(docsFast.evidence.fastPath, 'docs_only');
  assert.equal(docsFast.evidence.verifyProfile, 'fast');
  assert.equal(commandsExecuted, 0);
  assert.equal(reviewCalled, 1);

  // Mixed diff with 1 .ts or .json file immediately falls back to full verification.
  for (const extra of [{ 'src/extra.ts': 'export const x = 1;\n' }, { 'config.json': '{}\n' }] as Record<string, string>[]) {
    const mixedHead = fixture.commit({ 'README.md': '# Mixed\n', ...extra });
    let ran = false;
    const mixed = await verifyCommit(fixture.request(mixedHead, {
      contract: baseContract,
      executeClean: async () => {
        ran = true;
        return [{ file: process.execPath, args: [], cwd: '.', exitCode: 0, timedOut: false, stdoutTail: '', stderrTail: '' }];
      },
      reviewer: async () => ({ decision: 'approve' }),
    }));
    assert.equal(ran, true);
    assert.equal(mixed.verdict, 'verified');
    assert.equal(mixed.evidence.fastPath, undefined);
  }

  // Legacy protected .md file is NOT hard-blocked in V2; it disables docs-only fast path and escalates to strict_v2 review.
  const protectedBase = fixture.commit({ 'AGENTS.md': 'keep\n' });
  const protectedEdit = fixture.commit({ 'AGENTS.md': 'updated\n' });
  let protectedCommandsRan = false;
  let protectedReviewRan = false;
  const escalated = await verifyCommit(fixture.request(protectedEdit, {
    baseCommit: protectedBase,
    contract: baseContract,
    verifyProfile: 'fast',
    executeClean: async () => {
      protectedCommandsRan = true;
      return [{ file: process.execPath, args: [], cwd: '.', exitCode: 0, timedOut: false, stdoutTail: '', stderrTail: '' }];
    },
    reviewer: async () => {
      protectedReviewRan = true;
      return { decision: 'approve', summary: 'Reviewed escalated risk path' };
    },
  }));
  assert.equal(escalated.verdict, 'verified');
  assert.equal(escalated.evidence.fastPath, undefined);
  assert.deepEqual(escalated.evidence.escalatedByRiskPaths, ['AGENTS.md']);
  assert.equal(escalated.evidence.reviewMode, 'strict_v2');
  assert.equal(protectedCommandsRan, true);
  assert.equal(protectedReviewRan, true);
});

test('scoped whenPaths, alwaysFullPaths, parallelGroup ordering/isolation, baseline protection, and newTests enforcement', async (t) => {
  const fixture = gitFixture(t);
  const baseCommit = fixture.commit({
    'apps/web/index.js': 'exports.web = 1;\n',
    'apps/api/index.js': 'exports.api = 1;\n',
    'apps/agents/index.js': 'exports.agents = 1;\n',
    'apps/web/base.test.cjs': "const test = require('node:test'); test('web', () => {});\n",
    'apps/api/base.test.cjs': "const test = require('node:test'); test('api', () => {});\n",
    'packages/shared/index.js': 'exports.shared = 1;\n',
    'package.json': '{"name":"mono"}\n',
  });

  const markerDir = join(dirname(fixture.repo), 'markers');
  mkdirSync(markerDir);
  const parallelScript = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const [dir, name, peer] = process.argv.slice(1);",
    "fs.writeFileSync(path.join(dir, name + '.started'), String(Date.now()));",
    "const deadline = Date.now() + 2500;",
    "const timer = setInterval(() => {",
    "  if (fs.existsSync(path.join(dir, peer + '.started')) || Date.now() > deadline) {",
    "    clearInterval(timer);",
    "    console.log(name + ':' + (fs.existsSync(path.join(dir, peer + '.started')) ? 'parallel' : 'serial'));",
    "  }",
    "}, 20);",
  ].join('\n');

  const scopedContract = {
    alwaysFullPaths: ['packages/shared'],
    commands: [
      { file: process.execPath, args: ['-e', "console.log('install')"] },
      { file: process.execPath, args: ['-e', parallelScript, markerDir, 'web', 'api'], whenPaths: ['apps/web/'], parallelGroup: 'tests' },
      { file: process.execPath, args: ['-e', parallelScript, markerDir, 'api', 'web'], whenPaths: ['apps/api/'], parallelGroup: 'tests' },
      { file: process.execPath, args: ['-e', "console.log('agents')"], whenPaths: ['apps/agents/'], parallelGroup: 'tests' },
    ],
  };

  // 1. Subpackage web-only change: runs install + web, skips api + agents.
  const webHead = fixture.commit({ 'apps/web/index.js': 'exports.web = 2;\n' });
  const webRes = await verifyCommit(fixture.request(webHead, {
    baseCommit,
    contract: scopedContract,
    verifyProfile: 'fast',
  }));
  assert.equal(webRes.verdict, 'verified', JSON.stringify(webRes.evidence));
  assert.equal(webRes.evidence.commands.length, 4);
  assert.equal(webRes.evidence.commands[0]?.skipped, undefined);
  assert.equal(webRes.evidence.commands[1]?.skipped, undefined);
  assert.equal(webRes.evidence.commands[2]?.skipped, true);
  assert.match(webRes.evidence.commands[2]?.skipReason ?? '', /apps\/api\//);
  assert.equal(webRes.evidence.commands[3]?.skipped, true);

  // 2. Shared package / root package.json change forces ALL commands, and parallelGroup runs web & api concurrently in contract order.
  const sharedHead = fixture.commit({ 'packages/shared/index.js': 'exports.shared = 2;\n' });
  rmSync(markerDir, { recursive: true, force: true });
  mkdirSync(markerDir);
  const fullRes = await verifyCommit(fixture.request(sharedHead, {
    baseCommit,
    contract: scopedContract,
    verifyProfile: 'fast',
  }));
  assert.equal(fullRes.verdict, 'verified', JSON.stringify(fullRes.evidence));
  assert.equal(fullRes.evidence.commands.length, 4);
  assert.ok(fullRes.evidence.commands.every((cmd) => !cmd.skipped));
  assert.equal(fullRes.evidence.commands[0]?.stdoutTail, 'install');
  assert.equal(fullRes.evidence.commands[1]?.stdoutTail, 'web:parallel');
  assert.equal(fullRes.evidence.commands[2]?.stdoutTail, 'api:parallel');
  assert.equal(fullRes.evidence.commands[3]?.stdoutTail, 'agents');

  // 3. Skipped commands never shrink known failures baseline!
  const ledger = new Ledger(join(dirname(fixture.repo), 'shrink.sqlite'));
  try {
    const knownContract = {
      commands: [
        {
          file: 'pnpm', args: ['run', 'test:web', '--reporter={kernel-vitest-reporter}'], whenPaths: ['apps/web/'],
          knownVitestFailures: [{ file: 'apps/web/a.test.ts', title: 'known web fail' }],
        },
        {
          file: 'pnpm', args: ['run', 'test:api', '--reporter={kernel-vitest-reporter}'], whenPaths: ['apps/api/'],
          knownVitestFailures: [{ file: 'apps/api/b.test.ts', title: 'known api fail' }],
        },
      ],
    };
    ledger.db.prepare(`INSERT INTO projects (id,name,repo_path,default_branch,verify_command,contract_json,created_at,updated_at)
      VALUES ('mono','Mono','/repo','main','test',?,0,0)`).run(JSON.stringify(knownContract));
    shrinkProjectBaseline(ledger, 'mono', webHead, knownContract, [
      { testRun: { failures: [], executed: 1, passed: true } }, // web ran & passed -> shrink
      { skipped: true, testRun: { failures: [], executed: 0, passed: true } }, // api skipped -> MUST NOT shrink
    ]);
    const updatedContract = JSON.parse(String(ledger.db.prepare('SELECT contract_json FROM projects WHERE id=?').get('mono')?.contract_json));
    assert.deepEqual(updatedContract.commands[0].knownVitestFailures, []);
    assert.deepEqual(updatedContract.commands[1].knownVitestFailures, [{ file: 'apps/api/b.test.ts', title: 'known api fail' }]);
  } finally {
    ledger.close();
  }

  // 4. New test in apps/web triggers the apps/web command and enforces passing run with isolated node reporters in parallel.
  const newWebTest = 'apps/web/added.test.cjs';
  const newApiTest = 'apps/api/added.test.cjs';
  const bothTestsHead = fixture.commit({
    [newWebTest]: "const test = require('node:test'); test('web new', () => {});\n",
    [newApiTest]: "const test = require('node:test'); test('api new', () => {});\n",
  });
  const parallelNodeContract = {
    commands: [
      { file: process.execPath, args: ['--test', 'apps/web/base.test.cjs', newWebTest], whenPaths: ['apps/web/'], parallelGroup: 'node-tests' },
      { file: process.execPath, args: ['--test', 'apps/api/base.test.cjs', newApiTest], whenPaths: ['apps/api/'], parallelGroup: 'node-tests' },
    ],
  };
  const bothRes = await verifyCommit(fixture.request(bothTestsHead, {
    baseCommit,
    contract: parallelNodeContract,
    verifyProfile: 'fast',
  }));
  assert.equal(bothRes.verdict, 'verified', JSON.stringify(bothRes.evidence));
  assert.deepEqual(bothRes.evidence.commands[0]?.passedTestFiles, [newWebTest]);
  assert.deepEqual(bothRes.evidence.commands[1]?.passedTestFiles, [newApiTest]);
});

test('verifyProfile fast still enforces all deterministic gates and skips only cross_model_review', async (t) => {
  const fixture = gitFixture(t);
  let reviewerCalls = 0;
  const reviewer = async () => { reviewerCalls += 1; return { decision: 'approve' as const }; };

  const goodHead = fixture.commit({ 'src/greet.cjs': legalSource });
  const fastPassed = await verifyCommit(fixture.request(goodHead, { policy: legacyRouting, verifyProfile: 'fast', reviewer }));
  assert.equal(fastPassed.verdict, 'verified');
  assert.equal(fastPassed.evidence.verifyProfile, 'fast');
  assert.equal(reviewerCalls, 0);
  const reviewCheck = fastPassed.evidence.checks.find((c) => c.id === 'cross_model_review');
  assert.equal(reviewCheck?.status, 'passed');
  assert.match(reviewCheck?.detail ?? '', /Fast verify profile/);

  // Deterministic gate failure (failing command) is STILL falsified under fast profile!
  const failing = await verifyCommit(fixture.request(goodHead, {
    verifyProfile: 'fast',
    contract: { commands: [{ file: process.execPath, args: ['-e', 'process.exit(1)'] }] },
    reviewer,
  }));
  assert.equal(failing.verdict, 'falsified');
  assert.equal(reviewerCalls, 0);
});

test('passes SWC_NATIVE_BINDING_CACHE on win32 and KERNEL_VERIFY_PASS_ENV entries while stripping unlisted env vars', async (t) => {
  const fixture = gitFixture(t);
  const head = fixture.commit({ 'src/greet.cjs': legalSource });
  const keys = [
    'SWC_NATIVE_BINDING_CACHE',
    'KERNEL_VERIFY_PASS_ENV',
    'KERNEL_TEST_PASS_A',
    'KERNEL_TEST_PASS_B',
    'KERNEL_TEST_UNSET',
    'KERNEL_TEST_STRIPPED',
  ] as const;
  const previous = new Map<string, string | undefined>(keys.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  process.env.SWC_NATIVE_BINDING_CACHE = 'C:\\Users\\test\\swc-cache';
  process.env.KERNEL_TEST_PASS_A = 'alpha-val';
  process.env.KERNEL_TEST_PASS_B = 'beta-val';
  delete process.env.KERNEL_TEST_UNSET;
  process.env.KERNEL_TEST_STRIPPED = 'must-not-leak';
  process.env.KERNEL_VERIFY_PASS_ENV = ' KERNEL_TEST_PASS_A , KERNEL_TEST_PASS_B , KERNEL_TEST_UNSET , HOME , KERNEL_VERIFY_PASS_ENV , bad-name ';

  const inspectScript = `
    console.log(JSON.stringify({
      swc: process.env.SWC_NATIVE_BINDING_CACHE ?? null,
      passA: process.env.KERNEL_TEST_PASS_A ?? null,
      passB: process.env.KERNEL_TEST_PASS_B ?? null,
      unsetVar: Object.prototype.hasOwnProperty.call(process.env, 'KERNEL_TEST_UNSET'),
      stripped: process.env.KERNEL_TEST_STRIPPED ?? null,
      passList: process.env.KERNEL_VERIFY_PASS_ENV ?? null,
      home: process.env.HOME ?? null,
    }));
  `;

  const result = await verifyCommit(fixture.request(head, {
    verifyProfile: 'fast',
    contract: { commands: [{ file: process.execPath, args: ['-e', inspectScript] }] },
  }));
  assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence));
  const observed = JSON.parse(result.evidence.commands[0]!.stdoutTail) as {
    swc: string | null;
    passA: string | null;
    passB: string | null;
    unsetVar: boolean;
    stripped: string | null;
    passList: string | null;
    home: string | null;
  };

  if (process.platform === 'win32') {
    assert.equal(observed.swc, 'C:\\Users\\test\\swc-cache');
  } else {
    assert.equal(observed.swc, null);
  }
  assert.equal(observed.passA, 'alpha-val');
  assert.equal(observed.passB, 'beta-val');
  assert.equal(observed.unsetVar, false);
  assert.equal(observed.stripped, null);
  assert.equal(observed.passList, null);
  assert.ok(observed.home && observed.home !== process.env.HOME, 'HOME must remain isolated to scratch dir');
});

// --- New tests inside protected directories: allowNewTestsWithSourceChanges, appendOnlyPaths, newTestRunners ---

const miniRunner = ['// registered suites', "require('./greet.test.cjs');", ''].join('\n');
const plainNodeCommand = { file: process.execPath, args: ['-e', '0'] };
const miniPattern = 'tests/miniapp/**/*.cjs';
const miniRunnerConfig = { pattern: miniPattern, file: process.execPath, args: ['--test', '{files}'] };
const passingMiniTest = "require('node:test')('detail copy name', () => { require('node:assert/strict').equal(1, 1); });\n";
const failingMiniTest = "require('node:test')('detail copy name', () => { require('node:assert/strict').equal(1, 2); });\n";

function newTestGateFixture(t: TestContext) {
  const f = gitFixture(t);
  const baseCommit = f.commit({ 'apps/mini/tests/run.ts': miniRunner, 'tests/regression.cjs': passingMiniTest }, 'Mini baseline');
  const gate = (head: string, contract: Partial<VerifyCommitRequest['contract']> = {}) => f.request(head, { baseCommit, contract: {
    commands: [plainNodeCommand], protectedPaths: ['tests', 'apps/mini/tests'], ...contract } });
  return { ...f, baseCommit, gate };
}

test('allowNewTestsWithSourceChanges lets a non-conventional new test file into a protected directory, and the runner credits it', async (t) => {
  const f = newTestGateFixture(t);
  const added = 'tests/miniapp/detail-copy-name.cjs';
  const head = f.commit({ [added]: passingMiniTest, 'src/greet.cjs': legalSource });
  const contract = { allowNewTestsWithSourceChanges: true, newTestRunners: [miniRunnerConfig] };
  const result = await verifyCommit(f.request(head, { baseCommit: f.baseCommit, contract: {
    commands: [plainNodeCommand], protectedPaths: ['tests'], ...contract } }));
  assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence));
  assert.equal(result.evidence.commands.length, 2, 'the runner adds one acceptance command');
  assert.deepEqual(result.evidence.commands[1]?.args, ['--test', added]);
  assert.deepEqual(result.evidence.commands[1]?.passedTestFiles, [added]);
  assert.match(result.evidence.checks.find(({ id }) => id === 'protected_files')?.detail ?? '', /new test files allowed/);
  // The switch is off, or the candidate has no source change: protected_files still rejects the new file.
  assertBlocked(await verifyCommit(f.gate(head, { newTestRunners: [miniRunnerConfig] })), 'protected_files');
  const conventional = f.commit({ 'tests/extra.test.cjs': passingMiniTest });
  const disabled = await verifyCommit(f.gate(conventional, { allowNewTestsWithSourceChanges: false }));
  assert.deepEqual(disabled.evidence.checks.find(({ id }) => id === 'protected_files')?.paths,
    ['tests/extra.test.cjs', added]);
  f.git('reset', '--hard', '--quiet', f.baseCommit);
  const onlyHead = f.commit({ 'tests/miniapp/other.cjs': passingMiniTest, 'README.md': 'docs', 'metadata.json': '{}' }, 'no source');
  const onlyTests = await verifyCommit(f.gate(onlyHead, contract));
  assertBlocked(onlyTests, 'protected_files');
  assert.deepEqual(onlyTests.evidence.checks.find(({ id }) => id === 'protected_files')?.paths, ['tests/miniapp/other.cjs']);
});

test('a new test with a custom name still needs proof of execution without a matching runner', async (t) => {
  const f = newTestGateFixture(t);
  const head = f.commit({ 'tests/miniapp/orphan.cjs': passingMiniTest, 'src/greet.cjs': legalSource });
  const result = await verifyCommit(f.gate(head, { allowNewTestsWithSourceChanges: true }));
  assert.equal(result.verdict, 'unverified');
  assert.deepEqual(result.evidence.checks.find(({ id }) => id === 'clean_commands')?.paths, ['tests/miniapp/orphan.cjs']);
  assert.equal(result.evidence.commands.length, 1);
});

test('modifying, deleting or reconfiguring existing tests stays blocked even with the new-test switch', async (t) => {
  const f = newTestGateFixture(t);
  const contract = { allowNewTestsWithSourceChanges: true, newTestRunners: [miniRunnerConfig] };
  const added = { 'tests/miniapp/ok.cjs': passingMiniTest, 'src/greet.cjs': legalSource };
  for (const [name, changes] of Object.entries({
    modify: { ...added, 'tests/greet.test.cjs': baselineTest + '// loosened\n' },
    remove: { ...added, 'tests/greet.test.cjs': null },
    fixtureFile: { ...added, 'tests/conftest.py': '# changed\n' },
    newSupportFile: { ...added, 'tests/miniapp/helpers/shared.cjs': 'module.exports = 1;\n' },
    newConfig: { ...added, 'tests/miniapp/package.json': '{}\n' },
  })) {
    const head = f.commit(changes, name);
    assertBlocked(await verifyCommit(f.gate(head, contract)), 'protected_files');
    f.git('reset', '--hard', '--quiet', f.baseCommit);
  }
});

test('appendOnlyPaths allows pure additions to a protected entry file and blocks any removed or changed line', async (t) => {
  const f = newTestGateFixture(t);
  const run = 'apps/mini/tests/run.ts';
  const contract = { appendOnlyPaths: [run] };
  const appended = f.commit({ [run]: miniRunner + "require('./v019_wechat_regressions.test.cjs');\n" });
  const ok = await verifyCommit(f.gate(appended, contract));
  assert.equal(ok.verdict, 'verified', JSON.stringify(ok.evidence));
  assert.match(ok.evidence.checks.find(({ id }) => id === 'protected_files')?.detail ?? '', /append-only additions allowed: apps\/mini\/tests\/run\.ts/);
  assertBlocked(await verifyCommit(f.gate(appended, {})), 'protected_files');
  assertBlocked(await verifyCommit(f.gate(appended, { appendOnlyPaths: ['apps/mini/tests/other.ts'] })), 'protected_files');
  f.git('reset', '--hard', '--quiet', f.baseCommit);
  const edits: Record<string, string | null> = {
    disabled: 'process.exit(0);\n' + miniRunner,
    changedLine: miniRunner.replace('registered suites', 'renamed suites') + "require('./extra.cjs');\n",
    removedLine: '// registered suites\n',
    deleted: null,
    noTrailingNewline: miniRunner + "require('./extra.cjs');",
  };
  for (const [name, body] of Object.entries(edits)) {
    if (name === 'noTrailingNewline') f.commit({ [run]: miniRunner.trimEnd() }, 'strip final newline');
    const base = name === 'noTrailingNewline' ? f.git('rev-parse', 'HEAD') : f.baseCommit;
    const head = f.commit({ [run]: body }, name);
    const result = await verifyCommit(f.request(head, { baseCommit: base, contract: {
      commands: [plainNodeCommand], protectedPaths: ['apps/mini/tests'], ...contract } }));
    assertBlocked(result, 'protected_files');
    assert.deepEqual(result.evidence.checks.find(({ id }) => id === 'protected_files')?.paths, [run], name);
    f.git('reset', '--hard', '--quiet', f.baseCommit);
  }
});

test('append-only never excuses other protected files in the same commit', async (t) => {
  const f = newTestGateFixture(t);
  const run = 'apps/mini/tests/run.ts';
  const head = f.commit({ [run]: miniRunner + "require('./added.cjs');\n", 'tests/regression.cjs': failingMiniTest });
  const result = await verifyCommit(f.gate(head, { appendOnlyPaths: [run] }));
  assertBlocked(result, 'protected_files');
  assert.deepEqual(result.evidence.checks.find(({ id }) => id === 'protected_files')?.paths, ['tests/regression.cjs']);
});

test('an appended entry needs real execution of the new suite in a generated Node bundle', async (t) => {
  const f = newTestGateFixture(t);
  const entry = 'apps/mini/tests/run.ts';
  const suite = 'apps/mini/tests/copy.test.ts';
  const head = f.commit({ [entry]: miniRunner + "import { check } from './copy.test';\ncheck();\n",
    [suite]: 'export function check() { if (1 !== 1) throw Error(); }\n', 'src/greet.cjs': legalSource });
  const run = (call: boolean, candidate = head) => {
    const build = `const fs = require('node:fs');
      const suite = fs.readFileSync('${suite}', 'utf8').replace('export ', '');
      fs.writeFileSync('run.cjs', '// tests/copy.test.ts\\n' + suite + '// tests/run.ts\\n${call ? 'check();' : ''}');
      require('./run.cjs');`;
    const patch = JSON.parse(readFileSync('setup/contracts/game1.patch.json', 'utf8'));
    return verifyCommit(f.gate(candidate, { allowNewTestsWithSourceChanges: true, ...patch,
      commands: [{ file: process.execPath, args: ['-e', build, 'npm-cli.js', 'test'] }] }));
  };
  const success = await run(true);
  assert.equal(success.verdict, 'verified', JSON.stringify(success.evidence));
  assert.deepEqual(success.evidence.commands[0]?.passedTestFiles, [suite]);
  assert.equal((await run(false)).verdict, 'unverified');
  const broken = f.commit({ [suite]: "export function check() { require('node:assert/strict').equal(1, 2); }\n" });
  const failure = await run(true, broken);
  assert.equal(failure.verdict, 'falsified', JSON.stringify(failure.evidence));
  assert.match(failure.evidence.commands[0]!.stderrTail, /ERR_ASSERTION/);
  assert.equal(failure.evidence.review.status, 'not_run');
});

test('hotel-booking keeps eight explicit tests and discovers only added miniapp suites', async (t) => {
  const f = gitFixture(t);
  const fixed = Array.from({ length: 8 }, (_, i) => 'tests/miniapp/old-' + i + '.cjs');
  const baseCommit = f.commit({
    ...Object.fromEntries(fixed.map(path => [path, passingMiniTest])),
    ...Object.fromEntries(['harness', 'compile', 'preview'].map(name =>
      ['tests/miniapp/' + name + '.cjs', "throw Error('helper executed');\n"])),
  });
  const patch = JSON.parse(readFileSync('setup/contracts/hotel-booking.patch.json', 'utf8'));
  const contract = acceptanceContract({ allowNewTestsWithSourceChanges: true, ...patch,
    commands: [{ file: process.execPath, args: ['--test', ...fixed] }] });
  const run = (head: string) => verifyCommit(f.request(head, { baseCommit, contract }));
  const added = 'tests/miniapp/detail-copy-name.cjs';
  const ok = await run(f.commit({ [added]: passingMiniTest, 'src/greet.cjs': legalSource }));
  assert.equal(ok.verdict, 'verified', JSON.stringify(ok.evidence));
  assert.equal(ok.evidence.commands[0]?.testRun?.executed, 8);
  assert.deepEqual(ok.evidence.commands[1]?.args, ['--test', added]);
  assert.deepEqual(ok.evidence.commands[1]?.passedTestFiles, [added]);
  const broken = await run(f.commit({ [added]: failingMiniTest }));
  assert.equal(broken.verdict, 'falsified', JSON.stringify(broken.evidence));
  assert.equal(broken.evidence.commands[1]?.exitCode, 1);
  assertBlocked(await run(f.commit({ 'tests/other/extra.cjs': passingMiniTest })), 'protected_files');
});

test('newTestRunners cannot turn empty or skipped tests into passing evidence', async (t) => {
  const f = newTestGateFixture(t);
  const head = f.commit({ 'src/greet.cjs': legalSource, 'tests/miniapp/ok.cjs': passingMiniTest,
    'tests/miniapp/empty.cjs': '// Empty\n', 'tests/miniapp/skip.cjs': "require('node:test').skip('later', () => {});\n" });
  const result = await verifyCommit(f.gate(head, { allowNewTestsWithSourceChanges: true,
    newTestRunners: [{ ...miniRunnerConfig, cwd: 'tests/miniapp' }] }));
  assert.equal(result.verdict, 'unverified', JSON.stringify(result.evidence));
  assert.deepEqual(result.evidence.commands[1]?.passedTestFiles, ['tests/miniapp/ok.cjs']);
  assert.deepEqual(result.evidence.checks.find(({ id }) => id === 'clean_commands')?.paths,
    ['tests/miniapp/empty.cjs', 'tests/miniapp/skip.cjs']);
});

test('newTestRunners run for matching added files only and a failing run falsifies the candidate', async (t) => {
  const f = newTestGateFixture(t);
  const contract = { allowNewTestsWithSourceChanges: true, newTestRunners: [miniRunnerConfig] };
  const failing = f.commit({ 'tests/miniapp/a.cjs': passingMiniTest, 'tests/miniapp/deep/b.cjs': failingMiniTest, 'src/greet.cjs': legalSource });
  const result = await verifyCommit(f.gate(failing, contract));
  assert.equal(result.verdict, 'falsified', JSON.stringify(result.evidence));
  assert.equal(result.evidence.checks.find(({ id }) => id === 'clean_commands')?.status, 'failed');
  assert.deepEqual(result.evidence.commands[1]?.args, ['--test', 'tests/miniapp/a.cjs', 'tests/miniapp/deep/b.cjs']);
  assert.equal(result.evidence.review.status, 'not_run');
  f.git('reset', '--hard', '--quiet', f.baseCommit);
  // A candidate that adds nothing matching the pattern gets no extra command.
  const unrelated = f.commit({ 'src/greet.cjs': legalSource });
  const plain = await verifyCommit(f.gate(unrelated, contract));
  assert.equal(plain.verdict, 'verified', JSON.stringify(plain.evidence));
  assert.equal(plain.evidence.commands.length, 1);
});

test('newTestRunners honor cwd and timeouts and pass file names as separate arguments', async (t) => {
  const f = newTestGateFixture(t);
  const added = 'pkg/tests/miniapp/spaced name.cjs';
  const head = f.commit({ [added]: passingMiniTest, 'pkg/src/x.cjs': 'module.exports = 1;\n' });
  const result = await verifyCommit(f.request(head, { baseCommit: f.baseCommit, contract: {
    commands: [plainNodeCommand], protectedPaths: ['pkg/tests'], allowNewTestsWithSourceChanges: true, newTestRunners: [
      { pattern: 'pkg/tests/miniapp/*.cjs', file: process.execPath, args: ['--test', '{files}'], cwd: 'pkg', timeoutMs: 60_000 }] } }));
  assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence));
  assert.equal(result.evidence.commands[1]?.cwd, 'pkg');
  assert.deepEqual(result.evidence.commands[1]?.args, ['--test', 'tests/miniapp/spaced name.cjs']);
  assert.deepEqual(result.evidence.commands[1]?.passedTestFiles, [added]);
});

test('contracts validate appendOnlyPaths and newTestRunners', () => {
  const commands = [{ file: 'node' }];
  const good = acceptanceContract({ commands, appendOnlyPaths: ['apps/mini/tests/run.ts'],
    newTestRunners: [{ pattern: miniPattern, file: 'node', args: ['--test', '{files}'], cwd: 'pkg', timeoutMs: 5000 }] });
  assert.deepEqual(good.appendOnlyPaths, ['apps/mini/tests/run.ts']);
  assert.deepEqual(good.newTestRunners, [{ pattern: miniPattern, file: 'node', args: ['--test', '{files}'], cwd: 'pkg', timeoutMs: 5000 }]);
  assert.deepEqual(acceptanceContract({ commands, newTestRunners: [{ pattern: miniPattern, file: 'node' }] }).newTestRunners?.[0]?.args, ['{files}']);
  for (const bad of [{ appendOnlyPaths: ['../x'] }, { appendOnlyPaths: ['tests/'] }, { appendOnlyPaths: 'x' },
    { appendOnlyPaths: ['a', 'a'] }, { newTestRunners: [{ pattern: '/abs/*.cjs', file: 'node' }] },
    { newTestRunners: [{ pattern: '../*.cjs', file: 'node' }] }, { newTestRunners: [{ pattern: miniPattern }] },
    { newTestRunners: [{ pattern: miniPattern, file: 'node', args: ['--test'] }] },
    { newTestRunners: [{ pattern: miniPattern, file: 'node', cwd: '../x' }] },
    { newTestRunners: [{ pattern: miniPattern, file: 'node', timeoutMs: 0 }] }, { newTestRunners: 'x' }]) {
    assert.throws(() => acceptanceContract({ commands, ...bad }), /Invalid/, JSON.stringify(bad));
  }
});

test('fast intermediate scopes deterministic commands and leaves guarded commands and review to the join', async t => {
  const f = gitFixture(t);
  const head = f.commit({ 'src/greet.cjs': legalSource });
  const calls: string[] = [];
  const commands = [
    { file: 'unit', whenPaths: ['src/'] },
    { file: 'otherUnit', whenPaths: ['other-package/'] },
    { file: 'assembleRelease', guardedOnly: true },
  ];
  const run = (waveRole?: 'intermediate' | 'join', workflowMode: 'v1_standard' | 'v2_guarded' = 'v1_standard',
    alwaysFullPaths?: string[], express = false) =>
    verifyCommit(f.request(head, {
      policy: legacyRouting, verifyProfile: 'fast', workflowMode, express, ...(waveRole ? { waveRole } : {}),
      contract: { commands, riskPaths: ['src/greet.cjs'], ...(alwaysFullPaths ? { alwaysFullPaths } : {}) },
      executeClean: async (_, active) => active.map(({ file }) => {
        calls.push(file);
        return { file, cwd: '.', args: [], exitCode: 0, timedOut: false, stdoutTail: '', stderrTail: '' };
      }),
      reviewer: async () => { calls.push('review'); return { decision: 'approve' }; },
    }));
  const light = await run('intermediate');
  assert.equal(light.verdict, 'verified');
  assert.deepEqual(calls.splice(0), ['unit']);
  assert.match(light.evidence.commands[1]?.skipReason ?? '', /no changed paths matched whenPaths/);
  assert.equal(light.evidence.commands[2]?.skipped, true);
  assert.equal(light.evidence.review.status, 'not_run');
  assert.equal((await run('intermediate', 'v1_standard', ['src/'])).verdict, 'verified');
  assert.deepEqual(calls.splice(0), ['unit', 'otherUnit']);
  assert.equal((await run('join', 'v2_guarded')).verdict, 'verified');
  assert.deepEqual(calls.splice(0), ['unit', 'otherUnit', 'assembleRelease', 'review']);
  const solo = await run();
  assert.equal(solo.evidence.effectiveWorkflowMode, 'v2_guarded');
  assert.deepEqual(calls.splice(0), ['unit', 'otherUnit', 'assembleRelease', 'review']);
  const express = await run('intermediate', 'v1_standard', undefined, true);
  assert.equal(express.evidence.effectiveWorkflowMode, 'v2_guarded');
  assert.deepEqual(calls.splice(0), ['unit', 'otherUnit', 'assembleRelease', 'review']);
  const tampered = f.commit({ 'tests/greet.test.cjs': '// erased' });
  assertBlocked(await verifyCommit(f.request(tampered, { waveRole: 'intermediate', verifyProfile: 'fast' })), 'protected_files');
});

test('ADR-14 guarded express records heavy telemetry and requires added test evidence', async t => {
  const f = gitFixture(t);
  const head = f.commit({ 'src/greet.cjs': legalSource, 'tests/extra.test.cjs': baselineTest });
  const ledger = new Ledger(join(f.scratch, 'usage.sqlite'));
  try {
    const result = await verifyCommit(f.request(head, {
      ledger, express: true, verifyProfile: 'fast', waveRole: 'intermediate',
      contract: { commands: [{ file: process.execPath, args: ['tests/greet.test.cjs'] }], riskPaths: ['src/greet.cjs'] },
    }));
    assert.equal(result.evidence.effectiveWorkflowMode, 'v2_guarded');
    assert.equal(result.verdict, 'unverified');
    assert.match(result.evidence.checks.find(check => check.id === 'clean_commands')?.detail ?? '', /evidence|test/i);
    const row = ledger.db.prepare(`SELECT json_extract(meta_json, '$.verifyLane') AS lane,
      json_extract(meta_json, '$.verifyQueueWaitMs') AS wait FROM step_token_usage WHERE stage='verify'`).get();
    assert.equal(row?.lane, 'heavy');
    assert.ok(typeof row.wait === 'number' && row.wait >= 0);
  } finally { ledger.close(); }
});

test('a proven clean read-only submission can complete at its baseline', async t => {
  const f = gitFixture(t);
  const readOnly = await verifyCommit(f.request(f.baseCommit, { cleanReadOnlySubmission: true }));
  assert.equal(readOnly.verdict, 'verified');
  assert.equal(readOnly.evidence.fastPath, 'read_only');
  assert.equal(readOnly.evidence.checks[0]?.status, 'passed');
  assert.deepEqual(readOnly.evidence.commands, []);
  assert.equal(readOnly.evidence.review.status, 'not_run');
  const head = f.commit({ 'src/greet.cjs': legalSource });
  const committed = await verifyCommit(f.request(head, { cleanReadOnlySubmission: true }));
  assert.equal(committed.evidence.commands.length, 1);
  assert.equal(committed.evidence.review.status, 'approved');
});

test('Gradle reports correlate classes with their own module and Kotlin source root', async t => {
  const f = gitFixture(t);
  const android = 'apps/native-android';
  const source = (module: string) => `${android}/${module}/src/test/kotlin/com/example/AddedTest.kt`;
  const buyer = source('app-buyer');
  const merchant = source('app-merchant');
  const head = f.commit({ [buyer]: 'package com.example\nclass AddedTest', [merchant]: 'package com.example\nclass AddedTest' });
  const report = (module: string) => `${android}/${module}/build/test-results/testDebugUnitTest`;
  const testCase = '<testcase classname="com.example.AddedTest" name="works"/>';
  const run = (modules: string[], failed = false) => verifyCommit(f.request(head, { contract: { commands: [{
    file: process.execPath,
    args: ['-e', 'const fs=require("node:fs");' + modules.map(module => {
      const directory = report(module);
      const cases = failed && module === 'app-merchant' ? testCase.replace('/>', '><skipped/></testcase>') : testCase;
      return `fs.mkdirSync(${JSON.stringify(directory)}, {recursive:true});fs.writeFileSync(${JSON.stringify(directory + '/TEST-AddedTest.xml')}, ${JSON.stringify('<testsuite tests="1">' + cases + '</testsuite>')});`;
    }).join('')],
    junitTestReport: { directory: report('app-buyer'), sourceDirectories: [`${android}/app-buyer/src/test/java`] },
  }] } }));
  assert.equal((await run(['app-buyer', 'app-merchant'])).verdict, 'verified');
  for (const result of [await run(['app-buyer']), await run(['app-buyer', 'app-merchant'], true)]) {
    assert.equal(result.verdict, 'unverified');
    assert.deepEqual(result.evidence.checks.find(check => check.id === 'clean_commands')?.paths, [merchant]);
  }
});

test('a narrow new-test runner expands source and test directories within its package', async t => {
  const f = gitFixture(t);
  const added = 'apps/api/src/features/quote.test.cjs';
  const head = f.commit({ [added]: 'require("node:test").test("quote", () => {});' });
  const result = await verifyCommit(f.request(head, { contract: {
    commands: [{ file: process.execPath, args: ['-e', ''] }],
    newTestRunners: [{ cwd: 'apps/api', pattern: 'apps/api/test/unit/*.test.cjs', file: process.execPath, args: ['--test', '{files}'] }],
  } }));
  assert.equal(result.verdict, 'verified');
  assert.deepEqual(result.evidence.commands[1]?.args, ['--test', 'src/features/quote.test.cjs']);
});

test('ADR-17: added tests under legacy protected test dirs and author paths stay v0_direct while real risk paths escalate to v2_guarded', async (t) => {
  const f = gitFixture(t);
  const trustedPolicy = { ...createDefaultPolicy(), trustMode: 'trusted-fast' as const };
  const passCommand = { file: process.execPath, args: ['-e', ''] };

  // 1. Adding apps/web/_test/sample.mjs with legacy protectedPaths ['apps/web/_test'] stays v0_direct.
  const webTestHead = f.commit({
    'apps/web/src/card.mjs': 'export const ok = true;\n',
    'apps/web/_test/sample.mjs': 'export const check = 1;\n',
  });
  const webTestResult = await verifyCommit(f.request(webTestHead, {
    workflowMode: 'v0_direct',
    policy: trustedPolicy,
    contract: { commands: [passCommand], protectedPaths: ['apps/web/_test'], allowNewTestsWithSourceChanges: true },
  }));
  assert.equal(webTestResult.verdict, 'verified');
  assert.equal(webTestResult.evidence.escalatedByRiskPaths, undefined);
  assert.equal(webTestResult.evidence.effectiveWorkflowMode, 'v0_direct');

  // 2. Adding apps/api/tests/test_sample.py with legacy protectedPaths ['apps/api/tests'] stays v0_direct.
  const pyTestHead = f.commit({
    'apps/api/src/helper.py': 'def run():\n    return 1\n',
    'apps/api/tests/test_sample.py': 'def test_ok():\n    assert True\n',
  });
  const pyTestResult = await verifyCommit(f.request(pyTestHead, {
    baseCommit: webTestHead,
    workflowMode: 'v0_direct',
    policy: trustedPolicy,
    contract: {
      commands: [passCommand],
      protectedPaths: ['apps/api/tests'],
      allowNewTestsWithSourceChanges: true,
      newTestRunners: [{ pattern: 'apps/api/tests/test_*.py', file: process.execPath, args: ['-e', '', '{files}'] }],
    },
  }));
  assert.equal(pyTestResult.verdict, 'verified', JSON.stringify(pyTestResult.evidence));
  assert.equal(pyTestResult.evidence.escalatedByRiskPaths, undefined);
  assert.equal(pyTestResult.evidence.effectiveWorkflowMode, 'v0_direct');

  // 3. Modifying src/author.ts must NOT trigger auth risk escalation.
  const authorHead = f.commit({ 'src/author.ts': 'export const authorName = "demo";\n' });
  const authorResult = await verifyCommit(f.request(authorHead, {
    baseCommit: pyTestHead,
    workflowMode: 'v0_direct',
    policy: trustedPolicy,
    contract: { commands: [passCommand], protectedPaths: ['tests'] },
  }));
  assert.equal(authorResult.verdict, 'verified', JSON.stringify(authorResult.evidence));
  assert.equal(authorResult.evidence.escalatedByRiskPaths, undefined);
  assert.equal(authorResult.evidence.effectiveWorkflowMode, 'v0_direct');

  // 4. Modifying real production auth or migration files MUST escalate to v2_guarded.
  const authHead = f.commit({ 'apps/api/src/modules/auth/login.ts': 'export const login = () => true;\n' });
  const authResult = await verifyCommit(f.request(authHead, {
    baseCommit: authorHead,
    workflowMode: 'v0_direct',
    policy: trustedPolicy,
    contract: { commands: [passCommand], protectedPaths: ['tests'] },
  }));
  assert.equal(authResult.verdict, 'verified', JSON.stringify(authResult.evidence));
  assert.deepEqual(authResult.evidence.escalatedByRiskPaths, ['apps/api/src/modules/auth/login.ts']);
  assert.equal(authResult.evidence.effectiveWorkflowMode, 'v2_guarded');

  const migrationHead = f.commit({ 'prisma/migrations/001/migration.sql': 'ALTER TABLE demo ADD COLUMN note TEXT;\n' });
  const migrationResult = await verifyCommit(f.request(migrationHead, {
    baseCommit: authHead,
    workflowMode: 'v0_direct',
    policy: trustedPolicy,
    contract: { commands: [passCommand], protectedPaths: ['tests'] },
  }));
  assert.equal(migrationResult.verdict, 'verified', JSON.stringify(migrationResult.evidence));
  assert.deepEqual(migrationResult.evidence.escalatedByRiskPaths, ['prisma/migrations/001/migration.sql']);
  assert.equal(migrationResult.evidence.effectiveWorkflowMode, 'v2_guarded');
});

test('ADR-23 real diff routes commands, bypass and telemetry independently of requested profile', async t => {
  t.after(() => ledger.close());
  const f = gitFixture(t);
  const ledger = new Ledger(join(f.scratch, 'isolated.sqlite'));
  const docs = f.commit({ 'README.md': '# Guide\n' });
  const local = f.commit({ 'src/greet.cjs': legalSource });
  const commands = [{ file: 'unit', args: ['all'], fastArgs: ['selected'] }, { file: 'integration', guardedOnly: true }];
  const run = (head: string, overrides: Partial<VerifyCommitRequest>) => verifyCommit(f.request(head, {
    contract: { commands }, executeClean: async (_, selected) => selected.map(({ file, args }) => ({
      file, args: [...(args ?? [])], cwd: '.', timedOut: false, exitCode: 0, stdoutTail: '', stderrTail: '',
    })), ...overrides,
  }));
  const doc = await run(docs, { reviewer: () => assert.fail('unexpected review') });
  assert.equal(doc.verdict, 'verified');
  assert.equal(doc.evidence.effectiveVerifyProfile, 'docs_only');
  assert.equal(doc.evidence.reviewBypassReason, 'docs_only');
  assert.deepEqual(doc.evidence.commands, []);
  const fast = await run(local, { ledger, workflowMode: 'v1_standard', reviewer: () => ({ decision: 'reject',
    findings: [{ severity: 'P0', category: 'style', summary: 'rename' }] }) });
  assert.equal(fast.verdict, 'verified');
  assert.equal(fast.evidence.tier, 'L1_fast');
  assert.equal(fast.evidence.reviewDepth, 'light');
  assert.equal(fast.evidence.review.findings?.[0]?.downgradedFrom, 'P0');
  assert.deepEqual(fast.evidence.commands[0]?.args, ['selected']);
  assert.equal(fast.evidence.commands[1]?.skipped, true);
  const meta = JSON.parse(String(ledger.db.prepare("SELECT meta_json FROM step_token_usage WHERE stage='verify'").get()?.meta_json));
  assert.equal(meta.verifyLane, 'fast');
  assert.equal(meta.tier, 'L1_fast');
  assert.equal(meta.ceilingDowngradedCount, 1);
  assert.equal(meta.rawVerdict, 'reject');
  assert.equal(meta.effectiveVerdict, 'approve');
  const intermediate = await run(local, { waveRole: 'intermediate', reviewer: () => assert.fail('unexpected review') });
  assert.equal(intermediate.verdict, 'verified');
  assert.equal(intermediate.evidence.review.reviewBypassReason, 'intermediate');
  for (const override of [
    { forceFullVerify: true }, { waveRole: 'join' as const }, { workflowMode: 'v2_guarded' as const },
    { waveRole: 'intermediate' as const, contract: { commands, riskPaths: ['src'] } },
    { waveRole: 'intermediate' as const, contract: { commands, alwaysFullPaths: ['src'] } },
    { policy: parsePolicy({ blastRadius: { maxFastLines: 2 } }) },
  ]) {
    const full = await run(local, { verifyProfile: 'fast', ...override });
    assert.equal(full.verdict, 'verified', JSON.stringify(full.evidence));
    assert.equal(full.evidence.reviewDepth, 'full');
    assert.equal(full.evidence.review.status, 'approved');
    assert.deepEqual(full.evidence.commands[0]?.args, ['all']);
    assert.equal(full.evidence.commands[1]?.exitCode, 0);
  }
  const empty = await run(local, { reviewer: () => ({ decision: 'reject', findings: [] }) });
  assert.equal(empty.verdict, 'falsified');
  assert.equal(empty.evidence.review.status, 'rejected');
  assert.equal(empty.evidence.effectiveVerdict, 'reject');
  assert.deepEqual(empty.evidence.review.findings, []);
  const unknown = await run(local, { reviewer: () => ({ decision: 'reject', summary: 'legacy decline' }) });
  assert.equal(unknown.verdict, 'falsified');
  assert.equal(unknown.evidence.effectiveVerdict, 'reject');
  const fallback = await run(local, { waveRole: 'intermediate',
    previousReview: { headCommit: '0'.repeat(40), summary: 'legacy decline', blockers: [], repeats: 1 },
    reviewer: request => {
      assert.match(request.diff, /README.md/);
      assert.equal(request.evidence.review.diffBaseCommit, f.baseCommit);
      assert.equal(request.previousReview?.summary, 'legacy decline');
      return { decision: 'approve' };
    } });
  assert.equal(fallback.verdict, 'verified');
  assert.equal(fallback.evidence.review.status, 'approved');
});

test('ADR-23 same-commit and non-ancestor re-reviews use the baseline diff', async t => {
  const f = gitFixture(t);
  const old = f.commit({ 'src/old.cjs': 'exports.old = true;\n' });
  f.git('switch', '--quiet', '-c', 'rewritten', f.baseCommit);
  const head = f.commit({ 'src/greet.cjs': legalSource });
  for (const headCommit of [head, old]) {
    const result = await verifyCommit(f.request(head, {
      previousReview: { headCommit, summary: 'Needs work', blockers: [], repeats: 1 },
      reviewer: request => {
        assert.equal(request.previousReview?.headCommit, headCommit);
        assert.equal(request.evidence.review.diffBaseCommit, f.baseCommit);
        assert.match(request.diff, /diff --git a\/src\/greet\.cjs/);
        assert.doesNotMatch(request.diff, /old\.cjs/);
        return { decision: 'approve' };
      },
    }));
    assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence));
    assert.equal(result.evidence.review.status, 'approved');
  }
});
test('ADR-25 micro gate checks limits, project, risk, protected files and every mandatory full route', async () => {
  const { classifyBlastRadius } = await import('../src/policy/blast-radius.js');
  const policy = parsePolicy({ microFast: { enabled: true, projects: ['demo'] }, riskPaths: ['private'] });
  const boundary = { policy, changedPaths: ['a.ts', 'b.ts', 'c.ts'], changedLines: 80, projectId: 'demo' };
  assert.deepEqual(classifyBlastRadius(boundary), {
    tier: 'L1_micro', effectiveVerifyProfile: 'fast', reviewDepth: 'bypass', reasons: ['micro_fast_policy'],
  });
  for (const extra of [{ changedLines: 81 }, { changedPaths: ['a.ts','b.ts','c.ts','d.ts'] },
    { projectId: 'other' }, { policy: createDefaultPolicy() }, { changedPaths: ['a.test.ts'] }, { protectedPaths: ['a.ts'] }]) {
    assert.equal(classifyBlastRadius({ ...boundary, ...extra }).tier, 'L1_fast');
  }
  for (const extra of [{ forceFullVerify: true }, { waveRole: 'join' as const }, { workflowMode: 'v2_guarded' as const },
    { changedPaths: ['private/x.ts'] }, { alwaysFullPaths: ['b.ts'] }, { protectedEdit: true }]) {
    assert.equal(classifyBlastRadius({ ...boundary, ...extra }).tier, 'L2_full');
  }
});

test('ADR-25 real diff selects only matched micro checks and restores review past the line cap', async t => {
  const f = gitFixture(t);
  const head = f.commit({ 'src/greet.cjs': legalSource });
  const commands = [
    { file: process.execPath, args: ['-e','process.exit(1)'] },
    { file: process.execPath, whenPaths: ['other'], args: ['-e','process.exit(1)'] },
    { file: process.execPath, args: ['-e','process.exit(1)'], fastArgs: ['tests/greet.test.cjs'] },
  ];
  const verify = (maxLines: number) => verifyCommit(f.request(head, {
    contract: { commands }, projectId: 'demo', policy: parsePolicy({ microFast: { enabled: true, maxLines } }),
  }));
  const fast = await verify(2);
  assert.equal(fast.verdict, 'verified', JSON.stringify(fast.evidence));
  assert.equal(fast.evidence.tier, 'L1_micro');
  assert.equal(fast.evidence.reviewBypassReason, 'micro_fast_policy');
  assert.deepEqual(fast.evidence.commands.map(c => Boolean(c.skipped)), [true,true,false]);
  const overflow = await verify(1);
  assert.equal(overflow.evidence.tier, 'L1_fast');
  assert.equal(overflow.evidence.reviewDepth, 'light');
  assert.equal(overflow.verdict, 'falsified');
});

test('ADR-25 warm pool reserves once, resets to exact commit, refills and falls back for dirty or mismatched slots', async t => {
  const { WarmWorktreePool } = await import('../src/worktree/warm-pool.js');
  const f = gitFixture(t);
  // The fixture's git helper uses LF, including when checking the tree before removal.
  f.git('config', 'core.autocrlf', 'false');
  const head = f.commit({ 'src/greet.cjs': legalSource });
  const pool = new WarmWorktreePool(f.scratch);
  const projects = [{ id: 'demo', repo: f.repo, defaultBranch: 'main' }];
  const policy = parsePolicy({ warmWorktreePool: { enabled: true, maxPerProject: 1, projects: { demo: { size: 2 } } } });
  const claim = (name: string) => pool.claim('demo', f.repo, name, f.baseCommit);
  try {
    pool.maintain(createDefaultPolicy().warmWorktreePool, projects);
    assert.equal(await claim('disabled'), undefined);
    pool.maintain(policy.warmWorktreePool, projects);
    assert.equal(await claim('empty'), undefined);
    await pool.idle();
    assert.equal(await pool.claim('demo', f.scratch, 'other', head), undefined);
    const [hit, miss] = await Promise.all([claim('first'), claim('second')]);
    assert.ok(hit);
    assert.equal(miss, undefined);
    assert.equal(f.git('-C', hit, 'rev-parse', 'HEAD'), f.baseCommit);
    assert.equal(f.git('-C', hit, 'branch', '--show-current'), 'first');
    assert.equal(f.git('-C', hit, 'status', '--porcelain'), '');
    assert.equal(f.git('rev-parse', 'HEAD'), head);
    f.git('worktree', 'remove', hit);
    await pool.idle();
    const root = join(f.scratch, 'kernel-warm');
    assert.equal(readdirSync(root).length, 1);
    const dirty = join(root, readdirSync(root)[0]!);
    writeFileSync(join(dirty, 'untracked'), 'preserved');
    assert.equal(await claim('dirty'), undefined);
    await pool.idle();
    assert.equal(readFileSync(join(dirty, 'untracked'), 'utf8'), 'preserved');
    const replacement = await claim('replacement');
    assert.ok(replacement);
    f.git('worktree', 'remove', replacement);
  } finally { await pool.close(); }
});
