import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { KernelApiService } from '../src/api/service.js';
import { createKernelTempDir, pruneOrphanTempDirs, removeKernelTempDir } from '../src/runtime/temp-directories.js';
import { isEligibleWorkspaceForProcessCleanup, isSafeManagedWorktreePath, Ledger, Reconciler, runWithWatchdog, StaleFencingTokenError, TaskStateMachine, terminateWorkspaceProcesses, WorktreeWriterLock,
  type ObservedWorker, type ReconcileOrca, type WorkspaceProcessInfo, type TaskStatus } from '../src/index.js';
import { isolateSystemTemp } from './isolated-temp.js';

function fixture(t: TestContext) {
  isolateSystemTemp(t);
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-reconcile-'));
  const repo = join(root, 'repo');
  const hooks = join(root, 'hooks');
  const scratch = join(root, 'scratch');
  for (const directory of [repo, hooks, scratch]) mkdirSync(directory);
  const ledger = new Ledger(join(root, 'ledger.sqlite'), undefined, { KERNEL_NOTIFY_TARGET: 'bot:demo' });
  t.after(() => { ledger.close(); rmSync(root, { recursive: true }); });
  const git = (...args: string[]) => execFileSync('git', ['-c', `core.hooksPath=${hooks}`, '-c', 'core.fsmonitor=false',
    '-c', 'user.name=fixture', '-c', 'user.email=fixture@local', '-c', 'commit.gpgsign=false', '-C', repo, ...args],
  { encoding: 'utf8', windowsHide: true }).trim();
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'app.txt'), 'baseline\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'baseline');
  const base = git('rev-parse', 'HEAD');
  ledger.db.prepare(`INSERT INTO projects (id,name,repo_path,default_branch,verify_command,created_at,updated_at)
    VALUES ('project','Project',?,'main','test',0,0)`).run(repo);
  return { repo, scratch, ledger, base, git, state: new TaskStateMachine(ledger), task(id: string) {
    ledger.db.prepare(`INSERT INTO tasks (id,project_id,title,spec_json,created_at,updated_at)
      VALUES (?,'project',?,'{}',0,0)`).run(id, id);
  } };
}

class FixtureOrca implements ReconcileOrca {
  readonly workers = new Map<string, ObservedWorker>();
  readonly stopped: string[] = [];
  readonly released: string[] = [];
  readonly lookedUp: string[] = [];
  checks = 0;
  async listWorkers() { this.checks++; return [...this.workers.values()]; }
  async inspectWorker(dispatchId: string): Promise<ObservedWorker> {
    this.lookedUp.push(dispatchId);
    return this.workers.get(dispatchId) ?? { dispatchId, state: 'missing' };
  }
  async stopWorker(dispatchId: string): Promise<boolean> {
    this.stopped.push(dispatchId);
    this.workers.set(dispatchId, { dispatchId, state: 'exited', terminalState: 'reclaimable' });
    return true;
  }
  async releaseWorker(dispatchId: string): Promise<boolean> {
    this.released.push(dispatchId);
    this.workers.set(dispatchId, { dispatchId, state: 'exited', terminalState: 'released' });
    return true;
  }
}

function scratchFixture(t: TestContext) {
  const f = fixture(t);
  const now = Date.now();
  const old = now - 7_200_000;
  const dataDir = join(f.scratch, 'data');
  const legacy = join(dataDir, 'scratch');
  const scratchRoot = join(f.scratch, 'custom root');
  const service = new KernelApiService(f.ledger, undefined, undefined, { scratchRoot: legacy });
  const settings = { scratchRoot, dataDir, tempRoot: f.scratch, clock: () => now,
    localEnvironment: process.platform === 'win32' ? 'win-native' : 'wsl-local' };
  const age = (path: string, time = old) => utimesSync(path, time / 1000, time / 1000);
  const dir = (root = scratchRoot, name = 'job-' + randomUUID()) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    age(path);
    return path;
  };
  function record(path: string, status: TaskStatus, execution = 'completed', updated = old, finished = old,
    dispatchId: string | null = null) {
    const id = randomUUID();
    service.enqueueTask({ id, title: 'Scratch fixture' });
    const lease = f.state.claimTask(id, 'owner', 10_000_000, old - 10);
    const opts = { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: updated };
    f.state.recordExecution(id, { id, provider: 'codex', worktreePath: path, status: execution, dispatchId,
      startedAt: old - 10, finishedAt: finished, summary: { workspaceKind: 'scratch' } }, opts);
    if (status === 'done') f.state.completeDirectTask(id, opts);
    else if (status === 'queued') {
      f.state.transitionTask(id, 'paused', opts);
      f.state.transitionTask(id, 'queued', { nowMs: updated });
    } else if (status !== 'claimed') {
      if (status === 'needs_decision') f.state.transitionTask(id, 'running', opts);
      f.state.transitionTask(id, status, opts);
    }
    assert.equal(f.state.getTask(id).status, status);
  }
  return { ...f, settings, now, old, legacy, scratchRoot, age, dir, record };
}

test('scratch startup and periodic GC use the newest timestamp across roots and hide only removed folders', async t => {
  const f = scratchFixture(t);
  const removed = [f.dir(), f.dir(f.legacy), f.dir()];
  f.record(removed[0]!, 'done');
  f.record(removed[1]!, 'failed');
  f.record(removed[2]!, 'cancelled');
  const recent = [f.dir(), f.dir(f.legacy), f.dir(), f.dir()];
  f.record(recent[0]!, 'done', 'completed', f.now - 100);
  f.record(recent[1]!, 'failed', 'failed', f.old, f.now - 100);
  f.record(recent[2]!, 'cancelled');
  f.age(recent[2]!, f.now - 100);
  f.age(recent[3]!, f.now - 100);
  const hidden: string[] = [];
  const orca = Object.assign(new FixtureOrca(), {
    async hideScratchFolders(paths: string[]) { hidden.push(...paths); throw new Error('offline'); },
  });
  const report = await new Reconciler(f.ledger, orca, f.settings).tick('startup');
  assert.equal(report.prunedScratchDirs, 3, JSON.stringify(report.errors));
  assert.equal(report.scratchHideErrors, 1);
  assert.deepEqual(hidden.sort(), removed.sort());
  assert.ok(removed.every(path => !existsSync(path)));
  assert.ok(recent.every(path => existsSync(path)));
  const event = f.ledger.queryEvents().find(e => e.eventType === 'reconcile.cycle_completed')!;
  assert.equal((event.payload as { prunedScratchDirs: number }).prunedScratchDirs, 3);
  assert.equal((event.payload as { scratchHideErrors: number }).scratchHideErrors, 1);
  const periodic = new Reconciler(f.ledger, new FixtureOrca(), { ...f.settings, scratchRetentionMs: 0 });
  assert.equal((await periodic.tick()).prunedScratchDirs, 4);
  assert.equal((await periodic.tick()).prunedScratchDirs, 0);
});

