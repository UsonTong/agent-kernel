import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, type TestContext } from 'node:test';
import { acceptanceContract } from '../src/api/service.js';
import { createKernelApiServer, ObservableLedger } from '../src/index.js';

type Candidate = { id: string; label: string; kind: string; file: string; args: string[]; cwd: string; timeoutMs: number; reason?: string };
const onboard: any = await import(pathToFileURL(join(process.cwd(), 'scripts', 'onboard-project.mjs')).href);
const NPM_CLI = 'C:/Program Files/nodejs/node_modules/npm/bin/npm-cli.js';

function repoDir(t: TestContext, files: Record<string, string | object>): string {
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-onboard-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
}

const detect = (root: string): { stacks: string[]; candidates: Candidate[] } =>
  onboard.detectStack(root, { pythonExe: 'C:\\Python312\\python.exe', javaExe: 'java' });
const ids = (list: Candidate[]) => list.map((item) => item.id);

test('parseTarget understands owner/repo, GitHub URLs, ssh remotes and local paths', () => {
  const none = { exists: () => false };
  assert.deepEqual(onboard.parseTarget('UsonTong/game1', none), { kind: 'github', owner: 'UsonTong', repo: 'game1', slug: 'UsonTong/game1' });
  assert.equal(onboard.parseTarget('https://github.com/UsonTong/game1', none).slug, 'UsonTong/game1');
  assert.equal(onboard.parseTarget('https://github.com/UsonTong/game1.git', none).slug, 'UsonTong/game1');
  assert.equal(onboard.parseTarget('https://github.com/UsonTong/game1/tree/main/apps', none).slug, 'UsonTong/game1');
  assert.equal(onboard.parseTarget('git@github.com:UsonTong/game1.git', none).slug, 'UsonTong/game1');
  assert.deepEqual(onboard.parseTarget('C:\\Users\\me\\proj', none), { kind: 'local', path: 'C:\\Users\\me\\proj' });
  assert.equal(onboard.parseTarget('owner/exists-locally', { exists: () => true }).kind, 'local');
  assert.throws(() => onboard.parseTarget('   ', none), /没有给仓库/);
  assert.throws(() => onboard.parseTarget('not a repo', none), /看不懂/);
  assert.equal(onboard.defaultProjectId('My Repo!'), 'My-Repo');
});

test('npm project: ci, typecheck, test and build go through node + npm-cli.js, never a .cmd', (t) => {
  const root = repoDir(t, {
    'package.json': { scripts: { typecheck: 'tsc --noEmit', test: 'node --test', build: 'tsc', deploy: 'wrangler deploy', lint: 'eslint .' } },
    'package-lock.json': '{}',
  });
  const { stacks, candidates } = detect(root);
  assert.deepEqual(ids(candidates), ['.:install', '.:typecheck', '.:test', '.:build']);
  assert.match(stacks[0]!, /Node（npm）/);
  assert.deepEqual(candidates[0]!.args, [NPM_CLI, 'ci', '--ignore-scripts', '--no-audit', '--no-fund']);
  assert.deepEqual(candidates[2]!.args, [NPM_CLI, 'test']);
  assert.deepEqual(candidates[3]!.args, [NPM_CLI, 'run', 'build']);
  for (const candidate of candidates) {
    assert.equal(candidate.file, 'node');
    assert.ok(!/\.(cmd|bat)$/i.test(candidate.file) && !candidate.args.some((arg) => /deploy/.test(arg)));
  }
});

