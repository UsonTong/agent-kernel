import assert from 'node:assert/strict';
import './token-entry.test.js';
import './token-tools.test.js';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createKernelApiServer, Ledger, ObservableLedger, readAutopilotConfig, Scheduler, TaskStateMachine,
  type CompletionReceiver, type KernelApiOptions } from '../src/index.js';
import { KernelApiService } from '../src/api/service.js';
import { expressLimits } from '../src/scheduler/express.js';
import { addTaskEdges } from '../src/v2/dag.js';

const token = 'test-bearer-fixture';
const auth = { Authorization: `Bearer ${token}` };

async function fixture(t: TestContext, settings: Partial<KernelApiOptions> = {}, env?: NodeJS.ProcessEnv) {
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-api-'));
  const ledger = new ObservableLedger(join(root, 'ledger.sqlite'), undefined, env);
  const api = createKernelApiServer({ ledger, token, pollIntervalMs: 10, ...settings });
  const { port } = await api.listen();
  t.after(async () => { await api.close(); ledger.close(); rmSync(root, { recursive: true }); });
  return { ledger, api, port };
}

function http(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}):
  Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = request({ host: '127.0.0.1', port, path, method: options.method ?? 'GET', headers: {
      ...options.headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) }),
    } }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (part: Buffer) => parts.push(part));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    req.setTimeout(6000, () => req.destroy(new Error('HTTP fixture timed out')));
    req.end(body);
  });
}

function masked(opcode: number, value: Buffer, fin = true): Buffer {
  const mask = Buffer.from([4, 7, 9, 13]);
  const size = value.length;
  const header = Buffer.alloc(size < 126 ? 2 : size < 65536 ? 4 : 10);
  header[0] = (fin ? 0x80 : 0) | opcode;
  header[1] = 0x80 | (size < 126 ? size : size < 65536 ? 126 : 127);
  if (header.length === 4) header.writeUInt16BE(size, 2);
  if (header.length === 10) header.writeBigUInt64BE(BigInt(size), 2);
  const encoded = Buffer.from(value.map((byte, index) => byte ^ mask[index % mask.length]!));
  return Buffer.concat([header, mask, encoded]);
}

test('ADR-14 HTTP and MCP expose busy admissions, soft automatic fallback and metadata-only replacement', async t => {
  const { port, ledger } = await fixture(t);
  const post = (path: string, body: unknown) => http(port, path, { method: 'POST', headers: auth, body });
  const urgent = await post('/api/tasks', { id: 'old-express', title: 'First urgent task', priority: 100 });
  assert.equal(urgent.status, 201);
  assert.equal(urgent.body.spec.lane, 'express');
  const state = new TaskStateMachine(ledger);
  const first = state.claimTask('old-express', 'fixture', 60_000, Date.now());
  const options = { ownerId: 'fixture', fencingToken: first.fencingToken };
  state.transitionTask('old-express', 'running', options);
  state.recordExecution('old-express', { id: 'author-run', provider: 'codex', status: 'running', startedAt: Date.now() }, options);
  const busy = await post('/api/tasks', { title: 'Blocked urgent task', lane: 'express' });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.code, 'express_slot_busy');
  assert.deepEqual(busy.body.activeExpressTasks, [{
    id: 'old-express', projectId: 'adhoc', title: 'First urgent task', status: 'running',
  }]);
  const fallback = await post('/api/tasks', { id: 'next', title: 'Next urgent task', priority: 100 });
  assert.equal(fallback.status, 201);
  assert.equal(fallback.body.spec.lane, 'normal');
  assert.equal(fallback.body.priority, 100);
  assert.equal(fallback.body.laneWarning, 'express_slot_busy');

  const mcp = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'reprioritize', arguments: { taskId: 'next', lane: 'express', priority: 101 } } });
  assert.equal(mcp.body.result.isError, true);
  assert.equal(mcp.body.result.structuredContent.code, 'express_slot_busy');
  assert.equal(ledger.db.prepare("SELECT priority FROM tasks WHERE id='next'").get()?.priority, 100);
  const replaced = await post('/api/tasks/next/reprioritize', { lane: 'express', demoteActiveExpress: true });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.body.lane, 'express');
  assert.deepEqual(replaced.body.demotedExpressTaskIds, ['old-express']);
  assert.equal(state.getTask('old-express').status, 'running');
  assert.equal(state.getTask('old-express').fencingToken, first.fencingToken);
  assert.equal(ledger.db.prepare("SELECT status FROM executions WHERE id='author-run'").get()?.status, 'running');

  const health = (await http(port, '/health', { headers: auth })).body;
  assert.equal(health.expressLimits.active, 0);
  assert.equal(health.expressLimits.reserved, 1);
  assert.equal(health.verifyLimits.perProject, health.verifyLimits.perProjectHeavy);
  assert.ok(health.verifyLimits.global >= 1 && health.verifyLimits.perProjectFast >= 0);
  const disabled = new KernelApiService(ledger, new Scheduler(ledger, {
    express: expressLimits({ KERNEL_EXPRESS_MAX_GLOBAL: '0' }),
  }));
  assert.equal(disabled.health().expressLimits.maxGlobal, 0);
  assert.throws(() => disabled.enqueueTask({ title: 'disabled', lane: 'express', demoteActiveExpress: true }),
    { status: 409, message: 'express_slot_busy' });
});

class RawSocket {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  constructor(readonly socket: Socket) {
    socket.on('data', (chunk: Buffer) => { this.buffer = Buffer.concat([this.buffer, chunk]); });
    socket.on('error', () => {});
  }

  private async until<T>(read: () => T | undefined): Promise<T> {
    const signal = AbortSignal.timeout(8000);
    for (;;) {
      const value = read();
      if (value !== undefined) return value;
      if (this.socket.destroyed) throw new Error('WebSocket fixture closed before the expected reply');
      await once(this.socket, 'data', { signal });
    }
  }

  headers(): Promise<string> {
    return this.until(() => {
      const end = this.buffer.indexOf('\r\n\r\n');
      if (end === -1) return undefined;
      const result = this.buffer.subarray(0, end).toString('ascii');
      this.buffer = this.buffer.subarray(end + 4);
      return result;
    });
  }

  frame(): Promise<{ opcode: number; payload: Buffer }> {
    return this.until(() => {
      if (this.buffer.length < 2) return undefined;
      assert.equal(this.buffer[1]! & 0x80, 0, 'Server frames are unmasked');
      const opcode = this.buffer[0]! & 0xf;
      let length = this.buffer[1]!;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return undefined;
        length = this.buffer.readUInt16BE(2); offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return undefined;
        length = Number(this.buffer.readBigUInt64BE(2)); offset = 10;
      }
      if (this.buffer.length < offset + length) return undefined;
      const payload = this.buffer.subarray(offset, offset + length);
      this.buffer = this.buffer.subarray(offset + length);
      return { opcode, payload };
    });
  }

  async event() {
    const response = await this.frame();
    assert.equal(response.opcode, 1);
    return JSON.parse(response.payload.toString('utf8')) as { seq: number; eventId: string; eventType: string; taskId: string | null; payload: unknown };
  }
}

async function websocket(port: number, path: string, headers: Record<string, string>, first?: Buffer) {
  const socket = connect(port, '127.0.0.1');
  const client = new RawSocket(socket);
  await once(socket, 'connect');
  const lines = [`GET ${path} HTTP/1.1`, `Host: ${headers.Host ?? `127.0.0.1:${port}`}`, 'Upgrade: websocket', 'Connection: Upgrade',
    'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    ...Object.entries(headers).filter(([name]) => name !== 'Host').map(([name, value]) => `${name}: ${value}`), '', ''];
  socket.write(Buffer.concat([Buffer.from(lines.join('\r\n')), ...(first ? [first] : [])]));
  return { client, headers: await client.headers() };
}

test('requires constant-time bearer authentication and validates Host and Origin across every transport', async (t) => {
  const f = await fixture(t);
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } };
  const authCases: Record<string, string>[] = [{}, { Authorization: 'Bearer wrong' }, { Authorization: 'Basic wrong' }];
  for (const headers of authCases) {
    assert.equal((await http(f.port, '/health', { headers })).status, 401);
    assert.equal((await http(f.port, '/mcp', { method: 'POST', headers, body: init })).status, 401);
    const ws = await websocket(f.port, '/ws', headers);
    assert.match(ws.headers, /^HTTP\/1\.1 401 Unauthorized/);
    assert.doesNotMatch(ws.headers, /Sec-WebSocket-Accept/i);
    ws.client.socket.destroy();
  }
  for (const headers of [{ ...auth, Host: 'untrusted.local' }, { ...auth, Origin: 'https://untrusted.local' }]) {
    assert.equal((await http(f.port, '/health', { headers })).status, 403);
    assert.equal((await http(f.port, '/mcp', { method: 'POST', headers, body: init })).status, 403);
    const ws = await websocket(f.port, '/ws', headers as Record<string, string>);
    assert.match(ws.headers, /^HTTP\/1\.1 403 Forbidden/);
    assert.doesNotMatch(ws.headers, /Sec-WebSocket-Accept/i);
    ws.client.socket.destroy();
  }
  assert.equal((await http(f.port, '/health', { headers: { ...auth, Origin: 'http://localhost:1234' } })).status, 200);
});

function decision(ledger: Ledger, id: string, taskId: string | null): void {
  ledger.db.prepare(`INSERT INTO decision_cards (id,project_id,task_id,kind,title,context_md,question,options_json,created_at)
    VALUES (?,'p',?,'review','Review','','Which?','["a","b"]',0)`).run(id, taskId);
}

test('runs project, task, decision and cursor operations through SQLite REST endpoints', async (t) => {
  const { port, ledger } = await fixture(t);
  const post = (path: string, body?: unknown) => http(port, path, { headers: auth, method: 'POST', body });
  const get = (path: string) => http(port, path, { headers: auth });
  assert.equal((await post('/api/projects', { id: 'p', name: 'Test', repoPath: '/repo', verifyCommand: 'pnpm test' })).status, 201);
  assert.equal((await get('/api/projects')).body[0].id, 'p');
  assert.equal((await post('/api/tasks', { id: 't', projectId: 'p', title: 'Task', spec: { provider: 'codex' } })).status, 201);
  assert.equal((await get('/api/tasks?status=queued&projectId=p')).body[0].spec.provider, 'codex');
  const deferred = await post('/api/tasks/t/defer');
  assert.equal(deferred.status, 200);
  assert.deepEqual(deferred.body, { queueOrder: 2, deferCount: 1 });
  assert.equal((await post('/api/tasks/t/pause')).body.status, 'paused');
  assert.equal((await get('/api/tasks?status=queued')).body.length, 0);
  assert.equal((await post('/api/tasks/t/resume')).body.status, 'queued');
  decision(ledger, 'd', 't');
  assert.equal((await get('/health')).body.pendingDecisions, 1);
  assert.deepEqual((await get('/api/decisions')).body[0].options, ['a', 'b']);
  assert.equal((await post('/api/decisions/d/answer', { answer: 'a' })).body.status, 'answered');
  assert.equal((await post('/api/decisions/d/answer', { answer: 'a' })).status, 200);
  assert.equal((await post('/api/decisions/d/answer', { answer: 'b' })).status, 409);
  assert.equal((await get('/api/decisions')).body.length, 0);
  const first = (await get('/api/events?afterSeq=0&limit=2')).body;
  assert.deepEqual(first.map((event: { eventType: string }) => event.eventType), ['project.registered', 'task.enqueued']);
  const rest = (await get(`/api/events?afterSeq=${first[1].seq}&limit=100`)).body;
  assert.deepEqual(rest.map((event: { eventType: string }) => event.eventType), ['task.deferred', 'task.transitioned', 'task.transitioned', 'decision.answered']);
});