test('scratch GC protects every nonterminal, active normalized alias and live or uncertain worker', async t => {
  const f = scratchFixture(t);
  const orca = new FixtureOrca();
  const kept: string[] = [];
  for (const status of ['queued', 'claimed', 'running', 'paused', 'needs_decision'] as const) {
    const path = f.dir();
    f.record(path, status);
    f.record(path, 'done');
    kept.push(path);
  }
  for (const status of ['running', 'starting', 'reverifying']) {
    const path = f.dir(f.legacy);
    f.record(path, 'done');
    f.record(path.toUpperCase().replaceAll('\\', '/') + '/', 'failed', status);
    kept.push(path);
  }
  for (const state of ['unknown', 'live'] as const) {
    const path = f.dir();
    f.record(path, 'done', 'completed', f.old, f.old, state);
    orca.workers.set(state, { dispatchId: state, state });
    kept.push(path);
  }
  const report = await new Reconciler(f.ledger, orca, { ...f.settings, scratchRetentionMs: 0 }).tick();
  assert.equal(report.prunedScratchDirs, 0);
  assert.equal(report.scratchPruneErrors, 0);
  assert.ok(kept.every(path => existsSync(path)));
});

test('scratch GC unlinks nested junctions, removes long read-only files and preserves external targets and mailbox', async t => {
  const f = scratchFixture(t);
  const orphan = f.dir();
  const nested = join(orphan, 'node_modules', '.pnpm');
  mkdirSync(nested, { recursive: true });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(f.repo, join(nested, 'linked'), linkType);
  const long = join(nested, 'a'.repeat(110), 'b'.repeat(110));
  const native = (path: string) => process.platform === 'win32' ? win32.toNamespacedPath(path) : path;
  mkdirSync(native(long), { recursive: true });
  const file = native(join(long, 'readonly.txt'));
  writeFileSync(file, 'test');
  chmodSync(file, 0o444);
  f.age(orphan);
  const rootLink = join(f.scratchRoot, randomUUID());
  symlinkSync(f.repo, rootLink, linkType);
  const mailbox = f.dir(f.scratchRoot, 'kernel-mailbox');
  const unrelated = f.dir(f.scratchRoot, 'personal');
  const report = await new Reconciler(f.ledger, new FixtureOrca(), f.settings).tick();
  assert.deepEqual(report.errors, []);
  assert.equal(report.prunedScratchDirs, 1);
  assert.equal(existsSync(orphan), false);
  assert.equal(readFileSync(join(f.repo, 'app.txt'), 'utf8'), 'baseline\n');
  assert.ok([mailbox, unrelated, rootLink].every(path => existsSync(path)));
});

test('a locked scratch file fails closed without blocking other directories and retries on the next cycle',
  { skip: process.platform !== 'win32', timeout: 30_000 }, async t => {
    const f = scratchFixture(t);
    const busy = f.dir();
    const other = f.dir(f.legacy);
    const path = join(busy, 'busy.txt');
    writeFileSync(path, 'keep');
    f.age(busy);
    const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; $file=[IO.File]::OpenRead($env:AK_LOCK_FILE); try { [Console]::WriteLine('ready'); [Console]::ReadLine() } finally { $file.Dispose() }"],
    { windowsHide: true, env: { ...process.env, AK_LOCK_FILE: path } });
    const closed = once(holder, 'close');
    t.after(() => { if (holder.exitCode === null) holder.kill(); });
    const loop = new Reconciler(f.ledger, new FixtureOrca(), f.settings);
    try {
      await Promise.race([once(holder.stdout, 'data'), closed.then(() => { throw new Error('Lock holder exited'); })]);
      const report = await loop.tick();
      assert.equal(report.scratchPruneErrors, 1);
      assert.equal(report.prunedScratchDirs, 1);
      assert.ok(existsSync(path));
      assert.equal(existsSync(other), false);
    } finally {
      holder.stdin.end('\n');
      await closed;
    }
    assert.equal((await loop.tick()).prunedScratchDirs, 1);
    assert.equal(existsSync(busy), false);
  });

test('scratch scan errors are counted without interrupting legacy cleanup or cycle completion', async t => {
  const f = scratchFixture(t);
  writeFileSync(f.scratchRoot, 'not a directory');
  const old = f.dir(f.legacy, randomUUID());
  const report = await new Reconciler(f.ledger, new FixtureOrca(), f.settings).tick();
  assert.equal(report.scratchPruneErrors, 1);
  assert.equal(report.errors[0]?.subject, 'scratch_prune');
  assert.equal(report.prunedScratchDirs, 1);
  assert.equal(existsSync(old), false);
  assert.equal(f.ledger.queryEvents().at(-1)?.eventType, 'reconcile.cycle_completed');
});

test('startup and later reconciliation prune only expired, inactive managed temp directories in both roots', async (t) => {
  const f = fixture(t);
  const started = Date.UTC(2026, 0, 1);
  let now = started;
  const grace = 60_000;
  const old = started - 1000;
  const setMtime = (path: string, timestamp: number) => utimesSync(path, timestamp / 1000, timestamp / 1000);
  const makeDir = (path: string, timestamp: number) => {
    mkdirSync(path);
    setMtime(path, timestamp);
    return path;
  };
  const orphans = [
    makeDir(join(f.scratch, 'agent-kernel-verify-Ab1_'), old),
    makeDir(join(f.scratch, 'agent-kernel-review-Ab_2'), old),
    makeDir(join(tmpdir(), 'agent-kernel-git-A-03'), old),
    makeDir(join(tmpdir(), 'agent-kernel-baseline-A004'), old),
  ];
  const active: string[] = [];
  t.after(async () => { for (const directory of active) await removeKernelTempDir(directory); });
  for (const kind of ['verify', 'review', 'git', 'baseline'] as const) {
    const path = await createKernelTempDir(kind, f.scratch);
    active.push(path);
    setMtime(path, old - grace);
  }
  const other = [
    makeDir(join(f.scratch, 'agent-kernel-megrim-test'), old - grace),
    makeDir(join(f.scratch, 'yunling-test'), old - grace),
    makeDir(join(f.scratch, 'agent-kernel-verify-abc'), old - grace),
  ];
  other.push(makeDir(join(other[0]!, 'agent-kernel-verify-nested'), old - grace));
  const file = join(f.scratch, 'agent-kernel-verify-file');
  writeFileSync(file, 'keep');
  setMtime(file, old - grace);
  const link = join(f.scratch, 'agent-kernel-verify-link');
  symlinkSync(other[0]!, link, process.platform === 'win32' ? 'junction' : 'dir');
  symlinkSync(other[0]!, join(orphans[0]!, 'dependency-link'), process.platform === 'win32' ? 'junction' : 'dir');
  setMtime(orphans[0]!, old);
  const atStartup = makeDir(join(f.scratch, 'agent-kernel-verify-startup'), started);
  const recent = makeDir(join(f.scratch, 'agent-kernel-verify-recent'), started + 2000);
  const loop = new Reconciler(f.ledger, new FixtureOrca(), { clock: () => now, tempRoot: f.scratch,
    tempDirGraceMs: grace, intervalMs: 1000, wakeThresholdMs: 90_000 });
  try {
    const startup = await loop.start();
    assert.equal(startup.reason, 'startup');
    assert.equal(startup.prunedTempDirs, 4);
    assert.ok(orphans.every(path => !existsSync(path)));
    assert.ok([...active, ...other, file, link, atStartup, recent].every(path => existsSync(path)));

    now += grace + 2000;
    const periodic = await loop.tick();
    assert.equal(periodic.reason, 'periodic');
    assert.equal(periodic.prunedTempDirs, 1);
    assert.ok(!existsSync(atStartup));
    assert.ok(existsSync(recent));

    now += 100_000;
    const waking = await loop.tick();
    assert.equal(waking.reason, 'wake_from_sleep');
    assert.equal(waking.prunedTempDirs, 1);
    assert.ok(!existsSync(recent));
    assert.ok([...active, ...other, file, link].every(path => existsSync(path)));

    const events = f.ledger.queryEvents();
    assert.deepEqual(events.filter(event => event.eventType === 'reconcile.temp_pruned').map(event => event.payload),
      [{ reason: 'startup', count: 4 }, { reason: 'periodic', count: 1 }, { reason: 'wake_from_sleep', count: 1 }]);
    const cycles = events.filter(event => event.eventType === 'reconcile.cycle_completed')
      .map(event => event.payload as { prunedTempDirs: number; errors: number });
    assert.deepEqual(cycles.map(cycle => cycle.prunedTempDirs), [4, 1, 1]);
    assert.ok(cycles.every(cycle => cycle.errors === 0 && !Object.hasOwn(cycle, 'errorSamples')));
    assert.deepEqual([...startup.errors, ...periodic.errors, ...waking.errors], []);
  } finally {
    await loop.stop();
  }
});