test('npm project without a lock file installs instead of ci; the default npm test placeholder is ignored; vitest runs once', (t) => {
  const noLock = detect(repoDir(t, { 'package.json': { scripts: { test: 'echo "Error: no test specified" && exit 1', build: 'vite build' } } }));
  assert.deepEqual(noLock.candidates.map((item) => item.args.slice(1)), [['install', '--ignore-scripts', '--no-audit', '--no-fund'], ['run', 'build']]);
  const vitest = detect(repoDir(t, { 'package.json': { scripts: { test: 'vitest' } }, 'package-lock.json': '{}' }));
  assert.deepEqual(vitest.candidates.at(-1)!.args, [NPM_CLI, 'test', '--', '--run']);
  const already = detect(repoDir(t, { 'package.json': { scripts: { test: 'vitest run' } }, 'package-lock.json': '{}' }));
  assert.deepEqual(already.candidates.at(-1)!.args, [NPM_CLI, 'test']);
});

test('pnpm and yarn projects use their own installers and package managers', (t) => {
  const pnpm = detect(repoDir(t, { 'package.json': { scripts: { test: 'vitest run', build: 'tsc' } }, 'pnpm-lock.yaml': 'lockfileVersion: 9' }));
  assert.deepEqual(pnpm.candidates.map((item) => [item.file, ...item.args]), [
    ['pnpm', 'install', '--frozen-lockfile', '--ignore-scripts'], ['pnpm', 'run', 'test'], ['pnpm', 'run', 'build'],
  ]);
  const yarn = detect(repoDir(t, { 'package.json': { scripts: { build: 'tsc' } }, 'yarn.lock': '' }));
  assert.deepEqual(yarn.candidates.map((item) => item.file), ['yarn', 'yarn']);
  const declared = detect(repoDir(t, { 'package.json': { packageManager: 'pnpm@9.1.0', scripts: { build: 'tsc' } } }));
  assert.equal(declared.candidates[1]!.file, 'pnpm');
});

test('monorepo: workspace packages reuse the root install; independent sub-projects bring their own', (t) => {
  const workspace = detect(repoDir(t, {
    'package.json': { workspaces: ['packages/*'], scripts: { test: 'npm test --workspaces' } },
    'package-lock.json': '{}',
    'packages/a/package.json': { scripts: { test: 'node a.js', build: 'tsc' } },
    'packages/b/package.json': { scripts: { build: 'tsc' } },
  }));
  // The root already runs "test"; sub-packages only add what the root lacks, with their own cwd and no extra install.
  assert.deepEqual(ids(workspace.candidates), ['.:install', '.:test', 'packages/a:build', 'packages/b:build']);
  assert.deepEqual(workspace.candidates.map((item) => item.cwd), ['.', '.', 'packages/a', 'packages/b']);

  const independent = detect(repoDir(t, {
    'package.json': { scripts: { test: 'node --test' } },
    'package-lock.json': '{}',
    'apps/web/package.json': { scripts: { build: 'vite build' } },
    'apps/web/package-lock.json': '{}',
  }));
  assert.deepEqual(ids(independent.candidates), ['.:install', '.:test', 'apps/web:install', 'apps/web:build']);

  const rootless = detect(repoDir(t, { 'apps/director/package.json': { scripts: { build: 'vite build' } }, 'apps/director/package-lock.json': '{}', 'README.md': 'x' }));
  assert.deepEqual(ids(rootless.candidates), ['apps/director:install', 'apps/director:build']);
  assert.match(rootless.stacks[0]!, /Node 子项目/);

  const pnpmWorkspace = detect(repoDir(t, {
    'package.json': { scripts: {} }, 'pnpm-lock.yaml': 'x', 'pnpm-workspace.yaml': "packages:\n  - 'libs/*'\n",
    'libs/core/package.json': { scripts: { test: 'vitest run' } },
  }));
  assert.deepEqual(ids(pnpmWorkspace.candidates), ['.:install', 'libs/core:test']);
});

