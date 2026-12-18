import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createKernelApiServer, generateWeeklyReport, Ledger, ProviderBudget, runDailySmoke, type JsonValue } from '../src/index.js';
import { acceptanceContract, KernelApiService } from '../src/api/service.js';
import { initializePilotSuites, recordPilotBaseline, rejectUnstartedProbe, runPilotProbe } from '../src/ops/pilot.js';
import { projectContract } from '../src/verify/project-contract.js';
import { checkProjectBaseline } from '../src/verify/runner.js';
import { vitestReporterArg } from '../src/verify/vitest-baseline.js';

const token = 'kernel-smoke-fixture-bearer';
const fromMs = Date.UTC(2026, 11, 1);
const toMs = Date.UTC(2026, 11, 8);

function fixture(t: TestContext) {
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-ops-'));
  const dbPath = join(root, 'ledger.sqlite');
  const ledger = new Ledger(dbPath);
  t.after(() => {
    ledger.close();
    rmSync(root, { recursive: true, maxRetries: 3 });
  });
  ledger.db.prepare(`INSERT INTO projects
    (id,name,repo_path,default_branch,verify_command,created_at,updated_at) VALUES ('p','项目',?,'main','node test',0,0)`).run(root);
  return { root, dbPath, ledger };
}

function cli(args: string[], env: NodeJS.ProcessEnv = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));
    execFile(process.execPath, [cliPath, ...args], { env, timeout: 20_000, windowsHide: true }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') reject(error);
      else resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
    });
  });
}

test('daily smoke verifies a live SQLite backup and authenticated HTTP/MCP endpoints', async (t) => {
  const { root, dbPath, ledger } = fixture(t);
  const api = createKernelApiServer({ ledger, token, port: 0 });
  const { port } = await api.listen();
  try {
    const apiUrl = `http://127.0.0.1:${port}`;
    const result = await runDailySmoke({ dbPath, tempRoot: root, apiUrl, token,
      versions: [{ name: 'node', executable: process.execPath, expectedVersion: process.versions.node }] });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.checks.map(({ name }) => name), [
      'ledger.integrity', 'ledger.wal', 'ledger.backup_restore', 'http.health', 'mcp.initialize', 'mcp.tools_list', 'cli.node.version',
    ]);
    assert.ok(result.checks.every((entry) => entry.ok && entry.durationMs >= 0 && entry.detail));
    assert.equal(readdirSync(root).some((path) => path.startsWith('agent-kernel-smoke-')), false);
    const onlineCli = await cli(['smoke'], { ...process.env, AGENT_KERNEL_CLIENT_CONFIG: undefined,
      KERNEL_DB_PATH: undefined, AGENT_KERNEL_URL: apiUrl, AGENT_KERNEL_TOKEN: token });
    assert.equal(onlineCli.code, 0, onlineCli.stderr);
    assert.equal(JSON.parse(onlineCli.stdout).ok, true);

    const wrong = 'wrong-smoke-fixture-bearer';
    const failure = await runDailySmoke({ ledger, tempRoot: root, apiUrl, token: wrong,
      orca: { async probeCapabilities() { throw new Error(`Orca unavailable with ${wrong}`); } } });
    assert.equal(failure.ok, false);
    assert.deepEqual(failure.checks.filter((check) => !check.ok).map((check) => check.name),
      ['http.health', 'mcp.initialize', 'mcp.tools_list', 'orca.capabilities']);
    assert.ok(failure.checks.filter((check) => check.name.startsWith('http.') || check.name.startsWith('mcp.'))
      .every((check) => /HTTP 401/.test(check.detail)));
    assert.equal(JSON.stringify(failure).includes(wrong), false);
    const missingPath = join(root, 'missing.sqlite');
    const missingCli = await cli(['smoke', '--db', missingPath], { ...process.env, AGENT_KERNEL_CLIENT_CONFIG: undefined,
      AGENT_KERNEL_URL: undefined, AGENT_KERNEL_TOKEN: undefined });
    assert.equal(missingCli.code, 1);
    assert.deepEqual(JSON.parse(missingCli.stdout).checks.map(({ name, ok }: { name: string; ok: boolean }) => [name, ok]),
      [['ledger.integrity', false], ['ledger.wal', false], ['ledger.backup_restore', false]]);
    assert.equal(existsSync(missingPath), false);
  } finally { await api.close(); }
});