test('reconciliation records the total errors and the first five truncated samples', async (t) => {
  const f = fixture(t);
  const orca = new FixtureOrca();
  const now = Date.now();
  const previousToken = process.env.KERNEL_TOKEN;
  const fixtureToken = 'fixture-reconcile-secret';
  process.env.KERNEL_TOKEN = fixtureToken;
  t.after(() => {
    if (previousToken === undefined) delete process.env.KERNEL_TOKEN;
    else process.env.KERNEL_TOKEN = previousToken;
  });
  const prefix = 'Fixture inspect error: ';
  const longMessage = 'x'.repeat(210);
  t.mock.method(orca, 'inspectWorker', async (dispatchId: string) => {
    throw new Error(prefix + dispatchId + ' ' + fixtureToken + ' ' + longMessage);
  });
  const dispatches = Array.from({ length: 7 }, (_, i) => `dispatch-${i}`);
  for (const dispatchId of dispatches) {
    f.task(dispatchId);
    const lease = f.state.claimTask(dispatchId, 'fixture', 60_000, now);
    const opts = { ownerId: 'fixture', fencingToken: lease.fencingToken, nowMs: now };
    f.state.recordExecution(dispatchId, {
      id: dispatchId, provider: 'codex', status: 'running', startedAt: now, dispatchId,
    }, opts);
    f.state.transitionTask(dispatchId, 'running', opts);
  }
  const reconciler = new Reconciler(f.ledger, orca, { clock: () => now, tempRoot: f.scratch });
  const report = await reconciler.reconcile('periodic');
  assert.equal(report.errors.length, 7);
  const cycle = f.ledger.queryEvents().find(event => event.eventType === 'reconcile.cycle_completed')!;
  const payload = cycle.payload as { errors: number; errorSamples: { subject: string; message: string }[] };
  assert.equal(payload.errors, 7);
  assert.deepEqual(payload.errorSamples, dispatches.slice(0, 5).map(subject => ({
    subject, message: (prefix + subject + ' [redacted] ' + longMessage).slice(0, 200),
  })));
});

test('the system temp scan preserves a matching ancestor of the configured root', async (t) => {
  isolateSystemTemp(t);
  const parent = join(tmpdir(), 'agent-kernel-verify-root');
  const root = join(parent, 'configured');
  const orphan = join(root, 'agent-kernel-verify-orphan');
  mkdirSync(orphan, { recursive: true });
  const old = Date.UTC(2026, 0, 1) / 1000;
  utimesSync(parent, old, old);
  utimesSync(orphan, old, old);
  assert.equal(await pruneOrphanTempDirs(root, (old + 1) * 1000, (error) => { throw error; }), 1);
  assert.ok(existsSync(root));
  assert.ok(!existsSync(orphan));
});

test('exit cleanup and orphan pruning remove Windows temp trees with paths beyond MAX_PATH',
  { skip: process.platform !== 'win32' }, async (t) => {
    isolateSystemTemp(t);
    const root = tmpdir();
    const active = await createKernelTempDir('verify', root);
    const orphan = join(root, 'agent-kernel-verify-orphan');
    for (const directory of [active, orphan]) {
      const nested = join(directory, 'node_modules', '.pnpm', 'a'.repeat(90), 'b'.repeat(90), 'c'.repeat(90));
      const file = join(nested, 'package.json');
      assert.ok(file.length > 260);
      mkdirSync(win32.toNamespacedPath(nested), { recursive: true });
      writeFileSync(win32.toNamespacedPath(file), '{}');
      assert.ok(existsSync(win32.toNamespacedPath(file)));
    }
    const old = Date.UTC(2026, 0, 1) / 1000;
    utimesSync(orphan, old, old);

    await removeKernelTempDir(active);
    assert.ok(!existsSync(active));
    assert.equal(await pruneOrphanTempDirs(root, (old + 1) * 1000, (error) => { throw error; }), 1);
    assert.ok(!existsSync(orphan));
  });

test('three consecutive lost workers open one card, and the selected action governs recovery', async (t) => {
  const f = fixture(t);
  const api = new KernelApiService(f.ledger);
  const orca = new FixtureOrca();
  let now = Date.now();
  const reconciler = new Reconciler(f.ledger, orca, { clock: () => now, tempRoot: f.scratch });
  const lose = async (taskId: string, duration = 100) => {
    const lease = f.state.claimTask(taskId, 'owner', duration, now);
    const id = taskId + '-' + lease.fencingToken;
    const credentials = { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: now };
    f.state.recordExecution(taskId, { id, provider: 'codex', status: 'running', dispatchId: id, startedAt: now }, credentials);
    f.state.transitionTask(taskId, 'running', credentials);
    now += 2;
    assert.deepEqual((await reconciler.tick()).settledExecutions, [id]);
  };
  for (const [taskId, answer, expected] of [
    ['retry', '继续重试（清零失联计数）', 'rework_queued'], ['pause', '暂停任务', 'paused'], ['fail', '结案为失败', 'failed'],
  ] as const) {
    f.task(taskId);
    await lose(taskId);
    await lose(taskId);
    assert.equal(f.state.getTask(taskId).status, 'rework_queued');
    await lose(taskId, 1);
    assert.equal(f.state.getTask(taskId).status, 'needs_decision');
    assert.deepEqual((await reconciler.tick()).settledExecutions, []);
    const cards = api.listDecisions({}) as unknown as { id: string; question: string }[];
    assert.equal(cards.length, 1);
    assert.match(String(cards[0]!.question), /连续失联回收 3 次/);
    api.answerDecision(String(cards[0]!.id), { answer });
    assert.equal(f.state.getTask(taskId).status, expected);
    if (taskId === 'retry') {
      await lose(taskId);
      assert.equal(f.state.getTask(taskId).status, 'rework_queued');
      const lease = f.state.claimTask(taskId, 'owner', 100, now);
      const credentials = { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: now };
      f.state.transitionTask(taskId, 'running', credentials);
      f.state.transitionTask(taskId, 'verifying', credentials);
      f.state.releaseForRetry(taskId, { reason: 'verification_failed', countRework: true }, credentials);
      await lose(taskId);
      await lose(taskId);
      assert.equal(f.state.getTask(taskId).status, 'rework_queued');
      assert.deepEqual(api.listDecisions({}), []);
      await lose(taskId);
      assert.equal(f.state.getTask(taskId).status, 'needs_decision');
      assert.equal(f.ledger.outbox.list(['pending'], 20).filter(r => r.taskId === taskId && r.eventType === 'task.circuit_broken').length, 2);
      const [again] = api.listDecisions({}) as unknown as { id: string }[];
      api.answerDecision(again!.id, { answer });
    }
  }
});

