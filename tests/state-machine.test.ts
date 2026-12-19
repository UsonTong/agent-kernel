import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readExecutionHealth } from '../src/state/execution-health.js';
import {
  ExecutionLeaseConflictError, InvalidStateTransitionError, Ledger, LeaseExpiredError,
  StaleFencingTokenError, TaskNotClaimableError, TaskStateMachine, type LeaseWriteOptions,
} from '../src/index.js';

function fixture(t: TestContext, ...taskIds: string[]) {
  const directory = mkdtempSync(join(process.cwd(), '.test-tmp-state-'));
  const ledger = new Ledger(join(directory, 'agent.sqlite'));
  t.after(() => {
    ledger.close();
    rmSync(directory, { recursive: true });
  });
  ledger.db.exec(`
    INSERT INTO projects (id, name, repo_path, default_branch, verify_command, created_at, updated_at)
    VALUES ('project', 'Agent Kernel', '/repo', 'main', 'pnpm test', 0, 0);
  `);
  const insert = ledger.db.prepare(`
    INSERT INTO tasks (id, project_id, title, spec_json, created_at, updated_at)
    VALUES (?, 'project', ?, '{}', 0, 0)
  `);
  for (const taskId of taskIds) insert.run(taskId, taskId);
  return { ledger, state: new TaskStateMachine(ledger) };
}

function makeMergeReady(state: TaskStateMachine, taskId: string): void {
  const claim = state.claimTask(taskId, 'worker', 100, 0);
  const guard = { ownerId: 'worker', fencingToken: claim.fencingToken };
  state.transitionTask(taskId, 'running', { ...guard, nowMs: 1 });
  state.transitionTask(taskId, 'verifying', { ...guard, nowMs: 2 });
  const ready = state.transitionTask(taskId, 'ready_to_merge', { ...guard, nowMs: 3 });
  assert.equal(ready.leaseOwner, null);
  assert.equal(ready.leaseExpiresAt, null);
  assert.equal(ready.fencingToken, claim.fencingToken + 1);
}

function readProtectedData(ledger: Ledger) {
  return {
    tasks: ledger.db.prepare('SELECT * FROM tasks ORDER BY id').all(),
    executions: ledger.db.prepare('SELECT * FROM executions ORDER BY id').all(),
    events: ledger.queryEvents(),
  };
}

function healthFixture(t: TestContext) {
  const { ledger, state } = fixture(t, 'task');
  const { fencingToken } = state.claimTask('task', 'owner', 100, 0);
  const guard = { ownerId: 'owner', fencingToken };
  state.transitionTask('task', 'running', { ...guard, nowMs: 1 });
  state.recordExecution('task', { id: 'exec', dispatchId: 'author', startedAt: 2, provider: 'codex', status: 'running' },
    { ...guard, nowMs: 2 });
  const progress = (nowMs: number, value: string | null) =>
    state.observeWorker('task', 'exec', 'author', value, { ...guard, nowMs },
      value === null ? undefined : { contentHash: createHash('sha256').update(value).digest('hex') });
  const read = (now: number) => readExecutionHealth(ledger, 'task', now, 20)!;
  return { ledger, state, guard, progress, read };
}

test('execution health never infers recovery from legacy activity fingerprints or quoted balance warnings', (t) => {
  const { ledger, guard, progress, read } = healthFixture(t);
  const message = (ts: number, body: string) => ledger.appendEvent({ ts, taskId: 'task', entityType: 'orca_message',
    entityId: 'msg-' + ts, fencingToken: guard.fencingToken, eventType: 'autopilot.message_received',
    payload: { dispatchId: 'author', type: 'escalation', body } });
  progress(3, 'first');
  message(4, 'Order payment failed\n⚠ Insufficient account balance');
  message(5, 'Example: ⚠ Insufficient account balance');
  ledger.appendEvent({ ts: 5, taskId: 'task', entityType: 'orca_message', entityId: 'order', fencingToken: guard.fencingToken,
    eventType: 'autopilot.message_received', payload: { dispatchId: 'author', type: 'escalation', subject: 'Order payment',
      body: '⚠ Insufficient account balance' } });
  assert.equal(read(5).health, 'progressing');
  message(6, 'HTTP 502');
  ledger.appendEvent({ ts: 7, taskId: 'task', entityType: 'execution', entityId: 'exec', fencingToken: guard.fencingToken,
    eventType: 'execution.progress', payload: { dispatchId: 'author', fingerprint: 'new-activity-only' } });
  assert.equal(read(8).health, 'model_failure');
  assert.equal(read(8).lastProgressAt, 3);
  assert.equal(read(8).httpStatus, 502);
});

