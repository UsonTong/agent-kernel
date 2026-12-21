import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { KernelApiService } from '../src/api/service.js';
import { Autopilot, createKernelApiServer, Ledger, OrcaCommandError, recordProviderCooldown, TaskStateMachine,
  type AutopilotOrca, type WorkerStartRequest, type OrcaWorkerEvent } from '../src/index.js';
import { writeDoc, readMemory, flushMemory } from '../src/planner/memory.js';
import { migratePlanner } from '../src/planner/schema.js';
import { parsePlan } from '../src/planner/protocol.js';

const block = (data: unknown) => 'BEGIN_PLAN_RESULT_JSON\n' + JSON.stringify(data) + '\nEND_PLAN_RESULT_JSON';
const clarify = { action: 'clarify', question: '需要哪种取整？', context: '有两种方式', options: ['向上，偏大','向下，偏小'], recommended: 2 };
const task = { title: 'add', kind: 'backend', goal: 'implement', acceptance: ['node --test'], constraints: ['offline'] };
const plan = { action: 'enqueue', summary: 'ready', stateNote: 'implement add', tasks: [task] };
const answer = { action: 'answer', summary: 'no code' };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-planner-'));
  const docs = join(root, 'docs');
  const db = join(root, 'ledger.sqlite');
  const ledger = new Ledger(db, docs);
  const api = new KernelApiService(ledger);
  const repo = join(root, 'repo');
  const git = (...args: string[]) => execFileSync('git', ['-c','user.name=test','-c','user.email=t@local','-c','commit.gpgsign=false',...args],
    { cwd: root, windowsHide: true, stdio: 'pipe' });
  git('init', '-b', 'main', repo);
  writeFileSync(join(repo, 'file'), 'hello');
  git('-C',repo,'add','file');
  git('-C',repo,'commit','-m','base');
  const projectId = 'test';
  api.registerProject({ id: projectId, name: projectId, repoPath: repo, verifyCommand: 'test' });
  for (const doc of ['PROFILE','STATE','DECISIONS'] as const) writeDoc(docs, projectId, doc, '## ' + doc);
  const starts: WorkerStartRequest[] = [];
  const messages: OrcaWorkerEvent[] = [];
  const released: string[] = [];
  const removed: string[] = [];
  const path = () => join(root, 'worker-' + starts.length);
  let now = Date.now();
  const orca: AutopilotOrca = {
    async findRepoId() { return 'repo'; },
    async startWorker(input) {
      starts.push(input);
      git('-C', repo, 'worktree','add','--detach',path(),input.baseBranch!);
      return { dispatchId: 'd' + starts.length, runId: 'run', worktree: 'repo::' + path(), state: 'running',
        terminalHandle: undefined, requestId: undefined };
    },
    async peekRunMessages() { return messages; },
    async stopWorker() {}, async releaseWorker(id) { released.push(id); },
    async removeWorktree(id) { removed.push(id); git('-C',repo,'worktree','remove','--force',id.split('::')[1]!); },
    async sendToDispatch() {}, async replyToMessage() {},
  };
  const settings = join(root, 'settings.json');
  const backend = { agent: 'codex', model: 'coding' };
  const frontend = { agent: 'antigravity', model: 'frontend' };
  const configure = (planner?: string, override?: string) => writeFileSync(settings, JSON.stringify({
    roles: { backend, frontend, ...(planner ? { planner: { agent: planner, model: 'planner' } } : {}) },
    projectOverrides: override ? { test: { planner: { agent: override, model: 'override' } } } : {},
  }));
  configure();
  const errors: unknown[] = [];
  const ap = new Autopilot(ledger, orca, { projectIds: [projectId], modelSettingsPath: settings, clock: () => now,
    workerStallMs: 500, leaseDurationMs: 10000, tempRoot: root, onError: e => errors.push(e) });
  t.after(async () => { await ap.stop(); ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const tick = async () => { await ap.tick(); await ap.idle(); assert.deepEqual(errors, []); };
  const submit = (mode = 'auto', maxRounds = 5) => api.submitRequest({ projectId, prompt: '用户原话', mode, maxRounds }).id;
  const reply = async (data: unknown, dispatchId = 'd' + starts.length) => {
    messages.push({ id: 'm'+dispatchId, dispatchId, type: 'worker_done', body: block(data),
      payload: { dispatchId }, subject: undefined, stopReason: undefined });
    await tick();
  };
  return { root, ledger, docs, api, starts, orca, removed, released, tick, submit, reply, path, configure, git,
    advance: (ms: number) => { now += ms; } };
}

test('planner migration is repeatable on v2 databases and preserves data and migration history', t => {
  const { ledger, submit, api } = fixture(t);
  const id = submit();
  migratePlanner(ledger);
  const reopened = new Ledger(ledger.path, ledger.docsDir);
  try {
    assert.deepEqual(new KernelApiService(reopened).getRequest(id), api.getRequest(id));
    assert.deepEqual(reopened.db.prepare('SELECT version FROM schema_migrations').all().map(r => r.version), [1,2,3,4,5,6,7]);
    assert.deepEqual(reopened.db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { reopened.close(); }
});

test('project memory atomically replaces files, returns timestamps and rejects traversal', t => {
  const { docs } = fixture(t);
  writeDoc(docs,'test','STATE','fresh');
  const memory = readMemory(docs, 'test');
  assert.equal(memory.state,'fresh');
  assert.ok(memory.updatedAt >= memory.timestamps.state);
  assert.deepEqual(readdirSync(join(docs,'test')).sort(), ['DECISIONS.md','PROFILE.md','STATE.md']);
  assert.throws(() => readMemory(docs,'..'));
  assert.throws(() => writeDoc(docs,'../test','PROFILE','overwrite'));
});

test('strict output rejects malformed envelopes, unknown keys, invalid questions, indices and task specs', () => {
  for (const value of [{}, { ...answer, tasks: [] }, { ...clarify, recommended: 0 }, { ...clarify, question: 'English?' },
    { ...clarify, options: ['one'] }, { ...clarify, question: '问'.repeat(140)+'？' }, { ...plan, tasks: [] },
    { ...plan, tasks: [{ ...task, provider: 'codex' }] }, { ...plan, tasks: [{ ...task, acceptance: [] }] }]) {
    assert.throws(() => parsePlan(block(value)));
  }
  assert.throws(() => parsePlan(block(plan) + block(plan)));
  assert.throws(() => parsePlan(JSON.stringify(answer)));
});

test('Planner reads hot overrides, handles a live rate diagnostic, cools Claude and switches to Codex', async t => {
  const f = fixture(t);
  f.configure('antigravity','claude');
  const id = f.submit();
  await f.tick();
  assert.equal(f.starts[0]?.model, 'override');
  f.orca.readWorkerOutput = async () => ({ text: 'API Error: 429 Too Many Requests', transcript: undefined });
  await f.tick();
  await f.tick();
  assert.deepEqual(f.starts.map(s => s.agent), ['claude','codex']);
  assert.equal(f.starts[1]?.model, 'coding');
  assert.ok(f.ledger.queryEvents().some(e => e.eventType === 'routing.provider_switched' && e.entityId === id));
  await f.reply(answer);
  f.configure();
  f.submit();
  await f.tick();
  assert.equal(f.starts[2]?.model,'frontend');
});

test('planner excludes Grok even in a hot role, answers with no coding tasks and removes the workspace', async t => {
  const f = fixture(t);
  f.configure('grok');
  const id = f.submit();
  await f.tick();
  assert.equal(f.starts[0]?.agent,'codex');
  await f.reply(answer);
  assert.equal(f.api.getRequest(id).status,'answered');
  assert.deepEqual(f.api.listTasks({}),[]);
  assert.equal(f.removed.length,1);
  assert.deepEqual(f.released,['d1']);
});

for (const response of ['推荐', '自由答复']) test('Grill clarification resumes exactly once with ' + response, async t => {
  const f = fixture(t);
  const id = f.submit('grill');
  await f.tick();
  await f.reply(clarify);
  assert.equal(f.api.getRequest(id).status,'needs_clarification');
  const card = f.api.listDecisions({})[0]!;
  const cardId = String(Reflect.get(card,'id'));
  f.api.answerDecision(cardId, { answer: response });
  f.api.answerDecision(cardId, { answer: response });
  assert.equal(f.api.getRequest(id).status,'queued');
  const resolved = response === '推荐' ? clarify.options[1]! : response;
  assert.equal(f.api.getProjectMemory('test').decisions.split(resolved).length,2);
  await f.tick();
  for (const text of ['PROFILE.md','STATE.md','DECISIONS.md','用户原话',resolved,'"round":2','READ-ONLY','简体中文','worker_done 的 subject 和 body']) {
    assert.ok(f.starts[1]!.spec!.includes(text));
  }
  await f.reply(plan);
  assert.equal(f.api.getRequest(id).status,'planned');
  assert.equal(f.api.getRequest(id).enqueuedTaskIds.length,1);
  assert.ok(f.api.getProjectMemory('test').state.includes(plan.stateNote));
  assert.deepEqual(f.api.listTasks({})[0]?.spec, { kind: task.kind, goal: task.goal, acceptance: task.acceptance, constraints: task.constraints });
});

for (const mode of ['dirty','untracked','commit']) test('Planner rejects ' + mode + ' workspace before enqueue', async t => {
  const f = fixture(t);
  const id = f.submit();
  await f.tick();
  writeFileSync(join(f.path(),mode === 'untracked' ? 'new' : 'file'), 'changed');
  if (mode === 'commit') f.git('-C', f.path(), 'commit', '-am', 'hidden');
  await f.reply(plan);
  assert.equal(f.api.getRequest(id).status,'failed');
  assert.deepEqual(f.api.listTasks({}), []);
  assert.equal(f.removed.length, 1);
});

test('task batch and event roll back together on failure inserting a later task', async t => {
  const f = fixture(t);
  const id = f.submit();
  await f.tick();
  f.ledger.db.exec("CREATE TRIGGER reject_last BEFORE INSERT ON tasks WHEN NEW.title='stop' BEGIN SELECT RAISE(ABORT,'stop'); END");
  await f.reply({ ...plan, tasks: [task, { ...task, title: 'stop' }] });
  assert.equal(f.api.getRequest(id).status,'failed');
  assert.deepEqual(f.api.listTasks({}),[]);
  assert.ok(!f.ledger.queryEvents().some(e => e.eventType === 'task.enqueued' || e.eventType === 'request.planned'));
});

test('same-project serialization, cancellation and expired leases fence late Planner replies', async t => {
  const f = fixture(t);
  const first = f.submit();
  const second = f.submit();
  await f.tick();
  await f.tick();
  assert.equal(f.starts.length,1);
  f.api.cancelRequest(first);
  await f.reply(plan);
  await f.tick();
  assert.equal(f.api.getRequest(second).status,'planning');
  f.advance(10001);
  await f.reply(plan);
  assert.equal(f.api.getRequest(second).status,'queued');
  await f.tick();
  await f.tick();
  await f.reply(answer);
  assert.deepEqual(f.api.listTasks({}),[]);
  assert.equal(f.api.getRequest(second).status,'answered');
});

test('Planner follows handedOnTo within its run and releases the successor', async t => {
  const f = fixture(t);
  f.orca.showWorker = async id => id === 'd1' ? { dispatchId: id, handedOnTo: 'child' } : { dispatchId: id, followUpOf: 'd1' };
  const id = f.submit();
  await f.tick();
  await f.reply(answer, 'child');
  assert.equal(f.api.getRequest(id).status,'answered');
  assert.deepEqual(f.released,['child']);
});

test('max rounds bounds clarification, cancellation supersedes a pending card', async t => {
  const f = fixture(t);
  const first = f.submit('auto',1);
  await f.tick();
  await f.reply(clarify);
  assert.equal(f.api.getRequest(first).status,'failed');
  const second = f.submit('grill');
  await f.tick();
  await f.reply(clarify);
  const card = String(Reflect.get(f.api.listDecisions({})[0]!, 'id'));
  f.api.cancelRequest(second);
  assert.throws(() => f.api.answerDecision(card, { answer:'ok' }));
  assert.deepEqual(f.api.listDecisions({}),[]);
});

test('verified task delivery updates STATE exactly once and keeps the protected ledger verdict', async t => {
  const f = fixture(t);
  f.api.enqueueTask({ id:'delivery', title:'delivery', projectId:'test' });
  const state = new TaskStateMachine(f.ledger);
  const nowMs = Date.now();
  const { fencingToken } = state.claimTask('delivery','test',10000,nowMs);
  const opts = { ownerId:'test', nowMs, fencingToken };
  state.transitionTask('delivery','running',opts);
  state.transitionTask('delivery','verifying',opts);
  state.recordVerdict('delivery','verified',{},opts);
  state.completeVerifiedTask('delivery',{ id:'execution', status:'completed',provider:'codex',startedAt:nowMs },
    { verdict:'verified' },opts, () => ({branch:'kernel/delivery',commit:'test'}));
  await f.tick();
  flushMemory(f.ledger);
  assert.equal(f.api.getProjectMemory('test').state.split('kernel/delivery').length,2);
});

test('HTTP and MCP expose memory, request lifecycle, status counts and events', async t => {
  const f = fixture(t);
  const server = createKernelApiServer({ ledger: f.ledger, token: 'test' });
  const { port } = await server.listen();
  const http = async (path: string, body?: unknown) => {
    const response = await fetch('http://127.0.0.1:' + port + path, { headers: { Authorization:'Bearer test','Content-Type':'application/json' },
      ...(body ? { method:'POST', body:JSON.stringify(body) } : {}) });
    assert.ok(response.ok, String(response.status));
    return response.json();
  };
  const call = async (name: string, args = {}) => JSON.parse((await http('/mcp', { jsonrpc:'2.0',id:1,method:'tools/call',
    params:{ name, arguments:args } })).result.content[0].text);
  try {
    assert.deepEqual(await http('/api/projects/test/memory'), await call('get_project_memory',{projectId:'test'}));
    const input = { projectId:'test', prompt:'plan' };
    const first = await http('/api/requests',input);
    assert.deepEqual(await call('get_request',{requestId:first.id}),first);
    assert.equal((await call('cancel_request',{requestId:first.id})).status,'cancelled');
    const second = await call('submit_request',input);
    assert.deepEqual(await http('/api/requests/'+second.id),second);
    assert.equal((await call('kernel_status')).planRequests.queued,1);
    assert.equal((await http('/api/requests/'+second.id+'/cancel',{})).status,'cancelled');
    assert.deepEqual(await http('/api/requests?status=cancelled'),await call('list_requests',{status:'cancelled'}));
    assert.equal((await call('poll_events')).filter((e: {eventType:string}) => e.eventType.startsWith('request.')).length,4);
  } finally { await server.close(); }
});

for (const [diagnostic, reason] of [['HTTP 401 unauthorized','auth_invalid'],['Last error: HTTP 502 server error.','provider_unavailable'],
  ['HTTP 429 Too Many Requests','rate_limited'],['','stalled']] as const) {
  test('planner switches on ' + reason + ' without retaining provider diagnostics', async t => {
    const f = fixture(t);
    f.configure('claude');
    f.orca.readWorkerOutput = async () => ({ text: undefined, transcript: { messages: [
      { role:'system', blocks:[{ text:'sensitive-output-example\n' + diagnostic }] },
    ] } });
    f.submit();
    await f.tick();
    await f.tick();
    if (!diagnostic) { f.advance(501); await f.tick(); }
    await f.tick();
    assert.deepEqual(f.starts.map(s => s.agent), ['claude','codex']);
    const events = f.ledger.queryEvents();
    const event = events.find(e => e.eventType === 'routing.provider_switched')!;
    assert.equal((event.payload as { reason: string }).reason,reason);
    assert.ok(!JSON.stringify(events).includes('sensitive-output-example'));
  });
}

test('planner uses the fallback list without a frontend or planner role', async t => {
  const f = fixture(t);
  writeFileSync(join(f.root,'settings.json'),JSON.stringify({ roles:{ backend:{agent:'claude',model:'coding'} } }));
  f.submit();
  await f.tick();
  assert.equal(f.starts[0]?.agent,'codex');
});

test('pending memory survives a failed write and replay after rename is idempotent', t => {
  const f = fixture(t);
  const event = f.ledger.appendEvent({ entityType:'request',entityId:'id',eventType:'request.planned' });
  const save = () => f.ledger.db.prepare('INSERT INTO project_notes VALUES (?,?,?)').run(event.seq,'test','replay note');
  save();
  rmSync(join(f.docs,'test','STATE.md'));
  assert.throws(() => flushMemory(f.ledger));
  writeDoc(f.docs,'test','STATE','repaired');
  flushMemory(f.ledger);
  save();
  flushMemory(f.ledger);
  assert.equal(f.api.getProjectMemory('test').state.split('replay note').length,2);
});

test('planner records an effort downgrade against the active request', async t => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'settings.json'), JSON.stringify({ roles: {
    planner: { agent: 'antigravity', model: 'gemini-helium', effort: 'xhigh' },
  } }));
  const start = f.orca.startWorker;
  const rejection = new OrcaCommandError('invalid_argument', 'Model does not support effort xhigh');
  f.orca.startWorker = async (request) => {
    assert.equal(request.effort, 'xhigh');
    assert.ok(request.onEffortFallback);
    request.onEffortFallback('high', rejection);
    return start({ ...request, effort: 'high' });
  };
  const id = f.submit();
  await f.tick();
  assert.equal(f.starts[0]?.effort, 'high');
  const event = f.ledger.db.prepare("SELECT payload_json AS payload FROM events WHERE entity_id = ? AND event_type = 'request.effort_downgraded'").get(id);
  assert.deepEqual(JSON.parse(String(event?.payload)), {
    provider: 'antigravity', model: 'gemini-helium', from: 'xhigh', to: 'high', reason: rejection.message,
  });
});

test('planner fallback resolves model and effort from council when backend and frontend use the cooling provider', async t => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'settings.json'), JSON.stringify({
    roles: {
      planner: { agent: 'antigravity', model: 'agy-plan', effort: 'high' },
      backend: { agent: 'antigravity', model: 'agy-be', effort: 'high' },
      frontend: { agent: 'antigravity', model: 'agy-fe', effort: 'medium' },
      council: [
        { id: 'chair', agent: 'codex', model: 'codex-council', effort: 'high' },
      ],
    },
  }));
  recordProviderCooldown(f.ledger, 'antigravity', Date.now() + 3_600_000);
  f.advance(5_000);
  f.submit();
  await f.tick();
  assert.equal(f.starts.length, 1);
  assert.equal(f.starts[0]?.agent, 'codex');
  assert.equal(f.starts[0]?.model, 'codex-council');
  assert.equal(f.starts[0]?.effort, 'high');
});
