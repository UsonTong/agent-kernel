import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createKernelApiServer, generateWeeklyReport, Ledger, ProviderBudget, runDailySmoke, type JsonValue } from '../src/index.js';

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
    handoffCount: 2, pendingReviewBacklog: 3,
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