test('execution health separates lease expiry from stale reports, preserves progress and recovers without writes', (t) => {
  const { ledger, state, guard, progress, read } = healthFixture(t);
  assert.equal(read(3).health, 'unknown');
  assert.equal(read(3).lastHeartbeatAt, null);
  assert.equal(read(3).lastProgressAt, null);
  progress(5, 'first');
  state.heartbeatLease('task', 'owner', guard.fencingToken, 100, 24);
  const before = readProtectedData(ledger);
  assert.equal(read(24).health, 'progressing');
  assert.equal(read(25).health, 'report_stale');
  assert.equal(read(25).lastHeartbeatAt, 24);
  assert.equal(read(25).lastProgressAt, 5);
  assert.equal(read(124).health, 'heartbeat_expired');
  assert.equal(read(124).lastProgress, 'first');
  assert.deepEqual(readProtectedData(ledger), before);
  progress(26, null);
  assert.equal(read(50).health, 'waiting');
  assert.equal(read(50).lastProgressAt, 5);
  progress(51, 'second');
  assert.equal(read(51).health, 'progressing');
  progress(30, 'late');
  assert.equal(read(52).lastProgress, 'second');
  assert.equal(read(52).lastProgressAt, 51);
  state.transitionTask('task', 'verifying', { ...guard, nowMs: 55 });
  state.requestRework('task', {}, { ...guard, nowMs: 56 });
  assert.equal(read(57).lastProgress, null);
  assert.equal(read(57).health, 'unknown');
});

test('execution health uses scoped provider diagnostics and explicit exit evidence only', (t) => {
  const { ledger, state, guard, progress, read } = healthFixture(t);
  const message = (ts: number, body: string, dispatchId = 'author', outcome = 'failed') =>
    ledger.appendEvent({ ts, taskId: 'task', entityType: 'orca_message', entityId: 'msg-' + ts,
      fencingToken: guard.fencingToken, eventType: 'autopilot.message_received',
      payload: { dispatchId, type: 'worker_done', outcome, body } });
  progress(3, 'a');
  message(4, 'HTTP 401', 'other');
  message(5, 'HTTP 429', 'author', 'succeeded');
  message(6, 'HTTP 502\nCompiling');
  assert.equal(read(6).health, 'progressing');
  for (const [ts, code] of [[7, 401], [10, 429], [13, 502]] as const) {
    message(ts, 'Last error: HTTP ' + code + ' sensitive output');
    const health = read(ts);
    assert.equal(health.health, 'model_failure');
    assert.equal(health.httpStatus, code);
    assert.equal(health.lastProgressAt, ts === 7 ? 3 : ts - 2);
    assert.ok(!JSON.stringify(health).includes('sensitive'));
    progress(ts + 1, 'recovered-' + ts);
    assert.equal(read(ts + 1).health, 'progressing');
    assert.equal(read(ts + 1).httpStatus, null);
  }
  message(9, 'HTTP 502');
  assert.equal(read(16).health, 'progressing');
  assert.ok(state.reconcileLostExecution({ taskId: 'task', executionId: 'exec', dispatchId: 'author',
    fencingToken: guard.fencingToken }, 'reconciled_lost', { orcaState: 'exited' }, 17));
  assert.equal(read(18).health, 'exited');
  assert.equal(read(18).current, false);
  assert.equal(read(18).lastProgressAt, 14);
  state.claimTask('task', 'new', 100, 19);
  assert.equal(read(20).health, 'unknown');
  assert.equal(read(20).executionId, null);
});

