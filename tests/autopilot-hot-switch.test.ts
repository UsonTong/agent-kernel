import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { effectiveAutopilotProjects, persistedAutopilotProjects } from '../src/autopilot/projects.js';
import { createKernelApiServer, Ledger, ObservableLedger, Scheduler, type KernelApiOptions } from '../src/index.js';

const token = 'hot-switch-fixture';
const auth = { Authorization: `Bearer ${token}` };

/** Creates a temporary directory inside the worktree; `close` runs before the directory is removed. */
function directory(t: TestContext, close: () => unknown = () => {}): string {
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-hot-switch-'));
  t.after(async () => { try { await close(); } finally { rmSync(root, { recursive: true, force: true }); } });
  return root;
}

async function apiFixture(t: TestContext, settings: Partial<KernelApiOptions> = {}) {
  let closeAll: () => Promise<void> = async () => {};
  const root = directory(t, () => closeAll());
  const ledger = new ObservableLedger(join(root, 'ledger.sqlite'));
  const api = createKernelApiServer({ ledger, token, pollIntervalMs: 10, ...settings });
  const { port } = await api.listen();
  closeAll = async () => { await api.close(); ledger.close(); };
  return { ledger, port };
}

function http(port: number, path: string, options: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = request({ host: '127.0.0.1', port, path, method: options.method ?? 'GET', headers: {
      ...auth, ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) }),
    } }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (part: Buffer) => parts.push(part));
      res.on('error', reject);
      res.on('end', () => { const text = Buffer.concat(parts).toString('utf8'); resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }); });
    });
    req.on('error', reject);
    req.setTimeout(6000, () => req.destroy(new Error('HTTP fixture timed out')));
    req.end(body);
  });
}

const register = (port: number, id: string) => http(port, '/api/projects', { method: 'POST',
  body: { id, name: id, repoPath: '/repo', verifyCommand: 'test' } });

function ledgerFixture(t: TestContext, name: string): Ledger {
  let ledger: Ledger | undefined;
  const root = directory(t, () => ledger?.close());
  ledger = new Ledger(join(root, name));
  return ledger;
}

