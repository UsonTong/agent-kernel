import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { KernelApiService } from '../src/api/service.js';
import { buildLocalOrcaOptions, startKernel } from '../src/cli.js';
import { resolveWindowsNativeConfig } from '../src/runtime/windows-native.js';
import { isolateSystemTemp } from './isolated-temp.js';
import {
  ADHOC_PROJECT_ID, Autopilot, createDefaultPolicy, createKernelApiServer, ObservableLedger,
  OrcaAdapter, OrcaReconcileClient, Reconciler, Scheduler, TaskStateMachine, verifyCommit,
  WorkspaceManager, type KernelApiOptions, type OrcaCommandRunner,
} from '../src/index.js';

const execFileAsync = promisify(execFile);
const token = 'v2-wave2-test-token';
const auth = { Authorization: `Bearer ${token}` };

function http(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number } = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: {
          ...options.headers,
          ...(body === undefined ? {} : {
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(body)),
          }),
        },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on('data', (part: Buffer) => parts.push(part));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(parts).toString('utf8');
          resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(options.timeoutMs ?? 15_000, () => req.destroy(new Error('HTTP request timed out')));
    req.end(body);
  });
}

async function apiFixture(t: TestContext, settings: Partial<KernelApiOptions> = {}) {
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-v2-wave2-'));
  const ledger = new ObservableLedger(join(root, 'ledger.sqlite'), undefined, { KERNEL_NOTIFY_TARGET: 'bot:demo' });
  const api = createKernelApiServer({
    ledger,
    token,
    pollIntervalMs: 10,
    policyPath: join(root, 'policy.json'),
    ...settings,
  });
  const { port } = await api.listen();
  t.after(async () => {
    await api.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, ledger, api, port };
}

test('DAG dependsOn blocking, DFS cycle rejection, fanout join unlock, and upstream failure propagation', async (t) => {
  const { root, ledger, port } = await apiFixture(t);
  const post = (path: string, body?: unknown) => http(port, path, { method: 'POST', headers: auth, body });
  const get = (path: string) => http(port, path, { headers: auth });
  const rpc = (name: string, args: unknown) => post('/mcp', {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  });

  await post('/api/projects', {
    id: 'dag-proj', name: 'DAG Project', repoPath: root, verifyCommand: 'test', maxConcurrency: 4,
  });

  // 1. POST /api/workflows/fanout atomically creates 3 parallel subtasks + join task (joinPolicy='all')
  const fanout = await post('/api/workflows/fanout', {
    batchId: 'batch-alpha',
    projectId: 'dag-proj',
    tasks: [
      { id: 'c1', title: 'Child 1', workflowMode: 'v0_direct' },
      { id: 'c2', title: 'Child 2', workflowMode: 'v0_direct' },
      { id: 'c3', title: 'Child 3', workflowMode: 'v0_direct' },
    ],
    joinTask: {
      id: 'join-all',
      title: 'Join All',
      joinPolicy: 'all',
      workflowMode: 'v1_standard',
    },
  });
  assert.equal(fanout.status, 201, JSON.stringify(fanout.body));
  assert.equal(fanout.body.batchId, 'batch-alpha');
  assert.deepEqual(fanout.body.taskIds, ['c1', 'c2', 'c3']);
  assert.equal(fanout.body.joinTaskId, 'join-all');
  assert.equal(fanout.body.edges.length, 3);

  // Join task exposes blockedBy = ['c1', 'c2', 'c3']
  const joinBefore = await get('/api/tasks/join-all');
  assert.equal(joinBefore.status, 200);
  assert.deepEqual(joinBefore.body.blockedBy, ['c1', 'c2', 'c3']);
  assert.equal(joinBefore.body.dagStatus, 'waiting');

  // Cycle detection rejects c1 depending on join-all (join-all already depends on c1) and self-loop
  const cycleRes = await post('/api/tasks/edges', { fromTaskId: 'join-all', toTaskId: 'c1', kind: 'depends_on' });
  assert.equal(cycleRes.status, 400);
  assert.match(cycleRes.body.error, /cycle/i);
  const selfLoop = await post('/api/tasks/edges', { fromTaskId: 'c1', toTaskId: 'c1', kind: 'depends_on' });
  assert.equal(selfLoop.status, 400);

  // Scheduler claims all 3 children, NEVER claims join-all while dependencies are unfinished
  const scheduler = new Scheduler(ledger, { maxGlobalCoding: 4, maxPerProvider: 4 });
  const state = new TaskStateMachine(ledger);
  const tick1 = scheduler.tick(1000);
  assert.deepEqual(tick1.dispatches.map((d) => d.taskId).sort(), ['c1', 'c2', 'c3']);
  assert.ok(tick1.skipped.some((s) => s.taskId === 'join-all' && s.reason === 'dependency_blocked'));

  // Complete c1 and c2 -> join-all still blocked by c3
  state.completeDirectTask('c1', { nowMs: 1100 });
  state.completeDirectTask('c2', { nowMs: 1101 });
  assert.deepEqual((await get('/api/tasks/join-all')).body.blockedBy, ['c3']);
  const tick2 = scheduler.tick(1200);
  assert.equal(tick2.dispatches.length, 0);
  assert.ok(tick2.skipped.some((s) => s.taskId === 'join-all' && s.reason === 'dependency_blocked'));

  // Complete c3 -> join-all immediately unlocks and gets dispatched
  state.completeDirectTask('c3', { nowMs: 1300 });
  assert.deepEqual((await get('/api/tasks/join-all')).body.blockedBy, []);
  const tick3 = scheduler.tick(1400);
  assert.deepEqual(tick3.dispatches.map((d) => d.taskId), ['join-all']);

  // 1b. Fanout enforces 1..24 single-batch boundary (24 admitted, 25 rejected)
  const fanoutTooMany = await post('/api/workflows/fanout', {
    projectId: 'dag-proj',
    tasks: Array.from({ length: 25 }, (_, i) => ({ title: `Overflow ${i}` })),
  });
  assert.equal(fanoutTooMany.status, 400);
  const fanout24 = await post('/api/workflows/fanout', {
    batchId: 'batch-24',
    projectId: 'dag-proj',
    tasks: Array.from({ length: 24 }, (_, i) => ({ id: `f24-${i}`, title: `Fanout 24 #${i}` })),
  });
  assert.equal(fanout24.status, 201, JSON.stringify(fanout24.body));
  assert.equal(fanout24.body.taskIds.length, 24);

  // 2. Upstream failure with join_policy='all': default cancels downstream, onUpstreamFailure='block' marks blocked
  const failFanout = JSON.parse((await rpc('fanout_tasks', {
    projectId: 'dag-proj',
    tasks: [
      { id: 'u-ok', title: 'Upstream OK' },
      { id: 'u-fail', title: 'Upstream Fail' },
    ],
    joinTask: { id: 'down-cancel', title: 'Down Cancel', joinPolicy: 'all' },
  })).body.result.content[0].text);
  assert.equal(failFanout.joinTaskId, 'down-cancel');

  await post('/api/tasks', {
    id: 'down-block',
    projectId: 'dag-proj',
    title: 'Down Block',
    dependsOn: ['u-ok', 'u-fail'],
    joinPolicy: 'all',
    onUpstreamFailure: 'block',
  });
  await post('/api/tasks', {
    id: 'down-any',
    projectId: 'dag-proj',
    title: 'Down Any',
    dependsOn: ['u-ok', 'u-fail'],
    joinPolicy: 'any',
  });

  await post('/api/tasks', { id: 'leaf', projectId: 'dag-proj', title: 'Leaf', dependsOn: ['down-cancel'] });
  assert.equal(ledger.outbox.list(['pending'], 50).filter(r => r.eventType === 'batch.settled').length, 0);
  // Fail u-fail -> down-cancel auto-cancelled, down-block auto-paused (dagStatus='blocked'), down-any still queued
  await post('/api/tasks/u-fail/fail', { reason: 'Simulated upstream error' });
  const downCancel = await get('/api/tasks/down-cancel');
  assert.equal(downCancel.body.status, 'cancelled');
  const downBlock = await get('/api/tasks/down-block');
  assert.equal(downBlock.body.status, 'paused');
  assert.equal(downBlock.body.dagStatus, 'blocked');
  assert.ok(ledger.queryEvents({ taskId: 'down-cancel' }).some((e) => e.eventType === 'dag.downstream_cancelled'));
  assert.ok(ledger.queryEvents({ taskId: 'down-block' }).some((e) => e.eventType === 'dag.downstream_blocked'));

  const summaries = ledger.outbox.list(['pending'], 50).filter(r => r.eventType === 'dag.interrupted');
  assert.deepEqual(summaries.map(r => r.taskId), ['u-fail']);
  const summary = ledger.queryEvents().find(e => e.eventId === summaries[0]!.eventId)!;
  assert.deepEqual((summary.payload as { branches: unknown[] }).branches, [
    { id: 'down-cancel', title: 'Down Cancel', status: 'cancelled' },
    { id: 'down-block', title: 'Down Block', status: 'paused' },
    { id: 'leaf', title: 'Leaf', status: 'cancelled' },
  ]);
  // Completing u-ok unlocks down-any (joinPolicy='any') even though u-fail failed
  state.completeDirectTask('u-ok', { nowMs: 2000 });
  const downAny = await get('/api/tasks/down-any');
  assert.equal(downAny.body.status, 'queued');
  assert.deepEqual(downAny.body.blockedBy, []);
});

test('three-tier workflow modes (v0_direct, v1_standard, v2_guarded) and auto-escalation work end-to-end', async (t) => {
  const dir = mkdtempSync(join(process.cwd(), '.test-tmp-v2-modes-'));
  const repo = join(dir, 'repo');
  const scratch = join(dir, 'scratch');
  const hooks = join(dir, 'hooks');
  for (const p of [repo, scratch, hooks]) mkdirSync(p);
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const git = (...args: string[]) => execFileSync('git', [
    '-c', `core.hooksPath=${hooks}`, '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false',
    '-c', 'commit.gpgsign=false', '-c', 'user.name=test', '-c', 'user.email=test@local',
    '-C', repo, ...args,
  ], { encoding: 'utf8', windowsHide: true }).trim();

  git('init', '--quiet', '--initial-branch=main');
  mkdirSync(join(repo, 'src', 'payment'), { recursive: true });
  writeFileSync(join(repo, 'src', 'app.cjs'), 'exports.v = 1;\n');
  writeFileSync(join(repo, 'src', 'payment', 'checkout.cjs'), 'exports.charge = () => 1;\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'base');
  const baseCommit = git('rev-parse', 'HEAD');

  // 1. v0_direct with small 1-file edit and 0 commands -> passes directly with 0 cross-model review
  writeFileSync(join(repo, 'src', 'app.cjs'), 'exports.v = 2;\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'small tweak');
  const smallHead = git('rev-parse', 'HEAD');

  let reviewCount = 0;
  const reviewer = async () => { reviewCount += 1; return { decision: 'approve' as const, summary: 'LGTM' }; };

  const directRes = await verifyCommit({
    repoPath: repo, tempRoot: scratch, baseCommit, headCommit: smallHead,
    policy: { ...createDefaultPolicy(), blastRadius: { ...createDefaultPolicy().blastRadius, enabled: false } },
    workflowMode: 'v0_direct', authorProvider: 'codex', reviewerProvider: 'claude',
    contract: { commands: [] },
    reviewer,
  });
  assert.equal(directRes.verdict, 'verified', JSON.stringify(directRes.evidence));
  assert.equal(directRes.evidence.workflowMode, 'v0_direct');
  assert.equal(directRes.evidence.effectiveWorkflowMode, 'v0_direct');
  assert.equal(reviewCount, 0);

  // 2. v0_direct exceeding >3 files under balanced trustMode -> auto-escalates to v1_standard and invokes review
  for (const i of [1, 2, 3, 4]) {
    writeFileSync(join(repo, `src/f${i}.cjs`), `exports.n = ${i};\n`);
  }
  git('add', '-A');
  git('commit', '--quiet', '-m', 'four files');
  const largeHead = git('rev-parse', 'HEAD');

  const escalatedByScale = await verifyCommit({
    repoPath: repo, tempRoot: scratch, baseCommit, headCommit: largeHead,
    workflowMode: 'v0_direct', policy: createDefaultPolicy(),
    authorProvider: 'codex', reviewerProvider: 'claude',
    contract: { commands: [{ file: process.execPath, args: ['-e', 'process.exit(0)'] }] },
    reviewer,
  });
  assert.equal(escalatedByScale.verdict, 'verified');
  assert.equal(escalatedByScale.evidence.effectiveWorkflowMode, 'v1_standard');
  assert.equal(escalatedByScale.evidence.scaleThresholdExceeded, true);
  assert.equal(reviewCount, 1);

  // 3. v1_standard touching riskPaths ('payment') -> auto-escalates to v2_guarded + strict_v2
  git('checkout', '--quiet', baseCommit);
  git('checkout', '--quiet', '-B', 'pay-branch');
  writeFileSync(join(repo, 'src', 'payment', 'checkout.cjs'), 'exports.charge = (n) => n * 2;\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'edit payment');
  const payHead = git('rev-parse', 'HEAD');

  const payRes = await verifyCommit({
    repoPath: repo, tempRoot: scratch, baseCommit, headCommit: payHead,
    workflowMode: 'v1_standard', authorProvider: 'codex', reviewerProvider: 'claude',
    contract: { commands: [{ file: process.execPath, args: ['-e', 'process.exit(0)'] }] },
    reviewer,
  });
  assert.equal(payRes.verdict, 'verified');
  assert.equal(payRes.evidence.effectiveWorkflowMode, 'v2_guarded');
  assert.equal(payRes.evidence.reviewMode, 'strict_v2');
  assert.deepEqual(payRes.evidence.escalatedByRiskPaths, ['src/payment/checkout.cjs']);
  assert.equal(reviewCount, 2);

  // 4. v2_guarded on pure docs diff disables docs-only fast path and forces full commands + strict review
  git('checkout', '--quiet', baseCommit);
  git('checkout', '--quiet', '-B', 'docs-branch');
  writeFileSync(join(repo, 'README.md'), '# Guarded docs\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'docs');
  const docsHead = git('rev-parse', 'HEAD');

  let forcedCmdRan = false;
  const guardedRes = await verifyCommit({
    repoPath: repo, tempRoot: scratch, baseCommit, headCommit: docsHead,
    workflowMode: 'v2_guarded', authorProvider: 'codex', reviewerProvider: 'claude',
    contract: {
      commands: [{ file: process.execPath, args: ['-e', 'process.exit(0)'], whenPaths: ['src/'] }],
    },
    executeClean: async (_head, cmds) => {
      forcedCmdRan = true;
      return cmds.map((c) => ({ file: c.file, args: [...(c.args ?? [])], cwd: '.', exitCode: 0, timedOut: false, stdoutTail: '', stderrTail: '' }));
    },
    reviewer,
  });
  assert.equal(guardedRes.verdict, 'verified');
  assert.equal(forcedCmdRan, true);
  assert.equal(guardedRes.evidence.fastPath, undefined);
  assert.equal(guardedRes.evidence.reviewMode, 'strict_v2');
  assert.equal(reviewCount, 3);
});

test('native git-worktree creates isolated worktree with refs/ak-snapshots/<id> rollback ref on real repo', async (t) => {
  const dir = mkdtempSync(join(process.cwd(), '.test-tmp-v2-wt-'));
  const repo = join(dir, 'origin-repo');
  const wtBase = join(dir, 'worktrees');
  mkdirSync(repo);
  let cleanupWs: (() => Promise<void>) | undefined;
  t.after(async () => {
    await cleanupWs?.();
    rmSync(dir, { recursive: true, force: true });
  });

  const git = (cwd: string, ...args: string[]) => execFileSync('git', [
    '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=test', '-c', 'user.email=test@local',
    '-C', cwd, ...args,
  ], { encoding: 'utf8', windowsHide: true }).trim();

  git(repo, 'init', '--quiet', '--initial-branch=main');
  writeFileSync(join(repo, 'hello.txt'), 'original\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '--quiet', '-m', 'initial');
  const baseCommit = git(repo, 'rev-parse', 'HEAD');

  const manager = new WorkspaceManager({ worktreesDir: wtBase });
  const ws = await manager.prepare({
    taskId: 'task-wt-01',
    projectId: 'my-proj',
    workspaceKind: 'git-worktree',
    repoPath: repo,
    baseBranch: 'main',
  });
  cleanupWs = ws.cleanup;

  assert.equal(ws.kind, 'git-worktree');
  assert.equal(ws.baseCommit, baseCommit);
  assert.equal(ws.snapshotRef, 'refs/ak-snapshots/task-wt-01');
  assert.equal(existsSync(join(ws.path, 'hello.txt')), true);
  assert.equal(git(repo, 'rev-parse', 'refs/ak-snapshots/task-wt-01'), baseCommit);

  // Dirty the worktree with a commit + untracked file, then roll back via snapshot ref
  writeFileSync(join(ws.path, 'hello.txt'), 'mutated\n');
  writeFileSync(join(ws.path, 'junk.tmp'), 'temporary\n');
  git(ws.path, 'add', 'hello.txt');
  git(ws.path, 'commit', '--quiet', '-m', 'bad edit');
  assert.notEqual(git(ws.path, 'rev-parse', 'HEAD'), baseCommit);

  await ws.rollback!();
  assert.equal(git(ws.path, 'rev-parse', 'HEAD'), baseCommit);
  assert.equal(readFileSync(join(ws.path, 'hello.txt'), 'utf8').replace(/\r\n/g, '\n'), 'original\n');
  assert.equal(existsSync(join(ws.path, 'junk.tmp')), false);
});

test('non-coding adhoc + scratch zero-Git task enqueues, stores task_artifacts, and settles cleanly', async (t) => {
  const { root, ledger, port } = await apiFixture(t);
  const post = (path: string, body?: unknown) => http(port, path, { method: 'POST', headers: auth, body });
  const get = (path: string) => http(port, path, { headers: auth });
  const rpc = (name: string, args: unknown) => post('/mcp', {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  });

  // Enqueue without projectId -> auto-provisions built-in 'adhoc' project with scratch + v0_direct
  const created = await post('/api/tasks', {
    id: 'adhoc-report-1',
    title: 'Generate market analysis memo',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.projectId, ADHOC_PROJECT_ID);
  assert.equal(created.body.spec.workspaceKind, 'scratch');
  assert.equal(created.body.spec.workflowMode, 'v0_direct');

  // Prepare real scratch directory (no Git!) and write an output artifact file
  const manager = new WorkspaceManager({ scratchDir: join(root, 'scratch-root') });
  const ws = await manager.prepare({
    taskId: 'adhoc-report-1',
    projectId: ADHOC_PROJECT_ID,
    workspaceKind: 'scratch',
  });
  assert.equal(existsSync(ws.path), true);
  assert.equal(existsSync(join(ws.path, '.git')), false);
  const reportFile = join(ws.path, 'memo.md');
  writeFileSync(reportFile, '# Market Memo\n\nSummary findings.\n');

  // Attach artifact via REST and verify auto-computed sizeBytes + retrieval via REST and MCP
  const artRes = await post('/api/tasks/adhoc-report-1/artifacts', {
    kind: 'report',
    summary: 'Completed Q4 market analysis memo',
    uri: reportFile,
  });
  assert.equal(artRes.status, 201, JSON.stringify(artRes.body));
  assert.ok(artRes.body.sizeBytes > 0);

  // Oversized summary (> 2048 chars) must be rejected with 400
  const oversized = await post('/api/tasks/adhoc-report-1/artifacts', {
    kind: 'report',
    summary: 'x'.repeat(2049),
    uri: reportFile,
  });
  assert.equal(oversized.status, 400);

  const restArtifacts = await get('/api/tasks/adhoc-report-1/artifacts');
  assert.equal(restArtifacts.status, 200);
  assert.equal(restArtifacts.body.length, 1);
  assert.equal(restArtifacts.body[0].uri, reportFile);

  const mcpArtifacts = JSON.parse((await rpc('list_task_artifacts', { taskId: 'adhoc-report-1' })).body.result.content[0].text);
  assert.equal(mcpArtifacts.length, 1);
  assert.equal(mcpArtifacts[0].kind, 'report');

  // Complete task directly and confirm scratch artifact stays intact
  const state = new TaskStateMachine(ledger);
  const done = state.completeDirectTask('adhoc-report-1', { summary: { reportUri: reportFile } });
  assert.equal(done.status, 'done');
  assert.equal(existsSync(reportFile), true);
});

test('kernel temp root resolves an explicit path and defaults to system temp', () => {
  assert.equal(resolveWindowsNativeConfig({}).tempRoot, tmpdir());
  assert.equal(resolveWindowsNativeConfig({ KERNEL_TEMP_ROOT: '  ' }).tempRoot, tmpdir());
  assert.equal(resolveWindowsNativeConfig({ KERNEL_TEMP_ROOT: '  kernel temp  ' }).tempRoot, resolve('kernel temp'));
});

test('scratch root prefers an explicit root, then configured temp, then data, and validates retention', () => {
  const data = { KERNEL_DATA_DIR: 'kernel data' };
  const temp = { ...data, KERNEL_TEMP_ROOT: ' temp root ' };
  assert.equal(resolveWindowsNativeConfig(data).scratchDir, resolve('kernel data', 'scratch'));
  assert.equal(resolveWindowsNativeConfig({ ...temp, KERNEL_SCRATCH_ROOT: ' ' }).scratchDir, resolve('temp root', 'scratch'));
  assert.equal(resolveWindowsNativeConfig({ ...temp, KERNEL_SCRATCH_ROOT: ' custom ' }).scratchDir, resolve('custom'));
  assert.equal(resolveWindowsNativeConfig(data).scratchRetentionMs, 3_600_000);
  assert.equal(resolveWindowsNativeConfig({ KERNEL_SCRATCH_RETENTION_MS: '0' }).scratchRetentionMs, 0);
  for (const value of ['-1', '0.5', 'NaN', '9007199254740992']) {
    assert.throws(() => resolveWindowsNativeConfig({ KERNEL_SCRATCH_RETENTION_MS: value }), /SCRATCH_RETENTION/);
  }
});

test('independent temp Windows-native daemon starts cleanly and serves /health, /api/policy, /api/workflows/fanout, and /api/tasks/:id/artifacts', async (t) => {
  const dir = mkdtempSync(join(process.cwd(), '.test-tmp-v2-daemon-'));
  const tempRoot = join(dir, 'temp', 'kernel');
  let stopDaemon: (() => Promise<void>) | undefined;
  t.after(async () => {
    await stopDaemon?.();
    rmSync(dir, { recursive: true, force: true });
  });
  isolateSystemTemp(t);

  const daemon = await startKernel({
    ...process.env,
    KERNEL_RUNTIME_MODE: 'windows-native',
    KERNEL_DATA_DIR: dir,
    KERNEL_DB_PATH: join(dir, 'ledger.sqlite'),
    KERNEL_POLICY_PATH: join(dir, 'policy.json'),
    KERNEL_TEMP_ROOT: tempRoot,
    KERNEL_HOST: '127.0.0.1',
    KERNEL_PORT: '0',
    KERNEL_TOKEN: token,
    KERNEL_AUTOPILOT_PROJECTS: 'off',
  });
  stopDaemon = daemon.stop;
  assert.ok(existsSync(tempRoot));

  const port = daemon.address.port;
  const health = await http(port, '/health', { headers: auth });
  assert.equal(health.status, 200);
  assert.equal(health.body.status, 'ok');
  assert.equal(health.body.runtimeMode, 'windows-native');

  const policy = await http(port, '/api/policy', { headers: auth });
  assert.equal(policy.status, 200);
  assert.equal(policy.body.version, 1);

  const fanout = await http(port, '/api/workflows/fanout', {
    method: 'POST',
    headers: auth,
    body: {
      tasks: [{ id: 'native-a', title: 'Native A' }, { id: 'native-b', title: 'Native B' }],
      joinTask: { id: 'native-join', title: 'Native Join' },
    },
  });
  assert.equal(fanout.status, 201);
  assert.equal(fanout.body.joinTaskId, 'native-join');

  const postArt = await http(port, '/api/tasks/native-a/artifacts', {
    method: 'POST',
    headers: auth,
    body: { kind: 'preview_url', summary: 'Preview ready', uri: 'http://43.142.38.41:1212' },
  });
  assert.equal(postArt.status, 201);

  const listArt = await http(port, '/api/tasks/native-a/artifacts', { headers: auth });
  assert.equal(listArt.status, 200);
  assert.equal(listArt.body.length, 1);
  t.diagnostic(`windows-native-daemon port=${port} runtimeMode=${health.body.runtimeMode} platform=${health.body.platform}`);
});

test('cutover-to-windows-v2.ps1 -DryRun and rollback-to-wsl-v1.ps1 -DryRun parse and pass without touching live system', async (t) => {
  const cutoverScript = join(process.cwd(), 'scripts', 'cutover-to-windows-v2.ps1');
  const rollbackScript = join(process.cwd(), 'scripts', 'rollback-to-wsl-v1.ps1');
  const soulDoc = join(process.cwd(), 'docs', 'archive', 'cutover-bot3-soul-patch.md');
  assert.equal(existsSync(cutoverScript), true);
  assert.equal(existsSync(rollbackScript), true);
  assert.equal(existsSync(soulDoc), true);

  const cutoverText = readFileSync(cutoverScript, 'utf8');
  const rollbackText = readFileSync(rollbackScript, 'utf8');
  assert.match(cutoverText, /\[switch\]\$DryRun/);
  assert.match(cutoverText, /\[string\]\$StagingDir/);
  assert.match(cutoverText, /\[string\]\$WslDistro\s*=\s*"Ubuntu-24\.04"/);
  assert.match(cutoverText, /\[string\]\$MailboxWorktree\s*=/);
  assert.match(cutoverText, /wsl\.exe\s+-d\s+\$WslDistro\s+-u\s+root\s+--/);
  assert.match(cutoverText, /KERNEL_ORCA_MAILBOX_WORKTREE/);
  assert.match(cutoverText, /kernel-win-v2\.log/);
  assert.match(cutoverText, /AgentKernelWinV2/);
  assert.doesNotMatch(cutoverText, /Set-Content[\s\S]*-Encoding\s+Byte/i);
  assert.doesNotMatch(cutoverText, /\bwsl\s+sudo\b/i);
  assert.match(rollbackText, /\[switch\]\$DryRun/);
  assert.match(rollbackText, /\[string\]\$WslDistro\s*=\s*"Ubuntu-24\.04"/);
  assert.match(rollbackText, /wsl\.exe\s+-d\s+\$WslDistro\s+-u\s+root\s+--\s+systemctl\s+start/);
  assert.match(rollbackText, /Win32_Process/);
  assert.match(rollbackText, /agent-kernel\.service/);
  assert.doesNotMatch(rollbackText, /\bwsl\s+sudo\b/i);

  if (process.platform !== 'win32') {
    // Non-Windows platforms verify script contracts without requiring powershell.exe (keeping 0 skipped).
    return;
  }

  const stagingDir = mkdtempSync(join(process.cwd(), '.test-tmp-v2-cutover-'));
  t.after(() => rmSync(stagingDir, { recursive: true, force: true }));

  // Verify PowerShell AST syntax has 0 parse errors on both scripts
  const parseCmd = `
    $errors = $null;
    [void][System.Management.Automation.Language.Parser]::ParseFile('${cutoverScript.replace(/'/g, "''")}', [ref]$null, [ref]$errors);
    if ($errors.Count -gt 0) { throw "Cutover parse error: $($errors[0].Message)" }
    [void][System.Management.Automation.Language.Parser]::ParseFile('${rollbackScript.replace(/'/g, "''")}', [ref]$null, [ref]$errors);
    if ($errors.Count -gt 0) { throw "Rollback parse error: $($errors[0].Message)" }
    Write-Output 'AST_OK'
  `;
  const astCheck = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', parseCmd], { windowsHide: true });
  assert.match(astCheck.stdout, /AST_OK/);

  // Run cutover -DryRun against isolated stagingDir
  const cutoverRun = await execFileAsync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', cutoverScript,
    '-DryRun', '-StagingDir', stagingDir,
  ], { windowsHide: true, timeout: 30_000 });
  const cutoverReport = JSON.parse(cutoverRun.stdout);
  assert.equal(cutoverReport.ok, true);
  assert.equal(cutoverReport.dryRun, true);
  assert.equal(cutoverReport.touchedLiveSystem, false);
  assert.equal(cutoverReport.wslDistro, 'Ubuntu-24.04');
  assert.equal(cutoverReport.migrationCheck.ok, true);
  assert.equal(cutoverReport.migrationCheck.integrityCheck, 'ok');
  assert.deepEqual(cutoverReport.migrationCheck.tables, ['project_rules', 'signals', 'task_artifacts', 'task_edges']);
  assert.equal(cutoverReport.migrationCheck.adhocProvisioned, true);
  assert.match(String(cutoverReport.clientJsonPath), /client\.json$/i);
  assert.match(String(cutoverReport.runtimeDir), /runtime$/i);
  assert.match(String(cutoverReport.runtimeBackupDir), /runtime\.bak-/i);
  assert.match(String(cutoverReport.launcherLogPath), /logs[\\/]kernel-win-v2\.log$/i);
  assert.ok(String(cutoverReport.resolvedOrcaBin).length > 0);
  const activeProjects = String(cutoverReport.autopilotProjects).split(',');
  assert.ok(activeProjects.includes('demo-app'));
  assert.ok(activeProjects.includes('aigc-canvas-studio'));
  assert.ok(activeProjects.includes('adhoc'));
  assert.equal(activeProjects.includes('proj-e2e-sandbox'), false, 'Unmapped Linux-only project must not be promoted to win-native');
  const skippedLinuxIds = (cutoverReport.migrationCheck.skippedLinuxProjects as Array<{ id: string; executionEnvironment: string }>)
    .map((p) => p.id);
  assert.deepEqual(skippedLinuxIds, ['proj-e2e-sandbox']);
  assert.equal(
    cutoverReport.launcherPreviewEnv.KERNEL_ORCA_MAILBOX_WORKTREE,
    'id:f0d5a85f-669e-4869-8326-f899f7f4b2ce::C:/Users/SC990785/projects/agent-kernel',
  );
  assert.equal(cutoverReport.launcherPreviewEnv.KERNEL_MODEL_SETTINGS_PATH, 'C:\\Users\\SC990785\\.orca\\bots\\bot-3\\model-config.json');
  assert.equal(cutoverReport.launcherPreviewEnv.KERNEL_AUTOPILOT_REVIEWERS, 'claude,antigravity,codex');
  assert.equal(cutoverReport.launcherPreviewEnv.KERNEL_AUTOPILOT_FALLBACK_PROVIDERS, 'codex,claude,antigravity');
  assert.equal(cutoverReport.launcherPreviewEnv.KERNEL_AUTOPILOT_ALLOW_SAME_PROVIDER_REVIEW_FALLBACK, '1');
  assert.equal(cutoverReport.launcherPreviewEnv.KERNEL_AUTOPILOT_MAX_PER_PROVIDER, '10');
  assert.equal(cutoverReport.runtimeSyncCheck.ok, true);
  assert.ok(cutoverReport.runtimeSyncCheck.syncedDeps.includes('zod'));

  // Run rollback -DryRun
  const rollbackRun = await execFileAsync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', rollbackScript, '-DryRun',
    '-BackupRuntimeDir', 'C:\\Users\\SC990785\\.config\\agent-kernel\\runtime.bak-test',
  ], { windowsHide: true, timeout: 15_000 });
  const rollbackReport = JSON.parse(rollbackRun.stdout);
  assert.equal(rollbackReport.ok, true);
  assert.equal(rollbackReport.dryRun, true);
  assert.equal(rollbackReport.touchedLiveSystem, false);
  assert.equal(rollbackReport.wslDistro, 'Ubuntu-24.04');
  assert.match(String(rollbackReport.clientJsonPath), /client\.json$/i);
  assert.match(String(rollbackReport.runtimeDir), /runtime$/i);
  assert.match(String(rollbackReport.backupRuntimeDir), /runtime\.bak-test$/i);
  assert.ok((rollbackReport.steps as Array<{ step: string }>).some((s) => s.step === 'stop_windows_node_processes'));
  t.diagnostic(`cutover-dryrun ok=true projects=${cutoverReport.autopilotProjects} rollback-dryrun ok=true`);
});

test('windows-native mode omits --environment on local Orca CLI and treats win-native as local in Autopilot and Reconciler', async (t) => {
  isolateSystemTemp(t);
  // 1. buildLocalOrcaOptions omits environment for windows-native, keeps wsl-local for wsl-legacy
  const nativeOpts = buildLocalOrcaOptions({ runtimeMode: 'windows-native', orcaBin: 'C:\\orca\\orca.exe' });
  assert.deepEqual(nativeOpts, { executable: 'C:\\orca\\orca.exe' });
  assert.equal('environment' in nativeOpts, false);

  const wslOpts = buildLocalOrcaOptions({ runtimeMode: 'wsl-legacy', orcaBin: 'orca-ide' });
  assert.deepEqual(wslOpts, { executable: 'orca-ide', environment: 'wsl-local' });

  const recordedArgs: string[][] = [];
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-v2-winnative-local-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const ledger = new ObservableLedger(join(root, 'ledger.sqlite'));
  t.after(() => {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  });

  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=test', '-c', 'user.email=test@local',
    '-C', repo, ...args,
  ], { encoding: 'utf8', windowsHide: true }).trim();
  git('init', '--quiet', '--initial-branch=main');
  writeFileSync(join(repo, 'README.md'), '# win-native local test\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'init');

  let startedDispatch = false;
  const fakeRunner: OrcaCommandRunner = {
    async run(args) {
      recordedArgs.push([...args]);
      if (args[0] === 'terminal' && args[1] === 'create') {
        return { terminal: { handle: 'term-mailbox-1' } };
      }
      if (args[0] === 'repo' && args[1] === 'list') {
        return { repos: [{ id: 'repo-win-1', path: repo }] };
      }
      if (args[0] === 'worktree' && args[1] === 'show') {
        return { worktree: { id: 'wt-1', path: repo, branch: 'refs/heads/ak-win-task-1' } };
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        return {
          workers: startedDispatch
            ? [{ dispatchId: 'disp-win-1', runId: 'run-win-1', liveness: 'live' }]
            : [],
        };
      }
      if (args[0] === 'orchestration' && args[1] === 'check') {
        return { messages: [] };
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-start') {
        startedDispatch = true;
        return {
          dispatchId: 'disp-win-1',
          runId: 'run-win-1',
          state: 'running',
          workspace: `repo-win-1::${repo}`,
        };
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { worktrees: [] };
      }
      return {};
    },
  };

  // Verify wsl-legacy still includes --environment wsl-local
  const wslRecorded: string[][] = [];
  const wslClient = new OrcaReconcileClient({
    ...wslOpts,
    runner: {
      async run(args) {
        wslRecorded.push([...args]);
        return { workers: [] };
      },
    },
  });
  await wslClient.listWorkers();
  assert.ok(wslRecorded[0]?.includes('--environment'));
  assert.ok(wslRecorded[0]?.includes('wsl-local'));

  // 2. Register win-native project WITHOUT projectOrigins / orcaRepo / remote targets
  ledger.db.prepare(`INSERT INTO projects
    (id, name, repo_path, default_branch, verify_command, max_concurrency, execution_environment, contract_json, created_at, updated_at)
    VALUES ('win-proj', 'Win Native Project', ?, 'main', 'none', 2, 'win-native', ?, 1000, 1000)`)
    .run(repo, JSON.stringify({ commands: [{ file: process.execPath, args: ['-e', 'process.exit(0)'] }] }));
  ledger.db.prepare(`INSERT INTO tasks
    (id, project_id, title, spec_json, created_at, updated_at)
    VALUES ('win-task-1', 'win-proj', 'Local Windows dispatch', ?, 1000, 1000)`)
    .run(JSON.stringify({ goal: 'Verify win-native stays local', acceptance: ['no remote error'] }));

  const localOrca = new OrcaAdapter({
    ...nativeOpts,
    runner: fakeRunner,
    mailboxWorktree: `path:${repo}`,
    mailboxTitle: 'kernel-autopilot-mailbox',
  });
  const autopilotErrors: string[] = [];
  const autopilot = new Autopilot(ledger, localOrca, {
    projectIds: ['win-proj'],
    localEnvironment: 'win-native',
    mailboxWorktree: `path:${repo}`,
    onError: (err) => autopilotErrors.push(err instanceof Error ? err.message : String(err)),
  });

  const pass = await autopilot.tick();
  await autopilot.idle();
  assert.deepEqual(pass.errors, [], `Unexpected autopilot errors: ${JSON.stringify(pass.errors)}`);
  assert.deepEqual(autopilotErrors, [], `Unexpected onError callbacks: ${JSON.stringify(autopilotErrors)}`);
  assert.deepEqual(pass.dispatched, ['win-task-1']);

  const taskAfter = ledger.db.prepare('SELECT status FROM tasks WHERE id = ?').get('win-task-1') as { status: string } | undefined;
  assert.equal(taskAfter?.status, 'running');
  const execAfter = ledger.db.prepare('SELECT execution_environment AS env, dispatch_id AS dispatchId FROM executions WHERE task_id = ?').get('win-task-1') as { env: string; dispatchId: string | null } | undefined;
  assert.equal(execAfter?.env, 'win-native');
  assert.equal(execAfter?.dispatchId, 'disp-win-1');

  // Reconciler with localEnvironment='win-native' also uses local client without --environment
  const reconcileErrors: string[] = [];
  const reconcileClient = new OrcaReconcileClient({ ...nativeOpts, runner: fakeRunner });
  const reconciler = new Reconciler(ledger, reconcileClient, {
    localEnvironment: 'win-native',
    onError: (err) => reconcileErrors.push(err instanceof Error ? err.message : String(err)),
  });
  await reconciler.tick();
  assert.deepEqual(reconcileErrors, []);

  // Assert NO local Orca CLI invocation ever passed --environment (especially never --environment win-native)
  assert.ok(recordedArgs.length > 0);
  for (const args of recordedArgs) {
    assert.equal(args.includes('--environment'), false, `Unexpected --environment in local win-native args: ${JSON.stringify(args)}`);
  }
});

test('spawn_subtasks without a join settles once after the last sibling commits', async t => {
  const { ledger } = await apiFixture(t);
  const service = new KernelApiService(ledger);
  const state = new TaskStateMachine(ledger);
  service.enqueueTask({ id: 'root', title: 'Root' });
  const lease = state.claimTask('root', 'worker', 60_000, Date.now());
  state.transitionTask('root', 'running', { ownerId: 'worker', fencingToken: lease.fencingToken });
  const batch = service.spawnSubtasks('root', { tasks: [{ title: 'First' }, { title: 'Second' }] });
  state.completeDirectTask(batch.taskIds[1]!);
  assert.equal(ledger.outbox.list(['pending'], 10).length, 0);
  state.completeDirectTask(batch.taskIds[0]!);
  state.completeDirectTask(batch.taskIds[0]!);
  assert.deepEqual(ledger.outbox.list(['pending'], 10).map(r => r.eventType), ['batch.settled']);
  const summary = ledger.queryEvents().find(e => e.eventType === 'batch.settled')!;
  assert.deepEqual((summary.payload as { branches: { title: string }[] }).branches.map(b => b.title).sort(), ['First','Second']);
});