test('accepts legal state changes, rejects illegal edges, and immediately fences released leases', (t) => {
  const { ledger, state } = fixture(t, 'task');
  assert.throws(() => state.transitionTask('task', 'running', { nowMs: 0 }), InvalidStateTransitionError);
  assert.throws(() => state.transitionTask('task', 'claimed', { nowMs: 0 }), InvalidStateTransitionError);
  assert.deepEqual(ledger.queryEvents(), []);

  assert.equal(state.transitionTask('task', 'paused', { nowMs: 1 }).status, 'paused');
  assert.throws(() => state.claimTask('task', 'worker', 100, 2), TaskNotClaimableError);
  assert.equal(state.transitionTask('task', 'queued', { nowMs: 2 }).status, 'queued');
  const claim = state.claimTask('task', 'worker', 100, 3);
  const guard = { ownerId: 'worker', fencingToken: claim.fencingToken };
  assert.equal(claim.fencingToken, 1);
  assert.throws(() => state.transitionTask('task', 'running', { nowMs: 4 }), StaleFencingTokenError);
  assert.throws(() => state.transitionTask('task', 'done', { ...guard, nowMs: 4 }), InvalidStateTransitionError);
  const running = state.transitionTask('task', 'running', { ...guard, nowMs: 4 });
  assert.deepEqual(running, { ...claim, status: 'running', updatedAt: 4 });

  const deferred = state.transitionTask('task', 'rework_queued', { ...guard, nowMs: 5 });
  assert.deepEqual(deferred, {
    id: 'task', status: 'rework_queued', leaseOwner: null, leaseExpiresAt: null, fencingToken: 2, updatedAt: 5,
  });
  assert.throws(() => state.transitionTask('task', 'cancelled', { ...guard, nowMs: 5 }), StaleFencingTokenError);
  assert.equal(state.claimTask('task', 'worker', 100, 6).fencingToken, 3);
  const cancelled = state.transitionTask('task', 'cancelled', { ...guard, fencingToken: 3, nowMs: 7 });
  assert.equal(cancelled.fencingToken, 4);
  assert.throws(() => state.transitionTask('task', 'queued', { nowMs: 7 }), InvalidStateTransitionError);
  assert.throws(() => state.claimTask('task', 'worker', 100, 8), TaskNotClaimableError);
  assert.deepEqual(ledger.queryEvents({ taskId: 'task' }).map(({ eventType, fencingToken }) => [eventType, fencingToken]), [
    ['task.transitioned', 0], ['task.transitioned', 0], ['task.claimed', 1], ['task.transitioned', 1],
    ['task.transitioned', 2], ['task.claimed', 3], ['task.transitioned', 4],
  ]);
});

