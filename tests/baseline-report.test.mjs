import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensureAdhocProject, Ledger, recordStepUsage, TaskStateMachine } from '../dist/src/index.js';

const script = fileURLToPath(new URL('../scripts/baseline-report.mjs', import.meta.url));

function fixture(t) {
  const directory = mkdtempSync(join(process.cwd(), '.baseline-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'ledger.sqlite');
}

function run(path, ...args) {
  return JSON.parse(execFileSync(process.execPath, [script, '--db', path, '--json', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }));
}

test('baseline measures recent terminal tasks and real stage totals without modifying the ledger', t => {
  const path = fixture(t);
  const ledger = new Ledger(path);
  try {
    ensureAdhocProject(ledger, { nowMs: 1 });
    const state = new TaskStateMachine(ledger);
    for (const id of ['pass', 'retry', 'fail', 'cancel', 'old', 'active']) {
      state.enqueue({ id, projectId: 'adhoc', title: id, spec: '{}', priority: 0, maxRework: 2 }, 1);
    }
    const start = (id, startedAt) => {
      const { fencingToken } = state.claimTask(id, 'worker', 100_000, startedAt);
      const lease = { ownerId: 'worker', fencingToken, nowMs: startedAt };
      state.recordExecution(id, { id: `${id}-${startedAt}`, provider: 'codex', status: 'running', startedAt }, lease);
      return lease;
    };
    state.completeDirectTask('old', { nowMs: 500 });
    state.completeDirectTask('pass', { ...start('pass', 1000), nowMs: 3000 });
    state.releaseForRetry('retry', { reason: 'retry', countRework: true }, { ...start('retry', 2000), nowMs: 2500 });
    state.completeDirectTask('retry', { ...start('retry', 3000), nowMs: 6000 });
    state.closeTask('fail', 'failed', 'fixture', 7000);
    state.closeTask('cancel', 'cancelled', 'fixture', 8000);
    start('active', 9000);

    const usage = (taskId, stage, dedupeKey, totalTokens, usageSource = 'native_usage') =>
      recordStepUsage(ledger, { taskId, stage, role: 'other', dedupeKey, totalTokens, usageSource, startedAt: 2000 });
    usage('pass', 'coding', 'a', 100);
    usage('retry', 'coding', 'b', 300, 'cc_switch_session');
    usage('retry', 'rework', 'c', 100);
    usage('pass', 'verify', 'd', 0);
    usage('retry', 'verify', 'e', null, 'unavailable');
    usage('pass', 'review', 'f', null);
    usage('old', 'coding', 'old', 1000);
    usage('active', 'coding', 'active', 1000);
    usage('pass', 'planning', 'planning', 1000);
  } finally {
    ledger.close();
  }

  const before = readFileSync(path);
  const report = run(path, '--limit', '4');
  assert.deepEqual(report, {
    limit: 4, taskCount: 4, firstPassCount: 1, failedCount: 1, cancelledCount: 1,
    firstPassRate: 0.25, averageReworkCount: 0.25, failureRate: 0.25,
    duration: { averageMs: 3000, available: 2, missing: 2 },
    tokens: [
      { stage: 'coding', available: 2, unavailable: 0, missingTotal: 0, totalTokens: 400, averageTokens: 200, tokenShare: 0.8 },
      { stage: 'rework', available: 1, unavailable: 0, missingTotal: 0, totalTokens: 100, averageTokens: 100, tokenShare: 0.2 },
      { stage: 'verify', available: 1, unavailable: 1, missingTotal: 0, totalTokens: 0, averageTokens: 0, tokenShare: 0 },
      { stage: 'review', available: 0, unavailable: 0, missingTotal: 1, totalTokens: null, averageTokens: null, tokenShare: null },
    ],
  });
  assert.deepEqual(readFileSync(path), before);
});

test('baseline handles both an empty SQLite file and an initialized ledger with no tasks', t => {
  const path = fixture(t);
  new DatabaseSync(path).close();
  const empty = run(path);
  assert.equal(empty.limit, 10);
  assert.equal(empty.taskCount, 0);
  assert.equal(empty.firstPassRate, null);
  assert.equal(empty.averageReworkCount, null);
  assert.equal(empty.failureRate, null);
  assert.deepEqual(empty.duration, { averageMs: null, available: 0, missing: 0 });
  assert.ok(empty.tokens.every(step => step.available === 0 && step.unavailable === 0
    && step.averageTokens === null && step.tokenShare === null));
  assert.equal(readFileSync(path).length, 0);
  new Ledger(path).close();
  assert.deepEqual(run(path), empty);
});

test('baseline reports a missing ledger without creating it', t => {
  const path = fixture(t);
  assert.throws(() => run(path), { status: 1 });
  assert.equal(existsSync(path), false);
});