function circuitFixture(t: TestContext) {
  const { state, ledger, task } = fixture(t);
  task('mixed');
  let now = 0;
  function attempt(outcome: 'lost' | 'stalled' | 'model_failure' | 'verifying', priorStall = false) {
    const { fencingToken } = state.claimTask('mixed', 'owner', 100, ++now);
    const opts = { ownerId: 'owner', fencingToken, nowMs: now };
    const id = `attempt-${fencingToken}`;
    const execution = { id, provider: 'codex', dispatchId: id, startedAt: now };
    state.transitionTask('mixed', 'running', opts);
    if (priorStall) {
      state.recordExecution('mixed', { ...execution, id: id + '-prior', status: 'failed', failureClass: 'stalled' }, opts);
    }
    if (outcome === 'lost') {
      state.recordExecution('mixed', { ...execution, status: 'running' }, opts);
      assert.ok(state.reconcileLostExecution({ taskId: 'mixed', executionId: id, dispatchId: id, fencingToken },
        'reconciled_lost', {}, ++now));
    } else if (outcome === 'verifying') {
      state.transitionTask('mixed', 'verifying', opts);
      state.releaseForRetry('mixed', { reason: 'verification_failed', countRework: true }, opts);
    } else {
      state.releaseForRetry('mixed', { reason: outcome, countRework: false,
        execution: { ...execution, status: 'failed', failureClass: outcome, finishedAt: now } }, opts);
    }
    return state.getTask('mixed').status;
  }
  const cards = () => ledger.queryEvents().filter(e => e.eventType === 'decision.opened');
  const notifications = () => ledger.outbox.list(['pending'], 20).filter(r => r.eventType === 'task.circuit_broken');
  return { attempt, cards, notifications, api: new KernelApiService(ledger) };
}

for (const sequence of [['lost', 'stalled', 'lost'], ['lost', 'lost', 'stalled']] as const) {
  test(`mixed circuit trips on the third attempt: ${sequence.join(' -> ')}`, t => {
    const f = circuitFixture(t);
    assert.equal(f.attempt(sequence[0]), 'rework_queued');
    assert.equal(f.attempt(sequence[1]), 'rework_queued');
    assert.equal(f.attempt(sequence[2]), 'needs_decision');
    const cards = f.cards();
    assert.equal(cards.length, 1);
    const card = cards[0]!.payload as { kind: string; question: string; details: unknown };
    assert.equal(card.kind, 'reconcile_lost_circuit');
    assert.match(card.question, /已连续失联\/卡死 3 次（失联回收 2 次、卡死 1 次）/);
    assert.deepEqual(card.details, { count: 3, reconciledLostCount: 2, stalledCount: 1 });
    assert.equal(f.notifications().length, 1);
    f.api.answerDecision(cards[0]!.entityId, { answer: '继续重试（清零失联计数）' });
    assert.equal(f.attempt('stalled'), 'rework_queued');
    assert.equal(f.attempt('lost'), 'rework_queued');
    assert.equal(f.attempt('stalled'), 'needs_decision');
    assert.equal(f.notifications().length, 2);
  });
}

test('stalls alone leave retry policy to the automatic retry circuit', t => {
  const f = circuitFixture(t);
  for (let i = 0; i < 3; i++) assert.equal(f.attempt('stalled'), 'rework_queued');
  assert.deepEqual(f.cards(), []);
  assert.deepEqual(f.notifications(), []);
});

for (const boundary of ['model_failure', 'verifying'] as const) {
  test(`${boundary} resets the mixed lost and stalled streak`, t => {
    const f = circuitFixture(t);
    assert.equal(f.attempt('lost'), 'rework_queued');
    assert.equal(f.attempt('stalled'), 'rework_queued');
    assert.equal(f.attempt(boundary), 'rework_queued');
    assert.equal(f.attempt('lost'), 'rework_queued');
    assert.equal(f.attempt('stalled'), 'rework_queued');
    assert.equal(f.attempt('lost'), 'needs_decision');
  });
}

test('only the latest terminal outcome per lease counts, including a pending reconciliation', t => {
  const f = circuitFixture(t);
  assert.equal(f.attempt('stalled', true), 'rework_queued');
  assert.equal(f.attempt('lost', true), 'rework_queued');
  assert.equal(f.attempt('stalled'), 'needs_decision');
  assert.deepEqual((f.cards()[0]!.payload as { details: unknown }).details,
    { count: 3, reconciledLostCount: 1, stalledCount: 2 });
});

test('detects a clock jump on a live process and across restart using the SQLite cycle record', async (t) => {
  const f = fixture(t);
  const orca = new FixtureOrca();
  let now = 1000;
  const settings = { clock: () => now, intervalMs: 100, wakeThresholdMs: 250, tempRoot: f.scratch };
  const loop = new Reconciler(f.ledger, orca, settings);
  assert.equal((await loop.start()).reason, 'startup');
  await loop.stop();
  now += 100;
  assert.equal((await loop.tick()).reason, 'periodic');
  now += 400;
  assert.equal((await loop.tick()).reason, 'wake_from_sleep');
  now += 400;
  const restarted = new Reconciler(f.ledger, orca, settings);
  assert.equal((await restarted.tick('startup')).reason, 'wake_from_sleep');
  assert.equal(orca.checks, 4);
  assert.deepEqual(f.ledger.queryEvents().filter(({ eventType }) => eventType === 'reconcile.wake_detected').map(({ ts }) => ts), [1500, 1900]);
});