test('renews a matching lease and rejects writes at expiry and after reclaim without changing data', (t) => {
  const { ledger, state } = fixture(t, 'task');
  const claim = state.claimTask('task', 'old-owner', 100, 1000);
  const stale = { ownerId: 'old-owner', fencingToken: claim.fencingToken, nowMs: 1150 };
  assert.throws(() => state.heartbeatLease('task', 'wrong-owner', claim.fencingToken, 100, 1010), StaleFencingTokenError);
  assert.throws(() => state.heartbeatLease('task', 'old-owner', claim.fencingToken + 1, 100, 1010), StaleFencingTokenError);
  const renewed = state.heartbeatLease('task', 'old-owner', claim.fencingToken, 100, 1050);
  assert.deepEqual(renewed, { ...claim, leaseExpiresAt: 1150, updatedAt: 1050 });

  const execution = { id: 'prior-run', provider: 'codex', status: 'running', startedAt: 1060, summary: { progress: 1 } };
  state.recordExecution('task', execution, { ...stale, nowMs: 1060 });
  state.recordVerdict('task', 'unverified', { reason: 'pending' }, { ...stale, nowMs: 1061 });

  const writesWithOldCredentials = [
    () => state.heartbeatLease('task', stale.ownerId, stale.fencingToken, 100, 1150),
    () => state.transitionTask('task', 'running', stale),
    () => state.recordExecution('task', { ...execution, status: 'tampered' }, stale),
    () => state.recordExecution('task', { ...execution, id: 'unauthorized-new-run' }, stale),
    () => state.recordVerdict('task', 'verified', { reason: 'tampered' }, stale),
  ];
  assert.deepEqual(state.reclaimExpiredLeases(1149), []);
  const beforeExpiryWrites = readProtectedData(ledger);
  for (const write of writesWithOldCredentials) assert.throws(write, LeaseExpiredError);
  assert.deepEqual(readProtectedData(ledger), beforeExpiryWrites);

  assert.deepEqual(state.reclaimExpiredLeases(1150), [{
    id: 'task', status: 'queued', leaseOwner: null, leaseExpiresAt: null, fencingToken: 2, updatedAt: 1150,
  }]);
  assert.deepEqual(state.reclaimExpiredLeases(1150), []);
  const reclaim = ledger.queryEvents().at(-1);
  assert.equal(reclaim?.eventType, 'lease.reclaimed');
  assert.equal(reclaim.fencingToken, 2);
  assert.deepEqual(reclaim.payload, {
    fromStatus: 'claimed', toStatus: 'queued', previousOwnerId: stale.ownerId, expiredAt: 1150, previousFencingToken: 1,
  });
  const afterReclaim = readProtectedData(ledger);
  for (const write of writesWithOldCredentials) assert.throws(write, StaleFencingTokenError);
  assert.deepEqual(readProtectedData(ledger), afterReclaim);

  // A repeated owner ID still needs the newly issued token.
  const next = state.claimTask('task', stale.ownerId, 100, 1150);
  const current = { ...stale, fencingToken: next.fencingToken };
  assert.equal(next.fencingToken, 3);
  const afterReclaimAndClaim = readProtectedData(ledger);
  for (const write of writesWithOldCredentials) assert.throws(write, StaleFencingTokenError);
  assert.throws(() => state.recordExecution('task', execution, current), ExecutionLeaseConflictError);
  assert.deepEqual(readProtectedData(ledger), afterReclaimAndClaim);

  const newExecution = { ...execution, id: 'new-run', startedAt: 1150 };
  state.recordExecution('task', newExecution, current);
  state.recordExecution('task', { ...newExecution, status: 'finished', finishedAt: 1151, summary: { progress: 2 } }, current);
  state.recordVerdict('task', 'verified', { exitCode: 0 }, current);
  assert.deepEqual({ ...ledger.db.prepare(`
    SELECT status, fencing_token, finished_at, summary_json FROM executions WHERE id = 'new-run'
  `).get() }, { status: 'finished', fencing_token: 3, finished_at: 1151, summary_json: '{"progress":2}' });
  assert.deepEqual({ ...ledger.db.prepare('SELECT verdict, verdict_evidence_json FROM tasks').get() }, {
    verdict: 'verified', verdict_evidence_json: '{"exitCode":0}',
  });
  assert.deepEqual(ledger.queryEvents().slice(-3).map(({ eventType, fencingToken }) => [eventType, fencingToken]), [
    ['execution.recorded', 3], ['execution.recorded', 3], ['task.verdict_recorded', 3],
  ]);
});

test('reclaims each expired leased status and preserves unexpired tasks', (t) => {
  const { ledger, state } = fixture(t, 'claimed', 'running', 'verifying', 'merging', 'active');
  for (const id of ['claimed', 'running', 'verifying', 'active']) {
    state.claimTask(id, 'worker', id === 'active' ? 101 : 100, 0);
  }
  const guard = { ownerId: 'worker', fencingToken: 1, nowMs: 1 };
  state.transitionTask('running', 'running', guard);
  state.transitionTask('verifying', 'running', guard);
  state.transitionTask('verifying', 'verifying', guard);
  makeMergeReady(state, 'merging');
  assert.equal(state.transitionTask('merging', 'merging', {
    ownerId: 'merger', leaseDurationMs: 97, nowMs: 3,
  }).fencingToken, 3);

  assert.deepEqual(state.reclaimExpiredLeases(100).map((task) => [
    task.id, task.status, task.fencingToken, task.leaseOwner, task.leaseExpiresAt,
  ]), [
    ['claimed', 'queued', 2, null, null], ['merging', 'ready_to_merge', 4, null, null],
    ['running', 'queued', 2, null, null], ['verifying', 'queued', 2, null, null],
  ]);
  assert.equal(state.getTask('active').leaseExpiresAt, 101);
  assert.deepEqual(ledger.queryEvents().slice(-4).map(({ eventType }) => eventType), Array(4).fill('lease.reclaimed'));
});