test('migration adds projects.autopilot_enabled to a legacy database, keeps existing rows off and is idempotent', (t) => {
  const path = join(directory(t), 'legacy.sqlite');
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL, default_branch TEXT NOT NULL, verify_command TEXT NOT NULL,
      max_concurrency INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      contract_json TEXT, routes_json TEXT, pilot_since TEXT, execution_environment TEXT NOT NULL DEFAULT 'wsl-local', orca_repo TEXT
    ) STRICT;
    CREATE TABLE executions (id TEXT PRIMARY KEY, task_id TEXT NOT NULL) STRICT;
    INSERT INTO projects (id, name, repo_path, default_branch, verify_command, created_at, updated_at) VALUES ('old', 'Old', '/r', 'main', 'x', 1, 1);
  `);
  for (const version of [1, 2, 3, 4, 5]) legacy.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(version, 1);
  legacy.close();
  for (let round = 0; round < 2; round += 1) {
    const ledger = new Ledger(path);
    try {
      const column = ledger.db.prepare('PRAGMA table_info(projects)').all().find((row) => row.name === 'autopilot_enabled');
      assert.ok(column);
      assert.equal(column.dflt_value, '0');
      assert.deepEqual(ledger.db.prepare('SELECT id, autopilot_enabled AS flag FROM projects').all().map((row) => ({ ...row })), [{ id: 'old', flag: 0 }]);
      assert.throws(() => ledger.db.prepare("UPDATE projects SET autopilot_enabled = 2 WHERE id = 'old'").run());
    } finally { ledger.close(); }
  }
});

test('effective autopilot list is the union of the environment list and the database switch', (t) => {
  const ledger = ledgerFixture(t, 'union.sqlite');
  const insert = ledger.db.prepare(`INSERT INTO projects (id, name, repo_path, default_branch, verify_command, created_at, updated_at, autopilot_enabled)
    VALUES (?, ?, '/r', 'main', 'x', ?, ?, ?)`);
  insert.run('env-only', 'a', 1, 1, 0);
  insert.run('db-only', 'b', 2, 2, 1);
  insert.run('both', 'c', 3, 3, 1);
  insert.run('neither', 'd', 4, 4, 0);
  assert.deepEqual(persistedAutopilotProjects(ledger.db), ['db-only', 'both']);
  assert.deepEqual(effectiveAutopilotProjects(ledger.db, ['env-only', 'both']), ['env-only', 'both', 'db-only']);
  assert.deepEqual(effectiveAutopilotProjects(ledger.db, []), ['db-only', 'both']);
  // The environment list keeps working with an untouched database: existing deployments behave as before.
  ledger.db.prepare('UPDATE projects SET autopilot_enabled = 0').run();
  assert.deepEqual(effectiveAutopilotProjects(ledger.db, ['env-only', 'both']), ['env-only', 'both']);
});

test('a scheduler with a dynamic project list dispatches a project as soon as its switch turns on', (t) => {
  const ledger = ledgerFixture(t, 'scheduler.sqlite');
  for (const id of ['fixed', 'hot']) {
    ledger.db.prepare("INSERT INTO projects (id, name, repo_path, default_branch, verify_command, created_at, updated_at) VALUES (?, ?, '/r', 'main', 'x', 0, 0)").run(id, id);
    ledger.db.prepare("INSERT INTO tasks (id, project_id, title, spec_json, created_at, updated_at) VALUES (?, ?, ?, '{\"provider\":\"codex\"}', 0, 0)").run(`task-${id}`, id, id);
  }
  const scheduler = new Scheduler(ledger, { projectIds: () => effectiveAutopilotProjects(ledger.db, ['fixed']) });
  assert.deepEqual(scheduler.tick(1).dispatches.map((plan) => plan.projectId), ['fixed']);
  ledger.db.prepare("UPDATE projects SET autopilot_enabled = 1 WHERE id = 'hot'").run();
  assert.deepEqual(scheduler.tick(2).dispatches.map((plan) => plan.projectId), ['hot']);
  // A static list stays static.
  const frozen = new Scheduler(ledger, { projectIds: ['nobody'] });
  assert.deepEqual(frozen.tick(3).dispatches, []);
});

test('POST /api/projects/:id/autopilot switches a project without a restart and /health follows', async (t) => {
  const { port, ledger } = await apiFixture(t, { autopilotProjects: ['from-env'] });
  for (const id of ['from-env', 'hot']) assert.equal((await register(port, id)).status, 201);
  const health = async () => (await http(port, '/health')).body.autopilotProjects as string[];
  assert.deepEqual(await health(), ['from-env']);

  const on = await http(port, '/api/projects/hot/autopilot', { method: 'POST', body: { enabled: true } });
  assert.equal(on.status, 200);
  assert.deepEqual(on.body, { projectId: 'hot', previousEnabled: false, enabled: true, autopilotEnabled: true, fromEnvironment: false });
  assert.deepEqual(await health(), ['from-env', 'hot']);
  const listed = (await http(port, '/api/projects')).body as { id: string; autopilotEnabled: boolean }[];
  assert.deepEqual(Object.fromEntries(listed.map(({ id, autopilotEnabled }) => [id, autopilotEnabled])), { 'from-env': true, hot: true });
  assert.equal(ledger.queryEvents().filter((event) => event.eventType === 'project.autopilot_updated').length, 1);

  const off = await http(port, '/api/projects/hot/autopilot', { method: 'POST', body: { enabled: false } });
  assert.equal(off.body.autopilotEnabled, false);
  assert.deepEqual(await health(), ['from-env']);

  // The environment list wins over the switch: turning it off in the database cannot disable an environment project.
  const env = await http(port, '/api/projects/from-env/autopilot', { method: 'POST', body: { enabled: false } });
  assert.deepEqual([env.body.autopilotEnabled, env.body.fromEnvironment], [true, true]);
  assert.deepEqual(await health(), ['from-env']);

  assert.equal((await http(port, '/api/projects/missing/autopilot', { method: 'POST', body: { enabled: true } })).status, 404);
  for (const body of [{}, { enabled: 'yes' }, { enabled: 1 }]) {
    assert.equal((await http(port, '/api/projects/hot/autopilot', { method: 'POST', body })).status, 400);
  }
});

test('a paused project is never reported as autopilot-enabled even with the switch on', async (t) => {
  const { port, ledger } = await apiFixture(t);
  await register(port, 'p');
  await http(port, '/api/projects/p/autopilot', { method: 'POST', body: { enabled: true } });
  ledger.db.prepare("UPDATE projects SET status = 'paused' WHERE id = 'p'").run();
  assert.deepEqual((await http(port, '/health')).body.autopilotProjects, []);
});

test('MCP exposes set_project_autopilot and delete_project', async (t) => {
  const { port } = await apiFixture(t);
  const rpc = (name: string, args: unknown) => http(port, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
  const call = async (name: string, args: unknown) => JSON.parse((await rpc(name, args)).body.result.content[0].text);
  const names = (await http(port, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 2, method: 'tools/list' } })).body.result.tools.map(({ name }: { name: string }) => name);
  assert.ok(names.includes('set_project_autopilot') && names.includes('delete_project'));
  await register(port, 'm');
  assert.equal((await call('set_project_autopilot', { projectId: 'm', enabled: true })).autopilotEnabled, true);
  assert.deepEqual((await call('kernel_status', {})).autopilotProjects, ['m']);
  assert.deepEqual(await call('delete_project', { projectId: 'm' }), { projectId: 'm', deleted: true, removedRules: 0 });
  assert.deepEqual((await call('kernel_status', {})).autopilotProjects, []);
});

test('DELETE /api/projects/:id only removes projects without any recorded work', async (t) => {
  const { port, ledger } = await apiFixture(t);
  await register(port, 'empty');
  await register(port, 'busy');
  assert.equal((await http(port, '/api/tasks', { method: 'POST', body: { id: 'work', projectId: 'busy', title: 'work' } })).status, 201);
  await http(port, '/api/projects/empty/rules', { method: 'POST', body: { rule: 'keep it short' } });

  const busy = await http(port, '/api/projects/busy', { method: 'DELETE' });
  assert.equal(busy.status, 409);
  assert.ok(ledger.db.prepare("SELECT 1 FROM projects WHERE id = 'busy'").get());

  assert.deepEqual((await http(port, '/api/projects/empty', { method: 'DELETE' })).body, { projectId: 'empty', deleted: true, removedRules: 1 });
  assert.equal(ledger.db.prepare("SELECT 1 FROM projects WHERE id = 'empty'").get(), undefined);
  assert.equal(ledger.queryEvents().filter((event) => event.eventType === 'project.deleted').length, 1);
  assert.equal((await http(port, '/api/projects/empty', { method: 'DELETE' })).status, 404);
  // A deleted id can be registered again.
  assert.equal((await register(port, 'empty')).status, 201);
});