test('weekly report combines historical audit events with current ledger rows without duplicate receipts', async (t) => {
  const { dbPath, ledger } = fixture(t);
  const task = ledger.db.prepare(`INSERT INTO tasks
    (id,project_id,title,spec_json,status,verdict,verdict_evidence_json,created_at,updated_at) VALUES (?,'p',?,'{}',?,?,?,0,?)`);
  task.run('merged', '合并任务', 'done', 'verified', null, fromMs);
  task.run('row-only', '只记状态', 'done', 'verified', null, fromMs + 1);
  task.run('edge', '排除上界', 'done', 'verified', null, toMs);
  task.run('event-only', '只记事件', 'done', null, null, toMs + 1);
  task.run('blocked', '受保护测试', 'needs_decision', 'falsified', null, fromMs + 2);
  task.run('legacy', '旧版记录', 'rework_queued', 'falsified', '{"reason":"敏感路径"}', fromMs + 3);
  task.run('old', '窗口前已判定', 'rework_queued', 'falsified', null, fromMs + 4);
  const taskEvent = (id: string, ts: number, eventType: string, payload: JsonValue) => {
    ledger.appendEvent({ ts, entityType: 'task', entityId: id, taskId: id, eventType, payload });
  };
  taskEvent('merged', fromMs, 'merge.completed', {});
  taskEvent('event-only', fromMs + 1, 'merge.completed', {});
  taskEvent('edge', toMs, 'merge.completed', {});
  const falsified = { verdict: 'falsified', evidence: { checks: [{ id: 'protected_files', status: 'failed' }] } };
  taskEvent('blocked', fromMs + 2, 'task.verdict_recorded', falsified);
  taskEvent('blocked', fromMs + 5, 'task.verdict_recorded', falsified);
  taskEvent('old', fromMs - 1, 'task.verdict_recorded', falsified);
  const budget = new ProviderBudget(ledger, { providers: {}, maxGlobalHandoffs: 10, maxTaskHandoffs: 10 });
  assert.equal(budget.recordHandoff('blocked', 'claude', 'codex', fromMs + 6).allowed, true);
  taskEvent('blocked', fromMs + 6, 'task.handoff_prepared', { fromProvider: 'claude', toProvider: 'codex' });
  taskEvent('legacy', fromMs + 7, 'routing.handoff_recorded', { fromProvider: 'codex', toProvider: 'claude' });
  taskEvent('legacy', toMs, 'task.handoff_prepared', {});
  budget.recordUsage('claude', 3.5, fromMs);
  budget.recordUsage('claude', 2.75, fromMs + 2);
  budget.recordUsage('claude', 999, toMs);
  budget.recordUsage('codex', 5, fromMs);
  budget.recordUsage('gemini', 1, fromMs);
  const execution = ledger.db.prepare(`INSERT INTO executions
    (id,task_id,fencing_token,provider,status,failure_class,started_at) VALUES (?,'blocked',1,?,?,?,?)`);
  execution.run('e1', 'claude', 'failed', 'quota_exhausted', fromMs);
  execution.run('e2', 'claude', 'failed', 'quota_exhausted', fromMs + 1);
  execution.run('e3', 'codex', 'completed', null, fromMs + 1);
  execution.run('e4', 'codex', 'failed', 'model_failure', fromMs + 2);
  execution.run('e5', 'grok', 'failed', 'rate_limited', fromMs + 3);
  execution.run('e6', 'grok', 'failed', 'unknown', toMs);
  const card = ledger.db.prepare(`INSERT INTO decision_cards
    (id,project_id,task_id,kind,title,context_md,question,options_json,status,created_at)
    VALUES (?,'p',?,'review','待审','','继续？','[]',?,?)`);
  card.run('duplicate1', 'blocked', 'open', toMs);
  card.run('duplicate2', 'blocked', 'open', toMs);
  card.run('task-card', 'legacy', 'open', toMs);
  card.run('standalone', null, 'open', toMs);
  card.run('answered', null, 'answered', toMs);

  const report = generateWeeklyReport(ledger, { fromMs, toMs });
  assert.deepEqual(report.summary, {
    fromMs, toMs, completedCount: 3, blockedFakeCompletions: 3,
    blockedReasons: { protected_files: 2, 敏感路径: 1 },
    blockedDetails: [
      { taskId: 'blocked', title: '受保护测试', atMs: fromMs + 2, reason: 'protected_files' },
      { taskId: 'legacy', title: '旧版记录', atMs: fromMs + 3, reason: '敏感路径' },
      { taskId: 'blocked', title: '受保护测试', atMs: fromMs + 5, reason: 'protected_files' },
    ],
    handoffCount: 2, pendingReviewBacklog: 3, pilots: [],
    providerUsage: [
      { provider: 'claude', units: 6.25, executionCount: 2, failures: { quota_exhausted: 2 } },
      { provider: 'codex', units: 5, executionCount: 2, failures: { model_failure: 1 } },
      { provider: 'gemini', units: 1, executionCount: 0, failures: {} },
      { provider: 'grok', units: 0, executionCount: 1, failures: { rate_limited: 1 } },
    ],
  });
  for (const line of ['内核每周简报', '完成任务：3', '拦下的假完成：3', '换家次数：2', '当前待审积压：3',
    '受保护测试（blocked）', '敏感路径', '6.25', 'quota\\_exhausted × 2']) assert.ok(report.markdown.includes(line), line);
  const output = await cli(['weekly-report', '--db', dbPath, '--from', String(fromMs), '--to', new Date(toMs).toISOString(), '--json'], process.env);
  assert.equal(output.code, 0, output.stderr);
  assert.deepEqual(JSON.parse(output.stdout), report);
  assert.throws(() => generateWeeklyReport(ledger, { fromMs: toMs, toMs }), /fromMs < toMs/);
});

