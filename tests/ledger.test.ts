import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { Ledger, restoreFromBackup, TaskNotClaimableError, TaskStateMachine, verifyBackup } from '../src/index.js';

const tables = ['decision_cards', 'events', 'executions', 'intake_messages', 'intake_threads', 'notification_outbox', 'project_rules', 'projects', 'resource_allocations', 'signals', 'step_token_usage', 'task_artifacts', 'task_edges', 'tasks'] as const;

function openFixture(t: TestContext) {
  const directory = mkdtempSync(join(process.cwd(), '.test-tmp-ledger-'));
  const ledger = new Ledger(join(directory, 'agent.sqlite'));
  t.after(() => {
    ledger.close();
    rmSync(directory, { recursive: true });
  });
  return { directory, ledger };
}

function seedTask(ledger: Ledger): void {
  ledger.db.exec(`
    INSERT INTO projects (id, name, repo_path, default_branch, verify_command, created_at, updated_at)
    VALUES ('project', 'Agent Kernel', '/repo', 'main', 'pnpm test', 1000, 1000);
    INSERT INTO tasks (id, project_id, title, spec_json, created_at, updated_at)
    VALUES ('task', 'project', 'Build ledger', '{"stage":1}', 1000, 1000);
  `);
}

function snapshot(ledger: Ledger) {
  return [...tables, 'schema_migrations'].map((table) => ledger.db.prepare(`SELECT * FROM ${table}`).all());
}

interface WriterData {
  path: string;
  start: SharedArrayBuffer;
  workerIndex: number;
  writeCount: number;
  initializeOnly?: boolean;
}

function waitForStart(buffer: SharedArrayBuffer): void {
  assert.ok(parentPort);
  parentPort.postMessage('ready');
  assert.notEqual(Atomics.wait(new Int32Array(buffer), 0, 0, 10_000), 'timed-out');
}

function runWriter(data: WriterData) {
  assert.ok(parentPort);
  if (data.initializeOnly) waitForStart(data.start);
  const ledger = new Ledger(data.path);
  try {
    if (data.initializeOnly) {
      ledger.appendEvent({ entityType: 'test', entityId: String(data.workerIndex), eventType: 'test.initialized' });
      return;
    }
    waitForStart(data.start);
    parentPort.postMessage('writing');
    for (let index = 0; index < data.writeCount; index += 1) {
      ledger.appendEvent({
        eventId: `${data.workerIndex}-${index}`,
        entityType: 'test', entityId: String(data.workerIndex), eventType: 'test.write', payload: { index },
      });
    }
    try {
      const task = new TaskStateMachine(ledger).claimTask('task', `writer-${data.workerIndex}`, 1000, 1000);
      parentPort.postMessage({ owner: task.leaseOwner, token: task.fencingToken });
    } catch (error) {
      if (!(error instanceof TaskNotClaimableError)) throw error;
      parentPort.postMessage(null);
    }
  } finally {
    ledger.close();
  }
}