test('PATCH project hot-applies concurrency and rejects values outside 1..24', async (t) => {
  const { port, ledger } = await fixture(t);
  await http(port, '/api/tasks', { headers: auth, method: 'POST', body: { id: 'adhoc-a', title: 'Adhoc task' } });
  const patch = (body: unknown) => http(port, '/api/projects/adhoc', { headers: auth, method: 'PATCH', body });
  assert.equal((await patch({ maxConcurrency: 24, autopilotEnabled: true })).body.maxConcurrency, 24);
  for (const value of [0, 1.5, 25, '24']) assert.equal((await patch({ maxConcurrency: value })).status, 400);
  assert.equal((await patch({ maxConcurrency: 5, autopilotEnabled: 'invalid' })).status, 400);
  assert.equal(ledger.db.prepare("SELECT max_concurrency FROM projects WHERE id='adhoc'").get()?.max_concurrency, 24);
  for (let i = 0; i < 23; i++) await http(port, '/api/tasks', { headers: auth, method: 'POST', body: { title: `Extra ${i}` } });
  const scheduler = new Scheduler(ledger, { maxGlobalCoding: 48, maxPerProvider: 24 });
  assert.equal(scheduler.tick(Date.now()).dispatches.length, 24);
});

test('dynamic fanout writes lineage and join edges, enforces locks, 24-task cap and cascades cancellation', async (t) => {
  const { port, ledger } = await fixture(t);
  const post = (path: string, body: unknown) => http(port, path, { headers: auth, method: 'POST', body });
  await post('/api/tasks', { id: 'root', title: 'Root' });
  await post('/api/projects/adhoc/concurrency', { maxConcurrency: 4 });
  const state = new TaskStateMachine(ledger);
  const now = Date.now();
  const lease = state.claimTask('root', 'test', 60_000, now);
  state.transitionTask('root', 'running', { ownerId: 'test', fencingToken: lease.fencingToken, nowMs: now });
  const route = '/api/tasks/root/spawn-subtasks';
  assert.equal((await post(route, { tasks: Array.from({ length: 25 }, () => ({ title: 'extra' })) })).status, 400);
  assert.equal((await post(route, { tasks: [{ title: 'Invalid', ownedPaths: ['../escaped'] }] })).status, 400);
  const spawned = await post(route, { tasks: [
    { id: 'one', title: 'First', ownedPaths: ['src'], resourceLock: 'browser:jimeng' },
    { id: 'two', title: 'Second', ownedPaths: ['src/nested.ts'] },
    { id: 'three', title: 'Third', resourceLock: 'browser:JIMENG' },
    { id: 'four', title: 'Fourth', ownedPaths: ['docs'] },
  ], joinTask: { id: 'join', title: 'Join' } });
  assert.equal(spawned.status, 201);
  assert.deepEqual(spawned.body.taskIds, ['one', 'two', 'three', 'four']);
  assert.equal(spawned.body.joinTaskId, 'join');
  const join = (await http(port, '/api/tasks/join', { headers: auth })).body;
  assert.equal(join.spec.workflowMode, 'v2_guarded');
  assert.equal(join.spec.verifyProfile, 'standard');
  const first = (await http(port, '/api/tasks/one', { headers: auth })).body;
  assert.equal(first.spec.waveRole, 'intermediate');
  assert.equal(first.spec.verifyProfile, 'fast');
  assert.equal(join.fanoutDepth, 1);
  assert.equal(join.fanoutParentId, 'root');
  assert.deepEqual(join.blockedBy.sort(), ['four', 'one', 'three', 'two']);
  for (const id of ['one', 'join']) {
    const nested = await post(`/api/tasks/${id}/spawn-subtasks`, { tasks: [{ title: 'Nested' }] });
    assert.equal(nested.status, 400);
    assert.match(nested.body.error, /Maximum fanout depth is 1/);
  }
  assert.equal((await post(route, { tasks: [{ title: 'More' }] })).status, 409);
  const scheduler = new Scheduler(ledger, { maxGlobalCoding: 10, maxPerProvider: 10 });
  assert.deepEqual(scheduler.tick(Date.now()).dispatches.map(({ taskId }) => taskId), ['one', 'four']);
  assert.equal((await post('/api/tasks/root/cancel', {})).status, 200);
  assert.deepEqual(ledger.db.prepare('SELECT DISTINCT status FROM tasks').all().map(({ status }) => status), ['cancelled']);

  // Exact boundary: 24 subtasks succeed on a fresh running root while 25 is rejected.
  await post('/api/tasks', { id: 'root-24', title: 'Root 24' });
  const lease24 = state.claimTask('root-24', 'test', 60_000, now + 10);
  state.transitionTask('root-24', 'running', { ownerId: 'test', fencingToken: lease24.fencingToken, nowMs: now + 10 });
  assert.equal((await post('/api/tasks/root-24/spawn-subtasks', {
    tasks: Array.from({ length: 25 }, (_, i) => ({ title: `TooMany ${i}` })),
  })).status, 400);
  const spawned24 = await post('/api/tasks/root-24/spawn-subtasks', {
    tasks: Array.from({ length: 24 }, (_, i) => ({ id: `sub-${i}`, title: `Sub ${i}` })),
    joinTask: { id: 'join-24', title: 'Join 24' },
  });
  assert.equal(spawned24.status, 201);
  assert.equal(spawned24.body.taskIds.length, 24);
  assert.equal(spawned24.body.joinTaskId, 'join-24');
});

test('project concurrency wakes scheduling, preserves contract bytes and admits three Codex authors', async (t) => {
  let wakes = 0;
  const { port, ledger } = await fixture(t, { hooks: { concurrencyUpdated: () => { wakes++; } } });
  const post = (path: string, body: unknown) => http(port, path, { headers: auth, method: 'POST', body });
  assert.equal((await post('/api/projects', { id: 'p', name: 'P', repoPath: '/repo', verifyCommand: 'verify', maxConcurrency: 1,
    pilotSince: '2026-12-01', contract: { commands: [{ file: 'verify', args: ['基线'] }] } })).status, 201);
  const protectedFields = () => ledger.db.prepare(`SELECT hex(contract_json) AS bytes,verify_command,routes_json,
    execution_environment,orca_repo,pilot_since FROM projects WHERE id='p'`).get();
  const before = protectedFields();
  const path = '/api/projects/p/concurrency';
  for (const maxConcurrency of [0, -1, 1.5, 25, '3', true, null, undefined]) {
    assert.equal((await post(path, { maxConcurrency })).status, 400);
  }
  assert.equal((await post('/api/projects/missing/concurrency', { maxConcurrency: 3 })).status, 404);
  assert.equal(wakes, 0);
  const key = 'KERNEL_AUTOPILOT_MAX_PER_PROVIDER';
  assert.equal(readAutopilotConfig({}).maxPerProvider, 24);
  assert.equal(readAutopilotConfig({}).maxGlobalCoding, 48);
  assert.equal(readAutopilotConfig({ [key]: '24' }).maxPerProvider, 24);
  assert.throws(() => readAutopilotConfig({ [key]: '65' }), /MAX_PER_PROVIDER/);
  const scheduler = new Scheduler(ledger, { maxPerProvider: readAutopilotConfig({ [key]: '3' }).maxPerProvider });
  for (const id of ['a', 'b', 'c', 'd']) {
    await post('/api/tasks', { id, projectId: 'p', title: id, spec: { provider: 'codex' } });
  }
  const now = Date.now();
  assert.equal(scheduler.tick(now).dispatches.length, 1);
  assert.deepEqual((await post(path, { maxConcurrency: 3, contract: {}, verifyCommand: 'ignored' })).body,
    { projectId: 'p', previousMaxConcurrency: 1, maxConcurrency: 3 });
  assert.equal(wakes, 1);
  assert.deepEqual(scheduler.tick(now + 1).dispatches.map(d => d.provider), ['codex', 'codex']);
  assert.equal(ledger.db.prepare("SELECT count(*) AS n FROM tasks WHERE status='claimed'").get()?.n, 3);
  const events = ledger.db.prepare("SELECT payload_json FROM events WHERE event_type='project.concurrency_updated'").all();
  assert.deepEqual(events.map(e => JSON.parse(String(e.payload_json))), [{ previousMaxConcurrency: 1, maxConcurrency: 3 }]);
  const { stdout: raised } = await promisify(execFile)(process.execPath,
    ['dist/src/cli.js', 'set-project-concurrency', '--project', 'p', '--max-concurrency', '24'],
    { env: { ...process.env, AGENT_KERNEL_CLIENT_CONFIG: undefined, AGENT_KERNEL_URL: `http://127.0.0.1:${port}`, AGENT_KERNEL_TOKEN: token } });
  assert.deepEqual(JSON.parse(raised), { projectId: 'p', previousMaxConcurrency: 3, maxConcurrency: 24 });
  const { stdout } = await promisify(execFile)(process.execPath,
    ['dist/src/cli.js', 'set-project-concurrency', '--project', 'p', '--max-concurrency', '1'],
    { env: { ...process.env, AGENT_KERNEL_CLIENT_CONFIG: undefined, AGENT_KERNEL_URL: `http://127.0.0.1:${port}`, AGENT_KERNEL_TOKEN: token } });
  assert.deepEqual(JSON.parse(stdout), { projectId: 'p', previousMaxConcurrency: 24, maxConcurrency: 1 });
  assert.equal(ledger.db.prepare("SELECT count(*) AS n FROM tasks WHERE status='claimed'").get()?.n, 3);
  assert.deepEqual(protectedFields(), before);
});

test('resume supersedes only open decisions belonging to the paused task', async (t) => {
  const { port, ledger } = await fixture(t);
  const post = (path: string, body?: unknown) => http(port, path, { headers: auth, method: 'POST', body });
  await post('/api/projects', { id: 'p', name: 'P', repoPath: '/repo', verifyCommand: 'test' });
  const state = new TaskStateMachine(ledger);
  for (const id of ['a', 'b']) {
    await post('/api/tasks', { id, projectId: 'p', title: id });
    const { fencingToken } = state.claimTask(id, 'owner', 60_000, Date.now());
    state.escalateTask(id, { id: 'card-' + id, kind: 'verification_failed', title: id, contextMd: '',
      question: 'Retry?', options: ['yes', 'no'] }, { ownerId: 'owner', fencingToken, nowMs: Date.now() });
  }
  decision(ledger, 'second', 'a');
  assert.equal((await post('/api/tasks/a/pause')).body.status, 'paused');
  const open = async () => (await http(port, '/api/decisions', { headers: auth })).body.map((d: { id: string }) => d.id).sort();
  assert.deepEqual(await open(), ['card-a', 'card-b', 'second']);
  assert.equal((await post('/api/tasks/a/resume')).body.status, 'queued');
  assert.deepEqual(await open(), ['card-b']);
  const events = ledger.db.prepare("SELECT entity_id FROM events WHERE task_id='a' AND event_type='decision.superseded'").all();
  assert.deepEqual(events.map(e => e.entity_id).sort(), ['card-a', 'second']);
});