test('python, gradle, cargo and go projects get their own candidates; unknown stacks get none', (t) => {
  const python = detect(repoDir(t, { 'pyproject.toml': '[project]\nname="x"\n[tool.pytest]\n', 'uv.lock': '', 'tests/test_a.py': 'def test_a(): pass\n' }));
  assert.deepEqual(ids(python.candidates), ['.:py-syntax', '.:uv-pytest', '.:pytest']);
  assert.equal(python.candidates[0]!.file, 'C:/Python312/python.exe');
  assert.ok(python.candidates[0]!.args.includes('-B'));
  const reqs = detect(repoDir(t, { 'requirements.txt': 'flask\n' }));
  assert.deepEqual(ids(reqs.candidates), ['.:py-syntax']);

  const gradle = detect(repoDir(t, { 'build.gradle': "plugins { id 'java' }", 'gradle/wrapper/gradle-wrapper.jar': 'jar', 'gradlew.bat': '' }));
  assert.equal(gradle.candidates[0]!.file, 'java');
  assert.ok(gradle.candidates[0]!.args.includes('org.gradle.wrapper.GradleWrapperMain') && gradle.candidates[0]!.args.includes('test'));
  assert.ok(!gradle.candidates.some((item) => /gradlew/.test(item.file)));
  const android = detect(repoDir(t, { 'app/build.gradle': "apply plugin: 'com.android.application'", 'build.gradle': '', 'gradle/wrapper/gradle-wrapper.jar': 'j' }));
  assert.ok(android.candidates[0]!.args.includes('testDebugUnitTest'));
  assert.match(android.stacks[0]!, /Android/);

  assert.deepEqual(ids(detect(repoDir(t, { 'Cargo.toml': '[package]' })).candidates), ['.:cargo-test']);
  assert.deepEqual(ids(detect(repoDir(t, { 'go.mod': 'module x' })).candidates), ['.:go-test']);
  assert.deepEqual(detect(repoDir(t, { 'README.md': 'docs only' })), { stacks: [], candidates: [] });
});

test('every generated candidate set passes the kernel acceptance-contract validation', (t) => {
  const root = repoDir(t, { 'package.json': { scripts: { typecheck: 'tsc', test: 'node --test', build: 'tsc' } }, 'package-lock.json': '{}', 'pyproject.toml': '', 'requirements.txt': 'pytest' });
  const { candidates } = detect(root);
  const contract = onboard.buildContract(candidates);
  assert.equal(acceptanceContract(contract).commands.length, candidates.length);
  assert.ok(contract.protectedPaths.includes('package.json') && contract.protectedPaths.includes('.github'));
  assert.equal(acceptanceContract(onboard.buildContract(onboard.baseCheckCandidates())).commands.length, 2);
});

test('screening keeps only passing commands and explains every dropped one in Chinese', async () => {
  const candidates: Candidate[] = [
    { id: 'a', label: '安装依赖', kind: 'install', file: 'f', args: ['ok'], cwd: '.', timeoutMs: 1000 },
    { id: 'b', label: '测试', kind: 'test', file: 'f', args: ['fail'], cwd: '.', timeoutMs: 1000 },
    { id: 'c', label: '构建', kind: 'build', file: 'f', args: ['hang'], cwd: 'sub', timeoutMs: 1000 },
    { id: 'd', label: '类型检查', kind: 'typecheck', file: 'f', args: ['missing'], cwd: '.', timeoutMs: 1000 },
  ];
  const seen: { args: string[]; cwd: string; timeoutMs: number }[] = [];
  const run = async (_file: string, args: string[], options: { cwd: string; timeoutMs: number }) => {
    seen.push({ args, cwd: options.cwd, timeoutMs: options.timeoutMs });
    if (args[0] === 'ok') return { exitCode: 0, timedOut: false, output: '', durationMs: 5 };
    if (args[0] === 'fail') return { exitCode: 2, timedOut: false, output: 'boom\nassertion failed', durationMs: 5 };
    if (args[0] === 'hang') return { exitCode: null, timedOut: true, output: '', durationMs: 1000 };
    return { exitCode: null, timedOut: false, error: 'spawn ENOENT', output: '', durationMs: 1 };
  };
  const { kept, dropped } = await onboard.screenCandidates(candidates, 'W', { run, trialTimeoutMs: 500 });
  assert.deepEqual(kept.map((item: Candidate) => item.id), ['a']);
  assert.deepEqual(dropped.map((item: Candidate) => item.id), ['b', 'c', 'd']);
  assert.match(dropped[0].reason, /退出码 2：assertion failed/);
  assert.match(dropped[1].reason, /超时/);
  assert.match(dropped[2].reason, /无法启动：spawn ENOENT/);
  assert.deepEqual(seen.map((item) => item.timeoutMs), [500, 500, 500, 500]); // the trial cap wins over longer contract timeouts
  assert.equal(seen[2]!.cwd, join('W', 'sub'));
  // The total budget stops the run instead of hanging forever.
  let clock = 0;
  const budget = await onboard.screenCandidates(candidates, 'W', { run: async () => { clock += 10; return { exitCode: 0, timedOut: false, output: '', durationMs: 10 }; },
    totalBudgetMs: 15, now: () => clock });
  assert.equal(budget.kept.length, 2);
  assert.match(budget.dropped[0].reason, /试跑总时间用完/);
});