test('registered pilot baseline, routed read-only dispatch and fenced return are visible in the daily report', async (t) => {
  const { root, ledger } = fixture(t);
  const repoPath = join(root, 'project');
  mkdirSync(repoPath);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-C', repoPath, ...args], { encoding: 'utf8' });
  git('init', '-b', 'dev');
  writeFileSync(join(repoPath, 'example.test.js'), 'export {};\n');
  git('add', '.');
  git('commit', '-m', 'Baseline');
  const service = new KernelApiService(ledger);
  const today = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const codex = { provider: 'codex', model: 'gpt-6.2-sol', effort: 'high' };
  const contract = { commands: [{ file: process.execPath, args: ['--check', 'example.test.js'] }], protectedPaths: ['.github'] };
  const project = { id: 'pilot', name: 'Pilot', repoPath, defaultBranch: 'dev', verifyCommand: 'node --check example.test.js',
    contract, routes: { backend: codex, test: codex, frontend: { provider: 'claude' } }, pilotSince: today };
  assert.throws(() => service.registerProject({ ...project, pilotSince: '2026-02-31' }), /pilotSince/);
  assert.throws(() => service.registerProject({ ...project, contract: { ...contract, protectedPaths: ['../outside'] } }), /protected/);
  service.registerProject(project);
  assert.notEqual(service.updateProjectContract('pilot', project).contract, null);
  const baseline = await checkProjectBaseline(repoPath, 'dev', contract, root);
  assert.equal(baseline.ok, true);
  assert.match(baseline.protectedFingerprints['example.test.js']!, /^[a-f0-9]{64}$/);
  assert.equal((await recordPilotBaseline(ledger, 'pilot', baseline as unknown as JsonValue)).eventType, 'pilot.baseline_checked');
  service.enqueueTask({ id: 'other', projectId: 'p', title: 'Unrelated' });
  service.enqueueTask({ id: 'probe', projectId: 'pilot', title: 'Probe', spec: { kind: 'read_only_probe', category: 'test', provider: 'claude' } });
  const outcome = await runPilotProbe(ledger, {
    async startWorker(request) {
      assert.equal(request.agent, 'codex');
      assert.equal(request.model, 'gpt-6.2-sol');
      assert.equal(request.effort, 'high');
      assert.equal(request.setup, undefined, 'Orca rejects creation flags for existing worktrees');
      return { dispatchId: 'ctx_probe', runId: 'run_probe', worktree: request.worktree, requestId: undefined,
        terminalHandle: undefined, state: 'running' };
    },
    async waitForWorkerSettlement(run, dispatch) {
      assert.deepEqual([run, dispatch], ['run_probe', 'ctx_probe']);
      return { type: 'worker_done', id: 'receipt', dispatchId: dispatch, payload: { outcome: 'succeeded' },
        subject: undefined, stopReason: undefined, body: 'I inspected the Git index. TRACKED_FILES=1. The probe is complete.' };
    },
  }, 'probe', `id:repo::${repoPath}`);
  assert.equal(outcome.status, 'done');
  const selectTask = ledger.db.prepare('SELECT status, verdict FROM tasks WHERE id=?');
  assert.equal(selectTask.get('other')?.status, 'queued');
  assert.equal(selectTask.get('probe')?.verdict, null);
  const report = generateWeeklyReport(ledger, { fromMs: Date.parse(`${today}T00:00:00+08:00`), toMs: Date.now() + 1 });
  assert.equal(report.summary.pilots.reduce((sum, day) => sum + day.dispatched, 0), 1);
  assert.equal(report.summary.pilots.reduce((sum, day) => sum + day.returned, 0), 1);
  assert.match(report.markdown, /100\.0%/);
  service.enqueueTask({ id: 'rejected', projectId: 'pilot', title: 'Rejected probe', spec: { kind: 'read_only_probe' } });
  await assert.rejects(runPilotProbe(ledger, {
    async startWorker() { throw new Error('Invalid start arguments'); },
    async waitForWorkerSettlement() { assert.fail('A rejected start has no worker receipt'); },
  }, 'rejected', `id:repo::${repoPath}`), /Invalid start arguments/);
  const rejected = rejectUnstartedProbe(ledger, 'rejected', 'Orca rejected arguments before dispatch');
  assert.equal(rejected.status, 'failed');
  assert.throws(() => rejectUnstartedProbe(ledger, 'probe', 'The probe actually dispatched'), /undispatched/);
});

