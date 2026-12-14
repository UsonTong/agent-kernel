import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Ledger, Reconciler, runWithWatchdog, StaleFencingTokenError, TaskStateMachine, WorktreeWriterLock,
  type ObservedWorker, type ReconcileOrca } from '../src/index.js';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-reconcile-'));
  const repo = join(root, 'repo');
  const hooks = join(root, 'hooks');
  const scratch = join(root, 'scratch');
  for (const directory of [repo, hooks, scratch]) mkdirSync(directory);
  const ledger = new Ledger(join(root, 'ledger.sqlite'));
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
  assert.deepEqual(second.recoveredMerges, []);
  assert.deepEqual(second.cleanedWorkers, []);
  assert.equal(f.ledger.queryEvents().filter(({ eventType }) => eventType === 'merge.completed').length, 1);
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