if (!isMainThread) {
  runWriter(workerData as WriterData);
} else {
  test('migrates six core tables once with WAL, busy timeout, foreign keys and defaults', (t) => {
    const { ledger } = openFixture(t);
    const schema = ledger.db.prepare(`
      SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name
    `).all();
    assert.deepEqual(schema.map((row) => row.name), [...tables, 'schema_migrations'].sort());
    assert.equal(ledger.db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
    assert.equal(ledger.db.prepare('PRAGMA busy_timeout').get()?.timeout, 5000);
    assert.equal(ledger.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
    assert.equal(ledger.db.prepare('PRAGMA synchronous').get()?.synchronous, 1);
    const before = ledger.db.prepare('SELECT * FROM schema_migrations').all();
    assert.deepEqual(before.map((row) => row.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    seedTask(ledger);
    const concurrentConnection = new Ledger(ledger.path);
    try {
      assert.deepEqual(concurrentConnection.db.prepare('SELECT * FROM schema_migrations').all(), before);
      assert.equal(concurrentConnection.db.prepare('SELECT max_concurrency FROM projects').get()?.max_concurrency, 1);
      assert.deepEqual({ ...concurrentConnection.db.prepare(`
        SELECT defer_count, rework_count, max_rework, fencing_token, status FROM tasks
      `).get() }, { defer_count: 0, rework_count: 0, max_rework: 2, fencing_token: 0, status: 'queued' });
    } finally {
      concurrentConnection.close();
    }

    const orphanRows = [
      `INSERT INTO tasks (id, project_id, title, spec_json, created_at, updated_at)
        VALUES ('bad', 'missing', 'bad', '{}', 0, 0)`,
      `INSERT INTO executions (id, task_id, fencing_token, provider, status, started_at)
        VALUES ('bad', 'missing', 1, 'codex', 'running', 0)`,
      `INSERT INTO decision_cards (id, project_id, task_id, kind, title, context_md, question, options_json, created_at)
        VALUES ('bad', 'project', 'missing', 'review', 'bad', '', '?', '[]', 0)`,
      `INSERT INTO decision_cards (id, project_id, kind, title, context_md, question, options_json, created_at)
        VALUES ('bad', 'missing', 'review', 'bad', '', '?', '[]', 0)`,
      `INSERT INTO events (event_id, ts, entity_type, entity_id, task_id, event_type, payload_json)
        VALUES ('bad', 0, 'task', 'missing', 'missing', 'test', '{}')`,
      `INSERT INTO resource_allocations (id, worktree_path, project_id, task_id, port_start, port_end, db_name, allocated_at)
        VALUES ('bad', '/worktree', 'project', 'missing', 1000, 1001, 'db', 0)`,
      `INSERT INTO resource_allocations (id, worktree_path, project_id, port_start, port_end, db_name, allocated_at)
        VALUES ('bad', '/worktree', 'missing', 1000, 1001, 'db', 0)`,
    ];
    for (const sql of orphanRows) assert.throws(() => ledger.db.exec(sql), /FOREIGN KEY constraint failed/);
    assert.deepEqual(ledger.db.prepare('PRAGMA foreign_key_check').all(), []);
  });

  test('paginates events by sequence and SQLite refuses updates, deletes and replacements', (t) => {
    const { ledger } = openFixture(t);
    seedTask(ledger);
    const event = ledger.appendEvent({
      eventId: 'original', ts: 1000, entityType: 'task', entityId: 'task', taskId: 'task',
      fencingToken: 0, eventType: 'task.queued', payload: { confirmed: true },
    });
    const unrelated = ledger.appendEvent({ entityType: 'project', entityId: 'project', eventType: 'project.created' });
    const later = ledger.appendEvent({ entityType: 'task', entityId: 'task', taskId: 'task', eventType: 'task.note' });
    assert.deepEqual(ledger.queryEvents({ limit: 1 }), [event]);
    assert.deepEqual(ledger.queryEvents({ afterSeq: event.seq, taskId: 'task' }), [later]);
    assert.equal(later.seq, unrelated.seq + 1);

    const direct = new DatabaseSync(ledger.path);
    try {
      direct.exec('PRAGMA recursive_triggers = OFF');
      assert.throws(() => direct.exec(`UPDATE events SET payload_json = 'null' WHERE seq = ${event.seq}`), /append-only/);
      assert.throws(() => direct.exec('DELETE FROM events'), /append-only/);
      assert.throws(() => direct.exec(`
        INSERT OR REPLACE INTO events (event_id, ts, entity_type, entity_id, event_type, payload_json)
        VALUES ('original', 10, 'test', 'test', 'test.replace', 'null')
      `), /append-only/);
      assert.throws(() => direct.exec(`
        INSERT OR REPLACE INTO events (seq, event_id, ts, entity_type, entity_id, event_type, payload_json)
        VALUES (${event.seq}, 'replacement', 10, 'test', 'test', 'test.replace', 'null')
      `), /append-only/);
    } finally {
      direct.close();
    }
    assert.deepEqual(ledger.queryEvents(), [event, unrelated, later]);
  });

  test('backs up a live WAL with a bound path and restores all committed tables', (t) => {
    const { ledger, directory } = openFixture(t);
    seedTask(ledger);
    const state = new TaskStateMachine(ledger);
    const task = state.claimTask('task', 'worker', 1000, 1000);
    state.recordExecution('task', { id: 'run', provider: 'codex', status: 'running', startedAt: 1000 }, {
      ownerId: 'worker', fencingToken: task.fencingToken, nowMs: 1001,
    });
    ledger.db.exec(`
      INSERT INTO decision_cards (id, project_id, task_id, kind, title, context_md, question, options_json, created_at)
      VALUES ('card', 'project', NULL, 'review', 'Review', '', '?', '["ok"]', 1000);
      INSERT INTO resource_allocations (id, worktree_path, project_id, task_id, port_start, port_end, db_name, allocated_at)
      VALUES ('allocation', '/worktree', 'project', NULL, 1000, 1001, 'db', 1000);
    `);
    const expected = snapshot(ledger);
    const backupDirectory = join(directory, "worker's backups");
    mkdirSync(backupDirectory);
    const backupPath = join(backupDirectory, 'snapshot.sqlite');
    const targetPath = join(directory, 'restored.sqlite');
    const occupiedPath = join(directory, 'empty.sqlite');
    writeFileSync(occupiedPath, '');

    const writer = new Ledger(ledger.path);
    try {
      writer.db.exec('BEGIN IMMEDIATE');
      writer.appendEvent({ entityType: 'test', entityId: 'uncommitted', eventType: 'test.write' });
      const backup = ledger.backupTo(backupPath);
      assert.deepEqual(backup, { path: backupPath, integrityCheck: ['ok'] });
      writer.db.exec('COMMIT');
    } finally {
      writer.close();
    }

    assert.equal(ledger.queryEvents().at(-1)?.entityId, 'uncommitted');
    assert.deepEqual(verifyBackup(backupPath), { path: backupPath, integrityCheck: ['ok'] });
    assert.throws(() => ledger.backupTo(backupPath), { code: 'EEXIST' });
    assert.throws(() => ledger.backupTo(occupiedPath), { code: 'EEXIST' });
    assert.deepEqual(restoreFromBackup(backupPath, targetPath), { path: targetPath, integrityCheck: ['ok'] });
    assert.throws(() => restoreFromBackup(backupPath, targetPath), { code: 'EEXIST' });

    const restored = new Ledger(targetPath);
    try {
      assert.deepEqual(snapshot(restored), expected);
      assert.deepEqual(restored.db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      assert.throws(() => restored.db.exec('DELETE FROM events'), /append-only/);
      const last = restored.queryEvents().at(-1);
      assert.ok(last);
      const event = restored.appendEvent({ entityType: 'test', entityId: 'restored', eventType: 'test.write' });
      assert.equal(event.seq, last.seq + 1);
    } finally {
      restored.close();
    }
  });

  test('concurrent first opens initialize WAL and migrate a new file once', { timeout: 20_000 }, async (t) => {
    const { directory } = openFixture(t);
    const path = join(directory, 'cold.sqlite');
    const start = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const workers = Array.from({ length: 8 }, (_, workerIndex) => new Worker(new URL(import.meta.url), {
      workerData: { path, start: start.buffer, workerIndex, writeCount: 0, initializeOnly: true } satisfies WriterData,
    }));
    const exited = Promise.all(workers.map((worker) => once(worker, 'exit')));
    void exited.catch(() => {});
    try {
      const ready = await Promise.all(workers.map((worker) => once(worker, 'message')));
      assert.deepEqual(ready.flat(), Array(workers.length).fill('ready'));
      Atomics.store(start, 0, 1);
      Atomics.notify(start, 0);
      assert.deepEqual((await exited).flat(), Array(workers.length).fill(0));
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate()));
    }
    const ledger = new Ledger(path);
    try {
      assert.deepEqual(ledger.db.prepare('SELECT version FROM schema_migrations').all().map((row) => row.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      assert.equal(ledger.db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
      assert.deepEqual(ledger.queryEvents().map(({ entityId }) => entityId).sort(), workers.map((_, index) => String(index)));
    } finally {
      ledger.close();
    }
  });

  test('four independent SQLite writers lose no events and exactly one wins a claim', { timeout: 15_000 }, async (t) => {
    const { ledger } = openFixture(t);
    seedTask(ledger);
    const writerCount = 4;
    const writeCount = 60;
    const start = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const workers = Array.from({ length: writerCount }, (_, workerIndex) => new Worker(new URL(import.meta.url), {
      workerData: { path: ledger.path, start: start.buffer, workerIndex, writeCount } satisfies WriterData,
    }));
    const exited = Promise.all(workers.map((worker) => once(worker, 'exit')));
    // The readiness/message wait also receives worker errors. Observe exits even if that wait fails first.
    void exited.catch(() => {});
    try {
      const ready = await Promise.all(workers.map((worker) => once(worker, 'message')));
      assert.deepEqual(ready.flat(), Array(writerCount).fill('ready'));

      ledger.db.exec('BEGIN IMMEDIATE');
      try {
        const writing = Promise.all(workers.map((worker) => once(worker, 'message')));
        Atomics.store(start, 0, 1);
        Atomics.notify(start, 0);
        assert.deepEqual((await writing).flat(), Array(writerCount).fill('writing'));
        await delay(100);
        assert.deepEqual(ledger.queryEvents(), []);
      } finally {
        ledger.db.exec('COMMIT');
      }

      const claims = (await Promise.all(workers.map((worker) => once(worker, 'message')))).flat();
      assert.deepEqual((await exited).flat(), [0, 0, 0, 0]);
      const task = new TaskStateMachine(ledger).getTask('task');
      assert.equal(task.fencingToken, 1);
      assert.deepEqual(claims.filter((claim) => claim !== null), [{ owner: task.leaseOwner, token: 1 }]);
      const events = ledger.queryEvents();
      assert.equal(events.length, writerCount * writeCount + 1);
      assert.deepEqual(events.map(({ seq }) => seq), Array.from({ length: events.length }, (_, index) => index + 1));
      const expectedIds = workers.flatMap((_, workerIndex) => Array.from({ length: writeCount },
        (_, index) => `${workerIndex}-${index}`));
      const writes = events.filter(({ eventType }) => eventType === 'test.write');
      assert.deepEqual(writes.map(({ eventId }) => eventId).sort(), expectedIds.sort());
      assert.deepEqual(ledger.queryEvents({ taskId: 'task' }).map(({ eventType }) => eventType), ['task.claimed']);
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate()));
    }
  });
}

if (isMainThread) test('upgrades populated v2 projects and historical executions in place exactly once', (t) => {
  const { ledger } = openFixture(t);
  seedTask(ledger);
  const state = new TaskStateMachine(ledger);
  const { fencingToken } = state.claimTask('task', 'owner', 5000, 1001);
  state.recordExecution('task', { id: 'legacy', provider: 'codex', status: 'starting', startedAt: 1002 },
    { ownerId: 'owner', fencingToken, nowMs: 1002 });
  const history = ledger.queryEvents();
  ledger.db.exec('ALTER TABLE projects DROP COLUMN execution_environment; ALTER TABLE projects DROP COLUMN orca_repo; ALTER TABLE executions DROP COLUMN execution_environment;');
  for (let i = 0; i < 2; i++) {
    const upgraded = new Ledger(ledger.path);
    try {
      assert.equal(upgraded.db.prepare('SELECT execution_environment FROM projects').get()?.execution_environment, 'wsl-local');
      assert.equal(upgraded.db.prepare('SELECT execution_environment FROM executions').get()?.execution_environment, 'wsl-local');
      assert.deepEqual(upgraded.queryEvents(), history);
    } finally { upgraded.close(); }
  }
});

if (isMainThread) test('ADR-25 verified v9 snapshot upgrades twice with original records and intake history intact', t => {
  const { directory, ledger } = openFixture(t);
  seedTask(ledger);
  new TaskStateMachine(ledger).claimTask('task', 'owner', 5000, 1001);
  const history = ledger.queryEvents();
  const original = ledger.db.prepare('SELECT * FROM tasks').all();
  assert.deepEqual(ledger.backupTo(join(directory, 'initial.sqlite')).integrityCheck, ['ok']);
  ledger.db.exec('DROP TABLE intake_messages; DROP TABLE intake_threads; DROP INDEX digest_tasks; DELETE FROM schema_migrations WHERE version=10');
  const path = join(directory, 'v9.sqlite');
  assert.deepEqual(ledger.backupTo(path).integrityCheck, ['ok']);
  for (let i = 0; i < 2; i++) {
    const next = new Ledger(path);
    try {
      assert.deepEqual(next.queryEvents(), history);
      assert.deepEqual(next.db.prepare('SELECT * FROM tasks').all(), original);
      assert.equal(next.db.prepare('SELECT max(version) AS v FROM schema_migrations').get()?.v, 10);
      if (!i) next.db.exec(`INSERT INTO intake_threads(id,title,lane,status,raw_text,created_at,updated_at)
        VALUES('a','test','instant','received','q',1,1);
        INSERT INTO intake_messages(thread_id,role,content,created_at) VALUES('a','user','q',1)`);
      assert.equal(next.db.prepare('SELECT source FROM intake_messages').get()?.source, 'workbench');
      assert.equal(next.db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      if (i) {
        next.db.exec("DELETE FROM intake_threads WHERE id='a'");
        assert.equal(next.db.prepare('SELECT count(*) AS n FROM intake_messages').get()?.n, 0);
      }
    } finally { next.close(); }
  }
});
