import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { KernelApiService } from '../src/api/service.js';
import { Autopilot, buildWorkerBrief, createKernelApiServer, Ledger, OrcaCommandError, recordProviderCooldown, resolveDocsDir, Scheduler, TaskStateMachine,
  type AutopilotOrca, type WorkerStartRequest, type OrcaWorkerEvent } from '../src/index.js';
import { writeDoc, readMemory, flushMemory } from '../src/planner/memory.js';
import { OutboxRelay } from '../src/outbox/relay.js';
import { migratePlanner } from '../src/planner/schema.js';
import { parsePlan, plannerBrief } from '../src/planner/protocol.js';

const block = (data: unknown) => 'BEGIN_PLAN_RESULT_JSON\n' + JSON.stringify(data) + '\nEND_PLAN_RESULT_JSON';
const clarify = { action: 'clarify', question: '需要哪种取整？', context: '有两种方式', options: ['向上，偏大','向下，偏小'], recommended: 2 };
const task = { title: 'add', kind: 'backend', goal: 'implement', acceptance: ['node --test'], constraints: ['offline'] };
const plan = { action: 'enqueue', summary: 'ready', stateNote: 'implement add', tasks: [task] };
const answer = { action: 'answer', summary: 'no code' };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-planner-'));
  const docs = join(root, 'docs');
  const db = join(root, 'ledger.sqlite');
  const ledger = new Ledger(db, docs, { KERNEL_NOTIFY_TARGET: 'bot:demo' });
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
    assert.deepEqual(reopened.db.prepare('SELECT version FROM schema_migrations').all().map(r => r.version), [1,2,3,4,5,6,7,8,9,10]);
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