test('settles lost executions, fences stale writers, cleans only owned orphans and recovers a published Git ref', async (t) => {
  const f = fixture(t);
  for (const id of ['lost', 'orphan', 'unknown', 'merged', 'verified']) f.task(id);
  const orca = new FixtureOrca();
  for (const [id, duration] of [['lost', 50], ['orphan', 50], ['unknown', 50]] as const) {
    const lease = f.state.claimTask(id, 'worker', duration, 0);
    const opts = { ownerId: 'worker', fencingToken: lease.fencingToken, nowMs: 2 };
    f.state.transitionTask(id, 'running', opts);
    f.state.recordExecution(id, { id: `execution-${id}`, provider: 'codex', status: 'running', startedAt: 1,
      worktreePath: f.repo, baseCommit: f.base, dispatchId: `ctx_${id}` }, opts);
  }
  orca.workers.set('ctx_orphan', { dispatchId: 'ctx_orphan', state: 'live' });
  orca.workers.set('ctx_unknown', { dispatchId: 'ctx_unknown', state: 'unknown' });
  orca.workers.set('ctx_unrelated', { dispatchId: 'ctx_unrelated', state: 'live' });
  f.git('switch', '--quiet', '-c', 'feature');
  writeFileSync(join(f.repo, 'app.txt'), 'verified candidate\n');
  f.git('add', '-A');
  f.git('commit', '--quiet', '-m', 'feature commit');
  const head = f.git('rev-parse', 'HEAD');
  f.git('switch', '--quiet', 'main');
  const task = f.state.claimTask('merged', 'author', 50, 0);
  const guard = { ownerId: 'author', fencingToken: task.fencingToken, nowMs: 2 };
  f.state.transitionTask('merged', 'running', guard);
  f.state.transitionTask('merged', 'verifying', guard);
  f.state.recordVerdict('merged', 'verified', { baseCommit: f.base, headCommit: head }, guard);
  f.state.transitionTask('merged', 'ready_to_merge', guard);
  f.state.transitionTask('merged', 'merging', { ownerId: 'merger', nowMs: 10, leaseDurationMs: 30 });
  const verified = { ownerId: 'worker-verified', fencingToken: f.state.claimTask('verified', 'worker-verified', 1000, 0).fencingToken, nowMs: 2 };
  f.state.transitionTask('verified', 'running', verified);
  f.state.transitionTask('verified', 'verifying', verified);
  f.state.recordExecution('verified', { id: 'execution-verified', provider: 'codex', status: 'running', startedAt: 1,
    worktreePath: f.repo, baseCommit: f.base, dispatchId: 'ctx_verified' }, verified);
  f.state.recordVerdict('verified', 'verified', { baseCommit: f.base, headCommit: head }, verified);
  f.git('update-ref', '-m', 'Publish verified agent integration', 'refs/heads/main', head, f.base);
  assert.notEqual(f.git('status', '--porcelain'), '');

  const reconciler = new Reconciler(f.ledger, orca, { clock: () => 500, tempRoot: f.scratch });
  const recovered = await reconciler.reconcile('startup');
  assert.deepEqual(recovered.reclaimed.sort(), ['lost', 'merged', 'orphan', 'unknown']);
  assert.deepEqual(recovered.recoveredMerges, ['merged']);
  assert.deepEqual(recovered.cleanedWorkers, ['ctx_orphan']);
  assert.deepEqual(recovered.settledExecutions, ['execution-lost', 'execution-orphan', 'execution-verified']);
  assert.deepEqual(recovered.errors, []);
  assert.equal(f.state.getTask('merged').status, 'done');
  assert.equal(f.git('rev-parse', 'HEAD'), head);
  assert.equal(f.git('status', '--porcelain'), '');
  assert.equal(f.state.getTask('lost').status, 'queued');
  assert.equal(f.state.getTask('verified').status, 'ready_to_merge');
  assert.equal(f.ledger.db.prepare("SELECT status FROM executions WHERE id='execution-verified'").get()?.status, 'completed');
  assert.equal(f.ledger.db.prepare("SELECT status FROM executions WHERE id='execution-lost'").get()?.status, 'reconciled_lost');
  assert.equal(f.ledger.db.prepare("SELECT status FROM executions WHERE id='execution-unknown'").get()?.status, 'running');
  assert.deepEqual(orca.stopped, ['ctx_orphan']);
  assert.deepEqual(orca.released, ['ctx_orphan']);
  assert.throws(() => f.state.recordExecution('lost', { id: 'execution-lost', provider: 'codex', status: 'running', startedAt: 1 },
    { ownerId: 'worker', fencingToken: 1, nowMs: 500 }), StaleFencingTokenError);
  const second = await reconciler.reconcile('periodic');
  assert.deepEqual(second.recoveredMerges, ['verified']);
  assert.equal(f.state.getTask('verified').status, 'done');
  assert.equal(f.ledger.db.prepare("SELECT count(*) AS n FROM notification_outbox WHERE task_id='verified' AND event_type='task.completed'").get()?.n, 1);
  assert.deepEqual(second.cleanedWorkers, []);
  assert.equal(f.ledger.queryEvents().filter(({ eventType }) => eventType === 'merge.completed').length, 2);
});

test('does not disturb an in-flight merge or a newer task lease during historical execution settlement', async (t) => {
  const f = fixture(t);
  f.task('task');
  f.task('merging');
  const guard = { ownerId: 'old', fencingToken: f.state.claimTask('task', 'old', 10, 0).fencingToken, nowMs: 1 };
  f.state.recordExecution('task', { id: 'execution', provider: 'codex', status: 'running', startedAt: 0, dispatchId: 'ctx_old' }, guard);
  f.state.reclaimExpiredLeases(10);
  const newer = f.state.claimTask('task', 'new', 100, 10);
  const mergeLease = { ownerId: 'merger', fencingToken: f.state.claimTask('merging', 'merger', 100, 10).fencingToken, nowMs: 10 };
  f.state.transitionTask('merging', 'running', mergeLease);
  f.state.transitionTask('merging', 'verifying', mergeLease);
  f.state.recordVerdict('merging', 'verified', { headCommit: f.base }, mergeLease);
  f.state.transitionTask('merging', 'ready_to_merge', mergeLease);
  f.state.transitionTask('merging', 'merging', { ownerId: 'merger', leaseDurationMs: 100, nowMs: 10 });
  const reconciler = new Reconciler(f.ledger, new FixtureOrca(), { clock: () => 11, tempRoot: f.scratch });
  const lock = new WorktreeWriterLock().acquire(f.repo, { ownerId: 'merge-active', fencingToken: 5 });
  try {
    const result = await reconciler.reconcile('periodic');
    assert.deepEqual(result.settledExecutions, ['execution']);
    assert.deepEqual(f.state.getTask('task'), newer);
    assert.equal(f.state.getTask('merging').status, 'merging');
    assert.deepEqual(result.recoveredMerges, []);
    assert.equal(lock.active, true);
  } finally { lock.release(); }
});

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

for (const activeOutput of [false, true]) {
  const reason = activeOutput ? 'total_timeout' : 'no_output_timeout';
  test(`watchdog ${reason} stops a real parent, child and grandchild`, { timeout: 20_000 }, async () => {
    const leaf = 'setInterval(() => {}, 10_000)';
    const middle = `const {spawn}=require('node:child_process');
      const leaf=spawn(process.execPath,['-e',${JSON.stringify(leaf)}],{stdio:'ignore',windowsHide:true});
      console.log('grandchild='+leaf.pid);setInterval(()=>{},10_000);`;
    const root = `const {spawn}=require('node:child_process');
      const child=spawn(process.execPath,['-e',${JSON.stringify(middle)}],{stdio:['ignore','inherit','inherit'],windowsHide:true});
      console.log('parent='+process.pid);console.log('child='+child.pid);
      ${activeOutput ? "setInterval(()=>console.error('heartbeat'),40);" : 'setInterval(()=>{},10_000);'}`;
    const result = await runWithWatchdog(process.execPath, ['-e', root], {
      noOutputTimeoutMs: 1500, maxTotalDurationMs: activeOutput ? 2800 : 9000, graceMs: 400,
    });
    assert.equal(result.reason, reason);
    assert.equal(result.failureClass, 'stalled');
    const pids = [...result.stdout.matchAll(/^(?:parent|child|grandchild)=(\d+)$/gm)].map((match) => Number(match[1]));
    assert.equal(new Set(pids).size, 3, result.stdout);
    assert.ok(pids.includes(result.pid));
    const until = Date.now() + 3000;
    while (pids.some(isAlive) && Date.now() < until) await delay(25);
    for (const pid of pids) assert.equal(isAlive(pid), false, `PID ${pid} survived ${reason}`);
    if (activeOutput) assert.match(result.stderr, /heartbeat/);
  });
}

