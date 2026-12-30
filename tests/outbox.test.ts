import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { KernelApiService } from '../src/api/service.js';
import { Ledger, TaskStateMachine } from '../src/index.js';
import { migrations } from '../src/ledger/migrations.js';
import { writeTransaction } from '../src/ledger/transaction.js';
import { OutboxRelay } from '../src/outbox/relay.js';
import { DeliveryError, sendNotification } from '../src/outbox/send.js';
import { iso } from '../src/outbox/store.js';
import { resolveOrcaBin } from '../src/runtime/windows-native.js';

const env = { KERNEL_NOTIFY_TARGET: 'bot:demo' };
const start = Date.now();
const card = (id: string, kind = 'worker_question') => ({
  id, kind, title: '待定', contextMd: '', question: '要继续吗？', options: ['继续', '暂停'],
});

function fixture(t: TestContext, config: NodeJS.ProcessEnv = env) {
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-outbox-'));
  const ledger = new Ledger(join(root, 'test.sqlite'), undefined, config);
  const { db, outbox } = ledger;
  const state = new TaskStateMachine(ledger);
  db.exec(`INSERT INTO projects (id,name,repo_path,default_branch,verify_command,created_at,updated_at)
    VALUES ('demo','示例项目','.','main','test',1,1)`);
  function add(id: string, spec = {}, parent?: string) {
    state.enqueue({ id, projectId: 'demo', title: '任务-' + id, priority: 0, maxRework: 1,
      spec: JSON.stringify(spec), ...(parent ? { fanoutParentId: parent } : {}) }, start);
    return id;
  }
  function claim(id: string) {
    const task = state.claimTask(id, 'owner', 60_000, start);
    return { ownerId: 'owner', fencingToken: task.fencingToken, nowMs: start };
  }
  const rows = () => db.prepare('SELECT * FROM notification_outbox ORDER BY id').all();
  const logs: Record<string, unknown>[] = [];
  let relay: OutboxRelay | undefined;
  function run(send: (message: { body: string }) => Promise<void>, clock = () => start + 60_000) {
    relay = new OutboxRelay(outbox, config, { send, clock, log: entry => logs.push(entry) });
    relay.start();
    return relay;
  }
  t.after(async () => {
    await relay?.stop();
    ledger.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  return { ledger, db, outbox, state, add, claim, rows, run, logs, root };
}

test('v8 adds an empty queue to an existing ledger and disabled configurations stay silent', async t => {
  for (const config of [{ KERNEL_NOTIFY_TARGET: '   ' }, { ...env, KERNEL_OUTBOX_ENABLED: 'false' }]) {
    const { state, ledger, add, rows, root, run, outbox, claim } = fixture(t, config);
    const sent: string[] = [];
    run(async m => { sent.push(m.body); });
    state.completeDirectTask(add('old'));
    state.openTaskQuestion('open', card('old-card'), claim(add('open')));
    assert.equal(outbox.summary().enabled, false);
    await tick();
    assert.deepEqual(sent, []);
    assert.deepEqual(rows(), []);
    assert.deepEqual(ledger.backupTo(join(root, 'before.sqlite')).integrityCheck, ['ok']);
    ledger.db.exec('DROP TABLE notification_outbox; DELETE FROM schema_migrations WHERE version>=8');
    const copy = join(root, 'legacy.sqlite');
    assert.deepEqual(ledger.backupTo(copy).integrityCheck, ['ok']);
    const upgraded = new Ledger(copy, undefined, env);
    try {
      assert.equal(upgraded.db.prepare('SELECT count(*) AS n FROM decision_cards').get()?.n, 1);
      assert.equal(upgraded.outbox.summary().pendingCount, 0);
      assert.equal(upgraded.db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    } finally { upgraded.close(); }
  }
});

test('outbox follows outer rollback, nested savepoints, atomic insert failures and commit wakeups', async t => {
  const { state, add, db, rows, claim, outbox } = fixture(t);
  const lease = claim(add('task'));
  let wakes = 0;
  outbox.notify = () => { wakes++; };
  const abort = () => writeTransaction(db, () => {
    state.openTaskQuestion('task', card('q'), lease);
    state.completeDirectTask('task', lease);
    assert.equal(rows().length, 2);
    throw new Error('abort');
  });
  assert.throws(abort, /abort/);
  writeTransaction(db, () => assert.throws(abort, /abort/));
  await tick();
  assert.equal(wakes, 0);
  assert.deepEqual(rows(), []);
  assert.equal(state.getTask('task').status, 'claimed');
  assert.equal(db.prepare('SELECT count(*) AS n FROM decision_cards').get()?.n, 0);
  db.exec(`CREATE TEMP TRIGGER reject_insert BEFORE INSERT ON notification_outbox
    BEGIN SELECT RAISE(ABORT,'cannot enqueue'); END`);
  assert.throws(() => state.transitionTask('task', 'failed', lease), /cannot enqueue/);
  assert.equal(state.getTask('task').status, 'claimed');
  db.exec('DROP TRIGGER reject_insert');
  writeTransaction(db, () => {
    state.openTaskQuestion('task', card('q'), lease);
    state.transitionTask('task', 'failed', lease);
    assert.equal(wakes, 0);
  });
  await tick();
  assert.equal(wakes, 1);
  assert.deepEqual(rows().map(r => r.event_type), ['decision.opened', 'task.failed']);
});

test('only completion filters intermediate waves and children, with exceptions for joins and express', t => {
  const { ledger, state, add, rows, claim } = fixture(t);
  state.completeDirectTask(add('root'), { summary: { report: 'a'.repeat(5000) } });
  state.closeTask(add('bad'), 'failed', 'failed');
  add('join', { waveRole: 'join' }, 'root');
  state.completeDirectTask(add('child', {}, 'root'));
  state.completeDirectTask(add('wave-zero', { waveRole: 'intermediate' }));
  state.completeDirectTask('join');
  state.completeDirectTask(add('urgent', { lane: 'express' }, 'root'));
  state.escalateTask('mid', card('mid-card'), claim(add('mid', { waveRole: 'intermediate' }, 'root')));
  const lease = claim(add('circuit'));
  writeTransaction(ledger.db, () => {
    ledger.appendEvent({ entityType: 'provider', entityId: 'demo', taskId: 'circuit', eventType: 'circuit.tripped' });
    state.escalateTask('circuit', card('c1', 'circuit_tripped'), lease);
  });
  for (const kind of ['verification_failed', 'verification_external_pending', 'worker_ask']) {
    state.escalateTask(kind, card(kind, kind), claim(add(kind)));
  }
  assert.deepEqual(rows().map(r => r.dedupe_key), [
    'task.completed:root:home', 'task.failed:bad:home', 'batch.settled:wave-zero:home', 'task.completed:join:home', 'task.completed:urgent:home',
    'decision.opened:mid-card:home',
    'task.circuit_broken:circuit:attempt:1:home', 'decision.opened:c1:home', 'decision.opened:verification_failed:home',
    'decision.opened:verification_external_pending:home', 'decision.opened:worker_ask:home',
  ]);
  const events = ledger.queryEvents();
  for (const row of rows()) {
    assert.ok(events.some(event => event.eventId === row.event_id && event.taskId === row.task_id));
    assert.equal(row.target, env.KERNEL_NOTIFY_TARGET);
    assert.ok(String(row.payload_json).length < 100);
  }
});

for (const scope of ['intermediate root', 'fanout child']) {
  test(`${scope} wakes the relay for blocking events, deduplicates and rechecks open cards`, async t => {
    const { state, ledger, add, claim, rows, run } = fixture(t);
    const parent = scope === 'fanout child' ? add('parent') : undefined;
    const create = (id: string) => add(id, parent ? {} : { waveRole: 'intermediate' }, parent);
    const sent: string[] = [];
    run(async m => { sent.push(m.body); });
    await tick(); // Drain the startup scan so delivery requires a post-commit wakeup.

    writeTransaction(ledger.db, () => {
      for (const kind of ['worker_question', 'worker_escalation', 'verification_failed']) {
        const lease = claim(create(kind));
        const decision = card('card-' + kind, kind);
        if (kind === 'worker_question') state.openTaskQuestion(kind, decision, lease);
        else state.escalateTask(kind, decision, lease);
        ledger.appendEvent({ entityType: 'decision', entityId: decision.id, taskId: kind, eventType: 'decision.opened' });
      }
      state.transitionTask('failed', 'failed', claim(create('failed')));
      ledger.appendEvent({ entityType: 'task', entityId: 'failed', taskId: 'failed', eventType: 'task.failed' });
      const lease = claim(create('circuit'));
      ledger.appendEvent({ entityType: 'provider', entityId: 'demo', taskId: 'circuit', eventType: 'circuit.tripped',
        payload: { category: 'test-fault' } });
      state.escalateTask('circuit', card('trip', 'circuit_tripped'), lease);
      state.openTaskQuestion('stale', card('answered'), claim(create('stale')));
      ledger.appendEvent({ entityType: 'decision', entityId: 'missing', taskId: 'stale', eventType: 'decision.opened' });
    });
    assert.deepEqual(rows().map(r => r.dedupe_key), [
      'decision.opened:card-worker_question:home', 'decision.opened:card-worker_escalation:home',
      'decision.opened:card-verification_failed:home', ...(parent ? [] : ['batch.settled:failed:home']),
      'task.failed:failed:home', 'task.circuit_broken:circuit:attempt:1:home',
      'decision.opened:trip:home', 'decision.opened:answered:home',
    ]);
    new KernelApiService(ledger).answerDecision('answered', { answer: '继续' });
    await tick();
    const delivered = rows().filter(r => r.event_type !== 'batch.settled');
    assert.deepEqual(delivered.map(r => r.status), ['sent', 'sent', 'sent', 'sent', 'sent', 'sent', 'superseded']);
    assert.equal(sent.length, parent ? 6 : 7);
    for (const row of delivered.slice(0, 6)) {
      const body = sent.find(text => text.includes('事件ID: ' + row.event_id));
      assert.ok(body && body.includes(`任务：${row.task_id} · 任务-${row.task_id}`));
      if (row.decision_id) assert.ok(body.includes(`决策：${row.decision_id}\n问题：要继续吗？\n1. 继续\n2. 暂停`));
      else assert.match(body, /提交：无\n验收：暂无结论\n报告：无/);
    }
    const circuit = sent.filter(body => body.includes('任务：circuit'));
    assert.match(circuit[0]!, /任务触发熔断[\s\S]+原因：test-fault/);
    assert.match(circuit[1]!, /决策：trip/);
  });
}

test('claims serialize each task across sending and backoff while other tasks are delivered in parallel', async t => {
  const { state, add, claim, rows, run } = fixture(t);
  let now = start;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const bodies: string[] = [];
  const relay = run(async ({ body }) => {
    bodies.push(body);
    if (bodies.length === 1) { await gate; throw new DeliveryError('TIMEOUT'); }
  }, () => now);
  await tick();
  const lease = claim(add('first'));
  state.openTaskQuestion('first', card('one'), lease);
  state.openTaskQuestion('first', card('two'), lease);
  await tick();
  state.completeDirectTask(add('other'), { nowMs: now, summary: { commit: 'abc123', verdict: 'verified', reportPath: 'demo.md' } });
  relay.notify(); relay.notify();
  await tick();
  const during = rows().map(r => r.status);
  release();
  await tick();
  assert.deepEqual(during, ['sending', 'pending', 'sent']);
  assert.deepEqual(rows().map(r => r.status), ['pending', 'pending', 'sent']);
  assert.match(bodies[0]!, /要继续吗？\n1. 继续\n2. 暂停/);
  assert.ok(bodies[0]!.includes('事件ID: ' + rows()[0]!.event_id));
  assert.match(bodies[1]!, /示例项目[\s\S]+任务-other[\s\S]+abc123[\s\S]+verified[\s\S]+demo.md/);
  now += 7000;
  relay.notify();
  await tick();
  assert.equal(bodies.length, 2);
  now += 6000;
  relay.notify();
  await tick();
  assert.deepEqual(rows().map(r => r.status), ['sent', 'sent', 'sent']);
  assert.equal(bodies[2], bodies[0]);
  assert.match(bodies[3]!, /决策：two/);
  assert.equal(rows()[0]!.attempts, 2);
});

test('a replay cannot claim an older ID during a later send for the same task', t => {
  const { state, add, claim, outbox } = fixture(t);
  const lease = claim(add('same'));
  state.openTaskQuestion('same', card('first'), lease);
  state.openTaskQuestion('same', card('next'), lease);
  const [first] = outbox.claim(start, 4);
  outbox.fail(first!, 'CONFIG_ERROR', '配置无效', start, null);
  const [next] = outbox.claim(start, 4);
  assert.equal(next!.decisionId, 'next');
  outbox.replay([first!.id]);
  const now = Date.now();
  assert.deepEqual(outbox.claim(now, 4), []);
  outbox.finish(next!, 'sent', now);
  assert.equal(outbox.claim(now, 4)[0]?.eventId, first!.eventId);
});

test('preflight skips answered cards, completed tasks and cancelled circuit notifications', async t => {
  const { state, ledger, add, claim, rows, run } = fixture(t);
  state.openTaskQuestion('answer', card('answered'), claim(add('answer')));
  new KernelApiService(ledger).answerDecision('answered', { answer: '继续' });
  state.escalateTask('done', card('obsolete', 'verification_failed'), claim(add('done')));
  state.completeDirectTask('done', { nowMs: start });
  const lease = claim(add('cancel'));
  ledger.appendEvent({ entityType: 'provider', entityId: 'demo', taskId: 'cancel', eventType: 'circuit.tripped' });
  state.transitionTask('cancel', 'cancelled', lease);
  const sent: string[] = [];
  run(async m => { sent.push(m.body); });
  await tick();
  assert.deepEqual(rows().map(r => r.status), ['superseded', 'superseded', 'sent', 'superseded']);
  assert.ok(rows().every(row => row.sent_at && (row.status === 'sent' || row.superseded_reason)));
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /任务-done/);
});

test('90s sweeper requeues or dead-letters expired claims and fences late receipts', async t => {
  const { state, add, rows, run, db, outbox, logs } = fixture(t);
  for (const id of ['retry', 'exhausted']) state.completeDirectTask(add(id), { nowMs: start });
  db.exec("UPDATE notification_outbox SET attempts=5 WHERE task_id='exhausted'");
  const [old] = outbox.claim(start, 2);
  assert.equal(outbox.sweep(start + 90_000, 90_000).length, 0);
  let sent = 0;
  run(async () => { sent++; }, () => start + 90_001);
  await tick();
  assert.equal(sent, 1);
  assert.deepEqual(rows().map(r => [r.status, r.attempts, r.last_error_code]), [['sent', 2, null], ['dead', 6, 'LEASE_TIMEOUT']]);
  assert.equal(outbox.finish(old!, 'superseded', start + 100_000).changes, 0);
  assert.equal(logs.length, 2);
  assert.ok(logs.every(entry => entry.level === 'error' && entry.code === 'LEASE_TIMEOUT'));
});

test('jittered retries stop at six, configuration errors go straight to dead and replay wakes delivery', async t => {
  const { state, add, rows, run, outbox, logs } = fixture(t);
  let now = start;
  let repaired = false;
  const relay = run(async ({ body }) => {
    if (repaired) return;
    if (body.includes('invalid')) throw new DeliveryError('INVALID_TARGET');
    if (body.includes('config')) throw new DeliveryError('CONFIG_ERROR');
    throw new DeliveryError('ENOENT_BINARY');
  }, () => now);
  for (const id of ['retry', 'invalid', 'config']) state.completeDirectTask(add(id), { nowMs: now });
  for (const delay of [10_000, 30_000, 120_000, 300_000, 300_000]) {
    await tick();
    const row = rows()[0]!;
    const next = Date.parse(String(row.next_attempt_at));
    assert.equal(row.status, 'pending');
    assert.ok(next - now >= 0.8 * delay && next - now <= 1.2 * delay);
    now = next;
    relay.notify();
  }
  await tick();
  assert.deepEqual(rows().map(r => [r.status, r.attempts]), [['dead', 6], ['dead', 1], ['dead', 1]]);
  assert.equal(logs.length, 8);
  assert.ok(logs.every(entry => entry.level === 'error'));
  assert.equal(logs.filter(entry => entry.status === 'dead').length, 3);
  assert.equal(outbox.summary(now).deadCount, 3);
  repaired = true;
  now = Math.max(now, Date.now() + 100);
  assert.equal(outbox.replay().replayed, 3);
  await tick();
  assert.equal(outbox.summary(now).lastSuccessAt, iso(now));
  assert.equal(outbox.summary(now).lastErrorCode, null);
});

test('absolute Orca shim works in an empty PATH, cleans files and distinguishes path and command failures', async t => {
  const { root, state, add, run, outbox, logs } = fixture(t);
  const binDir = join(root, 'Programs', 'orca', 'resources', 'bin');
  mkdirSync(binDir, { recursive: true });
  const script = join(root, 'inspect.cjs');
  const shim = join(binDir, process.platform === 'win32' ? 'orca.cmd' : 'orca');
  writeFileSync(script, [
    "const fs = require('node:fs');",
    "const file = process.argv.at(-1);",
    "fs.writeFileSync('received.json', JSON.stringify({ path: process.env.PATH, args: process.argv.slice(2),",
    "  body: fs.readFileSync(file, 'utf8'), file }));",
    "if (process.env.FAIL) { console.error(process.env.FAIL); process.exitCode = 1; }",
    "if (process.env.FAIL_OUT) { console.log(process.env.FAIL_OUT); process.exitCode = 1; }",
    "if (process.env.SLOW) setTimeout(() => {}, 500);",
  ].join('\n'));
  writeFileSync(shim, process.platform === 'win32'
    ? '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\n'
    : '#!/bin/sh\nexec "' + process.execPath + '" "' + script + '" "$@"\n', { mode: 0o700 });
  const child: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|orca_.*|kernel_.*)$/i.test(key))),
    LOCALAPPDATA: root, PATH: '', ORCA_BIN: shim,
  };
  if (process.platform === 'win32') assert.equal(resolveOrcaBin({ LOCALAPPDATA: root }), shim);
  const message = { target: env.KERNEL_NOTIFY_TARGET, subject: '任务已完成', body: '正文 & 事件ID: demo' };
  const receipt = () => JSON.parse(readFileSync(join(root, 'received.json'), 'utf8'));
  await sendNotification(message, child, root);
  const result = receipt();
  assert.equal(result.path ?? '', '');
  assert.deepEqual(result.args, ['orchestration', 'send', '--from', 'agent-kernel', '--to', message.target, '--type', 'handoff',
    '--subject', message.subject, '--body-file', result.file]);
  assert.equal(result.body, message.body);
  assert.ok(!existsSync(result.file));
  await sendNotification(message, { ...child, KERNEL_NOTIFY_FROM: ' demo-sender ' }, root);
  assert.deepEqual(receipt().args.slice(2, 4), ['--from', 'demo-sender']);
  await assert.rejects(sendNotification(message, { ...child, KERNEL_NOTIFY_FROM: '--bad' }, root), { code: 'CONFIG_ERROR' });
  const missing = join(root, 'missing');
  await assert.rejects(sendNotification(message, { ...child, KERNEL_ORCA_BIN: missing }, root), { code: 'ENOENT_BINARY' });
  await assert.rejects(sendNotification(message, child, missing), { code: 'ENOENT_CWD' });
  await assert.rejects(sendNotification({ ...message, target: 'bad target' }, child, root), { code: 'INVALID_TARGET' });
  for (const [FAIL, code] of Object.entries({
    'error: invalid_argument': 'CONFIG_ERROR', 'connection refused': 'ECONNREFUSED', 'failed': 'EXIT_NONZERO',
  })) {
    await assert.rejects(sendNotification(message, { ...child, FAIL }, root), { code });
    assert.ok(!existsSync(receipt().file));
  }
  await assert.rejects(sendNotification(message, { ...child, SLOW: '1' }, root, 100), { code: 'TIMEOUT' });
  await assert.rejects(sendNotification(message, { ...child, FAIL_OUT: 'fallback\nignored' }, root),
    { code: 'EXIT_NONZERO', message: /fallback$/ });

  const marker = randomUUID();
  const FAIL = `error: no_active_sender_terminal: missing sender ${marker} ${join(root, 'private file')}\nignored`;
  state.completeDirectTask(add('diagnostic'), { nowMs: start });
  const relay = run(() => sendNotification(message, { ...child, KERNEL_TOKEN: marker, FAIL, FAIL_OUT: 'ignored' }, root));
  await tick();
  await relay.stop();
  const { lastError, lastErrorCode } = outbox.summary();
  assert.equal(lastErrorCode, 'NO_ACTIVE_SENDER_TERMINAL');
  assert.match(String(lastError), /no_active_sender_terminal: missing sender \[redacted\] \[redacted\]$/);
  assert.equal(logs[0]?.lastError, lastError);
  assert.equal(logs[0]?.level, 'error');
  assert.ok(!JSON.stringify(logs).includes(marker));
  await assert.rejects(sendNotification(message, { ...child, FAIL: 'failure ' + 'x '.repeat(200) }, root),
    (error: DeliveryError) => error.code === 'EXIT_NONZERO' && error.message.length === 240);
});