test('HTTP and MCP replace audited grants and reject illegal, sensitive or contract-reserved paths', async t => {
  const { port, ledger } = await fixture(t);
  const repo = mkdtempSync(join(process.cwd(), '.test-tmp-grant-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => promisify(execFile)('git', ['-C', repo, ...args], { windowsHide: true });
  await git('init', '--quiet', '--initial-branch=main');
  const file = 'tests/plain.test.ts';
  const forbidden = ['.github/check.test.ts', '.claude/check.test.ts', '.vscode/x.test.ts', '.mcp.json',
    'CLAUDE.md', 'AGENTS.md', 'pnpm-lock.yaml', '.env', '.env.test.ts', 'fixtures/package.json',
    'fixtures/vite.config.ts', 'tests/reserved.test.ts', 'private/a.test.ts', 'src/app.ts', 'tests/conftest.py'];
  for (const path of [file, ...forbidden]) {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), '{}');
  }
  await git('add', '-f', '.');
  await git('-c', 'user.name=fixture', '-c', 'user.email=fixture@local', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
  const post = (path: string, body: unknown) => http(port, path, { method: 'POST', headers: auth, body });
  const project = await post('/api/projects', { id: 'p', repoPath: repo, verifyCommand: 'test',
    contract: { commands: [{ file: 'node' }], protectedPaths: ['private', 'tests/reserved.test.ts'] } });
  assert.equal(project.status, 201);
  const task = { id: 't', projectId: 'p', title: 'File authorization' };
  assert.equal((await post('/api/tasks', { ...task, spec: { allowedProtectedFiles: [file] } })).status, 400);
  assert.equal((await post('/api/tasks', task)).status, 201);
  const url = '/api/tasks/t/allow-protected-files';
  const reason = 'Review additional cases';
  for (const allowedProtectedFiles of [null, file, [null], [''], ['  '], ['../a.test.ts'], ['/a.test.ts'],
    ['X:' + '/a.test.ts'], ['tests/../a.test.ts'], ['tests/*.test.ts'], ['tests/?.test.ts'], ['tests/missing.test.ts'],
    [file, ' tests\\plain.test.ts '], [file, file.toUpperCase()], Array.from({ length: 21 }, (_, i) => i + '.test.ts'),
    ...forbidden.map(path => [path])]) {
    assert.equal((await post(url, { allowedProtectedFiles, reason })).status, 400, JSON.stringify(allowedProtectedFiles));
  }
  assert.equal((await post(url, { allowedProtectedFiles: [file], reason: ' ' })).status, 400);
  const events = () => ledger.queryEvents({ taskId: 't' }).filter(e => e.eventType === 'task.protected_files_updated');
  assert.equal(events().length, 0);
  const response = await post(url, { allowedProtectedFiles: [' tests\\plain.test.ts '], reason });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.allowedProtectedFiles, [file]);
  assert.deepEqual(events()[0]?.payload, { allowedProtectedFiles: [file], reason });
  const revoke = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'allow_protected_files', arguments: { taskId: 't', allowedProtectedFiles: [], reason: 'Revoke' } } });
  assert.deepEqual(JSON.parse(revoke.body.result.content[0].text).allowedProtectedFiles, []);
  assert.equal(events().length, 2);
  assert.deepEqual((await http(port, '/api/tasks/t', { headers: auth })).body.spec.allowedProtectedFiles, []);
});