test('reconciliation follows an exited predecessor through multiple handoffs before settling a lost worker', async (t) => {
  const f = fixture(t);
  f.task('chain');
  const lease = f.state.claimTask('chain', 'owner', 10_000, 0);
  const opts = { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 1 };
  f.state.transitionTask('chain', 'running', opts);
  f.state.recordExecution('chain', { id: 'author', provider: 'codex', status: 'running', startedAt: 1,
    dispatchId: 'one', orcaRunId: 'run' }, opts);
  const orca = new FixtureOrca();
  orca.workers.set('one', { dispatchId: 'one', state: 'exited', handedOnTo: 'two' });
  orca.workers.set('two', { dispatchId: 'two', state: 'exited', handedOnTo: 'three' });
  orca.workers.set('three', { dispatchId: 'three', state: 'live' });
  const reconciliation = new Reconciler(f.ledger, orca, { clock: () => 200 });
  assert.deepEqual((await reconciliation.tick()).settledExecutions, []);
  assert.deepEqual(f.state.dispatchHistory('author'), ['one', 'two']);
  assert.equal(f.ledger.db.prepare("SELECT dispatch_id FROM executions WHERE id='author'").get()?.dispatch_id, 'three');
  assert.equal(f.state.getTask('chain').status, 'running');
  assert.deepEqual((await reconciliation.tick()).settledExecutions, []);
  assert.deepEqual(orca.stopped, []);
});

test('execution snapshots survive project moves and route reconciliation to the original host', async (t) => {
  const f = fixture(t);
  f.task('host');
  f.ledger.db.exec("UPDATE projects SET execution_environment='win-local'");
  const lease = f.state.claimTask('host', 'worker', 1000, 0);
  const opts = { ownerId: 'worker', fencingToken: lease.fencingToken, nowMs: 2 };
  f.state.transitionTask('host', 'running', opts);
  const execution = { id: 'run', provider: 'codex', dispatchId: 'ctx_host', startedAt: 1 };
  f.state.recordExecution('host', { ...execution, status: 'starting' }, opts);
  f.ledger.db.exec("UPDATE projects SET execution_environment='wsl-local'");
  f.state.recordExecution('host', { ...execution, status: 'running' }, opts);
  const local = new FixtureOrca();
  const remote = new FixtureOrca();
  remote.workers.set('ctx_host', { dispatchId: 'ctx_host', state: 'live', handedOnTo: 'ctx_next' });
  remote.workers.set('ctx_next', { dispatchId: 'ctx_next', state: 'live', followUpOf: 'ctx_host' });
  const host = { async inspect(): Promise<never> { throw new Error(); }, async accept() { return []; } };
  const loop = new Reconciler(f.ledger, local, { clock: () => 10,
    targets: new Map([['win-local', { orca: remote, host }]]) });
  await loop.tick();
  assert.deepEqual(remote.lookedUp, ['ctx_host', 'ctx_next']);
  assert.deepEqual(local.lookedUp, []);
  assert.deepEqual({ ...f.ledger.db.prepare('SELECT execution_environment,dispatch_id FROM executions').get() },
    { execution_environment: 'win-local', dispatch_id: 'ctx_next' });
});

test('isSafeManagedWorktreePath strictly enforces wsl-local ak-<uuid>-<att> safety boundaries', () => {
  const uuid = 'c2b4a3ff-4207-4a0d-a334-62ece82a3019';
  const repos = new Set(['/opt/kernel-pilots/aigc-canvas-studio']);
  assert.equal(isSafeManagedWorktreePath(`/home/agent/orca/workspaces/aigc-canvas-studio/ak-${uuid}-15`, '/opt/kernel-pilots/aigc-canvas-studio', repos), true);
  assert.equal(isSafeManagedWorktreePath(`/opt/kernel-pilots/aigc-canvas-studio/ak-${uuid}-15`, '/opt/kernel-pilots/aigc-canvas-studio', repos), false);
  assert.equal(isSafeManagedWorktreePath(`/srv/kernel/cache/ak-${uuid}-15`, '/opt/kernel-pilots/aigc-canvas-studio', repos), false);
  assert.equal(isSafeManagedWorktreePath(`/tmp/systemd-private-123/ak-${uuid}-15`, '/opt/kernel-pilots/aigc-canvas-studio', repos), false);
  assert.equal(isSafeManagedWorktreePath(`/dev/shm/ak-${uuid}-15`, '/opt/kernel-pilots/aigc-canvas-studio', repos), false);
  assert.equal(isSafeManagedWorktreePath(`/home/agent/orca/workspaces/aigc-canvas-studio/e2e-codex-123`, '/opt/kernel-pilots/aigc-canvas-studio', repos), false);
  assert.equal(isSafeManagedWorktreePath(`/home/agent/orca/workspaces/aigc-canvas-studio/ak-short-1`, '/opt/kernel-pilots/aigc-canvas-studio', repos), false);
  assert.equal(isSafeManagedWorktreePath(`C:\\Users\\demo\\ak-${uuid}-1`, '/opt/kernel-pilots/aigc-canvas-studio', repos), false);
  assert.equal(isSafeManagedWorktreePath(`/home/agent/orca/workspaces/repo/../ak-${uuid}-1`, '/opt/kernel-pilots/aigc-canvas-studio', repos), false);
});

test('reconciler prunes native settled worktrees while preserving live paths, junction targets and Git branches', async (t) => {
    const f = fixture(t);
    const wsRoot = join(f.scratch, 'workspaces', 'project');
    mkdirSync(wsRoot, { recursive: true });
    const makeWt = (name: string) => {
      const wtPath = join(wsRoot, name);
      f.git('worktree', 'add', '--quiet', '-b', name, wtPath, 'main');
      return wtPath;
    };

    const doneId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const activeId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const pausedId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    const doneWt = makeWt(`ak-${doneId}-1`);
    const oldAttemptWt = makeWt(`ak-${activeId}-1`);
    const currentAttemptWt = makeWt(`ak-${activeId}-3`);
    const pausedWt = makeWt(`ak-${pausedId}-1`);
    const foreignWt = makeWt('manual-branch-worktree');

    // Done task -> eligible for cleanup.
    f.task(doneId);
    let lease = f.state.claimTask(doneId, 'owner', 60_000, 1);
    f.state.transitionTask(doneId, 'running', { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 2 });
    f.state.recordExecution(doneId, { id: 'e-done', provider: 'codex', status: 'completed', startedAt: 2, finishedAt: 3, worktreePath: doneWt },
      { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 3 });
    f.state.transitionTask(doneId, 'verifying', { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 4 });
    f.state.recordVerdict(doneId, 'verified', { headCommit: f.base }, { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 4 });
    f.state.completeVerifiedTask(doneId, { id: 'e-done', provider: 'codex', status: 'completed', startedAt: 2, finishedAt: 5, worktreePath: doneWt },
      { branch: `ak-${doneId}-1` }, { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 5 });

    // Active task with old superseded attempt (token 1) + current running attempt (token 3).
    f.task(activeId);
    lease = f.state.claimTask(activeId, 'owner', 60_000, 10);
    f.state.transitionTask(activeId, 'running', { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 11 });
    f.state.recordExecution(activeId, { id: 'e-old', provider: 'codex', status: 'failed', startedAt: 11, finishedAt: 12, worktreePath: oldAttemptWt },
      { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 12 });
    f.state.releaseForRetry(activeId, { reason: 'retry', countRework: false }, { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 13 });
    lease = f.state.claimTask(activeId, 'owner', 60_000, 14);
    f.state.transitionTask(activeId, 'running', { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 15 });
    f.state.recordExecution(activeId, { id: 'e-cur', provider: 'codex', status: 'running', startedAt: 15, worktreePath: currentAttemptWt },
      { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 15 });

    // Paused task -> latest worktree MUST NOT be pruned.
    f.task(pausedId);
    lease = f.state.claimTask(pausedId, 'owner', 60_000, 20);
    f.state.recordExecution(pausedId, { id: 'e-paused', provider: 'codex', status: 'failed', startedAt: 20, finishedAt: 21, worktreePath: pausedWt },
      { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 21 });
    f.state.transitionTask(pausedId, 'paused', { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 22 });

    // Non-ak worktree -> MUST NOT be pruned even if attached to a done task.
    f.task('non-ak-done');
    lease = f.state.claimTask('non-ak-done', 'owner', 60_000, 30);
    f.state.transitionTask('non-ak-done', 'running', { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 31 });
    f.state.transitionTask('non-ak-done', 'verifying', { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 32 });
    f.state.recordVerdict('non-ak-done', 'verified', { headCommit: f.base }, { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 32 });
    f.state.completeVerifiedTask('non-ak-done', { id: 'e-foreign', provider: 'codex', status: 'completed', startedAt: 31, finishedAt: 33, worktreePath: foreignWt },
      { branch: 'manual-branch-worktree' }, { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 33 });

    const environment = process.platform === 'win32' ? 'win-native' : 'wsl-local';
    if (process.platform === 'win32') {
      const long = win32.toNamespacedPath(join(doneWt, 'long'.repeat(36), 'nested'.repeat(30)));
      mkdirSync(long, { recursive: true });
      writeFileSync(win32.join(long, 'output.bin'), 'long path');
      symlinkSync(f.repo, join(doneWt, 'primary-junction'), 'junction');
    }
    f.ledger.db.prepare('UPDATE executions SET execution_environment=?').run(environment);
    const orca = new FixtureOrca();
    const reconciler = new Reconciler(f.ledger, orca, { clock: () => 50, tempRoot: f.scratch, localEnvironment: environment });
    const report = await reconciler.reconcile('periodic');

    assert.deepEqual(report.prunedWorktrees.sort(), [doneWt, oldAttemptWt].sort());
    assert.equal(existsSync(doneWt), false);
    assert.equal(existsSync(join(f.repo, 'app.txt')), true);
    assert.equal(existsSync(oldAttemptWt), false);
    assert.equal(existsSync(currentAttemptWt), true);
    assert.equal(existsSync(pausedWt), true);
    assert.equal(existsSync(foreignWt), true);

    // Git branches are 100% preserved!
    for (const branch of [`ak-${doneId}-1`, `ak-${activeId}-1`, `ak-${activeId}-3`, `ak-${pausedId}-1`, 'manual-branch-worktree']) {
      assert.ok(f.git('branch', '--list', branch).includes(branch), `branch ${branch} must be preserved`);
    }
    const events = f.ledger.queryEvents().filter((e) => e.eventType === 'worktree.pruned');
    assert.equal(events.length, 2);
  });