test('Vitest permits the exact known subset, retires fixed failures and fails closed on incomplete or new results', async (t) => {
  const { root, ledger } = fixture(t);
  const repoPath = join(root, 'vitest-project');
  mkdirSync(repoPath);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-C', repoPath, ...args], { encoding: 'utf8' });
  git('init', '-b', 'dev');
  const known = [{ file: 'project.test.js', title: 'suite old one' }, { file: 'project.test.js', title: 'suite old two' }];
  const fakeReport = (one: string, two: string, unhandled = false, emit = true) => {
    writeFileSync(join(repoPath, 'project.test.js'), `
      import { pathToFileURL } from 'node:url';
      import { resolve } from 'node:path';
      const states = ${JSON.stringify([one, two])};
      const tasks = states.map((state, i) => ({ name: 'old ' + ['one', 'two'][i], type: 'test', result: { state } }));
      if (${unhandled}) tasks.push({ name: 'unrecognized', type: 'test', result: { state: 'fail' } });
      void (async () => {
        if (${emit}) {
          const { default: Reporter } = await import(pathToFileURL(process.argv[2].split('=').at(-1)).href);
          await new Reporter().onFinished([{ filepath: resolve('project.test.js'), tasks: [{ type: 'suite', name: 'suite', tasks }] }], []);
        }
        process.exitCode = tasks.some(t => t.result.state === 'fail') ? 1 : 0;
      })();
    `);
    git('add', '.');
    git('commit', '-m', 'Verification scenario');
  };
  const service = new KernelApiService(ledger);
  const contract = { commands: [{ file: process.execPath, args: ['project.test.js', vitestReporterArg],
    knownVitestFailures: known, vitestTmpfs: process.platform === 'linux' }] };
  const original = { commands: [{ file: process.execPath, args: ['project.test.js'] }] };
  service.registerProject({ id: 'vitest', name: 'Vitest pilot', repoPath, defaultBranch: 'dev', verifyCommand: 'vitest',
    contract: original, pilotSince: '2026-12-12' });
  assert.throws(() => acceptanceContract({ commands: [{ ...original.commands[0], vitestTmpfs: true }] }), /temporary/);
  const event = initializePilotSuites(ledger, 'vitest', acceptanceContract(contract), 'vitest approval');
  assert.equal(event.eventType, 'project.test_baseline_initialized');
  assert.throws(() => initializePilotSuites(ledger, 'vitest', acceptanceContract(contract), 'retry'), /No unconfigured/);
  fakeReport('pass', 'fail');
  const result = await checkProjectBaseline(repoPath, 'dev', contract, root);
  assert.equal(result.ok, true, JSON.stringify(result.commands));
  assert.equal(result.commands[0]?.exitCode, 1);
  assert.deepEqual(result.commands[0]?.testRun?.failures, [known[1]]);
  await recordPilotBaseline(ledger, 'vitest', result as unknown as JsonValue);
  const persisted = JSON.parse(String(ledger.db.prepare("SELECT contract_json FROM projects WHERE id='vitest'").get()?.contract_json)) as typeof contract;
  assert.deepEqual(persisted.commands[0]?.knownVitestFailures, [known[1]]);
  assert.throws(() => service.updateProjectContract('vitest', { contract, verifyCommand: 'vitest' }), /separate approval/);
  assert.equal(ledger.queryEvents().filter(({ eventType }) => eventType === 'project.test_baseline_shrunk').length, 1);
  fakeReport('fail', 'fail');
  const regressed = await checkProjectBaseline(repoPath, 'dev', contract, root);
  const rejected = await recordPilotBaseline(ledger, 'vitest', regressed as unknown as JsonValue);
  assert.equal((rejected.payload as { ok: boolean }).ok, false, 'a stale report cannot reauthorize a retired failure');
  for (const scenario of [
    { states: ['fail', 'fail'] as const, unexpected: true, emit: true },
    { states: ['pass', 'skip'] as const, unexpected: false, emit: true },
    { states: ['pass', 'pass'] as const, unexpected: false, emit: false },
  ]) {
    fakeReport(scenario.states[0], scenario.states[1], scenario.unexpected, scenario.emit);
    assert.equal((await checkProjectBaseline(repoPath, 'dev', persisted, root)).ok, false);
  }
});