test('v8 snapshot upgrades twice without losing pending, claimed, dead or delivered records', t => {
  const { db, root, ledger, state, add, rows } = fixture(t);
  assert.deepEqual(ledger.backupTo(join(root, 'before.sqlite')).integrityCheck, ['ok']);
  db.exec('DROP TABLE notification_outbox; DELETE FROM schema_migrations WHERE version=9');
  db.exec(migrations.find(m => m.version === 8)!.sql!);
  for (const status of ['pending', 'sending', 'sent', 'dead', 'superseded']) {
    state.completeDirectTask(add(status));
    db.prepare(`UPDATE notification_outbox SET status=?, attempts=2, claimed_at=?, last_error_code=?
      WHERE task_id=?`).run(status, status === 'sending' ? iso(start) : null, status === 'dead' ? 'CONFIG_ERROR' : null, status);
  }
  db.exec("UPDATE sqlite_sequence SET seq=99 WHERE name='notification_outbox'");
  const original = rows();
  const snapshot = join(root, 'v8.sqlite');
  assert.deepEqual(ledger.backupTo(snapshot).integrityCheck, ['ok']);
  for (let i = 0; i < 2; i++) {
    const upgraded = new Ledger(snapshot, undefined, env);
    try {
      assert.equal(upgraded.db.prepare('SELECT max(version) AS v FROM schema_migrations').get()?.v, 10);
      assert.deepEqual(upgraded.db.prepare('SELECT * FROM notification_outbox ORDER BY id').all().map(r => ({ ...r })),
        original.map(r => ({ ...r, superseded_reason: null })));
      assert.equal(upgraded.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='notification_outbox'").get()?.seq, 99);
      assert.equal(upgraded.db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      assert.deepEqual(upgraded.db.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { upgraded.close(); }
  }
});

test('circuit incidents survive provider retry and manual rework, and obsolete trips have a reason', async t => {
  const { ledger, state, claim, add, rows, run } = fixture(t);
  const id = add('retry');
  const sent: string[] = [];
  run(async m => { sent.push(m.body); });
  const trip = () => ledger.appendEvent({ taskId: id, entityType: 'provider', entityId: 'demo', eventType: 'circuit.tripped' });
  const first = claim(id);
  trip();
  state.releaseForRetry(id, { reason: 'auth_invalid', countRework: false }, first);
  const second = claim(id);
  trip();
  state.escalateTask(id, card('second', 'circuit_tripped'), second);
  await tick();
  assert.equal(sent.filter(body => body.includes('任务触发熔断')).length, 2);
  state.transitionTask(id, 'rework_queued');
  const third = claim(id);
  trip();
  state.completeDirectTask(id, third);
  await tick();
  const trips = rows().filter(r => r.event_type === 'task.circuit_broken');
  assert.equal(new Set(trips.map(r => r.dedupe_key)).size, 3);
  assert.deepEqual(trips.map(r => r.status), ['sent', 'sent', 'superseded']);
  assert.match(String(trips[2]!.superseded_reason), /完成/);
});

test('unparsed decisions remind at most three times with actionable errors', async t => {
  const { ledger, state, claim, add, rows, run } = fixture(t);
  state.escalateTask('choice', card('choice-card', 'verification_failed'), claim(add('choice')));
  const api = new KernelApiService(ledger);
  const sent: string[] = [];
  run(async m => { sent.push(m.body); });
  await tick();
  for (let i = 0; i < 5; i++) {
    api.answerDecision('choice-card', { answer: '99' });
    await tick();
  }
  assert.equal(rows().length, 4);
  assert.equal(sent.filter(body => body.includes('无法匹配唯一选项')).length, 3);
  assert.equal(api.listDecisions({}).length, 1);
});

test('mixed batch rolls back with the final branch, then sends one summary and one cancelled-source DAG alert', async t => {
  const { ledger, state, add, rows, run } = fixture(t);
  const root = add('batch');
  for (const id of ['ok', 'bad', 'stop']) add(id, {}, root);
  const api = new KernelApiService(ledger);
  api.addTaskEdge({ fromTaskId: 'stop', toTaskId: add('dependent', { onUpstreamFailure: 'block' }) });
  state.completeDirectTask('ok');
  state.closeTask('bad', 'failed', 'failed');
  assert.throws(() => writeTransaction(ledger.db, () => {
    state.closeTask('stop', 'cancelled', 'stop');
    assert.equal(rows().length, 3);
    throw new Error('abort batch');
  }), /abort batch/);
  assert.deepEqual(rows().map(r => r.event_type), ['task.failed']);
  const sent: string[] = [];
  run(async m => { sent.push(m.body); });
  await tick();
  state.closeTask('stop', 'cancelled', 'stop');
  await tick();
  assert.equal(sent.length, 3);
  assert.match(sent.find(body => body.includes('批次收官'))!, /通过 1，失败 1，取消 1[\s\S]*任务-stop/);
  assert.match(sent.find(body => body.includes('流水线中断'))!, /受影响下游 1 项[\s\S]*任务-dependent \[paused\]/);
});

test('only actionable dispatch reasons notify once per task and reason', async t => {
  const { add, ledger, run, rows } = fixture(t);
  const taskId = add('blocked');
  const block = (reason: string) => ledger.appendEvent({
    entityType: 'task', entityId: taskId, taskId, eventType: 'autopilot.dispatch_blocked', payload: { reason },
  });
  for (const reason of ['global_concurrency', 'project_concurrency', 'provider_concurrency', 'resource_conflict',
    'express_freeze', 'express_capacity', 'dependency_blocked', 'no_provider', 'task_no_longer_claimable', 'unknown']) {
    block(reason);
  }
  assert.equal(rows().length, 0);
  const reasons = ['project_contract_missing', 'model_settings_provider_unmapped', 'model_settings_unavailable', 'no_available_provider'];
  for (const reason of reasons) { block(reason); block(reason); }
  assert.equal(rows().length, reasons.length);
  const sent: string[] = [];
  run(async m => { sent.push(m.body); });
  await tick();
  assert.equal(sent.length, reasons.length);
  for (const reason of reasons) assert.equal(sent.filter(body => body.includes(reason)).length, 1);
});