test('terminateWorkspaceProcesses terminates orphan processes in managed ak-* worktrees, refuses main checkouts, and excludes self/ancestors', async () => {
  const uuid = 'c2b4a3ff-4207-4a0d-a334-62ece82a3019';
  const managedWin = `D:\\demo-workspaces\\proj\\ak-${uuid}-1`;
  const mainRepoWin = 'D:\\demo-repos\\proj';
  const repos = new Set([mainRepoWin]);

  assert.equal(isEligibleWorkspaceForProcessCleanup(managedWin, repos), true);
  assert.equal(isEligibleWorkspaceForProcessCleanup(mainRepoWin, repos), false);
  assert.equal(isEligibleWorkspaceForProcessCleanup('D:\\demo-workspaces\\proj\\manual-branch', repos), false);
  assert.equal(isEligibleWorkspaceForProcessCleanup(`ak-${uuid}-1`, repos), false);

  // Non-managed main checkout path must be strictly refused without even enumerating processes.
  let enumerated = false;
  const refused = await terminateWorkspaceProcesses(mainRepoWin, {
    platform: 'win32',
    registeredRepos: repos,
    settleDelayMs: 0,
    listProcesses: async () => { enumerated = true; return []; },
    killProcess: async () => { throw new Error('must not kill'); },
  });
  assert.deepEqual(refused, { eligible: false, matchedPids: [], terminatedPids: [] });
  assert.equal(enumerated, false);

  // Managed ak-* path: kills matching orphan preview/esbuild PIDs, ignores prefix collision (-10), self PID, and parent chain.
  const processes: WorkspaceProcessInfo[] = [
    { pid: 100, parentPid: 1, commandLine: `node.exe "${managedWin}\\runner.js"` }, // ancestor of self
    { pid: 200, parentPid: 100, commandLine: `node.exe "${managedWin}\\kernel.js"` }, // selfPid
    { pid: 301, parentPid: 1, commandLine: `"C:\\nodejs\\node.exe" "${managedWin}\\node_modules\\vite\\bin\\vite.js"` },
    { pid: 302, parentPid: 301, executablePath: `${managedWin}\\node_modules\\@esbuild\\win32-x64\\esbuild.exe`, commandLine: 'esbuild --service' },
    { pid: 303, parentPid: 1, commandLine: `node.exe "D:\\demo-workspaces\\proj\\ak-${uuid}-10\\vite.js"` }, // different attempt (-10)
    { pid: 304, parentPid: 1, commandLine: `node.exe "${mainRepoWin}\\index.js"` }, // unrelated main repo
  ];
  const killed: number[] = [];
  const res = await terminateWorkspaceProcesses(managedWin, {
    platform: 'win32',
    selfPid: 200,
    registeredRepos: repos,
    settleDelayMs: 0,
    listProcesses: async () => processes,
    killProcess: async (pid) => { killed.push(pid); },
  });
  assert.deepEqual(res, { eligible: true, matchedPids: [301, 302], terminatedPids: [301, 302] });
  assert.deepEqual(killed, [301, 302]);
});

test('reconciler terminates orphan processes before pruning settled managed worktrees and records count', async (t) => {
  const f = fixture(t);
  const wsRoot = join(f.scratch, 'workspaces', 'project');
  mkdirSync(wsRoot, { recursive: true });
  const doneId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  const doneWt = join(wsRoot, `ak-${doneId}-1`);
  f.git('worktree', 'add', '--quiet', '-b', `ak-${doneId}-1`, doneWt, 'main');

  f.task(doneId);
  const lease = f.state.claimTask(doneId, 'owner', 60_000, 1);
  const opts = { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 2 };
  f.state.transitionTask(doneId, 'running', opts);
  f.state.transitionTask(doneId, 'verifying', opts);
  f.state.recordVerdict(doneId, 'verified', { headCommit: f.base }, opts);
  f.state.completeVerifiedTask(doneId, {
    id: 'e-orphan-proc', provider: 'codex', status: 'completed', startedAt: 2, finishedAt: 3, worktreePath: doneWt,
  }, { branch: `ak-${doneId}-1` }, opts);

  const environment = process.platform === 'win32' ? 'win-native' : 'wsl-local';
  f.ledger.db.prepare('UPDATE executions SET execution_environment=?').run(environment);
  const killed: number[] = [];
  const reconciler = new Reconciler(f.ledger, new FixtureOrca(), {
    clock: () => 50,
    tempRoot: f.scratch,
    localEnvironment: environment,
    processCleanup: {
      settleDelayMs: 0,
      listProcesses: async () => [
        { pid: process.pid, commandLine: `node ${doneWt}/self.js` },
        { pid: 999991, parentPid: 1, commandLine: `node "${doneWt}/node_modules/vite/bin/vite.js"` },
      ],
      killProcess: async (pid) => { killed.push(pid); },
    },
  });
  const report = await reconciler.reconcile('periodic');
  assert.deepEqual(report.prunedWorktrees, [doneWt]);
  assert.equal(report.terminatedOrphanProcesses, 1);
  assert.deepEqual(killed, [999991]);
  assert.equal(existsSync(doneWt), false);
  const cycle = f.ledger.queryEvents().find((e) => e.eventType === 'reconcile.cycle_completed')!;
  assert.equal((cycle.payload as { terminatedOrphanProcesses: number }).terminatedOrphanProcesses, 1);
  assert.ok(!JSON.stringify(cycle.payload).includes(doneWt));
});