test('records a complete baseline on the current synced origin while leaving the mirror checkout intact', async (t) => {
  const { root, dbPath, ledger } = fixture(t);
  const original = join(root, 'original');
  const mirror = join(root, 'mirror');
  mkdirSync(join(original, 'dist'), { recursive: true });
  const git = (directory: string, ...args: string[]) => execFileSync('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-C', directory, ...args,
  ], { encoding: 'utf8' }).trim();
  git(original, 'init', '-b', 'main');
  const file = 'dist/accept.test.js';
  const failures = ['repaired test', 'another repaired test', 'remaining test'].map((title) => ({ file, title: `acceptance ${title}` }));
  const updated = (fixed: boolean) => {
    writeFileSync(join(original, file), `import { describe, it } from 'node:test';
      import assert from 'node:assert/strict';
      describe('acceptance', () => {
        it('repaired test', () => assert.equal(${fixed}, true));
        it('another repaired test', () => assert.equal(${fixed}, true));
        it('remaining test', () => assert.equal(false, true));
      });\n`);
    git(original, 'add', '-f', file);
    git(original, 'commit', '-m', 'integration change');
    const commit = git(original, 'rev-parse', 'HEAD');
    git(original, 'update-ref', 'refs/remotes/origin/dev', commit);
    return commit;
  };
  const initial = updated(false);
  git(root, 'clone', original, mirror);
  git(mirror, 'switch', '-c', 'dev');
  const next = updated(true);
  const contract = { commands: [
    { file: process.execPath, args: ['--test', file], nodeTestBaseline: { directory: 'dist', failures } },
    { file: process.execPath, args: ['-e', ''] },
  ] };
  new KernelApiService(ledger).registerProject({ id: 'synced', name: 'Synced pilot', repoPath: mirror, defaultBranch: 'dev',
    verifyCommand: 'node --test', contract, pilotSince: '2026-12-12' });
  const origin = { repoPath: original, gitDir: join(original, '.git'), fallbackRef: 'refs/remotes/origin/dev' };
  const env = { ...process.env, KERNEL_DB_PATH: dbPath, KERNEL_PROJECT_ORIGINS: JSON.stringify({ synced: origin }) };
  const sync = async () => {
    const result = await cli(['sync-baseline', '--project', 'synced'], env);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout) as { seq: number; commit: string; branch: string; sourceRef: string };
  };
  const synced = await sync();
  assert.equal(synced.commit, next);
  assert.equal(synced.sourceRef, 'refs/remotes/origin/dev');
  assert.equal(ledger.queryEvents().find(({ seq }) => seq === synced.seq)?.eventType, 'project.baseline_synced');
  const report = await checkProjectBaseline(mirror, synced.branch, contract, root);
  assert.equal(report.ok, true, JSON.stringify(report.commands));
  assert.deepEqual(report.commands[0]?.testRun?.failures, [failures[2]]);
  const incomplete = structuredClone(report);
  incomplete.commands[1]!.timedOut = true;
  const rejected = await recordPilotBaseline(ledger, 'synced', incomplete, origin);
  assert.equal((rejected.payload as { ok: boolean }).ok, false);
  assert.deepEqual(projectContract(ledger, 'synced')?.commands[0]?.nodeTestBaseline?.failures, failures);
  const reportPath = join(root, 'report.json');
  writeFileSync(reportPath, JSON.stringify(report));
  const record = () => cli(['pilot-record-baseline', '--project', 'synced', '--report', reportPath], env);
  assert.equal((await record()).code, 0);
  assert.deepEqual(projectContract(ledger, 'synced')?.commands[0]?.nodeTestBaseline?.failures, [failures[2]]);
  const shrink = ledger.queryEvents().find(({ eventType }) => eventType === 'project.test_baseline_shrunk')?.payload;
  assert.deepEqual(shrink, { commit: next, removed: failures.slice(0, 2).map((failure) => ({ ...failure, command: 0 })),
    reason: 'These known failures ran and passed in clean acceptance' });
  assert.equal(git(mirror, 'rev-parse', 'refs/heads/dev'), initial);
  assert.equal(git(mirror, 'status', '--porcelain'), '');
  git(original, 'commit', '--allow-empty', '-m', 'integration advanced');
  git(original, 'update-ref', 'refs/remotes/origin/dev', 'HEAD');
  assert.match((await record()).stderr, /Run sync-baseline/);
  await sync();
  assert.match((await record()).stderr, /must match the current integration branch/);
});

