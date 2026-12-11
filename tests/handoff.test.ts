import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  claimHandoff, classifyFailure, createWipCheckpoint, executeHandoff, Ledger, ProviderBudget, TaskStateMachine,
  verifyCommit, WorktreeBusyError, WorktreeWriterLock, type HandoffContext,
} from '../src/index.js';

const baseline = 'exports.normalize = (value) => value.toLowerCase();\n';
const checkpointWork = 'exports.normalize = (value) => value.trim().toLowerCase();\n';
const completeWork = "exports.normalize = (value) => value.trim().replace(/\\s+/g, ' ').toLowerCase();\n";

function fixture(t: TestContext, maxGlobalHandoffs = 3) {
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-handoff-'));
  const repo = join(root, 'repo');
  const emptyHooks = join(root, 'hooks');
  const scratch = join(root, 'scratch');
  for (const path of [repo, emptyHooks, scratch]) mkdirSync(path);
  const ledger = new Ledger(join(root, 'handoff.sqlite'));
  t.after(() => { ledger.close(); rmSync(root, { recursive: true }); });

  const git = (...args: string[]): string => execFileSync('git', ['-c', `core.hooksPath=${emptyHooks}`,
    '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=fixture',
    '-c', 'user.email=fixture@local', '-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  const write = (relative: string, value: string): void => {
    const file = join(repo, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value);
  };
  const commit = (message: string): string => {
    git('add', '-A');
    git('commit', '--quiet', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'core.autocrlf', 'false');
  write('src/normalize.cjs', baseline);
  write('tests/normalize.test.cjs', "const assert = require('node:assert/strict');\nassert.equal(require('../src/normalize.cjs').normalize('MiXeD'), 'mixed');\nconsole.log('baseline assertion passed');\n");
  write('policy.txt', 'Protected task policy\n');
  const baseCommit = commit('Baseline');
  const configuredHooks = join(root, 'configured-hooks');
  mkdirSync(configuredHooks);
  writeFileSync(join(configuredHooks, 'pre-commit'), '#!/bin/sh\nexit 91\n', { mode: 0o755 });
  git('config', 'core.hooksPath', configuredHooks);

  ledger.db.exec(`
    INSERT INTO projects (id, name, repo_path, default_branch, verify_command, created_at, updated_at)
    VALUES ('p', 'Project', '/repo', 'main', 'node tests/normalize.test.cjs', 0, 0);
    INSERT INTO tasks (id, project_id, title, spec_json, created_at, updated_at)
    VALUES ('task', 'p', 'Normalize', '{"provider":"claude"}', 0, 0);
  `);
  const state = new TaskStateMachine(ledger);
  const leased = state.claimTask('task', 'claude-worker', 180_000, 1);
  const guard = { ownerId: 'claude-worker', fencingToken: leased.fencingToken, nowMs: 2 };
  state.transitionTask('task', 'running', guard);
  state.recordExecution('task', { id: 'claude-run', provider: 'claude', model: 'fixture-model', status: 'running',
    startedAt: 1, worktreePath: repo, baseCommit }, guard);
  const locks = new WorktreeWriterLock();
  const writer = locks.acquire(repo, guard);
  t.after(() => writer.release());
  const budget = new ProviderBudget(ledger, {
    maxGlobalHandoffs, maxTaskHandoffs: 2,
    providers: { claude: { dailyLimit: 100, weeklyLimit: 100 }, codex: { dailyLimit: 100, weeklyLimit: 100 } },
  });
  const context: HandoffContext = {
    ...guard, taskId: 'task', projectId: 'p', worktreePath: repo, fromProvider: 'claude', candidateProviders: ['codex'],
    providerBudgets: { codex: { liveQuota: { provider: 'codex', liveProbeSupported: true, windows: [
      { group: 'codex', bucket: 'weekly', remainingPercent: 65, resetAt: null },
    ] } } }, baseCommit, lastPassedCommit: baseCommit,
    frozenSpec: { objective: 'Normalize input', provider: 'claude' }, remainingSteps: ['Collapse repeated whitespace'],
    forbiddenPaths: ['policy.txt'], expectedFailingTests: ['multi-space input (not yet implemented)'],
    verifyContract: { commands: [{ file: process.execPath, args: ['tests/normalize.test.cjs'] }] },
    executionId: 'claude-run', writer, nowMs: 10, tempRoot: scratch,
  };
  return { root, repo, scratch, git, write, commit, ledger, state, locks, writer, context, dependencies: { ledger, stateMachine: state, budget } };
}

async function finishWithCodex(f: ReturnType<typeof fixture>, expectedCheckpoint: string): Promise<void> {
  await assert.rejects(claimHandoff({ taskId: 'task', provider: 'claude', ownerId: 'wrong-worker', leaseDurationMs: 120_000,
    nowMs: 25_000, tempRoot: f.scratch }, f.dependencies), /reserved for provider codex/);
  const next = await claimHandoff({ taskId: 'task', provider: 'codex', ownerId: 'codex-worker', leaseDurationMs: 120_000,
    nowMs: 25_000, tempRoot: f.scratch }, f.dependencies);
  assert.equal(next.packet.handoffCommit, expectedCheckpoint);
  assert.equal(next.task.fencingToken, 3);
  assert.equal(next.task.leaseOwner, 'codex-worker');
  assert.throws(() => f.locks.acquire(f.repo, { ownerId: 'another', fencingToken: 4 }), WorktreeBusyError);
  try {
    const guard = { ownerId: 'codex-worker', fencingToken: next.task.fencingToken, nowMs: 45_000 };
    f.state.transitionTask('task', 'running', guard);
    f.write('src/normalize.cjs', completeWork);
    const commit = f.commit('Complete with Codex');
    const result = await verifyCommit({ repoPath: f.repo, baseCommit: f.context.baseCommit, headCommit: commit, tempRoot: f.scratch,
      contract: { commands: [{ file: process.execPath, args: ['-e',
        "require('./tests/normalize.test.cjs'); require('node:assert/strict').equal(require('./src/normalize.cjs').normalize('  A   B  '), 'a b');"] }] },
      authorProvider: 'codex', reviewerProvider: 'antigravity', reviewer: () => ({ decision: 'approve' }),
    });
    assert.equal(result.verdict, 'verified', JSON.stringify(result.evidence));
    f.state.transitionTask('task', 'verifying', guard);
    f.state.recordVerdict('task', result.verdict, result.evidence, guard);
    f.state.transitionTask('task', 'ready_to_merge', guard);
    assert.equal(f.git('status', '--porcelain'), '');
  } finally {
    next.writer.release();
  }
}

test('checkpoints Claude quota exhaustion and hands the same worktree to Codex for final verification', async (t) => {
  const f = fixture(t);
  assert.equal(classifyFailure({ provider: 'claude', authMode: 'subscription', event: { api_error: 'usage_limit_reached' } }).category,
    'quota_exhausted');
  f.write('src/normalize.cjs', checkpointWork);
  f.write('notes/agent-progress.md', 'Record the first pass.\n');
  const result = await executeHandoff(f.context, f.dependencies);
  assert.equal(result.outcome, 'prepared');
  assert.ok(!result.packet.rolledBack);
  assert.equal(result.task.status, 'rework_queued');
  assert.equal(result.task.fencingToken, 2);
  assert.equal(f.writer.active, false);
  assert.equal(result.packet.toProvider, 'codex');
  assert.equal(result.packet.fromProvider, 'claude');
  assert.deepEqual(result.packet.frozenSpec, f.context.frozenSpec);
  assert.deepEqual(result.packet.remainingSteps, f.context.remainingSteps);
  assert.deepEqual(result.packet.expectedFailingTests, f.context.expectedFailingTests);
  assert.deepEqual(result.packet.forbiddenPaths, f.context.forbiddenPaths);
  assert.match(result.packet.diffStat, /normalize\.cjs/);
  assert.equal(result.packet.evidence.commands[0]?.exitCode, 0);
  assert.equal(result.packet.evidence.review.status, 'not_run');
  assert.equal(f.git('show', '-s', '--format=%an <%ae>', result.packet.handoffCommit), 'agent-kernel <kernel@local>');
  assert.equal(f.git('show', `${result.packet.handoffCommit}:notes/agent-progress.md`), 'Record the first pass.');
  assert.equal(f.ledger.db.prepare("SELECT wip_commit FROM executions WHERE id='claude-run'").get()?.wip_commit,
    result.packet.handoffCommit);
  assert.equal(f.ledger.db.prepare("SELECT model FROM executions WHERE id='claude-run'").get()?.model, 'fixture-model');
  assert.deepEqual({ ...f.ledger.db.prepare("SELECT status, failure_class FROM executions WHERE id='claude-run'").get() },
    { status: 'finished', failure_class: 'quota_exhausted' });
  const events = f.ledger.queryEvents({ taskId: 'task' });
  assert.ok(events.some((event) => event.eventType === 'handoff.wip_committed' && event.fencingToken === 1));
  assert.ok(events.some((event) => event.eventType === 'routing.provider_handoff'));
  assert.deepEqual(events.find((event) => event.eventType === 'task.handoff_prepared')?.payload, result.packet);
  await finishWithCodex(f, result.packet.handoffCommit);
  assert.deepEqual(readdirSync(f.scratch), []);
});

test('rolls back a failed WIP to the exact passed checkpoint and removes garbage before Codex takes over', async (t) => {
  const f = fixture(t);
  f.write('src/normalize.cjs', checkpointWork);
  const lastPassed = f.commit('Previously passed');
  f.write('src/normalize.cjs', "exports.normalize = () => 'broken';\n");
  f.write('junk/nested/trash.txt', 'temporary artifact\n');
  const result = await executeHandoff({ ...f.context, lastPassedCommit: lastPassed }, f.dependencies);
  assert.equal(result.outcome, 'prepared');
  assert.ok(result.packet.rolledBack);
  assert.equal(result.packet.handoffCommit, lastPassed);
  assert.notEqual(result.packet.rejectedWipCommit, lastPassed);
  assert.notEqual(result.packet.failureEvidence.commands[0]?.exitCode, 0);
  assert.match(result.packet.failureEvidence.commands[0]?.stderrTail ?? '', /AssertionError/);
  assert.equal(f.git('rev-parse', 'HEAD'), lastPassed);
  assert.equal(f.git('status', '--porcelain'), '');
  assert.equal(existsSync(join(f.repo, 'junk', 'nested', 'trash.txt')), false);
  assert.equal(f.git('show', `${result.packet.rejectedWipCommit}:junk/nested/trash.txt`), 'temporary artifact');
  await finishWithCodex(f, lastPassed);
  assert.deepEqual(readdirSync(f.scratch), []);
});

test('budgets stop handoff before checkpoint writes when the cap or provider gate blocks it', async (t) => {
  const f = fixture(t, 0);
  f.write('src/normalize.cjs', checkpointWork);
  const stopped = await executeHandoff(f.context, f.dependencies);
  assert.deepEqual(stopped, { outcome: 'escalate_needs_decision', reason: 'global_handoff_limit' });
  const availableBudget = new ProviderBudget(f.ledger, { providers: { codex: { dailyLimit: 100, weeklyLimit: 100 } },
    maxGlobalHandoffs: 3, maxTaskHandoffs: 2 });
  const unavailable = await executeHandoff({ ...f.context, providerBudgets: {} }, { ...f.dependencies, budget: availableBudget });
  assert.deepEqual(unavailable, { outcome: 'escalate_needs_decision', reason: 'no_eligible_provider',
    rejectedProviders: [{ provider: 'codex', reason: 'live_quota_unavailable' }] });
  assert.equal(f.git('rev-parse', 'HEAD'), f.context.baseCommit);
  assert.equal(f.state.getTask('task').status, 'running');
  assert.equal(f.writer.active, true);
  assert.equal(f.ledger.queryEvents({ taskId: 'task' }).filter(({ eventType }) => eventType.startsWith('handoff.')).length, 0);
});

test('shares writer ownership across lock instances and leaves an unchanged verified checkpoint without an empty commit', async (t) => {
  const f = fixture(t);
  const another = new WorktreeWriterLock();
  assert.throws(() => another.acquire(join(f.repo, '.'), { ownerId: 'duplicate', fencingToken: 1 }), WorktreeBusyError);
  const checkpoint = await createWipCheckpoint(f.context);
  assert.deepEqual(checkpoint, { wipCommit: f.context.baseCommit, created: false });
  const result = await executeHandoff(f.context, f.dependencies);
  assert.equal(result.outcome, 'prepared');
  assert.ok(!result.packet.rolledBack);
  assert.equal(result.packet.evidence.commands[0]?.exitCode, 0);
  assert.equal(f.git('rev-list', '--count', 'HEAD'), '1');
  const newLock = another.acquire(f.repo, { ownerId: 'next', fencingToken: 3 });
  try {
    f.writer.release();
    assert.equal(newLock.active, true);
  } finally {
    newLock.release();
  }
});