test('MCP initializes, lists tools, enqueues tasks and answers decisions over authenticated JSON-RPC', async (t) => {
  const { port, ledger } = await fixture(t);
  const rpc = (id: number, method: string, params?: unknown) => http(port, '/mcp', { headers: auth, method: 'POST',
    body: { jsonrpc: '2.0', id, method, params } });
  assert.equal((await rpc(1, 'initialize', { protocolVersion: '2025-06-18' })).body.result.protocolVersion, '2025-06-18');
  const initialized = await http(port, '/mcp', { headers: auth, method: 'POST', body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
  assert.deepEqual(initialized, { status: 202, body: null });
  const list = (await rpc(2, 'tools/list')).body.result.tools.map(({ name }: { name: string }) => name);
  for (const name of ['kernel_status','list_projects','register_project','list_tasks','enqueue_task','defer_task','pause_task',
    'resume_task','cancel_task','fail_task','list_decisions','answer_decision','poll_events']) assert.ok(list.includes(name));
  const call = async (id: number, name: string, args: unknown) => JSON.parse((await rpc(id, 'tools/call', { name, arguments: args })).body.result.content[0].text);
  assert.equal((await call(3, 'register_project', { id: 'p', name: 'MCP', repoPath: '/repo', verifyCommand: 'test' })).id, 'p');
  assert.equal((await call(7, 'set_project_concurrency', { projectId: 'p', maxConcurrency: 3 })).maxConcurrency, 3);
  assert.equal((await call(4, 'enqueue_task', { id: 'task', projectId: 'p', title: 'queued over MCP' })).status, 'queued');
  decision(ledger, 'd', 'task');
  assert.equal((await call(5, 'answer_decision', { decisionId: 'd', answer: 'accept' })).answerText, 'accept');
  assert.equal((await call(6, 'poll_events', { afterSeq: 0 })).at(-1).eventType, 'decision.answered');
});

test('MCP exposes which registered projects are enabled for automatic dispatch', async (t) => {
  const { port, ledger } = await fixture(t, { autopilotProjects: ['enabled', 'paused', 'not_registered'] });
  const call = async (name: string, args: unknown = {}) => JSON.parse((await http(port, '/mcp', { headers: auth, method: 'POST',
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).body.result.content[0].text);
  for (const id of ['enabled', 'disabled', 'paused']) {
    await call('register_project', { id, name: id, repoPath: '/repo', verifyCommand: 'test' });
  }
  ledger.db.prepare("UPDATE projects SET status = 'paused' WHERE id = 'paused'").run();
  assert.deepEqual((await call('kernel_status')).autopilotProjects, ['enabled']);
  const projects = await call('list_projects') as { id: string; autopilotEnabled: boolean }[];
  assert.deepEqual(Object.fromEntries(projects.map(({ id, autopilotEnabled }) => [id, autopilotEnabled])), {
    disabled: false, enabled: true, paused: false,
  });
});

test('closes only idle tasks through REST and MCP, with reasons and decision cleanup in the ledger', async (t) => {
  const { port, ledger } = await fixture(t);
  const post = (path: string, body?: unknown) => http(port, path, { headers: auth, method: 'POST', body });
  const rpc = (name: string, args: unknown) => post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const state = new TaskStateMachine(ledger);
  assert.equal((await post('/api/projects', { id: 'p', name: 'Close tasks', repoPath: '/repo', verifyCommand: 'test' })).status, 201);
  for (const action of ['cancel', 'fail'] as const) {
    const terminal = action === 'cancel' ? 'cancelled' : 'failed';
    for (const from of ['queued', 'paused', 'needs_decision'] as const) {
      const id = `${action}-${from}`;
      await post('/api/tasks', { id, projectId: 'p', title: id });
      if (from === 'paused') await post(`/api/tasks/${id}/pause`);
      if (from === 'needs_decision') {
        const now = Date.now();
        const task = state.claimTask(id, 'kernel', 60_000, now);
        state.escalateTask(id, { id: `card-${id}`, kind: 'verification_failed', title: 'Review', contextMd: '', question: 'Continue?', options: ['yes'] },
          { ownerId: 'kernel', fencingToken: task.fencingToken, nowMs: now });
      }
      assert.equal((await post(`/api/tasks/${id}/${action}`, { reason: ' ' })).status, 400);
      const reason = 'Owner concluded the task';
      const result = from === 'queued'
        ? JSON.parse((await rpc(`${action}_task`, { taskId: id, reason })).body.result.content[0].text)
        : (await post(`/api/tasks/${id}/${action}`, { reason })).body;
      assert.equal(result.status, terminal);
      assert.equal((await post(`/api/tasks/${id}/${action}`, { reason })).status, 200);
      assert.equal((await post(`/api/tasks/${id}/${action}`, { reason: 'Another reason' })).status, 409);
      const events = ledger.queryEvents({ taskId: id });
      const audit = events.filter((event) => event.eventType === `task.${terminal}`);
      assert.equal(audit.length, 1);
      if (action === 'cancel') {
        const payload = audit[0]!.payload as Record<string, unknown>;
        assert.equal(payload.fromStatus, from);
        assert.equal(payload.toStatus, 'cancelled');
        assert.equal(payload.reason, reason);
        assert.equal(payload.previousFencingToken, result.fencingToken - 1);
        assert.deepEqual(payload.terminatedPids, []);
        assert.equal(payload.lockReleased, false);
        assert.equal(payload.indexLockCleaned, false);
        assert.equal(payload.worktreePreserved, true);
        assert.equal(typeof payload.elapsedMs, 'number');
      } else {
        assert.deepEqual(audit[0]!.payload, { fromStatus: from, toStatus: terminal, reason, previousFencingToken: result.fencingToken - 1 });
      }
      if (from === 'needs_decision') {
        assert.ok(events.some((event) => event.eventType === 'decision.superseded'));
        assert.equal((await post(`/api/decisions/card-${id}/answer`, { answer: 'yes' })).status, 409);
      }
    }
  }
  await post('/api/tasks', { id: 'claimed', projectId: 'p', title: 'Claimed' });
  state.claimTask('claimed', 'kernel', 60_000, Date.now());
  assert.equal((await post('/api/tasks/claimed/fail', { reason: 'Attempt' })).status, 409);
  const cancelledClaimed = await post('/api/tasks/claimed/cancel', { reason: 'Force cancel active claimed task' });
  assert.equal(cancelledClaimed.status, 200);
  assert.equal(cancelledClaimed.body.status, 'cancelled');
  assert.equal(cancelledClaimed.body.lockReleased, true);
  assert.equal(cancelledClaimed.body.leaseOwner, null);
  assert.equal((await post('/api/tasks/unknown/fail', { reason: 'Attempt' })).status, 404);
});

test('pushes live events and replays every disconnected event in sequence across pages and concurrent appends', async (t) => {
  const { ledger, port } = await fixture(t);
  const first = await websocket(port, '/ws?afterSeq=0', auth);
  const separate = new Ledger(ledger.path);
  const publish = (id: string, connection: Ledger = ledger, value = 'done') => connection.appendEvent({
    entityType: 'task', entityId: id, eventId: id, eventType: 'merge.completed', payload: { value },
  });
  try {
    assert.match(first.headers, /^HTTP\/1\.1 101 Switching Protocols/);
    assert.match(first.headers, /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/);
    const value = 'x'.repeat(70_000);
    const published = publish('first', ledger, value);
    const live = await first.client.event();
    assert.deepEqual(live.payload, { value });
    assert.equal(live.seq, published.seq);
    assert.equal(live.eventId, 'first');
    assert.equal(live.eventType, 'merge.completed');
    assert.equal(live.taskId, null);
    first.client.socket.write(masked(9, Buffer.from('ping')));
    assert.deepEqual(await first.client.frame(), { opcode: 10, payload: Buffer.from('ping') });
    const done = once(first.client.socket, 'close');
    first.client.socket.destroy();
    await done;
    const missed = Array.from({ length: 142 }, (_, index) => publish(`missed-${index}`, separate).seq);
    const resumed = await websocket(port, `/ws?afterSeq=${live.seq}`, auth);
    try {
      const later = publish('later', separate).seq;
      const received: number[] = [];
      for (let index = 0; index <= missed.length; index++) received.push((await resumed.client.event()).seq);
      assert.deepEqual(received, [...missed, later]);
      resumed.client.socket.write(masked(8, Buffer.from([3, 232])));
      assert.equal((await resumed.client.frame()).opcode, 8);
    } finally { resumed.client.socket.destroy(); }

    const text = JSON.stringify({ type: 'subscribe', afterSeq: live.seq, pad: 'a'.repeat(70_000) });
    const fragmented = Buffer.concat([masked(1, Buffer.from(text.slice(0, 3500)), false), masked(0, Buffer.from(text.slice(3500)))]);
    const subscribed = await websocket(port, '/ws', auth, fragmented);
    try { assert.equal((await subscribed.client.event()).seq, missed[0]); }
    finally { subscribed.client.socket.destroy(); }
  } finally { first.client.socket.destroy(); separate.close(); }
});

test('persists callback retry across a server restart and reuses the idempotency key', async (t) => {
  const f = await fixture(t);
  const attempts: { key: string; attempt: number }[] = [];
  const receiver: CompletionReceiver = { id: 'receiver', retryDelayMs: 300, async deliver(_, context) {
    attempts.push({ key: context.idempotencyKey, attempt: context.attempt });
    if (context.attempt === 1) throw new Error('transient recipient error');
  } };
  const first = createKernelApiServer({ ledger: f.ledger, token, receivers: [receiver], pollIntervalMs: 10 });
  const check = async (type: string) => {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      if (f.ledger.queryEvents().some(({ eventType }) => eventType === type)) return;
      await delay(10);
    }
    assert.fail(`Expected delivery event ${type}`);
  };
  try {
    f.ledger.appendEvent({ entityType: 'task', entityId: 'fixture', eventType: 'task.completed' });
    await check('notification.delivery_failed');
  } finally { await first.close(); }
  const restarted = createKernelApiServer({ ledger: f.ledger, token, receivers: [receiver], pollIntervalMs: 10 });
  try { await check('notification.delivered'); } finally { await restarted.close(); }
  assert.deepEqual(attempts.map(({ attempt }) => attempt), [1, 2]);
  assert.equal(attempts[0]?.key, attempts[1]?.key);
});

test('HTTP and MCP expose and update project targets without leaking mirror paths into selectors', async (t) => {
  const { port } = await fixture(t);
  const body = { id: 'win', name: 'Windows', repoPath: '/srv/mirror', verifyCommand: 'node --test',
    execution_environment: 'win-local', orca_repo: 'id:host' };
  const registered = await http(port, '/api/projects', { method: 'POST', headers: auth, body });
  assert.equal(registered.status, 201);
  assert.equal(registered.body.execution_environment, 'win-local');
  assert.equal((await http(port, '/api/projects', { headers: auth })).body[0].orca_repo, 'id:host');
  const call = async (name: string, args = {}) => {
    const result = await http(port, '/mcp', { method: 'POST', headers: auth,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
    return JSON.parse(result.body.result.content[0].text);
  };
  assert.equal((await call('kernel_status')).projects[0].execution_environment, 'win-local');
  assert.equal((await call('list_projects'))[0].orca_repo, 'id:host');
  assert.equal((await http(port, '/api/projects/win/target', { method: 'PUT', headers: auth,
    body: { execution_environment: 'win-local', orca_repo: '/srv/mirror' } })).status, 400);
  assert.equal((await http(port, '/api/projects/win/target', { method: 'PUT', headers: auth,
    body: { execution_environment: 'wsl-local' } })).body.orca_repo, null);
  assert.equal((await call('update_project_target', { projectId: 'win', execution_environment: 'win-local',
    orca_repo: 'name:host' })).execution_environment, 'win-local');
});

test('REST and MCP accept scoped contract fields and normalize verifyProfile on enqueue_task', async (t) => {
  const { port } = await fixture(t);
  const post = (path: string, body?: unknown) => http(port, path, { headers: auth, method: 'POST', body });
  const rpc = (method: string, params?: unknown) => post('/mcp', { jsonrpc: '2.0', id: 1, method, params });

  // Scoped contract validation: valid whenPaths/parallelGroup/alwaysFullPaths accepted, invalid rejected.
  const goodProject = await post('/api/projects', {
    id: 'mono', name: 'Mono', repoPath: '/repo', verifyCommand: 'pnpm test',
    contract: {
      alwaysFullPaths: ['packages', 'scripts/'],
      commands: [
        { file: 'pnpm', args: ['run', 'test:web'], whenPaths: ['apps/web/'], parallelGroup: 'tests' },
        { file: 'pnpm', args: ['run', 'test:api'], whenPaths: ['apps/hono-api/'], parallelGroup: 'tests' },
      ],
    },
  });
  assert.equal(goodProject.status, 201);
  assert.deepEqual(goodProject.body.contract.alwaysFullPaths, ['packages', 'scripts/']);
  assert.deepEqual(goodProject.body.contract.commands[0].whenPaths, ['apps/web/']);
  assert.equal(goodProject.body.contract.commands[0].parallelGroup, 'tests');

  const badGroup = await post('/api/projects', {
    id: 'bad-group', name: 'Bad', repoPath: '/repo', verifyCommand: 'test',
    contract: { commands: [{ file: 'pnpm', args: ['test'], parallelGroup: 'bad group!' }] },
  });
  assert.equal(badGroup.status, 400);

  const badWhen = await post('/api/projects', {
    id: 'bad-when', name: 'Bad', repoPath: '/repo', verifyCommand: 'test',
    contract: { commands: [{ file: 'pnpm', args: ['test'], whenPaths: ['../escape'] }] },
  });
  assert.equal(badWhen.status, 400);

  // MCP tools/list exposes verifyProfile enum on enqueue_task.
  const tools = (await rpc('tools/list')).body.result.tools as { name: string; inputSchema: { properties: Record<string, unknown> } }[];
  const enqueueSchema = tools.find((tool) => tool.name === 'enqueue_task')!.inputSchema.properties;
  assert.deepEqual(enqueueSchema.verifyProfile, { type: 'string', enum: ['standard', 'fast'] });

  for (const name of ['enqueue_task', 'submit_request', 'fanout_tasks', 'spawn_subtasks']) {
    assert.deepEqual(tools.find(tool => tool.name === name)!.inputSchema.properties.forceFullVerify, { type: 'boolean' });
  }
  const forced = await post('/api/tasks', { projectId: 'mono', title: 'Full', forceFullVerify: true, spec: { forceFullVerify: false } });
  assert.equal(forced.body.spec.forceFullVerify, true);
  for (const input of [{ forceFullVerify: 'true' }, { spec: { forceFullVerify: 1 } }]) {
    assert.equal((await post('/api/tasks', { projectId: 'mono', title: 'Invalid', ...input })).status, 400);
  }

  // REST + MCP normalize verifyProfile strictly ('fast' stays 'fast', invalid falls back to 'standard').
  const restFast = await post('/api/tasks', { id: 't-rest-fast', projectId: 'mono', title: 'Fast', verifyProfile: 'fast', spec: { goal: 'quick' } });
  assert.equal(restFast.status, 201);
  assert.equal(restFast.body.spec.verifyProfile, 'fast');

  const restInvalid = await post('/api/tasks', { id: 't-rest-bad', projectId: 'mono', title: 'Bad', verifyProfile: 'turbo', spec: {} });
  assert.equal(restInvalid.status, 201);
  assert.equal(restInvalid.body.spec.verifyProfile, 'standard');

  const mcpFast = JSON.parse((await rpc('tools/call', {
    name: 'enqueue_task',
    arguments: { id: 't-mcp-fast', projectId: 'mono', title: 'MCP Fast', forceFullVerify: true, verifyProfile: 'fast', spec: { kind: 'frontend' } },
  })).body.result.content[0].text);
  assert.equal(mcpFast.spec.verifyProfile, 'fast');
  assert.equal(mcpFast.spec.kind, 'frontend');
  assert.equal(mcpFast.spec.forceFullVerify, true);
});

test('REST and MCP enqueue supersede only listed active tasks and audit the replacement', async (t) => {
  const stopped: string[] = [];
  const { port, ledger } = await fixture(t, { hooks: {
    cancelDispatch: async ({ dispatchId }) => { stopped.push(dispatchId); },
  } });
  const post = (path: string, body?: unknown) => http(port, path, { headers: auth, method: 'POST', body });
  const rpc = (method: string, params?: unknown) => post('/mcp', { jsonrpc: '2.0', id: 1, method, params });
  await post('/api/projects', { id: 'p', name: 'Project', repoPath: '/repo', verifyCommand: 'test' });
  const enqueue = (id: string, extra = {}) => post('/api/tasks', { id, projectId: 'p', title: id, ...extra });
  for (const id of ['queued', 'paused', 'running', 'already-cancelled', 'unrelated']) {
    const response = await enqueue(id);
    assert.equal(response.status, 201);
    assert.equal(Object.hasOwn(response.body, 'supersededTaskIds'), false);
  }
  await post('/api/tasks/already-cancelled/cancel');
  const state = new TaskStateMachine(ledger);
  const nowMs = Date.now();
  for (const id of ['running', 'paused']) {
    const { fencingToken } = state.claimTask(id, 'kernel', 60_000, nowMs);
    const guard = { ownerId: 'kernel', fencingToken, nowMs };
    state.transitionTask(id, 'running', guard);
    state.recordExecution(id, { id: `exec-${id}`, dispatchId: `worker-${id}`, provider: 'codex',
      status: 'running', startedAt: nowMs }, guard);
    if (id === 'paused') {
      assert.equal((await post('/api/tasks/paused/pause', { ownerId: 'kernel', fencingToken })).status, 200);
    }
  }

  assert.equal((await enqueue('invalid', { supersedesTaskIds: ['queued', 1] })).status, 400);
  assert.equal((await enqueue('unrelated', { supersedesTaskIds: ['queued'] })).status, 409);
  assert.equal(state.getTask('queued').status, 'queued');
  const response = await enqueue('replacement', {
    supersedesTaskIds: ['running', 'queued', 'paused', 'queued', '', ' ', 'replacement', 'already-cancelled', 'missing'],
  });
  assert.equal(response.status, 201);
  assert.deepEqual(response.body.supersededTaskIds, ['running', 'queued', 'paused']);
  assert.deepEqual(stopped.sort(), ['worker-paused', 'worker-running']);
  for (const id of response.body.supersededTaskIds) {
    assert.equal(state.getTask(id).status, 'cancelled');
    const event = ledger.queryEvents({ taskId: id }).find((entry) => entry.eventType === 'task.cancelled');
    assert.equal((event?.payload as { reason: string }).reason, 'superseded_by:replacement');
  }
  assert.equal(state.getTask('replacement').status, 'queued');
  assert.equal(state.getTask('unrelated').status, 'queued');

  const listed = (await rpc('tools/list')).body.result.tools;
  const schema = listed.find((tool: { name: string }) => tool.name === 'enqueue_task').inputSchema;
  assert.equal(schema.properties.supersedesTaskIds.items.type, 'string');
  assert.equal(schema.required.includes('supersedesTaskIds'), false);
  const mcp = await rpc('tools/call', { name: 'enqueue_task',
    arguments: { id: 'mcp', title: 'MCP replacement', projectId: 'p', supersedesTaskIds: ['replacement'] } });
  assert.deepEqual(JSON.parse(mcp.body.result.content[0].text).supersededTaskIds, ['replacement']);
  assert.equal(state.getTask('replacement').status, 'cancelled');

  const health = await http(port, '/health', { headers: auth });
  assert.ok(health.body.verifyLimits.maxConcurrentVerifyPerProject >= 1);
});

test('MCP list_tasks returns compact summaries by default while GET /api/tasks/:id and get_task return full verdictEvidence', async (t) => {
  const { port, ledger } = await fixture(t);
  const post = (path: string, body?: unknown) => http(port, path, { headers: auth, method: 'POST', body });
  const rpc = (name: string, args: unknown) => post('/mcp', {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  });
  await post('/api/projects', { id: 'p', name: 'Compact', repoPath: '/repo', verifyCommand: 'test' });
  await post('/api/tasks', { id: 't1', projectId: 'p', title: 'Task 1', spec: { goal: 'g1' } });
  await post('/api/tasks', { id: 't2', projectId: 'p', title: 'Task 2', spec: { goal: 'g2' } });

  const largeEvidence = {
    baseCommit: '1111111111111111111111111111111111111111',
    headCommit: '2222222222222222222222222222222222222222',
    verifyProfile: 'fast',
    branch: 'fixture',
    protectedFingerprints: { 'package.json': 'x'.repeat(200_000) },
    checks: [{ id: 'clean_commands', status: 'passed', detail: 'ok' }],
    commands: [
      { file: 'pnpm', args: ['test'], cwd: '.', exitCode: 0, timedOut: false,
        stdoutTail: 'x'.repeat(250_000), stderrTail: 'stderr', passedTestFiles: ['a.test.js'], incompleteTestFiles: ['b.test.js'],
        testRun: { executed: 1, passed: true, runner: 'node', durationMs: 10, failures: [{ file: 'b.test.js', title: 'known' }] } },
      { file: 'pnpm', args: ['build'], cwd: '.', exitCode: 0, timedOut: false, stdoutTail: '', stderrTail: '', skipped: true },
    ],
    review: { status: 'not_run', authorProvider: 'codex', reviewerProvider: 'claude' },
  };
  const state = new TaskStateMachine(ledger);
  for (const id of ['t1', 't2']) {
    const claimed = state.claimTask(id, 'kernel', 60_000, Date.now());
    state.recordVerdict(id, 'verified', largeEvidence, {
      ownerId: 'kernel', fencingToken: claimed.fencingToken, nowMs: Date.now(),
    });
  }

  const { protectedFingerprints, ...metadata } = largeEvidence;
  const projected = {
    ...metadata,
    commands: [
      { file: 'pnpm', args: ['test'], cwd: '.', exitCode: 0, timedOut: false,
        testRun: { executed: 1, passed: true, runner: 'node', durationMs: 10 } },
      { file: 'pnpm', args: ['build'], cwd: '.', exitCode: 0, timedOut: false, skipped: true },
    ],
  };
  const restDefault = await http(port, '/api/tasks?projectId=p', { headers: auth });
  assert.equal(restDefault.status, 200);
  assert.equal(restDefault.body.length, 2);
  assert.deepEqual(restDefault.body[0].verdictEvidence, projected);

  // HTTP GET /api/tasks?compact=true&limit=1 trims verdictEvidence and honors limit.
  const restCompact = await http(port, '/api/tasks?projectId=p&compact=true&limit=1', { headers: auth });
  assert.equal(restCompact.status, 200);
  assert.equal(restCompact.body.length, 1);
  assert.equal(restCompact.body[0].verdictEvidence, null);
  assert.deepEqual(restCompact.body[0].verdictSummary, {
    baseCommit: largeEvidence.baseCommit,
    headCommit: largeEvidence.headCommit,
    verifyProfile: 'fast',
    reviewStatus: 'not_run',
    commandCount: 2,
    skippedCommandCount: 1,
    failedCommandCount: 0,
    failedChecks: [],
  });

  // HTTP GET /api/tasks/:id returns full verdictEvidence (and 404 for unknown).
  const restSingle = await http(port, '/api/tasks/t1', { headers: auth });
  assert.equal(restSingle.status, 200);
  assert.deepEqual(restSingle.body.verdictEvidence, largeEvidence);
  assert.equal((await http(port, '/api/tasks/missing', { headers: auth })).status, 404);

  // MCP list_tasks defaults to compact mode (small payload) and supports limit & includeEvidence.
  const mcpText = (await rpc('list_tasks', { projectId: 'p' })).body.result.content[0].text as string;
  assert.ok(mcpText.length < 4096, `Expected compact MCP list_tasks response, got ${mcpText.length} bytes`);
  const mcpList = JSON.parse(mcpText);
  assert.equal(mcpList.length, 2);
  assert.equal(mcpList[0].verdictEvidence, null);
  assert.equal(mcpList[0].verdictSummary.commandCount, 2);

  const mcpLimited = JSON.parse((await rpc('list_tasks', { projectId: 'p', limit: 1 })).body.result.content[0].text);
  assert.equal(mcpLimited.length, 1);

  const mcpEvidenceList = JSON.parse((await rpc('list_tasks', { projectId: 'p', includeEvidence: true })).body.result.content[0].text);
  assert.deepEqual(mcpEvidenceList[0].verdictEvidence, projected);

  // MCP get_task returns full verdictEvidence for a single task.
  const mcpSingle = JSON.parse((await rpc('get_task', { taskId: 't1' })).body.result.content[0].text);
  assert.equal(mcpSingle.id, 't1');
  assert.deepEqual(mcpSingle.verdictEvidence, largeEvidence);
});

test('task list caches terminal details per mode and refreshes them when the task version changes', async (t) => {
  const { ledger } = await fixture(t);
  const service = new KernelApiService(ledger);
  service.enqueueTask({ id: 'cached', title: 'Cached' });
  ledger.db.prepare(`INSERT INTO executions (id,task_id,fencing_token,provider,status,started_at,finished_at)
    VALUES ('completed','cached',1,'codex','completed',1,2)`).run();
  ledger.appendEvent({ entityType: 'execution', entityId: 'completed', taskId: 'cached',
    fencingToken: 1, eventType: 'execution.progress', ts: 1, payload: {} });
  const update = ledger.db.prepare(`UPDATE tasks SET status=?, fencing_token=?, updated_at=?, verdict_evidence_json=?
    WHERE id='cached'`);
  const setTask = (status: string, token: number, updatedAt: number, headCommit: string) =>
    update.run(status, token, updatedAt, JSON.stringify({ headCommit }));
  setTask('done', 2, 3, 'first');
  assert.deepEqual(service.getTask('cached').verdictEvidence, { headCommit: 'first' });
  const prepare = t.mock.method(ledger.db, 'prepare');
  const read = (compact = false) => service.listTasks({ compact })[0]!;
  const assertReads = (count: number, eventCount: number) => {
    const queries = prepare.mock.calls.map(({ arguments: [sql] }) => sql);
    assert.equal(queries.filter((sql) => /verdict_evidence_json/.test(sql)).length, count);
    assert.equal(queries.filter((sql) => /LEFT JOIN executions/.test(sql)).length, count);
    assert.equal(queries.filter((sql) => /FROM events/.test(sql)).length, eventCount);
    prepare.mock.resetCalls();
  };

  const first = read();
  assert.deepEqual(first.verdictEvidence, { headCommit: 'first' });
  assert.equal(first.executionHealth?.executionId, 'completed');
  assertReads(1, 1);
  assert.deepEqual(read(), first);
  assertReads(0, 0);

  const compact = read(true);
  assert.equal(compact.verdictEvidence, null);
  assert.equal((compact.verdictSummary as { headCommit: string }).headCommit, 'first');
  assert.deepEqual(compact.executionHealth, first.executionHealth);
  assertReads(1, 1);
  assert.deepEqual(read(true), compact);
  assert.deepEqual(read(), first);
  assertReads(0, 0);

  setTask('failed', 2, 3, 'new-status');
  assert.deepEqual(read().verdictEvidence, { headCommit: 'new-status' });
  assertReads(1, 1);
  setTask('failed', 3, 3, 'new-fence');
  const fenced = read();
  assert.deepEqual(fenced.verdictEvidence, { headCommit: 'new-fence' });
  assert.equal(fenced.executionHealth, null);
  assertReads(1, 0);
  setTask('failed', 3, 4, 'new-timestamp');
  assert.deepEqual(read().verdictEvidence, { headCommit: 'new-timestamp' });
  assertReads(1, 0);
  assert.equal((read(true).verdictSummary as { headCommit: string }).headCommit, 'new-timestamp');
  assertReads(1, 0);

  setTask('queued', 3, 5, 'still-mutable');
  read();
  read();
  assertReads(1, 0);

  // The reconciler may settle a worker after the task has already reached a terminal state.
  setTask('cancelled', 2, 6, 'cancelled');
  ledger.db.prepare("UPDATE executions SET status='running', dispatch_id='author', finished_at=NULL WHERE id='completed'").run();
  assert.equal(read().executionHealth?.health, 'unknown');
  assertReads(1, 1);
  assert.equal(new TaskStateMachine(ledger).reconcileLostExecution(
    { taskId: 'cached', executionId: 'completed', fencingToken: 1, dispatchId: 'author' },
    'reconciled_lost', { orcaState: 'exited' }, 6), true);
  prepare.mock.resetCalls();
  const settled = read();
  assert.equal(settled.executionHealth?.health, 'exited');
  assertReads(1, 1);
  assert.deepEqual(read(), settled);
  assertReads(0, 0);
});

test('idle task list snapshots skip the table scan and refresh on local and external writes', async (t) => {
  const { ledger } = await fixture(t);
  const service = new KernelApiService(ledger);
  const prepare = t.mock.method(ledger.db, 'prepare');
  const list = (filter: Record<string, unknown>, expectedScans: number) => {
    prepare.mock.resetCalls();
    const result = service.listTasks(filter);
    assert.equal(prepare.mock.calls.filter(({ arguments: [sql] }) => /ORDER BY priority DESC,queue_order/.test(sql)).length,
      expectedScans);
    return result;
  };
  assert.deepEqual(list({}, 1), []);
  assert.deepEqual(list({ compact: '0' }, 0), []);
  service.enqueueTask({ id: 'idle', title: 'Idle task', spec: { goal: 'Original goal' } });
  const original = list({}, 1);
  assert.equal(original[0]?.id, 'idle');
  assert.deepEqual(list({}, 0), original);
  (original[0]!.spec as { goal: string }).goal = 'Caller mutation';
  assert.equal((list({}, 0)[0]!.spec as { goal: string }).goal, 'Original goal');
  assert.deepEqual(list({ status: 'done' }, 1), []);
  assert.deepEqual(list({ status: 'done' }, 0), []);

  ledger.db.exec(`UPDATE tasks SET status='done', verdict_evidence_json='{"headCommit":"initial"}' WHERE id='idle'`);
  assert.deepEqual(list({}, 1)[0]?.verdictEvidence, { headCommit: 'initial' });
  ledger.db.exec(`UPDATE tasks SET verdict_evidence_json='{"headCommit":"local"}' WHERE id='idle'`);
  assert.deepEqual(list({}, 1)[0]?.verdictEvidence, { headCommit: 'local' });
  const secondConnection = new DatabaseSync(ledger.path);
  try {
    secondConnection.exec(`UPDATE tasks SET verdict_evidence_json='{"headCommit":"external"}' WHERE id='idle'`);
    assert.deepEqual(list({}, 1)[0]?.verdictEvidence, { headCommit: 'external' });
    assert.deepEqual(list({}, 0)[0]?.verdictEvidence, { headCommit: 'external' });
  } finally {
    secondConnection.close();
  }

  ledger.db.exec('BEGIN');
  try {
    ledger.db.exec(`UPDATE tasks SET verdict_evidence_json='{"headCommit":"uncommitted"}' WHERE id='idle'`);
    assert.deepEqual(list({}, 1)[0]?.verdictEvidence, { headCommit: 'uncommitted' });
  } finally {
    ledger.db.exec('ROLLBACK');
  }
  assert.deepEqual(list({}, 1)[0]?.verdictEvidence, { headCommit: 'external' });
});

test('task lists recompute health as time advances for claimed and running tasks without ledger writes', async (t) => {
  const { ledger } = await fixture(t);
  const service = new KernelApiService(ledger);
  const state = new TaskStateMachine(ledger);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  service.enqueueTask({ id: 'leased', title: 'Leased task' });
  assert.equal(service.listTasks({})[0]?.status, 'queued');
  state.claimTask('leased', 'fixture', 100, now);
  const health = () => service.listTasks({})[0]?.executionHealth?.health;
  assert.equal(health(), 'unknown');
  now += 100;
  assert.equal(health(), 'heartbeat_expired');

  state.reclaimExpiredLeases(now);
  const lease = state.claimTask('leased', 'fixture', 30 * 60_000, now);
  const guard = { ownerId: 'fixture', fencingToken: lease.fencingToken, nowMs: now };
  state.recordExecution('leased', { id: 'author', provider: 'codex', status: 'running', dispatchId: 'author', startedAt: now }, guard);
  state.transitionTask('leased', 'running', guard);
  assert.equal(health(), 'unknown');
  now += 20 * 60_000;
  assert.equal(health(), 'report_stale');
});

test('task list batches DAG dependencies with the same states and ordering as task detail', async (t) => {
  const { ledger } = await fixture(t);
  const service = new KernelApiService(ledger);
  for (const id of ['a-failed', 'b-done', 'c-pending', 'all', 'any', 'blocked', 'none', 'soft']) {
    service.enqueueTask({ id, title: id });
  }
  ledger.db.exec(`UPDATE tasks SET status='done' WHERE id='b-done';
    UPDATE tasks SET status='failed' WHERE id='a-failed';
    UPDATE tasks SET status='paused' WHERE id='blocked';`);
  addTaskEdges(ledger.db, [
    { fromTaskId: 'c-pending', toTaskId: 'all', kind: 'depends_on', joinPolicy: 'all' },
    { fromTaskId: 'a-failed', toTaskId: 'all', kind: 'depends_on', joinPolicy: 'all' },
    { fromTaskId: 'a-failed', toTaskId: 'any', kind: 'depends_on', joinPolicy: 'all' },
    { fromTaskId: 'b-done', toTaskId: 'any', kind: 'depends_on', joinPolicy: 'any' },
    { fromTaskId: 'a-failed', toTaskId: 'blocked', kind: 'depends_on', joinPolicy: 'all' },
    { fromTaskId: 'a-failed', toTaskId: 'soft', kind: 'soft_depends', joinPolicy: 'all' },
  ]);
  const dag = ({ blockedBy, dagStatus }: ReturnType<KernelApiService['getTask']>) =>
    ({ blockedBy, ...(dagStatus ? { dagStatus } : {}) });
  const prepare = t.mock.method(ledger.db, 'prepare');
  const listed = service.listTasks({ compact: true });
  assert.equal(prepare.mock.calls.filter(({ arguments: [sql] }) => /FROM task_edges/.test(sql)).length, 1);
  for (const task of listed) assert.deepEqual(dag(task), dag(service.getTask(String(task.id))));
  assert.deepEqual(dag(listed.find((task) => task.id === 'all')!),
    { blockedBy: ['a-failed', 'c-pending'], dagStatus: 'waiting' });
  assert.deepEqual(dag(listed.find((task) => task.id === 'blocked')!), { blockedBy: ['a-failed'], dagStatus: 'blocked' });
  for (const id of ['any', 'none', 'soft']) assert.deepEqual(dag(listed.find((task) => task.id === id)!), { blockedBy: [] });
});

test('registerProject reads policy defaultProjectConcurrency and PUT /api/policy broadcasts eventHub and invokes hook', async (t) => {
  const updatedPolicies: number[] = [];
  const { port } = await fixture(t, {
    hooks: { policyUpdated: (policy) => { updatedPolicies.push(policy.defaultProjectConcurrency); } },
  });
  const post = (path: string, body?: unknown) => http(port, path, { headers: auth, method: 'POST', body });
  const put = (path: string, body: unknown) => http(port, path, { headers: auth, method: 'PUT', body });

  // Built-in defaultPolicy has defaultProjectConcurrency = 2.
  const pDefault = await post('/api/projects', { id: 'p-default', repoPath: '/repo-default', verifyCommand: 'test' });
  assert.equal(pDefault.status, 201);
  assert.equal(pDefault.body.maxConcurrency, 2);

  // Connect WebSocket subscriber before policy update to verify eventHub broadcast.
  const ws = await websocket(port, '/ws?afterSeq=0', auth);
  assert.match(ws.headers, /^HTTP\/1\.1 101 Switching Protocols/);
  t.after(() => ws.client.socket.destroy());
  assert.equal((await ws.client.event()).eventType, 'project.registered');

  const updated = await put('/api/policy', { defaultProjectConcurrency: 4, reason: 'raise default concurrency' });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.defaultProjectConcurrency, 4);
  assert.deepEqual(updatedPolicies, [4]);
  const wsPolicyEvent = await ws.client.event();
  assert.equal(wsPolicyEvent.eventType, 'policy.updated');

  // Newly registered project without explicit maxConcurrency inherits updated policy default (4).
  const pPolicy = await post('/api/projects', { id: 'p-policy', repoPath: '/repo-policy', verifyCommand: 'test' });
  assert.equal(pPolicy.status, 201);
  assert.equal(pPolicy.body.maxConcurrency, 4);

  // Explicit maxConcurrency still takes precedence over policy default.
  const pExplicit = await post('/api/projects', { id: 'p-explicit', repoPath: '/repo-explicit', verifyCommand: 'test', maxConcurrency: 1 });
  assert.equal(pExplicit.status, 201);
  assert.equal(pExplicit.body.maxConcurrency, 1);
});

test('POST /api/autopilot/trigger enforces bearer auth and invokes the trigger hook', async (t) => {
  let triggers = 0;
  const f1 = await fixture(t, { hooks: { triggerAutopilot: () => { triggers += 1; } } });
  assert.equal((await http(f1.port, '/api/autopilot/trigger', { method: 'POST' })).status, 401);
  assert.equal(triggers, 0);

  const emptyBody = await http(f1.port, '/api/autopilot/trigger', { method: 'POST', headers: auth });
  assert.equal(emptyBody.status, 200);
  assert.equal(emptyBody.body.ok, true);
  assert.equal(emptyBody.body.triggered, true);
  assert.equal(triggers, 1);

  const withReason = await http(f1.port, '/api/autopilot/trigger', {
    method: 'POST', headers: auth, body: { reason: 'model-config-saved' },
  });
  assert.equal(withReason.status, 200);
  assert.equal(withReason.body.ok, true);
  assert.equal(withReason.body.triggered, true);
  assert.equal(withReason.body.reason, 'model-config-saved');
  assert.equal(triggers, 2);

  // Without a registered triggerAutopilot hook, endpoint still succeeds and reports triggered: false.
  const f2 = await fixture(t);
  const idle = await http(f2.port, '/api/autopilot/trigger', { method: 'POST', headers: auth });
  assert.equal(idle.status, 200);
  assert.equal(idle.body.ok, true);
  assert.equal(idle.body.triggered, false);
});

test('/health exposes schedulerLimits including global coding occupancy and backpressure status', async (t) => {
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-api-limits-'));
  const ledger = new ObservableLedger(join(root, 'ledger.sqlite'));
  const scheduler = new Scheduler(ledger, { maxGlobalCoding: 3, maxPerProvider: 3, maxPendingReview: 2 });
  const api = createKernelApiServer({ ledger, scheduler, token, pollIntervalMs: 10 });
  const { port } = await api.listen();
  t.after(async () => { await api.close(); ledger.close(); rmSync(root, { recursive: true }); });
  const post = (path: string, body?: unknown) => http(port, path, { headers: auth, method: 'POST', body });
  const get = (path: string) => http(port, path, { headers: auth });

  const initial = await get('/health');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.body.schedulerLimits, {
    activeCoding: 0,
    maxGlobalCoding: 3,
    maxPerProvider: 3,
    pendingReviewCount: 0,
    maxPendingReview: 2,
    backpressurePaused: false,
  });

  await post('/api/projects', { id: 'p', name: 'Limits', repoPath: '/repo', verifyCommand: 'test', maxConcurrency: 3 });
  await post('/api/tasks', { id: 't1', projectId: 'p', title: 'Task 1', spec: { provider: 'codex' } });
  const state = new TaskStateMachine(ledger);
  state.claimTask('t1', 'kernel-autopilot', 60_000, Date.now());

  const activeHealth = await get('/health');
  assert.equal(activeHealth.body.schedulerLimits.activeCoding, 1);
  assert.equal(activeHealth.body.schedulerLimits.backpressurePaused, false);

  decision(ledger, 'd1', 't1');
  decision(ledger, 'd2', null);
  const pausedHealth = await get('/health');
  assert.deepEqual(pausedHealth.body.schedulerLimits, {
    activeCoding: 1,
    maxGlobalCoding: 3,
    maxPerProvider: 3,
    pendingReviewCount: 2,
    maxPendingReview: 2,
    backpressurePaused: true,
  });
});

test('outbox health, authenticated listing and dead-only single and bulk replay match the queue contract', async t => {
  const { ledger, port } = await fixture(t, {}, { KERNEL_NOTIFY_TARGET: 'bot:demo' });
  const get = (path: string) => http(port, path, { headers: auth });
  const post = (path: string, body?: unknown) => http(port, path, { method: 'POST', headers: auth, body });
  for (const path of ['/api/health', '/api/outbox', '/api/outbox/1/replay', '/api/outbox/replay-dead']) {
    assert.equal((await http(port, path, { method: path.includes('replay') ? 'POST' : 'GET' })).status, 401);
  }
  const health = (await get('/api/health')).body;
  assert.equal(health.status, 'ok');
  assert.deepEqual(health.outbox, { enabled: true, pendingCount: 0, sendingCount: 0, deadCount: 0,
    oldestPendingAgeMs: 0, lastError: null, lastErrorCode: null, lastSuccessAt: null });
  assert.deepEqual(health.outbox, (await get('/health')).body.outbox);

  const state = new TaskStateMachine(ledger);
  const now = Date.now();
  for (const id of ['old', 'second', 'third', 'fourth', 'new']) {
    assert.equal((await post('/api/tasks', { id, title: id })).status, 201);
    state.completeDirectTask(id, { nowMs: id === 'old' ? now - 60_000 : now });
  }
  const [sending, ...failed] = ledger.outbox.claim(now, 4);
  for (const row of failed) ledger.outbox.fail(row, 'CONFIG_ERROR', '配置无效', now, null);
  const summary = (await get('/api/health')).body.outbox;
  assert.equal(summary.pendingCount, 1);
  assert.equal(summary.sendingCount, 1);
  assert.equal(summary.deadCount, 3);
  assert.ok(summary.oldestPendingAgeMs >= 60_000);
  assert.equal(summary.lastErrorCode, 'CONFIG_ERROR');
  assert.equal(summary.lastError, '配置无效');
  const listing = await get('/api/outbox?status=pending,sending,dead&limit=50');
  assert.equal(listing.status, 200);
  assert.equal(listing.body.summary.deadCount, 3);
  assert.equal(listing.body.items.length, 5);
  assert.deepEqual(Object.keys(listing.body.items[0]).sort(), [
    'id', 'eventId', 'entityKey', 'eventType', 'target', 'channel', 'dedupeKey', 'status', 'attempts',
    'maxAttempts', 'nextAttemptAt', 'claimedAt', 'lastError', 'lastErrorCode', 'createdAt', 'sentAt',
    'taskId', 'projectId', 'decisionId', 'title', 'supersededReason',
  ].sort());
  assert.equal((await get('/api/outbox?status=dead&limit=1')).body.items.length, 1);
  assert.equal((await get('/api/outbox?status=bogus')).status, 400);
  assert.equal((await get('/api/outbox?limit=0')).status, 400);
  assert.equal((await post('/api/outbox/999/replay')).status, 404);
  assert.equal((await post(`/api/outbox/${sending!.id}/replay`)).status, 409);
  const dead = (await get('/api/outbox?status=dead')).body.items;
  const { id, eventId, dedupeKey } = dead[0];
  ledger.db.exec("UPDATE notification_outbox SET target='invalid' WHERE status='dead'");
  let wakes = 0;
  ledger.outbox.notify = () => { wakes++; };
  assert.deepEqual((await post(`/api/outbox/${id}/replay`)).body, { ok: true, replayed: 1, ids: [id] });
  assert.equal((await post(`/api/outbox/${id}/replay`)).status, 409);
  const reset = (await get('/api/outbox?status=pending')).body.items.find((item: { id: number }) => item.id === id);
  assert.equal(reset.target, 'bot:demo');
  assert.equal(reset.eventId, eventId);
  assert.equal(reset.dedupeKey, dedupeKey);
  assert.equal(reset.attempts, 0);
  assert.ok(Date.parse(reset.nextAttemptAt) >= now);
  assert.deepEqual([reset.claimedAt, reset.lastError, reset.lastErrorCode], [null, null, null]);
  const batch = '/api/outbox/replay-dead';
  assert.equal((await post(batch, { ids: ['x'] })).status, 400);
  assert.equal((await post(batch, { ids: [] })).body.replayed, 0);
  assert.deepEqual((await post('/api/outbox/replay', { ids: [id, dead[1].id], limit: 1 })).body,
    { ok: true, replayed: 1, ids: [dead[1].id] });
  assert.deepEqual((await post(batch)).body, { ok: true, replayed: 1, ids: [dead[2].id] });
  assert.equal(wakes, 3);
  assert.equal(ledger.db.prepare("SELECT count(*) AS n FROM notification_outbox WHERE target='invalid'").get()?.n, 0);
  assert.equal((await get('/api/health')).body.outbox.deadCount, 0);
  const projectId = String(ledger.db.prepare('SELECT project_id FROM tasks WHERE id=?').get('old')!.project_id);
  for (let i = 0; i < 201; i++) {
    const id = 'bulk-' + i;
    state.enqueue({ id, projectId, title: id, spec: '{}', priority: 0, maxRework: 1 }, now);
    state.completeDirectTask(id, { nowMs: now });
  }
  assert.equal((await get('/api/outbox')).body.items.length, 50);
  assert.equal((await get('/api/outbox?limit=300')).body.items.length, 200);
});

test('single and bulk replay reject invalid current destinations before mutating dead letters', async t => {
  const { ledger, port } = await fixture(t, {}, { KERNEL_NOTIFY_TARGET: 'bad target' });
  const post = (path: string, body?: unknown) => http(port, path, { method: 'POST', headers: auth, body });
  const state = new TaskStateMachine(ledger);
  for (const id of ['one', 'two']) {
    assert.equal((await post('/api/tasks', { id, title: id })).status, 201);
    state.completeDirectTask(id);
  }
  for (const row of ledger.outbox.claim(Date.now(), 2)) {
    ledger.outbox.fail(row, 'TIMEOUT', '投递超时', Date.now(), null);
  }
  ledger.db.exec("UPDATE notification_outbox SET target='bot:demo' WHERE status='dead'");
  const before = ledger.outbox.list(['dead'], 10);
  assert.equal(before.length, 2);
  let wakes = 0;
  ledger.outbox.notify = () => { wakes++; };
  const single = '/api/outbox/' + before[0]!.id + '/replay';
  for (const path of [single, '/api/outbox/replay', '/api/outbox/replay-dead']) {
    for (const body of [undefined, { useCurrentTarget: true }]) {
      const response = await post(path, body);
      assert.equal(response.status, 400);
      assert.match(response.body.error, /INVALID_TARGET/);
    }
    assert.equal((await post(path, { useCurrentTarget: 'false' })).status, 400);
  }
  assert.equal(wakes, 0);
  assert.deepEqual(ledger.outbox.list(['dead'], 10), before);
  assert.equal((await post(single, { useCurrentTarget: false })).body.replayed, 1);
  assert.equal((await post('/api/outbox/replay', { useCurrentTarget: false })).body.replayed, 1);
  assert.deepEqual(ledger.outbox.list(['pending'], 10).map(row => row.target), ['bot:demo', 'bot:demo']);
});
async function awaitIntake(port: number, id: string, status: string) {
  const until = Date.now() + 3000;
  for (;;) {
    const result = await http(port, '/api/intake/' + id, { headers: auth });
    if (result.body.thread?.status === status) return result.body;
    if (Date.now() >= until) assert.fail(JSON.stringify(result.body));
    await delay(10);
  }
}

test('ADR-25 accepts concurrent intake while eight classifiers are suspended and ignores stale answers', async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const { port, ledger } = await fixture(t, { classifier: async context => {
    calls++;
    assert.ok(context.recentMessages.length <= 20);
    assert.equal(context.digest.online, true);
    await gate;
    return 'readonly_fast';
  } });
  const receive = (text: string, threadId?: string) => http(port, '/api/intake', { method: 'POST', headers: auth, body: { text, threadId } });
  assert.equal((await http(port, '/api/intake')).status, 401);
  assert.equal((await http(port, '/api/intake/stream')).status, 401);
  assert.equal((await http(port, '/api/digest')).status, 401);
  assert.equal((await receive(' ')).status, 400);
  const all = await Promise.all(Array.from({ length: 12 }, (_, i) => receive('question ' + i)));
  for (const { status, body } of all) {
    assert.equal(status, 202);
    assert.equal(body.thread.status, 'received');
    assert.equal(body.message.role, 'user');
  }
  assert.equal(new Set(all.map(r => r.body.thread.id)).size, 12);
  for (let i = 0; calls < 8 && i < 100; i++) await delay(5);
  assert.equal(calls, 8);
  const busy = (await http(port, '/api/intake?status=triaging', { headers: auth })).body.threads;
  assert.equal(busy.length, 8);
  await receive('查看进度', busy[0].id);
  release();
  const complete = await awaitIntake(port, busy[0].id, 'done');
  assert.equal(complete.thread.lane, 'instant');
  assert.equal(complete.messages.length, 3);
  for (const r of all) if (r.body.thread.id !== busy[0].id) await awaitIntake(port, r.body.thread.id, 'running');
  assert.equal(ledger.db.prepare('SELECT count(*) AS n FROM tasks').get()?.n, 11);
});

test('ADR-25 coalesces pending source messages, steers active work, streams committed replies and reopens', async t => {
  const sent: string[] = [];
  const { port, ledger } = await fixture(t, { hooks: { deliverSteer: async request => {
    sent.push(request.mode + ' ' + request.message);
    return { delivered: true };
  } } });
  const client = request({ host: 'localhost', family: 4, port, path: '/api/intake/stream', headers: auth });
  client.end();
  const [res] = await once(client, 'response');
  assert.match(res.headers['content-type'], /^text\/event-stream/);
  let stream = '';
  res.on('data', (chunk: Buffer) => { stream += chunk.toString(); });
  const post = (body: object, path = '/api/intake') => http(port, path, { method: 'POST', headers: auth, body });
  const first = await post({ text: '排查日志', coalesceWindowMs: 150, attachments: ['a.log'] });
  const id = first.body.thread.id;
  const second = await post({ text: '关注超时', coalesceWindowMs: 150 });
  assert.equal(second.body.thread.id, id);
  assert.equal(second.body.coalesced, true);
  const other = await post({ text: '待办', source: 'mobile', coalesceWindowMs: 150 });
  assert.notEqual(other.body.thread.id, id);
  const { thread } = await awaitIntake(port, id, 'running');
  assert.equal(thread.taskStatus, 'queued');
  const taskId = thread.linkedTaskId;
  const task = ledger.db.prepare('SELECT project_id,spec_json FROM tasks WHERE id=?').get(taskId)!;
  const spec = JSON.parse(String(task.spec_json));
  assert.equal(task.project_id, 'adhoc');
  assert.deepEqual([spec.workflowMode, spec.verifyProfile, spec.executionProfile, spec.workspaceKind],
    ['v0_direct','fast','readonly_fast','scratch']);
  assert.match(spec.goal, /关注超时/);
  assert.deepEqual(spec.attachments, ['a.log']);
  const state = new TaskStateMachine(ledger);
  const { fencingToken } = state.claimTask(taskId, 'owner', 60_000, Date.now());
  const lease = { ownerId: 'owner', fencingToken };
  const append = '/api/intake/' + id + '/append';
  assert.equal((await post({ text: '补充' }, append)).status, 202);
  assert.equal(ledger.db.prepare("SELECT count(*) AS n FROM signals WHERE kind='steer'").get()?.n, 1);
  state.recordExecution(taskId, { id: 'dispatch', provider: 'fixture', dispatchId: 'live', status: 'running', startedAt: Date.now() }, lease);
  state.transitionTask(taskId, 'running', lease);
  await post({ text: '第二条', attachments: ['b.log'] }, append);
  assert.deepEqual(sent, ['steer 第二条\nb.log']);
  ledger.appendEvent({ entityType: 'decision', entityId: 'd', taskId, eventType: 'decision.opened', payload: { title: '确认范围' } });
  const waiting = await awaitIntake(port, id, 'running');
  assert.match(waiting.thread.summaryMd, /确认范围/);
  state.completeDirectTask(taskId, { ...lease, summary: { report: '已定位' } });
  const closed = await awaitIntake(port, id, 'done');
  assert.equal(closed.thread.summaryMd, '已定位');
  assert.equal(closed.messages.filter((m: { content: string }) => m.content === '已定位').length, 1);
  assert.ok(closed.thread.finishedAt);
  assert.equal((await post({ text: '再看日志' }, append)).body.thread.status, 'triaging');
  const next = await awaitIntake(port, id, 'running');
  assert.notEqual(next.thread.linkedTaskId, taskId);
  assert.match(String(ledger.db.prepare('SELECT spec_json FROM tasks WHERE id=?').get(next.thread.linkedTaskId)?.spec_json), /已定位/);
  state.forceCancelTask(next.thread.linkedTaskId, { reason: 'cancelled', receipt: {
    terminatedPids: [], indexLockCleaned: false, worktreePreserved: true, elapsedMs: 0,
  } });
  await awaitIntake(port, id, 'failed');
  for (let i = 0; !stream.includes('event: intake.failed') && i < 100; i++) await delay(5);
  for (const event of ['created','updated','completed','failed']) assert.ok(stream.includes('event: intake.' + event));
  client.destroy();
});

test('ADR-25 digest filters live SQLite state, caps history and exposes MCP intake tools and guarded routing', async t => {
  const { port, ledger, api } = await fixture(t);
  const service = new KernelApiService(ledger);
  service.registerProject({ id: 'sample', name: '示例项目', repoPath: process.cwd(), verifyCommand: 'test' });
  api.policyStore.update({ microFast: { enabled: true, projects: ['sample'] } });
  const state = new TaskStateMachine(ledger);
  for (let i = 0; i < 31; i++) {
    service.enqueueTask({ id: String(i), projectId: 'sample', title: 'history' });
    state.completeDirectTask(String(i));
  }
  service.enqueueTask({ title: 'other' });
  const rpc = async (name: string, args: unknown) => {
    const result = await http(port, '/mcp', { headers: auth, method: 'POST', body: {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    } });
    return JSON.parse(result.body.result.content[0].text);
  };
  assert.equal((await rpc('kernel_digest', {})).recentFinished.length, 8);
  const input = await rpc('intake_message', { text: '示例项目修改一处文案' });
  assert.equal((await awaitIntake(port, input.thread.id, 'running')).thread.lane, 'micro_code');
  assert.equal((await rpc('list_intake', { threadId: input.thread.id })).thread.projectId, 'sample');
  const guarded = await rpc('intake_message', { text: '重构并发版', projectId: 'sample' });
  const job = (await awaitIntake(port, guarded.thread.id, 'running')).thread;
  assert.equal(job.lane, 'guarded');
  assert.equal(ledger.db.prepare("SELECT json_extract(spec_json,'$.workflowMode') AS mode FROM tasks WHERE id=?")
    .get(job.linkedTaskId)?.mode, 'v2_guarded');
  const result = (await http(port, '/api/digest?project=sample&recent=100', { headers: auth })).body;
  assert.equal(result.counts.done, 31);
  assert.equal(result.activeTasks.length, 2);
  assert.equal(result.activeIntakeThreads.length, 2);
  assert.equal(result.recentFinished.length, 30);
  assert.equal(result.status, 'ok');
  const instant = await rpc('intake_message', { text: '当前进度？', projectId: 'sample' });
  assert.match((await awaitIntake(port, instant.thread.id, 'done')).thread.summaryMd, /2 项未结任务/);
});

test('ADR-25 ordinary code keeps ADR-23 routing while explicit risky changes force guarded verification', async t => {
  const { port, ledger, api } = await fixture(t);
  new KernelApiService(ledger).registerProject({ id: 'sample', repoPath: process.cwd(), name: '示例', verifyCommand: 'test' });
  const route = async (text: string) => {
    const result = await http(port, '/api/intake', { method: 'POST', headers: auth, body: { text, projectId: 'sample' } });
    const { thread } = await awaitIntake(port, result.body.thread.id, 'running');
    const spec = JSON.parse(String(ledger.db.prepare('SELECT spec_json FROM tasks WHERE id=?').get(thread.linkedTaskId)?.spec_json));
    return [thread.lane, spec.workflowMode];
  };
  assert.deepEqual(await route('修一下为什么报错'), ['guarded', 'v1_standard']);
  assert.deepEqual(await route('修改按钮颜色'), ['guarded', 'v1_standard']);
  api.policyStore.update({ microFast: { enabled: true } });
  assert.deepEqual(await route('修改按钮颜色'), ['micro_code', 'v1_standard']);
  for (const word of ['重构','发版','发布','部署','迁移','删除','大改','权限','支付','安全修复','通宵','全量',
    'refactor','deploy','RELEASE','delete','migrate']) {
    assert.deepEqual(await route(word + ' 修改一处文案'), ['guarded', 'v2_guarded'], word);
  }
});

test('ADR-25 natural questions and unknown requests without a project go to read-only scratch, writes require a project', async t => {
  const { port, ledger } = await fixture(t);
  const send = async (text: string, status: string) => {
    const result = await http(port, '/api/intake', { method: 'POST', headers: auth, body: { text } });
    return (await awaitIntake(port, result.body.thread.id, status)).thread;
  };
  for (const text of ['帮我查一下为什么按钮点不动','看看这个报错怎么回事','总结一下','how to check it','请帮个忙']) {
    const thread = await send(text, 'running');
    assert.equal(thread.lane, 'readonly_fast');
    const row = ledger.db.prepare('SELECT project_id,spec_json FROM tasks WHERE id=?').get(thread.linkedTaskId)!;
    assert.equal(row.project_id, 'adhoc');
    assert.equal(JSON.parse(String(row.spec_json)).executionProfile, 'readonly_fast');
  }
  assert.equal((await send('看看当前进度', 'done')).lane, 'instant');
  const write = await send('修一下为什么报错', 'failed');
  assert.match(write.errorText, /请指定/);
  assert.equal(write.linkedTaskId, null);
});

test('ADR-25 follow-ups inherit only a recent same-source project and prefer explicit mentions', async t => {
  const { port, ledger } = await fixture(t);
  const service = new KernelApiService(ledger);
  for (const [id, name] of [['alpha', '示例甲'], ['beta', '示例乙']] as const) {
    service.registerProject({ id, name, repoPath: process.cwd(), verifyCommand: 'test' });
  }
  const send = async (text: string, source = 'desktop', status = 'running') => {
    const result = await http(port, '/api/intake', { method: 'POST', headers: auth, body: { text, source } });
    return (await awaitIntake(port, result.body.thread.id, status)).thread;
  };
  await send('示例乙 修改按钮');
  await send('示例甲 修改按钮');
  await send('示例乙 修改按钮', 'mobile');
  const follow = await send('把刚才那个再改一下');
  assert.equal(follow.projectId, 'alpha');
  assert.equal(ledger.db.prepare('SELECT project_id FROM tasks WHERE id=?').get(follow.linkedTaskId)?.project_id, 'alpha');
  assert.equal((await send('继续修改示例乙')).projectId, 'beta');
  assert.equal((await send('看看这个报错怎么回事')).lane, 'readonly_fast');
  assert.equal((await send('修一下', 'desktop', 'failed')).projectId, null);
  ledger.db.prepare('UPDATE intake_threads SET updated_at=? WHERE source=?').run(Date.now() - 601_000, 'desktop');
  assert.equal((await send('继续修改', 'desktop', 'failed')).projectId, null);
});

test('ADR-25 queued and rework additions are atomic, preserve task settings and never send live signals', async t => {
  const { port, ledger } = await fixture(t);
  const post = (body: object, path = '/api/intake') => http(port, path, { method: 'POST', headers: auth, body });
  const first = await post({ text: '查一下日志', attachments: ['first.log'] });
  const id = first.body.thread.id;
  const { thread } = await awaitIntake(port, id, 'running');
  const task = thread.linkedTaskId;
  const spec = () => JSON.parse(String(ledger.db.prepare('SELECT spec_json FROM tasks WHERE id=?').get(task)?.spec_json));
  const initial = spec();
  const append = '/api/intake/' + id + '/append';
  const queued = await post({ text: '补充 "a" 与换行\n细节', attachments: ['first.log','next.log'] }, append);
  assert.equal(queued.status, 202);
  assert.deepEqual(spec(), { ...initial, goal: initial.goal + '\n[user] 补充 "a" 与换行\n细节', attachments: ['first.log','next.log'] });
  const state = new TaskStateMachine(ledger);
  const { fencingToken } = state.claimTask(task, 'owner', 60_000, Date.now());
  const lease = { ownerId: 'owner', fencingToken };
  state.transitionTask(task, 'running', lease);
  state.transitionTask(task, 'rework_queued', lease);
  const rework = await post({ text: '返工补充', threadId: id, attachments: ['next.log','last.log'] });
  assert.equal(rework.body.thread.taskStatus, 'rework_queued');
  const merged = spec();
  assert.match(merged.goal, /细节\n\[user\] 返工补充$/);
  assert.deepEqual(merged.attachments, ['first.log','next.log','last.log']);
  assert.equal(state.listSignals(task).length, 0);
  ledger.db.exec("CREATE TRIGGER reject_spec BEFORE UPDATE OF spec_json ON tasks BEGIN SELECT RAISE(ABORT,'fixture'); END");
  assert.equal((await post({ text: 'rollback', attachments: ['reject.log'] }, append)).status, 500);
  const detail = await awaitIntake(port, id, 'running');
  assert.equal(detail.messages.length, 3);
  assert.deepEqual(detail.thread.attachments, merged.attachments);
  assert.deepEqual(spec(), merged);
});

test('ADR-25 SSE disables timeouts and streams system notices for rejected and failed live steering', async t => {
  const { port, ledger, api } = await fixture(t, { hooks: { deliverSteer: async () => { throw new Error('private detail'); } } });
  const calls: string[] = [];
  api.server.prependOnceListener('request', (req, res) => {
    const timeout = req.setTimeout.bind(req);
    req.setTimeout = ms => { calls.push('request ' + ms); return timeout(ms); };
    const responseTimeout = res.setTimeout.bind(res);
    res.setTimeout = ms => { calls.push('response ' + ms); return responseTimeout(ms); };
    const socket = req.socket;
    const keepAlive = socket.setKeepAlive.bind(socket);
    socket.setKeepAlive = enabled => { calls.push('keepAlive ' + enabled); return keepAlive(enabled); };
    const flush = res.flushHeaders.bind(res);
    res.flushHeaders = () => { calls.push('flush'); flush(); };
  });
  const client = request({ host: 'localhost', family: 4, port, path: '/api/intake/stream', headers: auth });
  client.end();
  const [response] = await once(client, 'response');
  assert.deepEqual(calls, ['request 0','response 0','keepAlive true','flush']);
  let stream = '';
  response.setEncoding('utf8').on('data', (chunk: string) => { stream += chunk; });
  const post = (text: string, threadId?: string) => http(port, '/api/intake', { method: 'POST', headers: auth, body: { text, threadId } });
  const id = (await post('看看日志')).body.thread.id;
  const { thread } = await awaitIntake(port, id, 'running');
  const task = thread.linkedTaskId;
  await post('排队补充', id);
  const state = new TaskStateMachine(ledger);
  const { fencingToken } = state.claimTask(task, 'owner', 60_000, Date.now());
  const lease = { ownerId: 'owner', fencingToken };
  t.mock.method(KernelApiService.prototype, 'steerTask', async () => { throw new Error('private detail'); }, { times: 1 });
  assert.equal((await post('认领补充', id)).status, 202);
  state.recordExecution(task, { id: 'worker', provider: 'fixture', dispatchId: 'live', status: 'running', startedAt: Date.now() }, lease);
  state.transitionTask(task, 'running', lease);
  assert.equal((await post('执行补充', id)).status, 202);
  const detail = await awaitIntake(port, id, 'running');
  assert.deepEqual(detail.messages.map((m: { role: string }) => m.role), ['user','user','user','system','user','system']);
  for (let i = 0; (stream.match(/未能送达/g) ?? []).length < 2 && i < 100; i++) await delay(5);
  const events = stream.split('\n\n').filter(s => s.startsWith('event: intake.updated\n')).map(s => JSON.parse(s.split('data: ')[1]!));
  assert.ok(events.some(e => e.message?.content === '排队补充'));
  assert.equal(events.filter(e => e.message?.role === 'system' && e.message.content.includes('未能送达')).length, 2);
  assert.doesNotMatch(stream, /private detail/);
  client.destroy();
});