test('starts and takes over merge leases and only allows the current merger to finish', (t) => {
  const { ledger, state } = fixture(t, 'merge');
  makeMergeReady(state, 'merge');
  assert.throws(() => state.transitionTask('merge', 'merging', { nowMs: 4 }), TypeError);
  assert.throws(() => state.transitionTask('merge', 'merging', { ownerId: 'first', nowMs: 4 }), RangeError);
  const merging = state.transitionTask('merge', 'merging', { ownerId: 'first', leaseDurationMs: 6, nowMs: 4 });
  assert.equal(merging.fencingToken, 3);
  assert.equal(merging.leaseExpiresAt, 10);
  const next = { ownerId: 'second', leaseDurationMs: 30, nowMs: 9 };
  assert.throws(() => state.transitionTask('merge', 'merging', next), StaleFencingTokenError);
  assert.throws(() => state.transitionTask('merge', 'done', {
    ownerId: 'first', fencingToken: merging.fencingToken, nowMs: 10,
  }), LeaseExpiredError);
  const takeover = state.transitionTask('merge', 'merging', { ...next, nowMs: 10 });
  assert.equal(takeover.fencingToken, 4);
  assert.equal(takeover.leaseExpiresAt, 40);
  assert.equal(takeover.leaseOwner, 'second');
  assert.throws(() => state.transitionTask('merge', 'done', {
    ownerId: 'first', fencingToken: merging.fencingToken, nowMs: 11,
  }), StaleFencingTokenError);
  const done = state.transitionTask('merge', 'done', { ownerId: 'second', fencingToken: 4, nowMs: 11 });
  assert.deepEqual(done, {
    id: 'merge', status: 'done', leaseOwner: null, leaseExpiresAt: null, fencingToken: 5, updatedAt: 11,
  });
  assert.throws(() => state.transitionTask('merge', 'queued', { nowMs: 12 }), InvalidStateTransitionError);
  assert.equal(ledger.queryEvents().at(-1)?.eventType, 'task.transitioned');
});

test('claim can atomically take over an expired worker lease at the exact deadline', (t) => {
  const { ledger, state } = fixture(t, 'task');
  state.claimTask('task', 'first', 40, 10);
  state.transitionTask('task', 'running', { ownerId: 'first', fencingToken: 1, nowMs: 20 });
  assert.throws(() => state.claimTask('task', 'second', 40, 49), TaskNotClaimableError);
  assert.deepEqual(state.claimTask('task', 'second', 40, 50), {
    id: 'task', status: 'claimed', leaseOwner: 'second', leaseExpiresAt: 90, fencingToken: 2, updatedAt: 50,
  });
  assert.throws(() => state.heartbeatLease('task', 'first', 1, 40, 51), StaleFencingTokenError);
  assert.equal(ledger.queryEvents().at(-1)?.eventType, 'task.claimed');
});

test('an event insertion failure rolls back claims, transitions, protected writes and the entire reclaim batch', (t) => {
  const { ledger, state } = fixture(t, 'first', 'second', 'third');
  state.claimTask('first', 'worker', 100, 0);
  state.claimTask('second', 'worker', 100, 0);
  const guard: LeaseWriteOptions = { ownerId: 'worker', fencingToken: 1, nowMs: 5 };
  ledger.db.exec(`
    CREATE TEMP TRIGGER reject_selected_events BEFORE INSERT ON events WHEN NEW.task_id != 'first'
    BEGIN
      SELECT RAISE(ABORT, 'test event insertion failure');
    END;
  `);
  const before = readProtectedData(ledger);
  const writes = [
    () => state.claimTask('third', 'worker', 100, 0),
    () => state.transitionTask('second', 'running', guard),
    () => state.heartbeatLease('second', guard.ownerId, guard.fencingToken, 500, 5),
    () => state.recordExecution('second', { id: 'run', provider: 'codex', status: 'running', startedAt: 5 }, guard),
    () => state.recordVerdict('second', 'verified', {}, guard),
    () => state.reclaimExpiredLeases(100),
  ];
  for (const write of writes) {
    assert.throws(write, /test event insertion failure/);
    assert.deepEqual(readProtectedData(ledger), before);
  }
  ledger.db.exec('DROP TRIGGER reject_selected_events');
  assert.deepEqual(state.reclaimExpiredLeases(100).map((task) => task.id), ['first', 'second']);
});
