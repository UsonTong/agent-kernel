import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isSquashMerged, Ledger, MergeCoordinator, ProjectMergeBusyError, StaleFencingTokenError, TaskStateMachine,
  type MergeTaskOptions, type TaskStatus, type TransitionOptions } from '../src/index.js';

function fixture(t: TestContext, extra: Record<string, string> = {}) {
  const directory = mkdtempSync(join(process.cwd(), '.test-tmp-merge-'));
  const repo = join(directory, 'repo');
  const hooks = join(directory, 'empty-hooks');
  const scratch = join(directory, 'scratch');
  for (const path of [repo, hooks, scratch]) mkdirSync(path);
  const ledger = new Ledger(join(directory, 'merge.sqlite'));
  t.after(() => { ledger.close(); rmSync(directory, { recursive: true }); });
  const git = (...args: string[]): string => execFileSync('git', ['-c', `core.hooksPath=${hooks}`, '-c', 'core.fsmonitor=false',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'user.name=fixture', '-c', 'user.email=fixture@local',
    '-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();

  const commit = (changes: Record<string, string>, message: string): string => {
    for (const [path, content] of Object.entries(changes)) {
      const target = join(repo, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    git('add', '-A');
    git('commit', '--quiet', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'core.autocrlf', 'false');
  const base = commit({ 'src/a.cjs': 'module.exports = 0;\n', 'src/b.cjs': 'module.exports = 0;\n',
    'tests/accept.cjs': ["const assert = require('node:assert/strict');", "const a = require('../src/a.cjs');",
      "const b = require('../src/b.cjs');", 'assert.ok(a + b <= 1, `incompatible integration: ${a} + ${b}`);',
      "console.log('integration passed');", ''].join('\n'), ...extra }, 'Baseline');

  function fromBase(branch: string, changes: Record<string, string>): string {
    git('switch', '--quiet', '-c', branch, base);
    const head = commit(changes, `Build ${branch}`);
    git('switch', '--quiet', 'main');
    return head;
  }

  function assertCleanAt(commitId: string): void {
    assert.equal(git('symbolic-ref', 'HEAD'), 'refs/heads/main');
    assert.equal(git('rev-parse', 'HEAD'), commitId);
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
    assert.deepEqual(readdirSync(scratch), []);
  }

  ledger.db.exec(`
    INSERT INTO projects (id, name, repo_path, default_branch, verify_command, created_at, updated_at)
    VALUES ('p', 'Project', '/repo', 'main', 'node tests/accept.cjs', 0, 0);
    INSERT INTO tasks (id, project_id, title, spec_json, created_at, updated_at)
    VALUES ('one', 'p', 'One', '{}', 0, 0), ('two', 'p', 'Two', '{}', 0, 0);
  `);
  const state = new TaskStateMachine(ledger);
  for (const taskId of ['one', 'two']) {
    const task = state.claimTask(taskId, `worker-${taskId}`, 180_000, 1);
    const guard = { ownerId: `worker-${taskId}`, fencingToken: task.fencingToken, nowMs: 2 };
    state.transitionTask(taskId, 'running', guard);
    state.transitionTask(taskId, 'verifying', guard);
    state.transitionTask(taskId, 'ready_to_merge', guard);
  }
  const options = (taskId: string, sourceCommit: string, more: Partial<MergeTaskOptions> = {}): MergeTaskOptions => ({
    taskId, sourceCommit, projectId: 'p', targetWorktreePath: repo, targetBranch: 'main', ownerId: 'merger',
    leaseDurationMs: 180_000, nowMs: 10, tempRoot: scratch, verifyContract: { commands: [{ file: process.execPath,
      args: ['tests/accept.cjs'] }] }, ...more,
  });
  return { directory, repo, scratch, ledger, state, git, commit, base, fromBase, options, assertCleanAt };
}

test('serializes simultaneous merge attempts on one project and allows the next task after release', async (t) => {
  const f = fixture(t);
  const firstSource = f.fromBase('first', { 'src/first.cjs': 'module.exports = 35;\n' });
  const secondSource = f.fromBase('second', { 'src/second.cjs': 'module.exports = 640;\n' });
  const coordinator = new MergeCoordinator(f.ledger);
  const parallelLedger = new Ledger(f.ledger.path);
  try {
    const parallel = new MergeCoordinator(parallelLedger);
    const first = coordinator.mergeTask(f.options('one', firstSource));
    assert.equal(f.state.getTask('one').status, 'merging');
    await assert.rejects(parallel.mergeTask(f.options('two', secondSource)),
      (error) => error instanceof ProjectMergeBusyError && error.activeTaskId === 'one');
    assert.equal(f.state.getTask('two').status, 'ready_to_merge');
    const mergedOne = await first;
    assert.equal(mergedOne.outcome, 'completed', JSON.stringify(mergedOne));
    assert.equal(mergedOne.beforeHead, f.base);
    assert.equal(mergedOne.task.fencingToken, 4);
    assert.equal(mergedOne.task.leaseOwner, null);
    const mergedTwo = await parallel.mergeTask(f.options('two', secondSource, { nowMs: 50_000 }));
    assert.equal(mergedTwo.outcome, 'completed', JSON.stringify(mergedTwo));
    assert.equal(mergedTwo.beforeHead, mergedOne.integratedHead);
    assert.equal(mergedTwo.task.status, 'done');
    assert.ok(mergedTwo.integratedHead);
    f.assertCleanAt(mergedTwo.integratedHead);
    assert.equal(f.git('show', 'HEAD:src/first.cjs'), 'module.exports = 35;');
    assert.equal(f.git('show', 'HEAD:src/second.cjs'), 'module.exports = 640;');
    assert.equal(f.ledger.queryEvents().filter(({ eventType }) => eventType === 'merge.completed').length, 2);
  } finally {
    parallelLedger.close();
  }
});

test('keeps the exact clean target HEAD when individual branches pass and the integration fails', async (t) => {
  const f = fixture(t);
  const side = f.fromBase('feature', { 'src/b.cjs': 'module.exports = 1;\n' });
  f.git('switch', '--quiet', 'feature');
  assert.match(execFileSync(process.execPath, ['tests/accept.cjs'], { cwd: f.repo, encoding: 'utf8' }), /integration passed/);
  f.git('switch', '--quiet', 'main');
  const before = f.commit({ 'src/a.cjs': 'module.exports = 1;\n' }, 'Independent main change');
  assert.match(execFileSync(process.execPath, ['tests/accept.cjs'], { cwd: f.repo, encoding: 'utf8' }), /integration passed/);
  const result = await new MergeCoordinator(f.ledger).mergeTask(f.options('one', side));
  assert.equal(result.outcome, 'rolled_back', JSON.stringify(result));
  assert.equal(result.beforeHead, before);
  assert.notEqual(result.integratedHead, before);
  assert.equal(result.reason, 'integrated_verification_failed');
  assert.equal(result.verification?.commands[0]?.exitCode, 1);
  assert.match(result.verification?.commands[0]?.stderrTail ?? '', /incompatible integration/);
  assert.equal(result.task.status, 'rework_queued');
  assert.equal(result.task.leaseOwner, null);
  assert.equal(result.task.fencingToken, 4);
  f.assertCleanAt(before);
  const receipt = f.ledger.queryEvents({ taskId: 'one' }).find(({ eventType }) => eventType === 'merge.rolled_back');
  assert.equal(receipt?.fencingToken, 3);
  assert.equal((receipt?.payload as { beforeHead: string }).beforeHead, before);
});

test('regenerates and commits the lockfile for an authorized dependency change under a fast-forward strategy', async (t) => {
  const initial = JSON.stringify({ name: 'fixture', scripts: { test: 'node tests/accept.cjs' }, dependencies: { widget: '1.0.0' } });
  const final = JSON.stringify({ name: 'fixture', scripts: { test: 'node tests/accept.cjs' }, dependencies: { widget: '2.0.0' } });
  const f = fixture(t, { 'package.json': initial, 'package-lock.json': '{"widget":"1.0.0"}\n' });
  const side = f.fromBase('dependency-change', { 'package.json': final });
  const configuredHooks = join(f.directory, 'blocked-hooks');
  mkdirSync(configuredHooks);
  for (const hook of ['pre-commit', 'post-checkout', 'reference-transaction']) {
    writeFileSync(join(configuredHooks, hook), '#!/bin/sh\nexit 91\n', { mode: 0o755 });
  }
  f.git('config', 'core.hooksPath', configuredHooks);
  const coordinator = new MergeCoordinator(f.ledger);
  const noHook = await coordinator.mergeTask(f.options('one', side, { strategy: 'fast-forward' }));
  assert.equal(noHook.reason, 'lockfile_command_required');
  assert.equal(noHook.task.status, 'rework_queued');
  f.assertCleanAt(f.base);
  const result = await coordinator.mergeTask(f.options('two', side, { strategy: 'fast-forward', nowMs: 50_000,
    regenerateLockfileCommand: [process.execPath, '-e',
      "const fs=require('node:fs');const p=require('./package.json');fs.writeFileSync('package-lock.json', JSON.stringify(p.dependencies)+'\\n');console.log('lockfile regenerated');"],
    verifyContract: { commands: [{ file: process.execPath, args: ['-e',
      "require('./tests/accept.cjs');require('node:assert/strict').equal(require('./package-lock.json').widget, '2.0.0');"] }] },
  }));
  assert.equal(result.outcome, 'completed', JSON.stringify(result));
  assert.equal(result.lockfileCommand?.stdoutTail, 'lockfile regenerated');
  assert.equal(result.verification?.commands[0]?.exitCode, 0);
  assert.ok(result.integratedHead);
  f.assertCleanAt(result.integratedHead);
  assert.equal(f.git('show', 'HEAD:package-lock.json'), '{"widget":"2.0.0"}');
  assert.equal(f.git('rev-parse', 'HEAD^'), side);
});

test('aborts a real merge conflict and records it separately from verification rollback', async (t) => {
  const f = fixture(t);
  const side = f.fromBase('conflict', { 'src/a.cjs': 'module.exports = 8;\n' });
  const before = f.commit({ 'src/a.cjs': 'module.exports = 6;\n' }, 'Conflicting main edit');
  const result = await new MergeCoordinator(f.ledger).mergeTask(f.options('one', side));
  assert.equal(result.outcome, 'conflict', JSON.stringify(result));
  assert.equal(result.task.status, 'rework_queued');
  assert.equal(result.beforeHead, before);
  f.assertCleanAt(before);
  assert.ok(f.ledger.queryEvents({ taskId: 'one' }).some(({ eventType }) => eventType === 'merge.conflict'));
});

test('reverts a published ref and worktree if the merge loses its lease before completion', async (t) => {
  const f = fixture(t);
  const side = f.fromBase('lease-loss', { 'src/new-file.cjs': 'module.exports = 19;\n' });
  class ReclaimedBeforeCompletion extends TaskStateMachine {
    override transitionTask(taskId: string, status: TaskStatus, options?: TransitionOptions) {
      if (status === 'done') {
        assert.notEqual(f.git('rev-parse', 'HEAD'), f.base);
        assert.equal(f.git('status', '--porcelain'), '');
        this.reclaimExpiredLeases(1_000_000);
      }
      return super.transitionTask(taskId, status, options);
    }
  }
  const coordinator = new MergeCoordinator(f.ledger, new ReclaimedBeforeCompletion(f.ledger));
  await assert.rejects(coordinator.mergeTask(f.options('one', side)), StaleFencingTokenError);
  f.assertCleanAt(f.base);
  assert.equal(f.state.getTask('one').status, 'ready_to_merge');
  assert.equal(f.ledger.queryEvents({ taskId: 'one' }).some(({ eventType }) => eventType === 'merge.completed'), false);
});

test('recognizes a real squash merge of multiple commits and rejects an unmerged branch', async (t) => {
  const f = fixture(t);
  f.git('switch', '--quiet', '-c', 'flattened');
  f.commit({ 'src/one.cjs': 'module.exports = 44;\n' }, 'First change');
  const side = f.commit({ 'src/two.cjs': 'module.exports = 51;\n' }, 'Second change');
  f.git('switch', '--quiet', 'main');
  const unmerged = f.fromBase('unmerged', { 'src/unmerged.cjs': 'module.exports = 67;\n' });
  const result = await new MergeCoordinator(f.ledger).mergeTask(f.options('one', side, { strategy: 'squash' }));
  assert.equal(result.outcome, 'completed', JSON.stringify(result));
  assert.equal(f.git('rev-parse', 'HEAD^'), f.base);
  assert.equal(f.git('branch', '--merged', 'main', '--list', 'flattened'), '');
  assert.equal(await isSquashMerged({ repoPath: f.repo, sourceCommit: side, targetCommit: 'main', tempRoot: f.scratch }), true);
  assert.equal(await isSquashMerged({ repoPath: f.repo, sourceCommit: unmerged, targetCommit: 'main', tempRoot: f.scratch }), false);
  assert.ok(result.integratedHead);
  f.assertCleanAt(result.integratedHead);
});
