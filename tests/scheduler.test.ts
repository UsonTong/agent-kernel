import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Ledger, Scheduler, TaskNotDeferrableError, TaskStateMachine, type DispatchPlan } from '../src/index.js';

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(process.cwd(), '.test-tmp-scheduler-'));
  const ledger = new Ledger(join(directory, 'scheduler.sqlite'));
  t.after(() => {
    ledger.close();
    rmSync(directory, { recursive: true });
  });
  const project = ledger.db.prepare(`
    INSERT INTO projects (id, name, repo_path, default_branch, verify_command, created_at, updated_at)
    VALUES (?, ?, '/repo', 'main', 'pnpm test', 0, 0)
  `);
  for (const id of ['p1', 'p2', 'p3']) project.run(id, id);

  function addTask(id: string, projectId: string, provider?: string, priority = 0, order = 0, created = 0): void {
    ledger.db.prepare(`
      INSERT INTO tasks (id, project_id, title, spec_json, priority, queue_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, id, JSON.stringify({ provider }), priority, order, created, created);
  }

  function addCard(id: string, taskId: string | null): void {
    ledger.db.prepare(`
      INSERT INTO decision_cards (id, project_id, task_id, kind, title, context_md, question, options_json, created_at)
      VALUES (?, 'p1', ?, 'review', ?, '', '?', '[]', 0)
    `).run(id, taskId, id);
  }

  return { ledger, state: new TaskStateMachine(ledger), addTask, addCard };
}

function begin(state: TaskStateMachine, plan: DispatchPlan, nowMs: number) {
  const credentials = { ownerId: plan.task.leaseOwner!, fencingToken: plan.task.fencingToken, nowMs };
  const execution = { id: `${plan.taskId}-${plan.task.fencingToken}`, provider: plan.provider, startedAt: nowMs, status: 'running' };
  state.transitionTask(plan.taskId, 'running', credentials);
  state.recordExecution(plan.taskId, execution, credentials);
  return { credentials, execution };
}

test('ADR-14 express overflows all three coding caps by one and freezes fresh same-project work', t => {
  const { ledger, state, addTask } = fixture(t);
  const scheduler = new Scheduler(ledger, { maxGlobalCoding: 1, maxPerProvider: 1 });
  addTask('running', 'p1', 'codex');
  const [old] = scheduler.tick(1).dispatches;
  const { credentials, execution } = begin(state, old!, 2);
  addTask('urgent', 'p1', 'codex');
  addTask('urgent-elsewhere', 'p2', 'codex');
  addTask('normal-next', 'p1', 'codex', 1000);
  state.setTaskLane('urgent', 'express', 3);
  state.setTaskLane('urgent-elsewhere', 'express', 3);
  const batch = scheduler.tick(3);
  assert.deepEqual(batch.dispatches.map(plan => plan.taskId), ['urgent']);
  assert.ok(batch.skipped.some(skip => skip.taskId === 'urgent-elsewhere' && skip.reason === 'global_concurrency'));
  const urgent = begin(state, batch.dispatches[0]!, 4);
  assert.equal(state.getTask('running').status, 'running');
  assert.equal(ledger.db.prepare('SELECT status FROM executions WHERE id=?').get(execution.id)?.status, 'running');
  state.transitionTask('running', 'verifying', { ...credentials, nowMs: 5 });
  state.transitionTask('running', 'ready_to_merge', { ...credentials, nowMs: 6 });
  state.transitionTask('urgent', 'verifying', { ...urgent.credentials, nowMs: 7 });
  state.setTaskLane('urgent-elsewhere', 'normal', 7);
  assert.deepEqual(scheduler.tick(8, 'normal-next').skipped.find(skip => skip.taskId === 'normal-next'),
    { taskId: 'normal-next', reason: 'express_freeze' });
  state.setTaskLane('urgent', 'normal', 9);
  state.transitionTask('urgent', 'ready_to_merge', { ...urgent.credentials, nowMs: 9 });
  assert.equal(scheduler.tick(10).dispatches[0]?.taskId, 'normal-next');
});

test('ADR-14 hour-old normal work outranks a fresh high priority arrival with express switched off', t => {
  const { ledger, state, addTask } = fixture(t);
  const hour = 60 * 60_000;
  const scheduler = new Scheduler(ledger, {
    maxGlobalCoding: 1, express: { maxGlobal: 0, maxPerProject: 1, autoPriority: 100, agingBoostMinutes: 60 },
  });
  addTask('old', 'p1');
  addTask('high', 'p1', 'codex', 1000, 1, hour - 1);
  state.setTaskLane('high', 'express', hour - 1);
  assert.deepEqual(scheduler.tick(hour).dispatches.map(plan => plan.taskId), ['old']);
});

test('ADR-14 records the express landing atomically with verified completion', t => {
  const { ledger, state, addTask } = fixture(t);
  addTask('landing', 'p1');
  state.setTaskLane('landing', 'express', 1);
  const scheduler = new Scheduler(ledger);
  const [plan] = scheduler.tick(2).dispatches;
  const { credentials, execution } = begin(state, plan!, 3);
  state.transitionTask('landing', 'verifying', { ...credentials, nowMs: 4 });
  state.recordVerdict('landing', 'verified', {}, { ...credentials, nowMs: 5 });
  state.completeVerifiedTask('landing', { ...execution, status: 'completed', finishedAt: 6 },
    { branch: 'work', commit: 'head', baseCommit: 'base' }, { ...credentials, nowMs: 6 },
    () => ({ branch: 'published', commit: 'head' }));
  assert.equal(state.getTask('landing').status, 'done');
  assert.deepEqual(ledger.queryEvents({ limit: 50 }).filter(event => event.eventType === 'express_landed')
    .map(event => event.payload), [{ projectId: 'p1', taskId: 'landing', headCommit: 'head', branch: 'published' }]);
});

test('schedules ten tasks across three projects in multiple rounds within all concurrency limits', (t) => {
  const { ledger, state, addTask } = fixture(t);
  const tasks = [
    ['a1', 'p1', 'claude'], ['a2', 'p1', 'codex'], ['a3', 'p1', 'claude'], ['a4', 'p1', 'codex'],
    ['b1', 'p2', 'claude'], ['b2', 'p2', 'codex'], ['b3', 'p2', 'codex'],
    ['c1', 'p3', 'codex'], ['c2', 'p3', 'claude'], ['c3', 'p3', 'codex'],
  ] as const;
  tasks.forEach(([id, projectId, provider], order) => addTask(id, projectId, provider, 0, order));
  const scheduler = new Scheduler(ledger, { maxPerProvider: { claude: 1, codex: 2 } });
  const finished: string[] = [];

  for (let round = 0; round < tasks.length && finished.length < tasks.length; round += 1) {
    const now = 100 * round;
    const batch = scheduler.tick(now);
    assert.equal(batch.blockedReason, null);
    assert.ok(batch.dispatches.length >= 1);
    assert.ok(batch.dispatches.length <= 3);
    assert.equal(new Set(batch.dispatches.map(({ projectId }) => projectId)).size, batch.dispatches.length);
    if (round === 0) {
      assert.deepEqual(batch.dispatches.map(({ taskId }) => taskId), ['a1', 'b2', 'c1']);
      assert.ok(batch.skipped.some(({ taskId, reason }) => taskId === 'b1' && reason === 'provider_concurrency'));
      assert.ok(batch.skipped.some(({ reason }) => reason === 'project_concurrency'));
      assert.ok(batch.skipped.some(({ reason }) => reason === 'global_concurrency'));
    }
    assert.ok(batch.dispatches.filter(({ provider }) => provider === 'claude').length <= 1);
    assert.ok(batch.dispatches.filter(({ provider }) => provider === 'codex').length <= 2);
    const running = batch.dispatches.map((plan) => ({ plan, ...begin(state, plan, now + 1) }));
    const active = ledger.db.prepare(`
      SELECT provider, count(*) AS count FROM executions WHERE status IN ('starting', 'running') GROUP BY provider
    `).all();
    for (const row of active) {
      assert.ok(typeof row.count === 'number' && row.count <= (row.provider === 'claude' ? 1 : 2));
    }
    assert.deepEqual(scheduler.tick(now + 2).dispatches, []);

    for (const { plan, execution, credentials } of running) {
      const { taskId } = plan;
      state.transitionTask(taskId, 'verifying', { ...credentials, nowMs: now + 3 });
      state.recordExecution(taskId, { ...execution, status: 'finished', finishedAt: now + 4 }, { ...credentials, nowMs: now + 4 });
      state.transitionTask(taskId, 'ready_to_merge', { ...credentials, nowMs: now + 5 });
      const merger = state.transitionTask(taskId, 'merging', { ownerId: 'merger', leaseDurationMs: 100, nowMs: now + 6 });
      state.transitionTask(taskId, 'done', { ownerId: 'merger', fencingToken: merger.fencingToken, nowMs: now + 7 });
      finished.push(taskId);
    }
  }
  assert.deepEqual(finished.sort(), tasks.map(([id]) => id).sort());
  assert.equal(ledger.queryEvents({ limit: 100 }).filter(({ eventType }) => eventType === 'task.claimed').length, 10);
  assert.deepEqual(scheduler.tick(1500).dispatches, []);
});

test('holds provider reservations across ticks, hands off to execution rows and ignores fenced executions', (t) => {
  const { ledger, state, addTask } = fixture(t);
  const scheduler = new Scheduler(ledger);
  addTask('one', 'p1', 'claude');
  const [first] = scheduler.tick(1).dispatches;
  assert.ok(first);

  addTask('two', 'p2', 'claude');
  const [second] = scheduler.tick(2).dispatches;
  assert.ok(second);
  assert.equal(second.taskId, 'two');
  addTask('three', 'p3', 'claude');
  assert.deepEqual(scheduler.tick(3).skipped, [{ taskId: 'three', reason: 'provider_concurrency' }]);

  const running = begin(state, first, 4);
  assert.deepEqual(scheduler.tick(5).skipped, [{ taskId: 'three', reason: 'provider_concurrency' }]);
  state.transitionTask('one', 'paused', { ...running.credentials, nowMs: 6 });
  assert.deepEqual(scheduler.tick(7).dispatches.map(({ taskId }) => taskId), ['three']);
  assert.equal(ledger.db.prepare("SELECT status FROM executions WHERE id = 'one-1'").get()?.status, 'running');

  const secondRun = begin(state, second, 8);
  addTask('four', 'p1', 'claude');
  assert.deepEqual(scheduler.tick(9).skipped, [{ taskId: 'four', reason: 'provider_concurrency' }]);
  state.recordExecution('two', { ...secondRun.execution, status: 'finished', finishedAt: 10 }, { ...secondRun.credentials, nowMs: 10 });
  assert.deepEqual(scheduler.tick(11).dispatches.map(({ taskId }) => taskId), ['four']);
});

test('keeps the project slot during verification and reserves coding capacity for a resumed author', (t) => {
  const { ledger, state, addTask } = fixture(t);
  ledger.db.exec("UPDATE projects SET max_concurrency = 2 WHERE id = 'p1'");
  addTask('claimed', 'p1', 'claude', 3);
  addTask('running', 'p1', 'codex', 2);
  addTask('verifying', 'p2', 'codex', 1);
  addTask('waiting', 'p3', 'grok');
  addTask('same-project', 'p2', 'grok');
  const scheduler = new Scheduler(ledger);
  const expected = scheduler.tick(0);
  assert.deepEqual(expected.dispatches.map(({ taskId, projectId }) => [taskId, projectId]), [
    ['claimed', 'p1'], ['running', 'p1'], ['verifying', 'p2'],
  ]);
  for (const plan of expected.dispatches) {
    if (plan.taskId === 'claimed') continue;
    const { credentials } = begin(state, plan, 1);
    if (plan.taskId === 'verifying') state.transitionTask('verifying', 'verifying', { ...credentials, nowMs: 2 });
  }
  const verification = state.getTask('verifying');
  assert.equal(scheduler.reserveRework(verification.id, verification.fencingToken, 'codex', 3), true);
  assert.deepEqual(scheduler.tick(4).skipped, [
    { taskId: 'same-project', reason: 'global_concurrency' },
    { taskId: 'waiting', reason: 'global_concurrency' },
  ]);
  scheduler.releaseReworkReservation(verification.id, verification.fencingToken);
  const concurrent = scheduler.tick(5);
  assert.deepEqual(concurrent.skipped, [{ taskId: 'same-project', reason: 'project_concurrency' }]);
  assert.deepEqual(concurrent.dispatches.map(({ taskId }) => taskId), ['waiting']);
});

test('defers a queued task to the global tail and preserves deterministic priority and tie ordering', (t) => {
  const { ledger, addTask } = fixture(t);
  const scheduler = new Scheduler(ledger, { routeProvider: () => 'default-provider' });
  addTask('late', 'p1', undefined, 3, 5, 2);
  addTask('b', 'p1', undefined, 3, 5, 1);
  addTask('a', 'p1', undefined, 3, 5, 1);
  addTask('defer', 'p1', undefined, 3, 0, 0);
  addTask('global-tail', 'p2', 'claude', 0, 100);
  const first = scheduler.deferTask('defer', 10);
  assert.deepEqual(first, { queueOrder: 101, deferCount: 1 });
  assert.deepEqual(scheduler.deferTask('defer', 11), { queueOrder: 102, deferCount: 2 });
  assert.equal(ledger.db.prepare("SELECT updated_at FROM tasks WHERE id = 'defer'").get()?.updated_at, 11);
  assert.deepEqual(ledger.queryEvents({ taskId: 'defer' }).map(({ eventType, payload }) => [eventType, payload]), [
    ['task.deferred', first], ['task.deferred', { queueOrder: 102, deferCount: 2 }],
  ]);
  ledger.db.exec(`
    CREATE TEMP TRIGGER reject_defer BEFORE INSERT ON events WHEN NEW.event_type = 'task.deferred'
    BEGIN SELECT RAISE(ABORT, 'reject defer for test'); END;
  `);
  assert.throws(() => scheduler.deferTask('defer', 12), /reject defer for test/);
  ledger.db.exec('DROP TRIGGER reject_defer');
  const afterFailure = ledger.db.prepare("SELECT queue_order, defer_count, updated_at FROM tasks WHERE id = 'defer'").get();
  assert.deepEqual({ ...afterFailure }, { queue_order: 102, defer_count: 2, updated_at: 11 });
  assert.equal(ledger.queryEvents({ taskId: 'defer' }).length, 2);
  const result = scheduler.tick(12);
  assert.deepEqual(result.dispatches.map(({ taskId, provider }) => [taskId, provider]), [
    ['a', 'default-provider'], ['global-tail', 'claude'],
  ]);
  assert.deepEqual(result.skipped.map(({ taskId }) => taskId), ['b', 'late', 'defer']);
  assert.throws(() => scheduler.deferTask('a', 13), TaskNotDeferrableError);
});

test('deduplicates open cards by task and resumes scheduling below the pending review threshold', (t) => {
  const { ledger, state, addTask, addCard } = fixture(t);
  addTask('review', 'p1');
  const reviewing = state.claimTask('review', 'reviewer', 100, 0);
  const guard = { ownerId: 'reviewer', fencingToken: reviewing.fencingToken };
  state.transitionTask('review', 'running', { ...guard, nowMs: 1 });
  state.transitionTask('review', 'needs_decision', { ...guard, nowMs: 2 });
  addCard('same-one', 'review');
  addCard('same-two', 'review');
  addTask('next', 'p2');
  addCard('independent', null);

  const scheduler = new Scheduler(ledger);
  assert.equal(scheduler.tick(3).blockedReason, 'pending_review_backpressure');
  assert.equal(state.getTask('next').status, 'queued');
  ledger.db.exec("UPDATE decision_cards SET status = 'answered' WHERE id = 'independent'");
  const resumed = scheduler.tick(4);
  assert.equal(resumed.blockedReason, null);
  assert.deepEqual(resumed.dispatches.map(({ taskId }) => taskId), ['next']);

  ledger.db.exec("UPDATE decision_cards SET status = 'answered'");
  state.transitionTask('review', 'queued', { nowMs: 5 });
  addCard('independent-two', null);
  addCard('independent-three', null);
  assert.equal(scheduler.tick(6).blockedReason, 'pending_review_backpressure');
});

test('pauses and resumes at scheduler, project and task level while still reclaiming expired leases', (t) => {
  const { ledger, state, addTask } = fixture(t);
  addTask('expiring', 'p1');
  addTask('project-task', 'p2');
  addTask('paused-task', 'p3');
  const scheduler = new Scheduler(ledger);
  state.claimTask('expiring', 'old-owner', 3, 0);
  scheduler.pause();
  scheduler.pauseProject('p2', 1);
  scheduler.pauseTask('paused-task', { nowMs: 1 });
  const paused = scheduler.tick(3);
  assert.equal(paused.blockedReason, 'scheduler_paused');
  assert.deepEqual(paused.dispatches, []);
  assert.deepEqual(paused.reclaimed.map(({ id }) => id), ['expiring']);
  scheduler.resume();
  assert.deepEqual(scheduler.tick(4).dispatches.map(({ taskId }) => taskId), ['expiring']);
  assert.equal(state.getTask('paused-task').status, 'paused');
  scheduler.resumeProject('p2', 5);
  assert.deepEqual(scheduler.tick(5).dispatches.map(({ taskId }) => taskId), ['project-task']);
  scheduler.resumeTask('paused-task', { nowMs: 6 });
  assert.deepEqual(scheduler.tick(6).skipped, [{ taskId: 'paused-task', reason: 'provider_concurrency' }]);

  const claimed = state.getTask('expiring');
  state.transitionTask('expiring', 'paused', { ownerId: claimed.leaseOwner!, fencingToken: claimed.fencingToken, nowMs: 7 });
  assert.deepEqual(scheduler.tick(7).dispatches.map(({ taskId }) => taskId), ['paused-task']);
});