test('when every candidate fails the contract falls back to a single base check and says so', async (t) => {
  const root = repoDir(t, { 'package.json': { scripts: { test: 'exit 1' } }, 'data.json': '{}' });
  git(root, 'init', '-q');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'init');
  const picked = await onboard.selectContract(
    [{ id: 'x', label: '测试', kind: 'test', file: process.execPath, args: ['-e', 'process.exit(3)'], cwd: '.', timeoutMs: 20_000 }], root, { trialTimeoutMs: 20_000 });
  assert.equal(picked.fallback, true);
  assert.deepEqual(picked.kept.map((item: Candidate) => item.id), ['.:base']);
  assert.equal(picked.contract.commands.length, 1);
  assert.match(picked.dropped[0].reason, /退出码 3/);
  const none = await onboard.selectContract([], root, { trialTimeoutMs: 20_000 });
  assert.equal(none.fallback, true);
  assert.equal(none.contract.commands.length, 1);
});

test('the base check rejects broken JSON and JS syntax and accepts a repository with neither', async (t) => {
  const run = (cwd: string) => onboard.runCommand('node', ['-e', onboard.BASE_CHECK_SCRIPT], { cwd, timeoutMs: 30_000 });
  const clean = repoDir(t, { 'README.md': 'hi' });
  const broken = repoDir(t, { 'package.json': '{ not json', 'ok.mjs': 'export const a = 1;' });
  const badJs = repoDir(t, { 'x.mjs': 'export const = ;' });
  for (const root of [clean, broken, badJs]) { git(root, 'init', '-q'); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'init'); }
  assert.equal((await run(clean)).exitCode, 0);
  assert.notEqual((await run(broken)).exitCode, 0);
  assert.notEqual((await run(badJs)).exitCode, 0);
});