test('fanout persists the batch baseRef for children and join, with validated task overrides', (t) => {
  const f = fixture(t);
  const repo = join(f.root, 'repo');
  f.git('-C', repo, 'tag', 'release');
  const commit = f.git('-C', repo, 'rev-parse', 'HEAD').toString().trim();
  const batch = f.api.fanoutTasks({ projectId: 'test', baseRef: 'release', forceFullVerify: true,
    tasks: [{ title: 'Inherited' }, { title: 'Pinned', baseRef: commit }], joinTask: { title: 'Join' } });
  const specFor = (id: string) => JSON.parse(String(f.ledger.db.prepare('SELECT spec_json FROM tasks WHERE id=?').get(id)?.spec_json));
  for (const id of [...batch.taskIds, batch.joinTaskId!]) assert.equal(specFor(id).forceFullVerify, true);
  assert.equal(specFor(batch.taskIds[0]!).baseRef, 'release');
  assert.equal(specFor(batch.taskIds[1]!).baseRef, commit);
  assert.equal(specFor(batch.joinTaskId!).baseRef, 'release');
  assert.throws(() => f.api.fanoutTasks({ projectId: 'test', baseRef: '-bad', tasks: [{ title: 'Invalid' }] }), /baseRef/);
  assert.throws(() => f.api.submitRequest({ projectId: 'test', prompt: 'Invalid ref', baseRef: 'missing' }), /baseRef/);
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
  assert.deepEqual(f.api.listTasks({})[0]?.spec, {
    kind: task.kind,
    goal: task.goal,
    acceptance: task.acceptance,
    constraints: task.constraints,
    ownerVerbatim: '用户原话',
  });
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

test('planner stops after three consecutive stalls in a clarification round', async t => {
  const f = fixture(t);
  f.configure('antigravity');
  const id = f.submit();
  await f.tick();
  await f.reply(clarify);
  const [card] = f.api.listDecisions({}) as unknown as { id: string }[];
  f.api.answerDecision(String(card!.id), { answer: '2' });
  for (let attempt = 1; attempt <= 3; attempt++) {
    await f.tick();
    await f.tick();
    f.advance(501);
    await f.tick();
    const request = f.api.getRequest(id);
    assert.equal(request.round, 2);
    assert.equal(request.status, attempt < 3 ? 'queued' : 'failed');
  }
  f.advance(16 * 60_000);
  await f.tick();
  assert.match(String(f.ledger.db.prepare('SELECT error FROM plan_requests WHERE id=?').get(id)?.error),
    /连续 3 次规划超时\/卡顿.*已熔断止损/);
  assert.deepEqual(f.starts.map(start => start.agent), ['antigravity','antigravity','codex','claude']);
  assert.equal(f.released.length, 4);
  const failed = f.ledger.queryEvents().filter(e => e.eventType === 'request.failed');
  assert.equal(failed.length, 1);
  assert.equal((failed[0]!.payload as { consecutiveFailures: number }).consecutiveFailures, 3);
});

test('pending memory survives a failed write and replay after rename is idempotent', t => {
  const f = fixture(t);
  const event = f.ledger.appendEvent({ entityType:'request',entityId:'id',eventType:'request.planned' });
  const save = () => f.ledger.db.prepare('INSERT INTO project_notes VALUES (?,?,?)').run(event.seq,'test','replay note');
  save();
  const statePath = join(f.docs,'test','STATE.md');
  rmSync(statePath);
  mkdirSync(statePath);
  assert.throws(() => flushMemory(f.ledger));
  rmSync(statePath, { recursive: true, force: true });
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

test('GSD plannerBrief teaches 4 wave rules and small single task keeps zero join overhead', async t => {
  const f = fixture(t);
  const brief = plannerBrief({ mode: 'auto', round: 1, maxRounds: 5, prompt: '升级架构' }, readMemory(f.docs, 'test'), []);
  for (const needle of ['何时不拆', '何时必须拆', '契约先行', '档位精准', 'ownedPaths', 'joinTask', 'v0_direct', 'v1_standard', 'v2_guarded']) {
    assert.ok(brief.includes(needle), `plannerBrief missing "${needle}"`);
  }

  // Small single task with optional workflowMode & ownedPaths: standalone enqueue, zero join node, zero edges.
  const id = f.submit();
  await f.tick();
  await f.reply({
    action: 'enqueue',
    summary: 'single small fix',
    stateNote: 'fix helper',
    tasks: [{
      ...task,
      ownedPaths: ['src/helper.ts'],
      workflowMode: 'v0_direct',
    }],
  });
  const req = f.api.getRequest(id);
  assert.equal(req.status, 'planned');
  assert.equal(req.enqueuedTaskIds.length, 1);
  const listed = f.api.listTasks({}) as Array<Record<string, unknown>>;
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.fanoutParentId, null);
  assert.equal(listed[0]?.fanoutDepth, 0);
  assert.deepEqual(listed[0]?.blockedBy, []);
  assert.deepEqual(listed[0]?.spec, {
    kind: task.kind,
    goal: task.goal,
    acceptance: task.acceptance,
    constraints: task.constraints,
    ownerVerbatim: '用户原话',
    ownedPaths: ['src/helper.ts'],
    workflowMode: 'v0_direct',
    verifyProfile: 'fast',
  });
  assert.equal(f.ledger.db.prepare('SELECT COUNT(*) AS n FROM task_edges').get()?.n, 0);
});

test('GSD 3-wave plan atomically persists DAG/fanout lineage, unlocks by wave in Scheduler, and feeds GET /api/tasks', async t => {
  const f = fixture(t);
  f.api.setProjectConcurrency('test', { maxConcurrency: 6 });
  const repo = join(f.root, 'repo');
  f.git('-C', repo, 'branch', 'release');
  const release = f.git('-C', repo, 'rev-parse', 'release').toString().trim();
  const id = f.api.submitRequest({ projectId: 'test', prompt: '用户原话', baseRef: 'release', forceFullVerify: true }).id;
  await f.tick();
  assert.equal(f.starts[0]?.baseBranch, release);

  const wavePlan = {
    action: 'enqueue',
    summary: 'Wave 0 contract -> Wave 1 parallel fanout -> Wave 2 join',
    stateNote: '3-wave migration',
    tasks: [
      {
        id: 'w0-contract',
        wave: 0,
        title: 'Wave 0 shared contract',
        kind: 'backend',
        goal: 'Lock shared API types and schema',
        acceptance: ['npm run typecheck'],
        constraints: ['no breaking rename'],
        ownedPaths: ['src/shared/types.ts'],
        workflowMode: 'v1_standard',
      },
      {
        id: 'w1-web',
        wave: 1,
        title: 'Wave 1 web UI',
        kind: 'frontend',
        goal: 'Build web dashboard against shared types',
        acceptance: ['pnpm --filter web test'],
        constraints: ['follow contract'],
        ownedPaths: ['packages/web'],
        workflowMode: 'v1_standard',
        dependsOn: ['w0-contract'],
      },
      {
        id: 'w1-api',
        wave: 1,
        title: 'Wave 1 API handler',
        kind: 'backend',
        goal: 'Implement API endpoints',
        acceptance: ['pnpm --filter api test'],
        constraints: ['follow contract'],
        ownedPaths: ['packages/api'],
        workflowMode: 'v1_standard',
        dependsOn: ['w0-contract'],
        resourceLocks: ['db:migrations'],
      },
      {
        id: 'w1-docs',
        wave: 1,
        title: 'Wave 1 research audit',
        kind: 'research',
        goal: 'Audit docs and changelog impact',
        acceptance: ['audit summary'],
        constraints: ['read only'],
        workflowMode: 'v0_direct',
        dependsOn: ['w0-contract'],
      },
    ],
    joinTask: {
      id: 'w2-join',
      wave: 2,
      title: 'Wave 2 integration join',
      kind: 'test',
      goal: 'Integrate all Wave 1 outputs and run verification',
      acceptance: ['npm test'],
      constraints: ['verify end-to-end'],
    },
  };

  await f.reply(wavePlan);
  const req = f.api.getRequest(id);
  assert.equal(req.status, 'planned');
  assert.equal(req.enqueuedTaskIds.length, 5);

  // Verify GET /api/tasks returns project-queue v4 compatible fanoutParentId / fanoutDepth / blockedBy tree.
  const server = createKernelApiServer({ ledger: f.ledger, token: 'test' });
  const { port } = await server.listen();
  let apiTasks: Array<Record<string, unknown>>;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/tasks?projectId=test`, {
      headers: { Authorization: 'Bearer test' },
    });
    assert.equal(res.status, 200);
    apiTasks = await res.json() as Array<Record<string, unknown>>;
  } finally {
    await server.close();
  }

  const byPlanId = new Map(apiTasks.map(item => [String((item.spec as Record<string, unknown>).planTaskId), item]));
  const w0 = byPlanId.get('w0-contract')!;
  const w1Web = byPlanId.get('w1-web')!;
  const w1Api = byPlanId.get('w1-api')!;
  const w1Docs = byPlanId.get('w1-docs')!;
  const w2Join = byPlanId.get('w2-join')!;
  assert.ok(w0 && w1Web && w1Api && w1Docs && w2Join);

  const w0Id = String(w0.id);
  const w1Ids = [String(w1Web.id), String(w1Api.id), String(w1Docs.id)].sort();
  const w2Id = String(w2Join.id);

  // Lineage & spec fields
  assert.equal(w0.fanoutParentId, null);
  assert.equal(w0.fanoutDepth, 0);
  assert.deepEqual(w0.blockedBy, []);
  for (const child of [w1Web, w1Api, w1Docs]) {
    assert.equal(child.fanoutParentId, w0Id);
    assert.equal(child.fanoutDepth, 1);
    assert.deepEqual(child.blockedBy, [w0Id]);
    assert.equal(child.dagStatus, 'waiting');
  }
  const specFor = (id: string) => JSON.parse(String(f.ledger.db.prepare('SELECT spec_json FROM tasks WHERE id=?').get(id)?.spec_json));
  for (const taskId of req.enqueuedTaskIds) assert.equal(specFor(taskId).forceFullVerify, true);
  for (const taskId of req.enqueuedTaskIds) assert.equal(specFor(taskId).baseRef, 'release');
  assert.equal(specFor(w0Id).verifyProfile, 'fast');
  assert.equal(specFor(w0Id).waveRole, 'intermediate');
  assert.equal(specFor(String(w2Join.id)).verifyProfile, 'standard');
  assert.equal(specFor(String(w2Join.id)).workflowMode, 'v2_guarded');
  assert.equal(specFor(String(w2Join.id)).waveRole, 'join');
  assert.equal(w2Join.fanoutParentId, w0Id);
  assert.equal(w2Join.fanoutDepth, 1);
  assert.deepEqual((w2Join.blockedBy as string[]).slice().sort(), w1Ids);
  assert.equal(w2Join.dagStatus, 'waiting');
  assert.deepEqual((w1Api.spec as Record<string, unknown>).ownedPaths, ['packages/api']);
  assert.deepEqual((w1Api.spec as Record<string, unknown>).resourceLocks, ['db:migrations']);
  assert.equal((w1Docs.spec as Record<string, unknown>).workflowMode, 'v0_direct');
  assert.equal((w1Docs.spec as Record<string, unknown>).verifyProfile, 'fast');

  // Verify SQLite task_edges count = 3 (w0 -> w1) + 3 (w1 -> w2) = 6
  assert.equal(f.ledger.db.prepare('SELECT COUNT(*) AS n FROM task_edges').get()?.n, 6);
  assert.ok(f.ledger.queryEvents().some(e => e.eventType === 'workflow.fanout_created' && e.entityId === `plan-${id}`));

  // Verify Scheduler unlock sequence: Wave 0 -> Wave 1 parallel -> Wave 2 join.
  const scheduler = new Scheduler(f.ledger, { maxGlobalCoding: 10, maxPerProvider: 10 });
  const state = new TaskStateMachine(f.ledger);

  const tick1 = scheduler.tick(1000);
  assert.deepEqual(tick1.dispatches.map(d => d.taskId), [w0Id]);
  assert.equal(tick1.skipped.filter(s => s.reason === 'dependency_blocked').length, 4);

  // Complete Wave 0 -> all 3 Wave 1 tasks unlock in parallel; Wave 2 still blocked.
  state.completeDirectTask(w0Id, { nowMs: 1100 });
  const tick2 = scheduler.tick(1200);
  assert.deepEqual(tick2.dispatches.map(d => d.taskId).sort(), w1Ids);
  assert.ok(tick2.skipped.some(s => s.taskId === w2Id && s.reason === 'dependency_blocked'));

  // Complete 2 of 3 Wave 1 tasks -> Wave 2 still blocked by the remaining Wave 1 task.
  state.completeDirectTask(String(w1Web.id), { nowMs: 1300 });
  state.completeDirectTask(String(w1Api.id), { nowMs: 1301 });
  const tick3 = scheduler.tick(1400);
  assert.deepEqual(tick3.dispatches, []);
  assert.ok(tick3.skipped.some(s => s.taskId === w2Id && s.reason === 'dependency_blocked'));

  // Complete last Wave 1 task -> Wave 2 join unlocks immediately!
  state.completeDirectTask(String(w1Docs.id), { nowMs: 1500 });
  const tick4 = scheduler.tick(1600);
  assert.deepEqual(tick4.dispatches.map(d => d.taskId), [w2Id]);
});

test('GSD 2-wave plan without Wave 0 anchors on joinTask and dispatches Wave 1 immediately in parallel', async t => {
  const f = fixture(t);
  f.api.setProjectConcurrency('test', { maxConcurrency: 6 });
  const id = f.submit();
  await f.tick();

  await f.reply({
    action: 'enqueue',
    summary: '2-wave parallel without contract step',
    stateNote: 'parallel w1 + join',
    tasks: [
      { id: 'w1-a', wave: 1, title: 'Mod A', kind: 'backend', goal: 'a', acceptance: ['ok'], constraints: [], ownedPaths: ['src/a'], workflowMode: 'v1_standard' },
      { id: 'w1-b', wave: 1, title: 'Mod B', kind: 'backend', goal: 'b', acceptance: ['ok'], constraints: [], ownedPaths: ['src/b'], workflowMode: 'v1_standard' },
      { id: 'w2-join', wave: 2, title: 'Join', kind: 'test', goal: 'join', acceptance: ['ok'], constraints: [], workflowMode: 'v1_standard' },
    ],
  });

  assert.equal(f.api.getRequest(id).status, 'planned');
  const tasks = f.api.listTasks({ projectId: 'test' }) as Array<Record<string, unknown>>;
  const byPlanId = new Map(tasks.map(item => [String((item.spec as Record<string, unknown>).planTaskId), item]));
  const join = byPlanId.get('w2-join')!;
  const a = byPlanId.get('w1-a')!;
  const b = byPlanId.get('w1-b')!;

  assert.equal(join.fanoutParentId, null);
  assert.equal(join.fanoutDepth, 0);
  assert.deepEqual((join.blockedBy as string[]).slice().sort(), [String(a.id), String(b.id)].sort());
  assert.equal(a.fanoutParentId, String(join.id));
  assert.equal(a.fanoutDepth, 1);
  assert.equal(b.fanoutParentId, String(join.id));
  assert.equal(b.fanoutDepth, 1);

  const scheduler = new Scheduler(f.ledger, { maxGlobalCoding: 10, maxPerProvider: 10 });
  const state = new TaskStateMachine(f.ledger);
  const tick1 = scheduler.tick(2000);
  assert.deepEqual(tick1.dispatches.map(d => d.taskId).sort(), [String(a.id), String(b.id)].sort());
  state.completeDirectTask(String(a.id), { nowMs: 2100 });
  state.completeDirectTask(String(b.id), { nowMs: 2101 });
  const tick2 = scheduler.tick(2200);
  assert.deepEqual(tick2.dispatches.map(d => d.taskId), [String(join.id)]);
});

test('GSD protocol rejects ownedPaths overlap, missing write ownedPaths, cycles, bad wave order, and >24 parallel cap', async t => {
  const mk = (overrides: Record<string, unknown>) => ({ ...task, ...overrides });

  // 1. Overlapping ownedPaths in same wave (exact, nested prefix, backslash/case normalization)
  for (const [p1, p2] of [['src/api', 'src/api'], ['src/api', 'src/api/routes.ts'], ['Src\\API\\', 'src/api/sub/a.ts']]) {
    assert.throws(() => parsePlan(block({
      ...plan,
      tasks: [
        mk({ id: 'w1-a', wave: 1, ownedPaths: [p1] }),
        mk({ id: 'w1-b', wave: 1, ownedPaths: [p2] }),
      ],
    })), /Invalid Planner ownedPaths overlap/);
  }

  // 2. Parallel write tasks in same wave missing ownedPaths
  assert.throws(() => parsePlan(block({
    ...plan,
    tasks: [
      mk({ id: 'w1-a', wave: 1, ownedPaths: ['src/a'] }),
      mk({ id: 'w1-b', wave: 1 }),
    ],
  })), /must declare non-empty ownedPaths/);

  // Parallel research tasks do NOT require ownedPaths
  const researchWave = parsePlan(block({
    ...plan,
    tasks: [
      mk({ id: 'w1-r1', wave: 1, kind: 'research', workflowMode: 'v0_direct' }),
      mk({ id: 'w1-r2', wave: 1, kind: 'research', workflowMode: 'v0_direct' }),
    ],
  }));
  assert.equal(researchWave.action, 'enqueue');

  // 3. Cycle detection (2-node cycle and self-loop)
  assert.throws(() => parsePlan(block({
    ...plan,
    tasks: [
      mk({ id: 'a', dependsOn: ['b'], ownedPaths: ['src/a'] }),
      mk({ id: 'b', dependsOn: ['a'], ownedPaths: ['src/b'] }),
    ],
  })), /Invalid Planner dependency cycle detected/);
  assert.throws(() => parsePlan(block({
    ...plan,
    tasks: [mk({ id: 'a', dependsOn: ['a'] })],
  })), /Invalid Planner dependency cycle detected/);

  // 4. Same-wave or backward-wave dependency, and unknown dependency id
  assert.throws(() => parsePlan(block({
    ...plan,
    tasks: [
      mk({ id: 'w1-a', wave: 1, ownedPaths: ['src/a'] }),
      mk({ id: 'w1-b', wave: 1, ownedPaths: ['src/b'], dependsOn: ['w1-a'] }),
    ],
  })), /cannot depend on/);
  assert.throws(() => parsePlan(block({
    ...plan,
    tasks: [
      mk({ id: 'w0', wave: 0, dependsOn: ['w1-a'] }),
      mk({ id: 'w1-a', wave: 1, ownedPaths: ['src/a'] }),
    ],
  })), /cannot depend on/);
  assert.throws(() => parsePlan(block({
    ...plan,
    tasks: [mk({ id: 'w1-a', wave: 1, dependsOn: ['missing'] })],
  })), /unknown task id "missing"/);

  // 5. >24 parallel tasks in wave 1 rejected; exact 1 wave 0 + 24 wave 1 + 1 joinTask accepted
  assert.throws(() => parsePlan(block({
    ...plan,
    tasks: Array.from({ length: 25 }, (_, i) => mk({ id: `w1-${i}`, wave: 1, ownedPaths: [`src/m${i}`] })),
  })), /exceeding limit 24/);

  const maxValid = parsePlan(block({
    ...plan,
    tasks: [
      mk({ id: 'w0', wave: 0, ownedPaths: ['src/shared'] }),
      ...Array.from({ length: 24 }, (_, i) => mk({ id: `w1-${i}`, wave: 1, ownedPaths: [`src/m${i}`], dependsOn: ['w0'] })),
    ],
    joinTask: mk({ id: 'w2-join', wave: 2, kind: 'test' }),
  }));
  assert.equal(maxValid.action, 'enqueue');
  assert.equal(maxValid.tasks.length, 25);
  assert.ok(maxValid.joinTask);

  // 6. End-to-end Planner rejection preserves clear validation error and enqueues zero tasks
  const f = fixture(t);
  const reqId = f.submit();
  await f.tick();
  await f.reply({
    ...plan,
    tasks: [
      mk({ id: 'w1-a', wave: 1, ownedPaths: ['src/shared'] }),
      mk({ id: 'w1-b', wave: 1, ownedPaths: ['src/shared/sub.ts'] }),
    ],
  });
  const failedReq = f.api.getRequest(reqId) as Record<string, unknown>;
  assert.equal(failedReq.status, 'failed');
  assert.match(String(failedReq.error), /Invalid Planner ownedPaths overlap/);
  assert.deepEqual(f.api.listTasks({}), []);
});

test('Scheduler enforces resourceLocks array and buildWorkerBrief includes spawn_subtasks hint only for root tasks', t => {
  const f = fixture(t);
  f.api.setProjectConcurrency('test', { maxConcurrency: 4 });
  f.api.enqueueTask({ id: 'lock-a', projectId: 'test', title: 'A', resourceLocks: ['db:migrate', 'port:7420'] });
  f.api.enqueueTask({ id: 'lock-b', projectId: 'test', title: 'B', resourceLocks: ['PORT:7420'] });
  f.api.enqueueTask({ id: 'lock-c', projectId: 'test', title: 'C', resourceLocks: ['db:other'] });
  const scheduler = new Scheduler(f.ledger, { maxGlobalCoding: 10, maxPerProvider: 10 });
  const tick = scheduler.tick(3000);
  assert.deepEqual(tick.dispatches.map(d => d.taskId), ['lock-a', 'lock-c']);
  assert.ok(tick.skipped.some(s => s.taskId === 'lock-b' && s.reason === 'resource_conflict'));

  const baseBrief = {
    taskId: 'root-1',
    title: 'Root work',
    projectName: 'test',
    defaultBranch: 'main',
    branch: 'kernel/root-1',
    spec: { kind: 'backend' as const, goal: 'g', acceptance: ['ok'], constraints: [], verifyProfile: 'standard' as const, dispatchable: true },
    contract: { commands: [{ file: 'npm', args: ['test'] }] },
  };
  const rootBrief = buildWorkerBrief({ ...baseBrief, fanoutDepth: 0, hasSpawnedSubtasks: false });
  assert.match(rootBrief, /spawn_subtasks/);
  const spawnedRootBrief = buildWorkerBrief({ ...baseBrief, fanoutDepth: 0, hasSpawnedSubtasks: true });
  assert.doesNotMatch(spawnedRootBrief, /spawn_subtasks/);
  const childBrief = buildWorkerBrief({ ...baseBrief, fanoutDepth: 1, hasSpawnedSubtasks: false });
  assert.doesNotMatch(childBrief, /spawn_subtasks/);
});

test('readMemory and flushMemory auto-initialize missing project directory and default memory docs', t => {
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-planner-autoinit-'));
  const docs = join(root, 'projects');
  const ledger = new Ledger(join(root, 'ledger.sqlite'), docs);
  migratePlanner(ledger);
  t.after(() => {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  });

  // Brand-new project with neither root docsDir nor project subdirectory created yet.
  const initial = readMemory(docs, 'fresh-project');
  assert.equal(initial.projectId, 'fresh-project');
  assert.equal(initial.profile, '# PROFILE (fresh-project)\n');
  assert.equal(initial.state, '# STATE (fresh-project)\n');
  assert.equal(initial.decisions, '# DECISIONS (fresh-project)\n');
  assert.deepEqual(readdirSync(join(docs, 'fresh-project')).sort(), ['DECISIONS.md', 'PROFILE.md', 'STATE.md']);

  // flushMemory on a second brand-new project with no pre-created docs initializes safely and appends notes.
  const stateEvent = ledger.appendEvent({ entityType: 'request', entityId: 'r1', eventType: 'request.planned' });
  const decisionEvent = ledger.appendEvent({ entityType: 'request', entityId: 'r1', eventType: 'request.clarification_answered' });
  ledger.db.prepare('INSERT INTO project_notes VALUES (?,?,?)').run(stateEvent.seq, 'auto-flush-project', 'first state note');
  ledger.db.prepare('INSERT INTO project_notes VALUES (?,?,?)').run(decisionEvent.seq, 'auto-flush-project', 'first decision note');

  flushMemory(ledger, 'auto-flush-project');
  const flushed = readMemory(docs, 'auto-flush-project');
  assert.equal(flushed.profile, '# PROFILE (auto-flush-project)\n');
  assert.ok(flushed.state.startsWith('# STATE (auto-flush-project)\n'));
  assert.ok(flushed.state.includes('first state note'));
  assert.ok(flushed.decisions.startsWith('# DECISIONS (auto-flush-project)\n'));
  assert.ok(flushed.decisions.includes('first decision note'));
  assert.equal(ledger.db.prepare('SELECT COUNT(*) AS n FROM project_notes WHERE project_id=?').get('auto-flush-project')?.n, 0);
});

test('project memory still rejects symlinks, non-regular files and invalid projectId traversal', t => {
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-planner-sec-'));
  const docs = join(root, 'projects');
  const outsideDir = join(root, 'outside');
  mkdirSync(docs, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const outsideFile = join(outsideDir, 'secret.md');
  writeFileSync(outsideFile, 'secret');
  const ledger = new Ledger(join(root, 'ledger.sqlite'), docs);
  migratePlanner(ledger);
  t.after(() => {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  });

  // Invalid projectId / path traversal
  for (const badId of ['', '..', '../escape', 'a/b', 'a\\b', '.hidden', 'trailing.']) {
    assert.throws(() => readMemory(docs, badId), /Invalid project directory/);
    assert.throws(() => writeDoc(docs, badId, 'STATE', 'nope'), /Invalid project directory/);
  }

  // Symlink / junction as project directory
  const linkedProjectDir = join(docs, 'linked-proj');
  symlinkSync(outsideDir, linkedProjectDir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => readMemory(docs, 'linked-proj'), /Expected project directory/);
  assert.throws(() => writeDoc(docs, 'linked-proj', 'PROFILE', 'nope'), /Expected project directory/);

  const event = ledger.appendEvent({ entityType: 'request', entityId: 'r-link', eventType: 'request.planned' });
  ledger.db.prepare('INSERT INTO project_notes VALUES (?,?,?)').run(event.seq, 'linked-proj', 'blocked note');
  assert.throws(() => flushMemory(ledger, 'linked-proj'), /Project memory update pending/);
  ledger.db.prepare('DELETE FROM project_notes WHERE project_id=?').run('linked-proj');

  // Non-regular document (directory masquerading as PROFILE.md)
  const dirDocProject = join(docs, 'dir-doc-proj');
  mkdirSync(join(dirDocProject, 'PROFILE.md'), { recursive: true });
  assert.throws(() => readMemory(docs, 'dir-doc-proj'), /Invalid project document/);
  assert.throws(() => writeDoc(docs, 'dir-doc-proj', 'PROFILE', 'nope'), /Invalid project document/);

  // File symlink as PROFILE.md (skip only if host OS denies unprivileged file symlinks with EPERM)
  const fileLinkProject = join(docs, 'file-link-proj');
  mkdirSync(fileLinkProject, { recursive: true });
  const linkedDoc = join(fileLinkProject, 'PROFILE.md');
  let fileSymlinkCreated = false;
  try {
    symlinkSync(outsideFile, linkedDoc, 'file');
    fileSymlinkCreated = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
  }
  if (fileSymlinkCreated) {
    assert.throws(() => readMemory(docs, 'file-link-proj'), /Invalid project document/);
    assert.throws(() => writeDoc(docs, 'file-link-proj', 'PROFILE', 'nope'), /Invalid project document/);
  }
});

test('Ledger derives default docsDir from KERNEL_DATA_DIR or dirname(dbPath)/projects without Windows /srv fallback', t => {
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-ledger-docsdir-'));
  const dbPath = join(root, 'nested', 'ledger.sqlite');
  mkdirSync(dirname(dbPath), { recursive: true });
  const dataDir = join(root, 'data-dir');
  const explicitDocs = join(root, 'explicit-docs');
  const envDocs = join(root, 'env-docs');
  const savedDocs = process.env.KERNEL_PROJECT_DOCS_DIR;
  const savedData = process.env.KERNEL_DATA_DIR;
  t.after(() => {
    if (savedDocs === undefined) delete process.env.KERNEL_PROJECT_DOCS_DIR;
    else process.env.KERNEL_PROJECT_DOCS_DIR = savedDocs;
    if (savedData === undefined) delete process.env.KERNEL_DATA_DIR;
    else process.env.KERNEL_DATA_DIR = savedData;
    rmSync(root, { recursive: true, force: true });
  });

  // 1. Neither env var set: derives dirname(dbPath)/projects
  delete process.env.KERNEL_PROJECT_DOCS_DIR;
  delete process.env.KERNEL_DATA_DIR;
  const byDbDir = new Ledger(dbPath);
  try {
    assert.equal(byDbDir.docsDir, join(dirname(resolve(dbPath)), 'projects'));
  } finally { byDbDir.close(); }

  // 2. KERNEL_DATA_DIR set (and KERNEL_PROJECT_DOCS_DIR unset): derives KERNEL_DATA_DIR/projects
  process.env.KERNEL_DATA_DIR = dataDir;
  const byDataDir = new Ledger(dbPath);
  try {
    assert.equal(byDataDir.docsDir, join(resolve(dataDir), 'projects'));
  } finally { byDataDir.close(); }

  // 3. KERNEL_PROJECT_DOCS_DIR overrides KERNEL_DATA_DIR
  process.env.KERNEL_PROJECT_DOCS_DIR = envDocs;
  const byEnvDocs = new Ledger(dbPath);
  try {
    assert.equal(byEnvDocs.docsDir, resolve(envDocs));
  } finally { byEnvDocs.close(); }

  // 4. Explicit constructor docsDir has highest priority
  const byExplicit = new Ledger(dbPath, explicitDocs);
  try {
    assert.equal(byExplicit.docsDir, explicitDocs);
  } finally { byExplicit.close(); }

  // 5. :memory: fallback with no env vars stays safe per platform
  assert.equal(resolveDocsDir(':memory:', undefined, {}, 'win32'), join(tmpdir(), 'agent-kernel', 'projects'));
  assert.equal(resolveDocsDir(':memory:', undefined, {}, 'linux'), '/srv/kernel/projects');
});

test('Planner normalizes Android and Swift work into the backend role and preserves Web frontend', () => {
  const items = ['apps/native-android/app-buyer/src/main/kotlin', 'apps/native-ios/App.swift', 'apps/web/src/ui'].map(path => ({
    title: path, kind: 'frontend', goal: 'wire the contract', acceptance: ['works'], constraints: [], ownedPaths: [path],
  }));
  const result = parsePlan(block({ action: 'enqueue', summary: 'routes', stateNote: 'native', tasks: items }));
  assert.equal(result.action, 'enqueue');
  assert.deepEqual(result.tasks.map(task => task.kind), ['backend', 'backend', 'frontend']);
});

test('ADR-17: attachments and ownerVerbatim deterministically survive Planner omission and render verbatim in buildWorkerBrief', async (t) => {
  const f = fixture(t);
  const reqAttachments = ['/tmp/demo/shot-1.png', '/tmp/demo/clip-1.mp4'];
  const ownerVerbatim = '请严格按照附件截图修复按钮圆角与视频播放进度条。';
  const req = f.api.submitRequest({
    projectId: 'test',
    prompt: '请看截图修复 UI',
    attachments: reqAttachments,
    ownerVerbatim,
  });
  await f.tick();

  // Planner LLM omits attachments and ownerVerbatim on one task, and adds an extra task-level attachment on another.
  await f.reply({
    action: 'enqueue',
    summary: 'two wave tasks',
    stateNote: 'ui fix',
    tasks: [
      {
        id: 'w1-ui',
        wave: 1,
        title: 'Fix button',
        kind: 'frontend',
        goal: 'Adjust border radius',
        acceptance: ['passes'],
        constraints: [],
        ownedPaths: ['apps/web/button'],
      },
      {
        id: 'w1-player',
        wave: 1,
        title: 'Fix player',
        kind: 'frontend',
        goal: 'Adjust progress bar',
        acceptance: ['passes'],
        constraints: [],
        ownedPaths: ['apps/web/player'],
        attachments: ['/tmp/demo/clip-1.mp4', '/tmp/demo/extra.webp'],
      },
    ],
  });

  const settled = f.api.getRequest(req.id);
  assert.equal(settled.status, 'planned');
  assert.equal(settled.enqueuedTaskIds.length, 2);

  const tasks = f.api.listTasks({ projectId: 'test' }) as unknown as Array<{ id: string; title: string; spec: Record<string, unknown> }>;
  const uiTask = tasks.find((item) => item.title === 'Fix button')!;
  const playerTask = tasks.find((item) => item.title === 'Fix player')!;

  assert.deepEqual(uiTask.spec.attachments, reqAttachments);
  assert.equal(uiTask.spec.ownerVerbatim, ownerVerbatim);
  assert.deepEqual(playerTask.spec.attachments, ['/tmp/demo/shot-1.png', '/tmp/demo/clip-1.mp4', '/tmp/demo/extra.webp']);
  assert.equal(playerTask.spec.ownerVerbatim, ownerVerbatim);

  const brief = buildWorkerBrief({
    taskId: uiTask.id,
    title: uiTask.title,
    spec: {
      kind: 'frontend',
      goal: 'Adjust border radius',
      acceptance: ['passes'],
      constraints: [],
      attachments: uiTask.spec.attachments as string[],
      ownerVerbatim: uiTask.spec.ownerVerbatim as string,
      verifyProfile: 'standard',
      dispatchable: true,
    },
    projectName: 'test',
    defaultBranch: 'main',
    branch: 'ak-ui-1',
    contract: { commands: [] },
  });
  assert.ok(brief.includes(`## Owner verbatim request\n${ownerVerbatim}`));
  assert.ok(brief.includes(`## Attached reference files\n/tmp/demo/shot-1.png\n/tmp/demo/clip-1.mp4`));

  // Fallback extraction from prompt media paths when attachments is omitted, ignoring HTTP URLs.
  const fallbackReq = f.api.submitRequest({
    projectId: 'test',
    prompt: '请参考 /tmp/demo/ref-ui.png 和 C:\\demo-media\\flow.mp4，不要误抓 https://example.com/logo.png。',
  });
  await f.tick();
  await f.reply(plan);
  const fallbackTaskId = f.api.getRequest(fallbackReq.id).enqueuedTaskIds[0]!;
  const fallbackTask = f.api.getTask(fallbackTaskId) as { spec: { attachments?: string[]; ownerVerbatim?: string } };
  assert.deepEqual(fallbackTask.spec.attachments, ['/tmp/demo/ref-ui.png', 'C:\\demo-media\\flow.mp4']);
  assert.equal(
    fallbackTask.spec.ownerVerbatim,
    '请参考 /tmp/demo/ref-ui.png 和 C:\\demo-media\\flow.mp4，不要误抓 https://example.com/logo.png。',
  );

  // HTTP / MCP enqueue_task and fanout_tasks also accept and propagate attachments & ownerVerbatim.
  const server = createKernelApiServer({ ledger: f.ledger, token: 'test-token' });
  const { port } = await server.listen();
  const callMcp = async (name: string, args: Record<string, unknown>) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(res.ok, true);
    const json = await res.json() as { result: { content: [{ text: string }] } };
    return JSON.parse(json.result.content[0].text) as Record<string, unknown>;
  };
  try {
    const direct = await callMcp('enqueue_task', {
      projectId: 'test',
      title: 'Direct with media',
      attachments: ['/tmp/demo/direct.png'],
      ownerVerbatim: '直接入队原文',
    });
    assert.deepEqual((direct.spec as Record<string, unknown>).attachments, ['/tmp/demo/direct.png']);
    assert.equal((direct.spec as Record<string, unknown>).ownerVerbatim, '直接入队原文');

    const fanout = await callMcp('fanout_tasks', {
      projectId: 'test',
      attachments: ['/tmp/demo/batch.png'],
      ownerVerbatim: '批量扇出原文',
      tasks: [{ title: 'Sub A', attachments: ['/tmp/demo/sub-a.jpg'] }],
      joinTask: { title: 'Join' },
    }) as { taskIds: string[]; joinTaskId: string };
    const subA = f.api.getTask(fanout.taskIds[0]!) as { spec: Record<string, unknown> };
    const join = f.api.getTask(fanout.joinTaskId) as { spec: Record<string, unknown> };
    assert.deepEqual(subA.spec.attachments, ['/tmp/demo/batch.png', '/tmp/demo/sub-a.jpg']);
    assert.equal(subA.spec.ownerVerbatim, '批量扇出原文');
    assert.deepEqual(join.spec.attachments, ['/tmp/demo/batch.png']);
    assert.equal(join.spec.ownerVerbatim, '批量扇出原文');
  } finally {
    await server.close();
  }
});

test('planner delivers failed, direct answers and clarification questions, suppressing stale requests and cards', async t => {
  const f = fixture(t);
  const sent: string[] = [];
  const relay = new OutboxRelay(f.ledger.outbox, {}, { send: async m => { sent.push(m.body); } });
  const drain = () => new Promise<void>(resolve => setImmediate(resolve));
  relay.start();
  try {
    await drain();
    for (const result of [answer, { action: 'invalid' }, clarify]) {
      const id = f.submit();
      await f.tick();
      await f.reply(result);
      await drain();
      const body = sent.find(message => message.includes(id));
      assert.ok(body && body.includes('项目：test'), JSON.stringify(sent));
      if (result === answer) assert.ok(body.includes(answer.summary));
      else if (result === clarify) assert.ok(body.includes(clarify.question));
      else assert.match(body, /规划失败[\s\S]*原因：.+/);
    }
    assert.equal(sent.length, 3);
    assert.deepEqual(f.ledger.outbox.list(['sent'], 10).map(r => [r.eventType, r.taskId]),
      [['decision.opened', null], ['request.failed', null], ['request.answered', null]]);
  } finally { await relay.stop(); }

  const stale = f.submit();
  await f.tick();
  await f.reply(answer);
  f.ledger.db.prepare("UPDATE plan_requests SET status='cancelled' WHERE id=?").run(stale);
  const clarified = f.submit();
  await f.tick();
  await f.reply(clarify);
  const card = f.ledger.db.prepare('SELECT decision_card_id AS id FROM plan_requests WHERE id=?').get(clarified)!;
  f.api.answerDecision(String(card.id), { answer: '1' });
  relay.start();
  await drain();
  await relay.stop();
  assert.equal(sent.length, 3);
  assert.ok(f.ledger.outbox.list(['superseded'], 10).every(r => r.supersededReason));
  assert.equal(f.ledger.outbox.list(['superseded'], 10).length, 2);
});

test('Wave 0 plus Wave 1 without a join reports exactly one final batch', async t => {
  const f = fixture(t);
  const id = f.submit();
  await f.tick();
  await f.reply({ ...plan, tasks: ['root', 'left', 'right'].map((key, i) => ({
    ...task, id: key, title: key, wave: i ? 1 : 0, ownedPaths: ['src/' + key],
  })) });
  const ids = f.api.getRequest(id).enqueuedTaskIds;
  assert.equal(ids.length, 3);
  const state = new TaskStateMachine(f.ledger);
  const types = () => f.ledger.outbox.list(['pending'], 10).map(r => r.eventType);
  assert.ok(!types().includes('request.answered'));
  state.completeDirectTask(ids[0]!);
  state.completeDirectTask(ids[1]!);
  assert.ok(!types().includes('batch.settled'));
  state.completeDirectTask(ids[2]!);
  assert.equal(types().filter(type => type === 'batch.settled').length, 1);
  assert.equal(types().filter(type => type === 'task.completed').length, 1);
});