test('Node suite approval matches a complete native run, rejects missing files, and cannot revive retired failures', async (t) => {
  const { root, ledger } = fixture(t);
  const repoPath = join(root, 'node-project');
  mkdirSync(join(repoPath, 'dist'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-C', repoPath, ...args], { encoding: 'utf8' });
  git('init', '-b', 'dev');
  const file = 'dist/first.test.js';
  const failures = [{ file, title: 'billing fails on an old assertion' }];
  const commit = (fail: boolean, hookFailure = false) => {
    writeFileSync(join(repoPath, file), `
      import { describe, it, after } from 'node:test';
      import assert from 'node:assert/strict';
      describe('billing', () => {
        if (${hookFailure}) after(() => { throw new Error('unexpected teardown failure'); });
        it('fails on an old assertion', () => assert.equal(${fail}, false));
      });
    `);
    git('add', '-f', 'dist');
    git('commit', '-m', 'Scenario');
  };
  commit(true);
  const command = { file: process.execPath, args: ['--test', file] };
  const service = new KernelApiService(ledger);
  const original = { commands: [command] };
  service.registerProject({ id: 'node', name: 'Node pilot', repoPath, defaultBranch: 'dev', verifyCommand: 'node --test',
    contract: original, pilotSince: '2026-12-12' });
  const approved = acceptanceContract({ commands: [{ ...command, nodeTestBaseline: { directory: 'dist', failures } }] });
  assert.throws(() => initializePilotSuites(ledger, 'node', approved, ''), /approval/);
  assert.throws(() => initializePilotSuites(ledger, 'node', { ...approved, protectedPaths: ['other'] }, 'test'), /Cannot revise/);
  initializePilotSuites(ledger, 'node', approved, 'test approval');
  const check = () => checkProjectBaseline(repoPath, 'dev', projectContract(ledger, 'node')!, root);
  const first = await check();
  assert.equal(first.ok, true, JSON.stringify(first.commands));
  assert.deepEqual(first.commands[0]?.testRun?.failures, failures);
  commit(true, true);
  assert.equal((await check()).ok, false, 'the known assertion cannot hide a failing suite hook');
  assert.throws(() => service.updateProjectContract('node', { contract: original, verifyCommand: 'node --test' }), /separate approval/);
  commit(false);
  const fixed = await check();
  assert.equal(fixed.ok, true);
  await recordPilotBaseline(ledger, 'node', fixed);
  assert.deepEqual(projectContract(ledger, 'node')?.commands[0]?.nodeTestBaseline?.failures, []);
  assert.throws(() => initializePilotSuites(ledger, 'node', approved, 'test approval'), /Cannot revise/);
  commit(true);
  assert.equal((await check()).ok, false);
  writeFileSync(join(repoPath, 'dist', 'missing.test.js'), 'export {};');
  commit(false);
  assert.equal((await check()).ok, false);
});

test('smoke reports an unreachable Windows target independently of the WSL runtime', async (t) => {
  const { root, ledger } = fixture(t);
  new KernelApiService(ledger).updateProjectTarget('p', { execution_environment: 'win-local', orca_repo: 'id:test' });
  const result = await runDailySmoke({ ledger, tempRoot: root, probeOrca: true,
    orcaOptions: { environment: 'wsl-local', runner: { async run(args) {
      if (args.includes('win-local')) throw new Error('unreachable');
      assert.ok(args.includes('wsl-local'));
      return { runtime: { state: 'ready', reachable: true } };
    } } } });
  assert.equal(result.ok, false);
  assert.equal(result.checks.find((c) => c.name === 'orca.capabilities')?.ok, true);
  assert.match(result.checks.find((c) => c.name === 'orca.win-local')!.detail, /WSL NAT gateway/);
});

test('contract revisions with a test baseline need an approval, except non-baseline fields, and every approval is audited', (t) => {
  const { ledger } = fixture(t);
  const service = new KernelApiService(ledger);
  const baselineCommand = { file: process.execPath, args: ['--test'], nodeTestBaseline: { directory: 'dist',
    failures: [{ file: 'dist/a.test.js', title: 'known' }] } };
  const contract = acceptanceContract({ commands: [baselineCommand], protectedPaths: ['tests'] });
  ledger.db.prepare('UPDATE projects SET contract_json=?,verify_command=? WHERE id=?').run(JSON.stringify(contract), 'node --test', 'p');
  const stored = () => JSON.parse(String(ledger.db.prepare("SELECT contract_json FROM projects WHERE id='p'").get()?.contract_json));
  const events = (type: string) => ledger.queryEvents().filter(({ eventType }) => eventType === type);
  const revise = (change: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    service.updateProjectContract('p', { verifyCommand: 'node --test', contract: { ...contract, ...change }, ...extra });

  // Non-baseline fields: no approval needed, the baseline stays byte-for-byte intact.
  revise({ appendOnlyPaths: ['apps/mini/tests/run.ts'] }, { reason: 'let the entry file grow' });
  assert.deepEqual(stored().appendOnlyPaths, ['apps/mini/tests/run.ts']);
  assert.deepEqual(stored().commands[0].nodeTestBaseline.failures, [{ file: 'dist/a.test.js', title: 'known' }]);
  revise({ appendOnlyPaths: ['apps/mini/tests/run.ts'], protectedPaths: ['tests', 'fixtures'],
    newTestRunners: [{ pattern: 'tests/**/*.cjs', file: 'node', args: ['--test', '{files}'] }] });
  assert.equal(stored().newTestRunners.length, 1);
  assert.equal(events('project.contract_updated').length, 2);
  assert.equal(events('project.contract_approved').length, 0, 'no approval was supplied, so none is recorded');

  // Baseline edits and verify command changes still require approval.
  const widened = { commands: [{ ...baselineCommand, nodeTestBaseline: { directory: 'dist',
    failures: [{ file: 'dist/a.test.js', title: 'known' }, { file: 'dist/b.test.js', title: 'new excuse' }] } }] };
  assert.throws(() => revise(widened), /separate approval/);
  assert.throws(() => revise({ commands: [{ file: process.execPath, args: ['--test'] }] }), /separate approval/);
  assert.throws(() => service.updateProjectContract('p', { verifyCommand: 'something else', contract }), /separate approval/);
  assert.throws(() => revise({}, { approval: { by: 'UT' } }), /Invalid reason/);
  assert.throws(() => revise({}, { approval: { by: '', reason: 'x' } }), /Invalid by/);
  assert.deepEqual(stored().commands[0].nodeTestBaseline.failures.length, 1, 'rejected revisions change nothing');

  // An explicit approval lets the baseline change and writes an audit event with the actor and a field-level diff.
  revise(widened, { approval: { by: 'UT', reason: 'accept one more known failure' }, reason: 'baseline revision' });
  assert.equal(stored().commands[0].nodeTestBaseline.failures.length, 2);
  const [approved] = events('project.contract_approved');
  assert.ok(approved);
  const payload = approved.payload as { approvedBy: string; reason: string; baselineChanged: boolean; changedFields: string[];
    previousContractSha256: string; contractSha256: string };
  assert.equal(payload.approvedBy, 'UT');
  assert.equal(payload.reason, 'accept one more known failure');
  assert.equal(payload.baselineChanged, true);
  assert.deepEqual(payload.changedFields, ['appendOnlyPaths', 'commands', 'newTestRunners', 'protectedPaths']);
  assert.match(payload.contractSha256, /^[a-f0-9]{64}$/);
  assert.notEqual(payload.previousContractSha256, payload.contractSha256);
  assert.equal(events('project.contract_updated').length, 3);
  assert.deepEqual((events('project.contract_updated').at(-1)?.payload as { approval: unknown }).approval,
    { by: 'UT', reason: 'accept one more known failure' });
});

test('the contract approval is reachable through HTTP and MCP', async (t) => {
  const { ledger } = fixture(t);
  const service = new KernelApiService(ledger);
  const { createMcpHandler } = await import('../src/api/mcp.js');
  const baseline = acceptanceContract({ commands: [{ file: process.execPath, args: ['--test'],
    nodeTestBaseline: { directory: 'dist', failures: [{ file: 'dist/a.test.js', title: 'known' }] } }] });
  ledger.db.prepare('UPDATE projects SET contract_json=?,verify_command=? WHERE id=?').run(JSON.stringify(baseline), 'node --test', 'p');
  const mcp = createMcpHandler(service);
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    return (response.body as { result: { isError?: boolean; content: { text: string }[] } }).result;
  };
  const tools = await mcp({ jsonrpc: '2.0', id: 0, method: 'tools/list' });
  assert.ok((tools.body as { result: { tools: { name: string }[] } }).result.tools.some(({ name }) => name === 'update_project_contract'));
  const widened = { ...baseline, commands: [{ ...baseline.commands[0], nodeTestBaseline: { directory: 'dist', failures: [] } }] };
  const denied = await call('update_project_contract', { projectId: 'p', contract: widened, verifyCommand: 'node --test' });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0]!.text, /separate approval/);
  const granted = await call('update_project_contract', { projectId: 'p', contract: widened, verifyCommand: 'node --test',
    approval: { by: 'UT', reason: 'baseline cleared' } });
  assert.equal(granted.isError, undefined, granted.content[0]!.text);
  assert.equal(ledger.queryEvents().filter(({ eventType }) => eventType === 'project.contract_approved').length, 1);
  const api = createKernelApiServer({ ledger, token, port: 0 });
  const { port } = await api.listen();
  try {
    const put = (extra: Record<string, unknown>) => fetch(`http://127.0.0.1:${port}/api/projects/p/contract`, {
      method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ contract: baseline, verifyCommand: 'node --test', ...extra }),
    });
    assert.equal((await put({})).status, 409);
    assert.equal((await put({ approval: { by: ' ', reason: 'restore' } })).status, 400);
    assert.equal((await put({ approval: { by: 'UT', reason: 'restore' } })).status, 200);
    assert.equal((await put({ contract: { ...baseline, appendOnlyPaths: ['tests/run.ts'] } })).status, 200);
    assert.equal(ledger.queryEvents().filter(({ eventType }) => eventType === 'project.contract_approved').length, 2);
  } finally { await api.close(); }
});