test('an old dispatch that cannot stop from stop_unknown is only attempted once across reconciler restarts', async t => {
  const f = fixture(t);
  const environment = process.platform === 'win32' ? 'win-native' : 'wsl-local';
  f.task('old');
  const lease = f.state.claimTask('old', 'owner', 100, 1);
  const credentials = { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 2 };
  f.state.recordExecution('old', { id: 'old-attempt', dispatchId: 'ctx_old', provider: 'codex',
    executionEnvironment: environment, status: 'running', startedAt: 2 }, credentials);
  f.state.releaseForRetry('old', { reason: 'retry', countRework: false }, credentials);
  f.state.claimTask('old', 'next', 100, 3);
  f.task('retired');
  const legacy = f.state.claimTask('retired', 'old-owner', 100, 1);
  f.state.recordExecution('retired', { id: 'retired-attempt', dispatchId: 'ctx_retired', provider: 'codex',
    executionEnvironment: 'win-local', status: 'completed', startedAt: 2 },
    { ownerId: 'old-owner', fencingToken: legacy.fencingToken, nowMs: 2 });
  const orca = new FixtureOrca();
  orca.workers.set('ctx_old', { dispatchId: 'ctx_old', state: 'live' });
  orca.stopWorker = async id => {
    orca.stopped.push(id);
    throw new Error(`Dispatch ${id} cannot stop from stop_unknown`);
  };
  for (const clock of [10, 20]) {
    const result = await new Reconciler(f.ledger, orca, { localEnvironment: environment, clock: () => clock })
      .reconcile('periodic');
    assert.deepEqual(result.errors, []);
  }
  assert.deepEqual(orca.stopped, ['ctx_old']);
  assert.deepEqual(orca.released, []);
  assert.equal(f.state.getTask('old').leaseOwner, 'next');
  assert.equal(f.ledger.db.prepare("SELECT status FROM executions WHERE id='old-attempt'").get()?.status, 'reconciled_lost');
});

test('orphan cleanup stops a refused ready worker once and retires unreleasable dispatches without touching live leases', async t => {
  const f = fixture(t);
  const orca = new FixtureOrca();
  for (const id of ['ready', 'unknown', 'refused', 'gone', 'released', 'current']) {
    f.task(id);
    const lease = f.state.claimTask(id, 'owner', id === 'unknown' ? 5 : 1000, 1);
    const credentials = { ownerId: 'owner', fencingToken: lease.fencingToken, nowMs: 2 };
    f.state.transitionTask(id, 'running', credentials);
    f.state.recordExecution(id, { id, provider: 'codex', dispatchId: id, startedAt: 2, summary: { keep: true },
      status: ['unknown', 'current'].includes(id) ? 'running' : 'reconciled_lost' }, credentials);
    if (!['unknown', 'current'].includes(id)) f.state.transitionTask(id, 'failed', credentials);
    orca.workers.set(id, { dispatchId: id, state: id === 'current' ? 'live' : 'exited', terminalState: 'reclaimable' });
  }
  const calls: string[] = [];
  orca.stopWorker = async id => { calls.push('stop ' + id); return true; };
  orca.releaseWorker = async id => {
    calls.push('release ' + id);
    if (id === 'ready' && calls.includes('stop ready')) return true;
    if (id === 'gone') throw new Error('Dispatch not found');
    if (id === 'released') throw new Error('Worker already released');
    const status = id === 'unknown' ? 'stop_unknown' : 'ready';
    throw new Error(`Dispatch is ${status}; only a settled worker can release. Use worker-stop to cancel an active worker. private detail`);
  };
  const run = () => new Reconciler(f.ledger, orca, { clock: () => 20, tempRoot: f.scratch }).tick();
  const first = await run();
  assert.deepEqual(first.errors, []);
  assert.deepEqual(first.cleanedWorkers, ['ready']);
  assert.deepEqual(first.settledExecutions, ['unknown']);
  assert.deepEqual((await run()).errors, []);
  for (const id of ['ready', 'refused']) assert.deepEqual(calls.filter(call => call.endsWith(' ' + id)),
    ['release ' + id, 'stop ' + id, 'release ' + id]);
  for (const id of ['unknown', 'gone', 'released']) assert.deepEqual(calls.filter(call => call.endsWith(' ' + id)), ['release ' + id]);
  assert.ok(!calls.some(call => call.includes('current')));
  assert.equal(f.state.getTask('current').status, 'running');
  assert.equal(f.state.getTask('unknown').status, 'queued');
  const lost = f.ledger.db.prepare("SELECT status,summary_json FROM executions WHERE id='unknown'").get()!;
  assert.equal(lost.status, 'reconciled_lost');
  assert.deepEqual(JSON.parse(String(lost.summary_json)), { keep: true, workerCleanupAbandoned: true });
  const events = f.ledger.queryEvents();
  const abandoned = events.filter(event => event.eventType === 'reconcile.worker_abandoned');
  assert.deepEqual(abandoned.map(event => event.entityId).sort(), ['gone', 'refused', 'released', 'unknown']);
  assert.doesNotMatch(JSON.stringify(events), /private detail/);
  assert.deepEqual(events.filter(e => e.eventType === 'reconcile.cycle_completed').map(e => (e.payload as { errors: number }).errors), [0, 0]);
});

test('unpublished ready tasks are integrated with the project contract or returned for rework without evidence', async t => {
  const f = fixture(t);
  f.git('switch', '--quiet', '-c', 'candidate');
  writeFileSync(join(f.repo, 'app.txt'), 'candidate\n');
  f.git('commit', '--quiet', '-am', 'candidate');
  const head = f.git('rev-parse', 'HEAD');
  f.git('switch', '--quiet', 'main');
  f.ledger.db.prepare('UPDATE projects SET contract_json=?').run(JSON.stringify({
    commands: [{ file: process.execPath, args: ['-e', 'process.exit(0)'] }],
  }));
  for (const id of ['published', 'missing']) {
    f.task(id);
    const guard = { ownerId: 'worker', fencingToken: f.state.claimTask(id, 'worker', 100, 0).fencingToken, nowMs: 2 };
    f.state.transitionTask(id, 'running', guard);
    f.state.transitionTask(id, 'verifying', guard);
    if (id === 'published') f.state.recordVerdict(id, 'verified', { baseCommit: f.base, headCommit: head }, guard);
    f.state.transitionTask(id, 'ready_to_merge', guard);
  }
  const reconciler = new Reconciler(f.ledger, new FixtureOrca(), { clock: () => 500, tempRoot: f.scratch });
  const report = await reconciler.reconcile('periodic');
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.recoveredMerges, ['published'], JSON.stringify(f.ledger.queryEvents().at(-1)));
  assert.equal(f.state.getTask('published').status, 'done');
  assert.equal(f.state.getTask('missing').status, 'rework_queued');
  assert.equal(f.git('show', 'HEAD:app.txt'), 'candidate');
  assert.deepEqual(f.ledger.outbox.list(['pending'], 10).map(r => r.eventType), ['task.completed']);
});