test('the temporary worktree is created on the default branch, used, and removed afterwards', async (t) => {
  const root = repoDir(t, { 'README.md': 'hi' });
  git(root, 'init', '-q', '-b', 'trunk');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'init');
  let seen = '';
  await onboard.withTempWorktree(root, 'trunk', async (worktree: string) => { seen = worktree; assert.ok(existsSync(join(worktree, 'README.md'))); });
  assert.ok(seen && !existsSync(seen));
  const listed = () => git(root, 'worktree', 'list').split('\n').length;
  assert.equal(listed(), 1);
  await assert.rejects(onboard.withTempWorktree(root, 'trunk', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(listed(), 1);
});

test('locateRepo reads the default branch from origin/HEAD and falls back to the current branch', async (t) => {
  const origin = repoDir(t, { 'README.md': 'hi' });
  git(origin, 'init', '-q', '-b', 'develop');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'init');
  const located = await onboard.locateRepo({ kind: 'local', path: origin });
  assert.equal(located.defaultBranch, 'develop');
  assert.equal(located.repoPath, origin.replace(/\\/g, '/'));
  const clone = repoDir(t, {});
  rmSync(clone, { recursive: true, force: true });
  git(process.cwd(), 'clone', '-q', origin, clone);
  assert.equal((await onboard.locateRepo({ kind: 'local', path: clone })).defaultBranch, 'develop');
  const empty = repoDir(t, {});
  git(empty, 'init', '-q');
  await assert.rejects(onboard.locateRepo({ kind: 'local', path: empty }), /还没有任何提交/);
  await assert.rejects(onboard.locateRepo({ kind: 'local', path: join(empty, 'missing') }), /不存在/);
  // An existing clone directory with another remote is never touched.
  const root = repoDir(t, {});
  const other = join(root, 'game1');
  mkdirSync(other);
  git(other, 'init', '-q');
  git(other, 'remote', 'add', 'origin', 'https://github.com/someone/else.git');
  await assert.rejects(onboard.locateRepo({ kind: 'github', owner: 'UsonTong', repo: 'game1', slug: 'UsonTong/game1' }, { cloneRoot: root }), /远端是 someone\/else/);
  git(other, 'remote', 'set-url', 'origin', 'https://github.com/UsonTong/game1.git');
  const reused = await onboard.locateRepo({ kind: 'github', owner: 'UsonTong', repo: 'game1', slug: 'UsonTong/game1' }, { cloneRoot: root }).catch((error: Error) => error);
  // The reused directory has no commit, so it stops at the commit check, proving it got past the same-remote check.
  assert.match(String((reused as Error).message), /还没有任何提交/);
});

test('onboard registers a throw-away repo end to end, is idempotent, reports Chinese summaries and can be removed again', { timeout: 240_000 }, async (t) => {
  if (!existsSync(NPM_CLI)) { t.skip('needs the Windows Node installation'); return; }
  const repo = repoDir(t, {
    'package.json': { name: 'tmp', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"', build: 'node -e "process.exit(1)"', deploy: 'exit 9' } },
  });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');

  const root = mkdtempSync(join(process.cwd(), '.test-tmp-onboard-api-'));
  const ledger = new ObservableLedger(join(root, 'ledger.sqlite'));
  const api = createKernelApiServer({ ledger, token: 'tok', pollIntervalMs: 10 });
  const { port } = await api.listen();
  t.after(async () => { await api.close(); ledger.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  const client = { url: `http://127.0.0.1:${port}`, token: 'tok' };
  const orcaCalls: string[] = [];
  const ensureOrcaRepo = async (path: string) => { orcaCalls.push(path); return { id: 'orca-repo-1', added: true }; };

  const dry = await onboard.onboard(repo, { dryRun: true, id: 'tmp-onboard', client, ensureOrcaRepo });
  assert.equal(dry.status, 'dry-run');
  assert.equal(orcaCalls.length, 0);
  assert.equal(ledger.db.prepare('SELECT COUNT(*) AS n FROM projects').get()!.n, 0);
  assert.deepEqual(dry.commands.kept.map((item: Candidate) => item.id), ['.:install', '.:test']);
  assert.deepEqual(dry.commands.dropped.map((item: Candidate) => item.id), ['.:build']);
  assert.match(dry.summary, /试运行/);
  assert.match(dry.summary, /剔除了 1 条：.*构建.*退出码 1/);

  const done = await onboard.onboard(repo, { id: 'tmp-onboard', client, ensureOrcaRepo });
  assert.equal(done.status, 'onboarded', done.error);
  assert.equal(done.autopilotListed, true);
  assert.deepEqual(orcaCalls.length, 1);
  assert.match(done.summary, /接好了/);
  assert.match(done.summary, /自动驾驶已热开启/);
  const project = ledger.db.prepare('SELECT * FROM projects WHERE id = ?').get('tmp-onboard')!;
  assert.deepEqual([project.execution_environment, project.orca_repo, project.max_concurrency, project.default_branch, project.autopilot_enabled],
    ['win-native', 'id:orca-repo-1', 2, 'main', 1]);
  assert.equal(JSON.parse(String(project.contract_json)).commands.length, 2);
  const health = await fetch(`${client.url}/health`, { headers: { Authorization: 'Bearer tok' } }).then((response) => response.json()) as { autopilotProjects: string[] };
  assert.deepEqual(health.autopilotProjects, ['tmp-onboard']);
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);

  const again = await onboard.onboard(repo, { id: 'tmp-onboard', client, ensureOrcaRepo });
  assert.equal(again.status, 'already');
  assert.match(again.summary, /已接入/);
  assert.equal(orcaCalls.length, 1);

  // A different repository under an id that is taken is refused with an explanation and registers nothing.
  const other = repoDir(t, { 'README.md': 'x' });
  git(other, 'init', '-q', '-b', 'main'); git(other, 'add', '.'); git(other, 'commit', '-q', '-m', 'init');
  const clash = await onboard.onboard(other, { id: 'tmp-onboard', client, ensureOrcaRepo });
  assert.equal(clash.status, 'failed');
  assert.match(clash.error, /已经有一个叫 tmp-onboard 的项目/);

  const removed = await onboard.removeProject('tmp-onboard', { client });
  assert.equal(removed.status, 'removed');
  assert.equal(ledger.db.prepare('SELECT COUNT(*) AS n FROM projects').get()!.n, 0);
  assert.equal((await onboard.removeProject('tmp-onboard', { client })).status, 'failed');
});

test('a failure after kernel registration rolls the new project back instead of leaving half a registration', { timeout: 240_000 }, async (t) => {
  if (!existsSync(NPM_CLI)) { t.skip('needs the Windows Node installation'); return; }
  const repo = repoDir(t, { 'README.md': 'docs only' });
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'init');
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-onboard-api-'));
  const ledger = new ObservableLedger(join(root, 'ledger.sqlite'));
  const api = createKernelApiServer({ ledger, token: 'tok', pollIntervalMs: 10 });
  const { port } = await api.listen();
  t.after(async () => { await api.close(); ledger.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  const client = { url: `http://127.0.0.1:${port}`, token: 'tok' };
  // A kernel without the hot-switch route: the autopilot call answers 404.
  const realFetch = fetch;
  const oldKernelFetch = ((url: string, init: RequestInit) => /\/autopilot$/.test(String(url))
    ? Promise.resolve(new Response('{"error":"Not found"}', { status: 404 })) : realFetch(url, init)) as typeof fetch;
  const failed = await onboard.onboard(repo, { id: 'rollback', client, fetch: oldKernelFetch, ensureOrcaRepo: async () => ({ id: 'r', added: false }) });
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /还没升级到支持热开启/);
  assert.match(failed.cleanup, /撤销/);
  assert.equal(ledger.db.prepare('SELECT COUNT(*) AS n FROM projects').get()!.n, 0);
  assert.equal(failed.usedFallback, true); // docs-only repository: base check only
  assert.match(failed.summary, /没成功/);
});

test('summaries stay short, Chinese and honest about fallbacks', () => {
  const kept = [{ label: '测试（npm test）' }];
  const text = onboard.renderSummary({ status: 'onboarded', projectId: 'p', repoPath: 'C:/r/p', defaultBranch: 'main', stacks: ['Node（npm）'], usedFallback: true,
    commands: { kept, dropped: [{ label: '构建', reason: '超时' }] }, done: [] });
  assert.match(text, /验货命令没跑通，先按基础检查接入，建议补一条测试命令/);
  assert.ok(text.split('\n').length <= 5);
  assert.match(onboard.renderSummary({ status: 'failed', projectId: 'p', error: '克隆失败', done: ['已定位仓库'], cleanup: '没有留下任何登记。' }), /已经做到：已定位仓库/);
});
