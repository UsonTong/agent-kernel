import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { KernelApiService } from '../src/api/service.js';
import { OutboxRelay } from '../src/outbox/relay.js';
import { sampleWorker } from '../src/orca/observation.js';
import { isTransientNetworkEscalation } from '../src/autopilot/network-retry.js';
import { OPTION_REREVIEW } from '../src/state/decision-options.js';
import { readExecutionHealth } from '../src/state/execution-health.js';
import { readProjectOrigins, syncProjectBaseline } from '../src/autopilot/origin.js';
import {
  Autopilot, PolicyStore, parsePolicy, chooseRoute, clearProviderCooldown, createKernelApiServer, DEFAULT_AUTOPILOT_PROJECTS, DEFAULT_WORKER_START_TIMEOUT_MS,
  isInvalidEffortError, Ledger, OrcaAdapter, OrcaCommandError, OrcaStartOutcomeUnknownError, OrcaWorkerBlockedError, parseReviewReply, parseTaskSpec,
  projectModels, ProviderBudget, providerCooldownUntil, readAutopilotConfig, readModelSettings, recordProviderCooldown, REVIEW_MARKER, selectReviewerCandidates,
  waitForDispatchSettlement, type AutopilotOptions, type AutopilotOrca, type JsonValue, type OrcaCommandOptions,
  type OrcaCommandRunner, type OrcaRecord, type OrcaWorkerEvent, type OrcaWorkerHandle, type WorkerLookupQuery,
  type WorkerStartRequest,
} from '../src/index.js';

const baseSource = 'export function greet(name) {\n  return `hello ${name}`;\n}\n';
const fixedSource = 'export function greet(name) {\n  return `hello ${name}!`;\n}\n';
const testSource = [
  "import assert from 'node:assert/strict';",
  "import { test } from 'node:test';",
  "import { greet } from '../src/app.mjs';",
  "test('greet', () => { assert.equal(greet('kernel'), 'hello kernel!'); });",
  '',
].join('\n');

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=fixture',
    '-c', 'user.email=fixture@local', '-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

function commitFiles(cwd: string, files: Record<string, string>, title: string): string {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), body);
  }
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '--quiet', '-m', title);
  return git(cwd, 'rev-parse', 'HEAD');
}

class FakeOrca implements AutopilotOrca {
  readonly briefs = new Map<WorkerStartRequest, string>();
  readonly paths: string[] = [];
  readonly starts: WorkerStartRequest[] = [];
  readonly messages: OrcaWorkerEvent[] = [];
  readonly sent: { dispatchId: string; subject: string; body: string }[] = [];
  readonly replies: { messageId: string; body: string }[] = [];
  readonly stopped: string[] = [];
  readonly released: string[] = [];
  readonly worktrees = new Map<string, string>();
  readonly folders: string[] = [];
  reviewDecision: 'APPROVE' | 'REJECT' = 'APPROVE';
  readonly reviewReplies = new Map<string, { type?: OrcaWorkerEvent['type']; subject?: string; body: string; outcome?: string }>();
  readonly blockedAgents = new Set<string>();
  private readonly startKeys = new Map<string, string>();
  /** Agents whose start is accepted but then escalated as stuck at a startup menu. */
  readonly startupMenuAgents = new Set<string>();
  private counter = 0;

  constructor(readonly repo: string, readonly root: string) {}

  async findRepoId(): Promise<string> { return 'repo-1'; }
  async registerFolder(path: string): Promise<void> { this.folders.push(path); }

  async startWorker(request: WorkerStartRequest): Promise<OrcaWorkerHandle> {
    // Mirrors OrcaAdapter: one start request per [taskId, fencingToken] key.
    const key = JSON.stringify([request.taskId, request.fencingToken]);
    const previous = this.startKeys.get(key);
    if (previous !== undefined && previous !== request.agent) throw new Error('The same task lease already has a different start request');
    this.startKeys.set(key, request.agent);
    this.starts.push(request);
    if (request.taskId.includes('#review#')) {
      const path = request.spec!.split('\n')[2]!.replace(/^\\\\wsl\.localhost\\Ubuntu\\/, '/').replaceAll('\\', '/');
      this.paths.push(path);
      assert.equal(statSync(path).mode & 0o222, 0);
      this.briefs.set(request, readFileSync(path, 'utf8'));
    }
    const dispatchId = `ctx_${++this.counter}`;
    if (this.blockedAgents.has(request.agent)) throw new OrcaWorkerBlockedError(dispatchId, 'agent-interactive-prompt', 'Choose the text style');
    if (request.taskId.includes('#review#') && this.startupMenuAgents.has(request.agent)) {
      this.messages.push({ id: `msg_review_${dispatchId}`, dispatchId, type: 'escalation', stopReason: 'start-blocked',
        subject: 'Worker needs a person before it can start', body: 'its agent is showing a startup menu', payload: { dispatchId, stopReason: 'start-blocked' } });
      return { dispatchId, runId: 'run_1', requestId: undefined, terminalHandle: undefined, worktree: request.worktree, state: 'starting' };
    }
    if (request.taskId.includes('#review#')) {
      const custom = this.reviewReplies.get(request.agent);
      if (custom) {
        const type = custom.type ?? 'worker_done';
        this.messages.push({ id: `msg_review_${dispatchId}`, dispatchId, type, stopReason: undefined,
          subject: custom.subject ?? 'Review', body: custom.body,
          payload: { dispatchId, ...(type === 'worker_done' ? { outcome: custom.outcome ?? 'succeeded' } : {}) } });
      } else {
        this.messages.push({ id: `msg_review_${dispatchId}`, dispatchId, type: 'worker_done', stopReason: undefined, subject: 'Review',
          body: `${REVIEW_MARKER}${this.reviewDecision}\nChecked the diff.`, payload: { dispatchId, outcome: 'succeeded' } });
      }
      return { dispatchId, runId: 'run_1', requestId: undefined, terminalHandle: undefined, worktree: request.worktree, state: 'ready' };
    }
    if (request.worktree?.startsWith('path:')) {
      const path = request.worktree.slice(5);
      assert.ok(this.folders.includes(path));
      assert.ok(!existsSync(join(path, '.git')));
      assert.equal(request.repo, undefined);
      assert.equal(request.baseBranch, undefined);
      return { dispatchId, runId: 'run_scratch', requestId: undefined, terminalHandle: undefined, worktree: path, state: 'ready' };
    }
    const path = join(this.root, 'wt', request.name!);
    git(this.repo, 'worktree', 'add', '--quiet', '-b', request.name!, path, request.baseBranch!);
    this.worktrees.set(dispatchId, path);
    return { dispatchId, runId: 'run_1', requestId: undefined, terminalHandle: undefined, worktree: `repo-1::${path}`, state: 'ready' };
  }

  async peekRunMessages(): Promise<OrcaWorkerEvent[]> { return [...this.messages]; }
  async sendToDispatch(dispatchId: string, subject: string, body: string) { this.sent.push({ dispatchId, subject, body }); return {}; }
  async replyToMessage(messageId: string, body: string) { this.replies.push({ messageId, body }); return {}; }
  async stopWorker(dispatchId: string) { this.stopped.push(dispatchId); return {}; }
  async releaseWorker(dispatchId: string) { this.released.push(dispatchId); return {}; }

  /** Simulates the worker committing on its task branch. */
  commit(dispatchId: string, files: Record<string, string>): string {
    return commitFiles(this.worktrees.get(dispatchId)!, files, 'worker change');
  }

  post(dispatchId: string, type: OrcaWorkerEvent['type'], body: string, payload: Record<string, unknown> = {}): string {
    const id = `msg_${this.messages.length + 1}`;
    this.messages.push({ id, dispatchId, type, stopReason: typeof payload.stopReason === 'string' ? payload.stopReason : undefined,
      subject: type, body, payload: { dispatchId, ...(type === 'worker_done' ? { outcome: 'succeeded' } : {}), ...payload } });
    return id;
  }

  authorStarts(): WorkerStartRequest[] { return this.starts.filter((start) => !start.taskId.includes('#review#')); }
}

function fixture(t: TestContext, options: Partial<AutopilotOptions> = {}) {
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-autopilot-'));
  t.after(() => {
    ledger.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '--quiet', '--initial-branch=main');
  const baseCommit = commitFiles(repo, { 'src/app.mjs': baseSource, 'tests/app.test.mjs': testSource }, 'base');
  const ledger = new Ledger(join(root, 'ledger.sqlite'), undefined, { KERNEL_NOTIFY_TARGET: 'bot:demo' });
  const contract = { commands: [{ file: process.execPath, args: ['--test', 'tests/app.test.mjs'], cwd: '.', timeoutMs: 60_000 }],
    protectedPaths: ['tests'], allowNewTestsWithSourceChanges: false };
  const insert = ledger.db.prepare(`INSERT INTO projects (id, name, repo_path, default_branch, verify_command, max_concurrency,
    created_at, updated_at, contract_json, routes_json) VALUES (?, ?, ?, 'main', 'node --test', 1, 0, 0, ?, ?)`);
  for (const id of ['p1', 'p2', 'p3']) {
    insert.run(id, id, repo, JSON.stringify(contract), id === 'p2'
      ? JSON.stringify({ backend: { provider: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, test: { provider: 'codex' }, frontend: { provider: 'claude' } })
      : null);
  }
  const service = new KernelApiService(ledger);
  const orca = new FakeOrca(repo, root);
  let offset = 0;
  const make = (fake: AutopilotOrca = orca, overrides: Partial<AutopilotOptions> = {}) => new Autopilot(ledger, fake, {
    projectIds: ['p1', 'p2'], intervalMs: 1000, tempRoot: root, clock: () => Date.now() + offset,
    router: { fallbackProviders: ['codex', 'claude'] }, reviewerProviders: ['claude', 'codex'], ...options, ...overrides,
  });
  const enqueue = (id: string, projectId = 'p1', spec: Record<string, unknown> = {}, maxRework?: number) =>
    service.enqueueTask({ id, projectId, title: `Task ${id}`, spec: { goal: 'Make greet end with an exclamation mark',
      acceptance: ['node --test passes'], constraints: ['Do not change tests'], ...spec }, ...(maxRework === undefined ? {} : { maxRework }) });
  const status = (id: string) => ({ ...ledger.db.prepare('SELECT status, rework_count AS reworkCount, verdict FROM tasks WHERE id=?').get(id) }) as
    { status: string; reworkCount: number; verdict: string | null };
  const events = (taskId: string) => ledger.queryEvents({ taskId }).map((event) => event.eventType);
  return { root, repo, baseCommit, ledger, service, orca, make, enqueue, status, events, advance: (ms: number) => { offset += ms; } };
}

async function pass(autopilot: Autopilot) {
  const report = await autopilot.tick();
  await autopilot.idle();
  return report;
}

async function waitUntil(done: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    assert.ok(Date.now() < deadline, description);
    await delay(10);
  }
}

test('autopilot runs adhoc scratch without a Git repository or verify commands', async (t) => {
  const f = fixture(t);
  f.service.enqueueTask({ id: 'scratch', title: 'Prepare a report', workspaceKind: 'scratch', workflowMode: 'v0_direct' });
  f.ledger.db.prepare("UPDATE projects SET repo_path=? WHERE id='adhoc'").run(join(f.root, 'scratch-root'));
  const environment = process.platform === 'win32' ? 'win-native' : 'wsl-local';
  const autopilot = f.make(f.orca, { projectIds: ['adhoc'], localEnvironment: environment });
  assert.deepEqual((await pass(autopilot)).dispatched, ['scratch']);
  assert.equal(f.status('scratch').status, 'running');
  f.orca.post('ctx_1', 'worker_done', 'Report saved in report.md');
  await pass(autopilot);
  assert.equal(f.status('scratch').status, 'done');
  assert.deepEqual(f.orca.released, ['ctx_1']);
  assert.equal(f.ledger.db.prepare("SELECT status FROM executions WHERE task_id='scratch'").get()?.status, 'completed');
  assert.equal(f.ledger.db.prepare("SELECT count(*) AS n FROM step_token_usage WHERE task_id='scratch'").get()?.n, 1);
});

test('adhoc disk check and starting execution use the new scratch root before Orca registration', async t => {
  const f = fixture(t);
  const scratchRoot = join(f.root, 'new-root');
  mkdirSync(scratchRoot);
  f.service.enqueueTask({ id: 'migrated', title: 'Prepare a report' });
  f.ledger.db.prepare("UPDATE projects SET repo_path=? WHERE id='adhoc'").run(join(f.root, 'legacy'));
  const checked: string[] = [];
  let starting: unknown;
  const register = f.orca.registerFolder.bind(f.orca);
  f.orca.registerFolder = async path => {
    starting = f.ledger.db.prepare("SELECT status FROM executions WHERE task_id='migrated'").get()?.status;
    await register(path);
  };
  const autopilot = f.make(f.orca, { projectIds: ['adhoc'], scratchRoot,
    localEnvironment: process.platform === 'win32' ? 'win-native' : 'wsl-local',
    diskStat: path => { checked.push(path); return { bsize: 1024 ** 3, bavail: 100 }; } });
  assert.deepEqual((await pass(autopilot)).dispatched, ['migrated']);
  assert.equal(starting, 'starting');
  assert.deepEqual(checked, [scratchRoot]);
  assert.equal(dirname(f.orca.folders[0]!).replaceAll('\\', '/'), scratchRoot.replaceAll('\\', '/'));
  assert.equal(existsSync(join(f.root, 'legacy')), false);
});

test('an idle adhoc scratch worker in Orca ready state is stopped and loses its lease', async (t) => {
  const f = fixture(t, { workerStallMs: 60_000, leaseDurationMs: 90_000, maxAutomaticRetries: 0 });
  f.service.enqueueTask({ id: 'zombie', title: 'Prepare a report', workspaceKind: 'scratch', workflowMode: 'v0_direct' });
  f.ledger.db.prepare("UPDATE projects SET repo_path=? WHERE id='adhoc'").run(join(f.root, 'scratch-root'));
  const environment = process.platform === 'win32' ? 'win-native' : 'wsl-local';
  let polls = 0;
  const orca = Object.assign(f.orca, {
    async showWorker(dispatchId: string) { return { dispatchId, runId: 'run_scratch', state: 'ready', updatedAt: ++polls }; },
    async stopWorker(dispatchId: string) { f.orca.stopped.push(dispatchId); return { dispatchId, state: 'stopped' }; },
  });
  const autopilot = f.make(orca, { projectIds: ['adhoc'], localEnvironment: environment });
  await pass(autopilot);
  await pass(autopilot);
  f.advance(46_000);
  await pass(autopilot);
  assert.equal(f.events('zombie').filter(e => e === 'lease.heartbeat').length, 1);
  f.advance(46_000);
  await pass(autopilot);
  assert.deepEqual(orca.stopped, ['ctx_1']);
  assert.deepEqual(orca.released, ['ctx_1']);
  assert.equal(f.status('zombie').status, 'needs_decision');
  assert.equal(f.ledger.db.prepare("SELECT lease_expires_at FROM tasks WHERE id='zombie'").get()?.lease_expires_at, null);
  assert.equal(f.ledger.db.prepare("SELECT failure_class FROM executions WHERE task_id='zombie'").get()?.failure_class, 'stalled');
  f.advance(10 * 60 * 60_000);
  await pass(autopilot);
  assert.equal(f.events('zombie').filter(e => e === 'lease.heartbeat').length, 1);
  assert.equal(orca.starts.length, 1);
});

for (const command of ['check', 'worker-show']) {
  test(`a pending Orca ${command} timeout does not hold new claims`, async (t) => {
    const f = fixture(t);
    let enter!: () => void;
    let expire!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const timedOut = new Promise<void>((resolve) => { expire = resolve; });
    const timeout = async () => {
      enter();
      await timedOut;
      throw new OrcaCommandError('command_timeout', command);
    };
    const orca = Object.assign(f.orca, command === 'check' ? { peekRunMessages: timeout } : { showWorker: timeout });
    const autopilot = f.make(orca);
    f.enqueue('first', 'p1');
    await pass(autopilot);
    const maintenance = autopilot.tick();
    try {
      await entered;
      f.enqueue('other', 'p2');
      assert.deepEqual((await autopilot.tick()).dispatched, ['other']);
    } finally {
      expire();
      await maintenance;
      await autopilot.idle();
    }
    assert.equal(f.status('other').status, 'running');
  });
}

test('dispatches other projects in one pass during clean acceptance and cross-model review', async (t) => {
  const f = fixture(t);
  const started = join(f.root, 'acceptance-started');
  const release = join(f.root, 'acceptance-release');
  const acceptScript = [
    "const fs = require('node:fs');",
    'fs.writeFileSync(process.argv[1], "started");',
    'const timer = setInterval(() => { if (fs.existsSync(process.argv[2])) clearInterval(timer); }, 10);',
  ].join('\n');
  const contract = { commands: [{ file: process.execPath, args: ['-e', acceptScript, started, release], timeoutMs: 20_000 }],
    protectedPaths: ['tests'] };
  f.ledger.db.prepare("UPDATE projects SET contract_json = ? WHERE id = 'p1'").run(JSON.stringify(contract));
  let reviewStarted = false;
  let releaseReview = () => {};
  const reviewGate = new Promise<void>((resolve) => { releaseReview = resolve; });
  const autopilot = f.make(f.orca, {
    projectIds: ['p1', 'p2', 'p3'], maxGlobalCoding: 1, maxPerProvider: 1,
    reviewerFactory: ({ taskId }) => async () => {
      if (taskId !== 'checking') return { decision: 'approve' };
      reviewStarted = true;
      await reviewGate;
      return { decision: 'reject' };
    },
  });
  try {
    f.enqueue('checking');
    await pass(autopilot);
    const commit = f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
    f.orca.post('ctx_1', 'worker_done', `COMMIT=${commit}`);
    await autopilot.tick();
    await waitUntil(() => existsSync(started), 'clean acceptance command did not start');
    assert.equal(f.status('checking').status, 'verifying');

    f.enqueue('other-project', 'p2');
    assert.deepEqual((await autopilot.tick()).dispatched, ['other-project']);
    await waitUntil(() => f.status('other-project').status === 'running', 'other project did not start');
    assert.deepEqual(f.orca.authorStarts().map(({ taskId, agent }) => ({ taskId, agent })), [
      { taskId: 'checking', agent: 'codex' }, { taskId: 'other-project', agent: 'codex' },
    ]);
    assert.equal(f.status('checking').status, 'verifying');
    assert.equal(f.status('checking').verdict, null);
    assert.ok(!existsSync(release));

    writeFileSync(release, '');
    await waitUntil(() => reviewStarted, 'cross-model review did not start');
    const otherCommit = f.orca.commit('ctx_2', { 'src/app.mjs': fixedSource });
    f.orca.post('ctx_2', 'worker_done', `COMMIT=${otherCommit}`);
    await autopilot.tick();
    await waitUntil(() => f.status('other-project').status === 'done', 'other project verification did not settle');

    f.enqueue('during-review', 'p3');
    assert.deepEqual((await autopilot.tick()).dispatched, ['during-review']);
    await waitUntil(() => f.status('during-review').status === 'running', 'third project did not start');
    assert.equal(f.status('checking').verdict, null);
    releaseReview();
    await autopilot.idle();
    assert.deepEqual(f.status('checking'), { status: 'rework_queued', verdict: 'falsified', reworkCount: 1 });
    assert.equal(f.status('during-review').status, 'running');
    assert.ok(f.orca.stopped.includes('ctx_1'));
  } finally {
    writeFileSync(release, '');
    releaseReview();
    await autopilot.idle();
  }
});

test('dispatches only enabled projects within project and backpressure limits', async (t) => {
  const f = fixture(t);
  f.enqueue('a1');
  f.enqueue('a2');
  f.enqueue('b1', 'p2');
  f.enqueue('c1', 'p3');
  f.enqueue('probe', 'p2', { kind: 'read_only_probe' });
  const autopilot = f.make();
  const report = await pass(autopilot);
  assert.deepEqual(report.dispatched.sort(), ['a1', 'b1']);
  assert.equal(f.status('a1').status, 'running');
  assert.equal(f.status('b1').status, 'running');
  assert.equal(f.status('a2').status, 'queued');
  assert.equal(f.status('c1').status, 'queued');
  assert.equal(f.status('probe').status, 'queued');

  const first = f.orca.authorStarts().find((start) => start.taskId === 'a1');
  const second = f.orca.authorStarts().find((start) => start.taskId === 'b1');
  assert.equal(first?.agent, 'codex');
  assert.equal(first?.model, undefined);
  assert.equal(second?.agent, 'codex');
  assert.equal(second?.model, 'gpt-6.2-sol');
  assert.equal(second?.effort, 'high');
  for (const start of [first!, second!]) {
    assert.equal(start.worktree, 'new-top-level');
    assert.equal(start.repo, 'id:repo-1');
    assert.equal(start.baseBranch, 'main');
    assert.equal(start.setup, 'skip');
    assert.equal(start.keepOpen, true);
    assert.match(start.name!, /^ak-(a1|b1)-1$/);
    assert.ok(start.spec);
    for (const text of ['简体中文', 'worker_done 的 subject 和 body', 'Make greet end with an exclamation mark', 'node --test passes', 'Do not change tests', '`tests`',
      'Baseline test files cannot be edited, deleted or renamed', 'acceptance commands must actually run and pass every new test',
      '.mcp.json', `commit only on branch \`${start.name}\``, 'Do not merge', 'COMMIT=<full commit sha>', 'orca orchestration ask']) {
      assert.ok(start.spec.includes(text), `brief contains ${text}`);
    }
  }
  const dispatched = f.ledger.queryEvents({ taskId: 'b1' }).find((event) => event.eventType === 'task.dispatched')!.payload as Record<string, unknown>;
  assert.equal(dispatched.branch, 'ak-b1-1');
  assert.equal(dispatched.baseCommit, f.baseCommit);
  assert.equal(dispatched.routeSource, 'project');

  // Two open decisions pause new dispatches even for an idle enabled project.
  for (const id of ['x1', 'x2']) {
    f.ledger.db.prepare(`INSERT INTO decision_cards (id, project_id, kind, title, context_md, question, options_json, created_at)
      VALUES (?, 'p1', 'review', ?, '', '?', '[]', 0)`).run(id, id);
  }
  f.ledger.db.prepare("UPDATE tasks SET status='cancelled', lease_owner=NULL, lease_expires_at=NULL WHERE id IN ('a1','b1')").run();
  assert.deepEqual((await pass(autopilot)).dispatched, []);
});

test('routes by kind with explicit overrides first and falls back when a provider cools down', (t) => {
  const routes = { backend: { provider: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, frontend: { provider: 'claude' } };
  const spec = (value: Record<string, JsonValue>) => parseTaskSpec(value, 'title');
  assert.deepEqual(chooseRoute(spec({ kind: 'frontend' }), routes).route, { provider: 'claude', source: 'project' });
  assert.deepEqual(chooseRoute(spec({ kind: 'research' }), routes).route, { provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', source: 'project' });
  assert.deepEqual(chooseRoute(spec({ kind: 'backend', provider: 'claude', model: 'opus' }), routes).route,
    { provider: 'claude', model: 'opus', source: 'spec' });
  assert.deepEqual(chooseRoute(spec({ effort: 'low' }), routes).route, { provider: 'codex', model: 'gpt-6.2-sol', effort: 'low', source: 'spec' });
  assert.deepEqual(chooseRoute(spec({ category: 'frontend' }), null, { defaultRoutes: { frontend: { provider: 'antigravity' } } }).route,
    { provider: 'antigravity', source: 'default' });
  assert.equal(spec({ kind: 'read_only_probe' }).dispatchable, false);
  assert.equal(spec({ provider: 'codex --evil' }).provider, undefined);

  const f = fixture(t);
  recordProviderCooldown(f.ledger, 'codex', Date.now() + 60_000);
  const cooling = (provider: string) => ({ allowed: provider !== 'codex', reason: provider === 'codex' ? 'provider_cooldown' : null });
  const fallback = chooseRoute(spec({}), routes, { fallbackProviders: ['codex', 'claude'], availability: cooling });
  assert.deepEqual(fallback.route, { provider: 'claude', source: 'project', fallbackFrom: 'codex' });
  const pinned = chooseRoute(spec({ provider: 'codex' }), routes, { fallbackProviders: ['claude'], availability: cooling });
  assert.equal(pinned.route, null);
  assert.deepEqual(pinned.blocked, [{ provider: 'codex', reason: 'provider_cooldown' }]);
});

test('reloads plugin role and project routes for each launch and uses council model settings for review', async (t) => {
  const f = fixture(t);
  const modelSettingsPath = join(f.root, 'model-config.json');
  const writeSettings = (backendModel: string) => writeFileSync(modelSettingsPath, JSON.stringify({
    version: 1,
    roles: {
      backend: { agent: 'codex', model: backendModel, effort: 'high' },
      frontend: { agent: 'claude', model: 'frontend-model', effort: 'medium' },
      council: [{ id: 'chair', agent: 'claude', model: 'review-model', effort: 'low' }],
    },
    projectOverrides: { p2: { roles: { backend: { agent: 'codex', model: 'project-model', effort: 'default' } } } },
  }));
  writeSettings('astra');
  const autopilot = f.make(f.orca, { modelSettingsPath, reviewerProviders: ['legacy-reviewer'] });
  f.enqueue('model-route');
  await pass(autopilot);
  f.enqueue('project-route', 'p2');
  await pass(autopilot);
  const byTask = (taskId: string) => f.orca.starts.find((start) => start.taskId === taskId)!;
  assert.equal(byTask('model-route').model, 'astra');
  assert.equal(byTask('model-route').effort, 'high');
  assert.equal(byTask('project-route').model, 'project-model');
  assert.equal(byTask('project-route').effort, undefined);
  const commit = f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
  f.orca.post('ctx_1', 'worker_done', `COMMIT=${commit}`);
  await pass(autopilot);
  const review = f.orca.starts.find((start) => start.taskId.includes('#review#'))!;
  assert.equal(review.agent, 'claude');
  assert.equal(review.model, 'review-model');
  assert.equal(review.effort, 'low');
  writeSettings('astra-next');
  f.enqueue('route-reloaded', 'p1', { provider: 'codex', effort: 'medium' });
  await pass(autopilot);
  assert.equal(byTask('route-reloaded').agent, 'codex');
  assert.equal(byTask('route-reloaded').model, 'astra-next');
  assert.equal(byTask('route-reloaded').effort, 'medium');
  f.service.taskAction('route-reloaded', 'pause', { ownerId: autopilot.ownerId, fencingToken: 1 });
  f.enqueue('route-explicit', 'p1', { kind: 'frontend', provider: 'grok', model: 'custom-model', effort: 'low' });
  await pass(autopilot);
  assert.equal(byTask('route-explicit').agent, 'grok');
  assert.equal(byTask('route-explicit').model, 'custom-model');
  assert.equal(byTask('route-explicit').effort, 'low');
});

test('dispatches a bounded review spec with a complete read-only external diff and removes it even on blocked starts', async t => {
  const f = fixture(t, { reviewerProviders: ['claude', 'antigravity'] });
  f.orca.blockedAgents.add('claude');
  f.enqueue('large');
  const pilot = f.make();
  await pass(pilot);
  const lines = Array.from({ length: 1300 }, (_, i) => '// LONG_DIFF_SENTINEL_' + i + 'x'.repeat(50));
  const head = f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource + lines.join('\n') + '\n' });
  f.orca.post('ctx_1', 'worker_done', 'COMMIT=' + head);
  await pass(pilot);
  const tree = f.orca.worktrees.get('ctx_1')!;
  assert.equal(f.status('large').verdict, 'verified');
  assert.equal(f.orca.briefs.size, 2);
  for (const [request, brief] of f.orca.briefs) {
    const spec = request.spec!;
    assert.ok(Buffer.byteLength(spec) < 1536 && spec.split('\n').length < 20);
    assert.ok(!spec.includes('LONG_DIFF_SENTINEL') && spec.includes(head) && spec.includes(f.baseCommit));
    assert.ok(brief.includes(git(tree, 'diff', f.baseCommit, head)) && brief.includes('Do not change tests'));
    assert.match(brief, /Acceptance commands/);
  }
  assert.ok(f.orca.paths.every(path => !path.startsWith(tree) && !existsSync(dirname(path))));
  assert.equal(git(tree, 'status', '--porcelain'), '');
});

test('verifies a worker_done delivery on its branch and completes the task without merging', async (t) => {
  const f = fixture(t);
  f.enqueue('ok');
  const autopilot = f.make();
  await pass(autopilot);
  const dispatchId = 'ctx_1';
  const commit = f.orca.commit(dispatchId, { 'src/app.mjs': fixedSource });
  f.orca.post(dispatchId, 'worker_done', `Done. COMMIT=${commit}`);
  const report = await pass(autopilot);
  assert.equal(report.messages, 1);
  assert.deepEqual(f.status('ok'), { status: 'done', reworkCount: 0, verdict: 'verified' });
  const completed = f.ledger.queryEvents({ taskId: 'ok' }).find((event) => event.eventType === 'task.completed')!.payload as Record<string, unknown>;
  assert.equal(completed.branch, 'ak-ok-1');
  assert.equal(completed.commit, commit);
  assert.equal(completed.baseCommit, f.baseCommit);
  assert.equal(completed.merged, false);
  assert.equal(completed.reviewer, 'claude');
  assert.equal(git(f.repo, 'rev-parse', 'refs/heads/main'), f.baseCommit);
  const review = f.orca.starts.find((start) => start.taskId.includes('#review#'))!;
  assert.equal(review.agent, 'claude');
  assert.equal(review.worktree, `id:repo-1::${f.orca.worktrees.get(dispatchId)}`);
  assert.equal(review.name, undefined);
  assert.ok(review.spec?.includes('READ-ONLY'));
  assert.deepEqual(f.orca.stopped, ['ctx_2']);
  assert.deepEqual(f.orca.released.sort(), ['ctx_1', 'ctx_2']);
  const types = f.events('ok');
  for (const type of ['task.enqueued', 'task.claimed', 'task.dispatched', 'autopilot.message_received', 'task.verification_started',
    'verify.review_dispatched', 'task.verdict_recorded', 'task.completed']) assert.ok(types.includes(type), type);
  assert.ok(f.service.pollEvents({ afterSeq: 0, limit: 1000 }).some((event) => event.eventType === 'task.completed'));
});

function makeOrigin(root: string, mirror: string) {
  const repoPath = join(root, 'original repo');
  git(root, 'clone', '--quiet', '--no-local', mirror, repoPath);
  const origin = { repoPath, gitDir: join(repoPath, '.git'), fallbackRef: 'refs/remotes/origin/dev' };
  return { repoPath, origin, projectOrigins: new Map([['p1', origin]]) };
}

test('explicit baseRef starts the worktree and verifies against the same release commit', async (t) => {
  const f = fixture(t);
  const { repoPath, projectOrigins } = makeOrigin(f.root, f.repo);
  git(repoPath, 'switch', '-c', 'release');
  const base = commitFiles(repoPath, { 'tests/app.test.mjs': testSource + '// release baseline\n' }, 'release test update');
  git(repoPath, 'switch', 'main');
  const api = new KernelApiService(f.ledger, undefined, undefined, { projectOrigins });
  for (const baseRef of ['--help', 'release branch', 'a..b', 'a~1', 'a@{0}', 'a\\b', 'missing-ref']) {
    assert.throws(() => api.enqueueTask({ id: 'invalid-ref', projectId: 'p1', title: 'Invalid ref', baseRef }), /baseRef/);
  }
  assert.equal(f.ledger.db.prepare("SELECT id FROM tasks WHERE id='invalid-ref'").get(), undefined);
  api.enqueueTask({ id: 'release-work', projectId: 'p1', title: 'Release work', baseRef: 'release' });
  const autopilot = f.make(f.orca, { projectOrigins });
  await pass(autopilot);
  const dispatchId = 'ctx_1';
  assert.equal(f.orca.authorStarts()[0]?.baseBranch, base);
  assert.equal(git(f.orca.worktrees.get(dispatchId)!, 'rev-parse', 'HEAD'), base);
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), f.baseCommit);
  const commit = f.orca.commit(dispatchId, { 'src/app.mjs': fixedSource });
  f.orca.post(dispatchId, 'worker_done', `COMMIT=${commit}`);
  await pass(autopilot);
  assert.deepEqual(f.status('release-work'), { status: 'done', reworkCount: 0, verdict: 'verified' });
  const events = f.ledger.queryEvents({ taskId: 'release-work' });
  const verified = events.find((event) => event.eventType === 'task.verification_started')?.payload as Record<string, unknown>;
  assert.equal(verified.baseCommit, base);
  assert.equal(verified.headCommit, commit);
});

test('syncs the original integration ref without changing its checkout or refs and uses the local branch before its fallback', async (t) => {
  const f = fixture(t);
  const { origin, repoPath } = makeOrigin(f.root, f.repo);
  const newest = commitFiles(repoPath, { 'feature.txt': 'new upstream work' }, 'upstream');
  git(repoPath, 'update-ref', 'refs/remotes/origin/dev', newest);
  writeFileSync(join(repoPath, 'feature.txt'), 'unstaged');
  writeFileSync(join(repoPath, 'untracked.txt'), 'untracked');
  const status = git(repoPath, 'status', '--porcelain');
  const refs = git(repoPath, 'show-ref');
  const parsed = readProjectOrigins(JSON.stringify({ p1: origin }));
  assert.deepEqual(parsed.get('p1'), origin);
  assert.throws(() => readProjectOrigins('{"p1":{"repoPath":"original","gitDir":"relative"}}'), /Invalid KERNEL_PROJECT_ORIGINS/);
  const first = await syncProjectBaseline(f.repo, 'dev', origin, f.root);
  assert.equal(first.sourceRef, 'refs/remotes/origin/dev');
  assert.equal(first.commit, newest);
  assert.equal(git(f.repo, 'rev-parse', first.branch), newest);
  assert.deepEqual(await syncProjectBaseline(f.repo, 'dev', origin, f.root), first);
  assert.equal(git(repoPath, 'show-ref'), refs);
  assert.equal(git(repoPath, 'status', '--porcelain'), status);
  git(repoPath, 'branch', 'dev', f.baseCommit);
  const second = await syncProjectBaseline(f.repo, 'dev', origin, f.root);
  assert.equal(second.sourceRef, 'refs/heads/dev');
  assert.equal(second.commit, f.baseCommit);
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), f.baseCommit);
});

test('dispatches on the synced commit and delivers only the verified branch, preserving the original checkout', async (t) => {
  const f = fixture(t);
  const { repoPath, projectOrigins } = makeOrigin(f.root, f.repo);
  const latest = commitFiles(repoPath, { 'README.md': 'new upstream change' }, 'original main advanced');
  writeFileSync(join(repoPath, 'README.md'), 'staged edit');
  git(repoPath, 'add', 'README.md');
  writeFileSync(join(repoPath, 'README.md'), 'unstaged edit');
  writeFileSync(join(repoPath, 'untracked.txt'), 'untracked file');
  const refs = git(repoPath, 'show-ref').split('\n');
  const status = git(repoPath, 'status', '--porcelain');
  const autopilot = f.make(f.orca, { projectOrigins });
  f.enqueue('deliver');
  await pass(autopilot);
  const dispatch = f.orca.authorStarts()[0]!;
  assert.equal(dispatch.baseBranch, `kernel-baseline/${latest}`);
  assert.equal(git(f.orca.worktrees.get('ctx_1')!, 'rev-parse', 'HEAD'), latest);
  const commit = f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
  f.orca.post('ctx_1', 'worker_done', `COMMIT=${commit}`);
  await pass(autopilot);
  assert.equal(f.status('deliver').status, 'done');
  const complete = f.service.pollEvents({ limit: 1000 }).find((event) => event.eventType === 'task.completed');
  assert.deepEqual((complete?.payload as Record<string, unknown>).delivery, { repoPath, branch: 'kernel/deliver', commit });
  assert.deepEqual(git(repoPath, 'show-ref').split('\n').sort(), [...refs, `${commit} refs/heads/kernel/deliver`].sort());
  assert.equal(git(repoPath, 'symbolic-ref', 'HEAD'), 'refs/heads/main');
  assert.equal(git(repoPath, 'status', '--porcelain'), status);
});

test('blocks worker start if baseline sync fails and opens a card for a conflicting delivery that can be retried', async (t) => {
  const f = fixture(t);
  const { repoPath, origin, projectOrigins } = makeOrigin(f.root, f.repo);
  const autopilot = f.make(f.orca, { projectOrigins });
  projectOrigins.set('p1', { ...origin, gitDir: join(f.root, 'unavailable') });
  f.enqueue('no-baseline');
  await pass(autopilot);
  assert.equal(f.orca.authorStarts().length, 0);
  assert.equal(f.status('no-baseline').status, 'needs_decision');
  assert.ok(f.events('no-baseline').includes('task.baseline_sync_failed'));
  f.service.taskAction('no-baseline', 'cancel', { reason: 'Original unavailable' });
  projectOrigins.set('p1', origin);
  f.enqueue('conflict');
  await pass(autopilot);
  const commit = f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
  git(repoPath, 'branch', 'kernel/conflict', f.baseCommit);
  f.orca.post('ctx_1', 'worker_done', `COMMIT=${commit}`);
  await pass(autopilot);
  assert.deepEqual(f.status('conflict'), { status: 'needs_decision', verdict: 'verified', reworkCount: 0 });
  assert.equal(git(repoPath, 'rev-parse', 'refs/heads/kernel/conflict'), f.baseCommit);
  assert.ok(f.events('conflict').includes('task.delivery_failed'));
  assert.ok(!f.events('conflict').includes('task.completed'));
  const card = f.ledger.db.prepare("SELECT id FROM decision_cards WHERE task_id = 'conflict' AND kind = 'delivery_failed'").get()!;
  git(repoPath, 'branch', '-D', 'kernel/conflict');
  f.service.answerDecision(String(card.id), { answer: '重试交付' });
  await pass(autopilot);
  assert.equal(f.status('conflict').status, 'done');
  assert.equal(git(repoPath, 'rev-parse', 'refs/heads/kernel/conflict'), commit);
  assert.equal(f.orca.starts.filter((item) => item.taskId.includes('#review#')).length, 1);
});

test('sends falsified deliveries back to the same worker and opens a card after the rework limit', async (t) => {
  const f = fixture(t);
  f.enqueue('bad', 'p1', { goal: 'Change the expected greeting in tests/app.test.mjs' }, 2);
  const autopilot = f.make();
  await pass(autopilot);
  for (let round = 1; round <= 3; round += 1) {
    f.orca.commit('ctx_1', { 'tests/app.test.mjs': testSource.replace('hello kernel!', `hello ${round}`) });
    f.orca.post('ctx_1', 'worker_done', 'Changed the test');
    await pass(autopilot);
    if (round < 3) {
      assert.deepEqual(f.status('bad'), { status: 'running', reworkCount: round, verdict: 'falsified' });
      const sent = f.orca.sent.at(-1)!;
      assert.equal(sent.dispatchId, 'ctx_1');
      assert.match(sent.body, /protected_files/);
      assert.match(sent.body, /worker_done 的 subject 和 body.*简体中文/);
      assert.match(sent.body, /tests\/app\.test\.mjs/);
      assert.match(sent.body, new RegExp(`rework ${round} of 2`));
    }
  }
  assert.deepEqual(f.status('bad'), { status: 'needs_decision', reworkCount: 2, verdict: 'falsified' });
  assert.equal(f.orca.sent.length, 2);
  assert.ok(f.orca.stopped.includes('ctx_1'));
  const [card] = f.service.listDecisions({}) as unknown as { id: string; kind: string; taskId: string; options: string[] }[];
  assert.equal(card?.kind, 'verification_failed');
  assert.equal(card?.taskId, 'bad');
  assert.ok(f.events('bad').includes('decision.opened'));

  assert.deepEqual(card!.options, ['重跑审查', '再派一轮返工', '结案为失败']);
  f.service.answerDecision(card!.id, { answer: card!.options[2]! });
  await pass(autopilot);
  assert.equal(f.status('bad').status, 'failed');
  assert.ok(f.ledger.queryEvents({ taskId: 'bad' }).some((event) => event.eventType === 'decision.applied'
    && (event.payload as { action: string }).action === 'failed'));
  assert.equal(git(f.repo, 'rev-parse', 'refs/heads/main'), f.baseCommit);
});

test('cross-Run rework delivery failures requeue from the last commit until the rework limit', async t => {
  const f = fixture(t);
  const taskId = 'cross-run';
  f.enqueue(taskId, 'p1', {}, 2);
  const loop = f.make();
  const attempts: string[] = [];
  f.orca.sendToDispatch = async dispatchId => {
    attempts.push(dispatchId);
    throw new Error('This caller coordinates Run run_new, not run_old');
  };
  await pass(loop);
  for (let round = 1; round <= 3; round++) {
    const dispatchId = `ctx_${round}`;
    const branch = git(f.orca.worktrees.get(dispatchId)!, 'branch', '--show-current');
    const headCommit = f.orca.commit(dispatchId, { 'src/app.mjs': baseSource + `// attempt ${round}\n` });
    f.orca.post(dispatchId, 'worker_done', 'Submitted greeting');
    await pass(loop);
    if (round === 3) break;
    assert.deepEqual(f.status(taskId), { status: 'rework_queued', verdict: 'falsified', reworkCount: round });
    assert.equal(attempts.at(-1), dispatchId);
    assert.deepEqual(f.service.listDecisions({}), []);
    assert.ok(f.orca.stopped.includes(dispatchId));
    assert.ok(f.orca.released.includes(dispatchId));
    const old = f.ledger.db.prepare('SELECT status, wip_commit FROM executions WHERE dispatch_id=?').get(dispatchId);
    assert.equal(old?.status, 'failed');
    assert.equal(old?.wip_commit, headCommit);
    const retry = f.ledger.queryEvents({ taskId }).find(event => event.eventType === 'task.transitioned'
      && (event.payload as { details?: { headCommit: string } }).details?.headCommit === headCommit);
    const payload = retry?.payload as { reason: string; details: { reasons: string[] } };
    assert.equal(payload.reason, 'rework_delivery_failed');
    assert.match(payload.details.reasons.join('\n'), /This caller coordinates Run run_new, not run_old/);
    assert.deepEqual((await pass(loop)).dispatched, [taskId]);
    assert.equal(f.orca.authorStarts().at(-1)?.baseBranch, branch);
    assert.equal(git(f.orca.worktrees.get(`ctx_${round + 1}`)!, 'rev-parse', 'HEAD'), headCommit);
  }
  assert.deepEqual(attempts, ['ctx_1', 'ctx_2']);
  assert.deepEqual(f.status(taskId), { status: 'needs_decision', verdict: 'falsified', reworkCount: 2 });
  const [card] = f.service.listDecisions({}) as unknown as { kind: string; title: string }[];
  assert.equal(card?.kind, 'verification_failed');
  assert.match(card!.title, /返工已达上限/);
});

test('an ambiguous rework send cannot launch a second author or count as a lost worker', async t => {
  const f = fixture(t);
  f.enqueue('uncertain');
  const loop = f.make();
  await pass(loop);
  f.orca.commit('ctx_1', { 'src/app.mjs': baseSource + '// incomplete\n' });
  f.orca.post('ctx_1', 'worker_done', 'Submitted greeting');
  f.orca.sendToDispatch = async () => {
    throw new OrcaCommandError('command_timeout', 'Missing send receipt', { timedOut: true });
  };
  await pass(loop);
  await pass(loop);
  assert.deepEqual(f.status('uncertain'), { status: 'needs_decision', reworkCount: 0, verdict: 'falsified' });
  assert.equal(f.orca.authorStarts().length, 1);
  const cards = f.service.listDecisions({}) as unknown as { kind: string; title: string }[];
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.kind, 'verification_failed');
  assert.match(cards[0]!.title, /返工投递结果不明/);
});

test('an audited file grant lets a pending decision reverify the original commit without rework', async t => {
  const f = fixture(t);
  f.service.updateProjectContract('p1', { verifyCommand: 'node --test',
    contract: { commands: [{ file: process.execPath, args: ['--test', 'tests/app.test.mjs'] }] } });
  f.enqueue('grant', 'p1', { verifyProfile: 'fast', constraints: [] }, 0);
  const autopilot = f.make();
  await pass(autopilot);
  const path = 'tests/app.test.mjs';
  const grant = { allowedProtectedFiles: [path], reason: 'Reviewed the additional greeting case' };
  assert.throws(() => f.service.allowProtectedFiles('grant', grant));
  const head = f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource,
    [path]: testSource + "test('empty', () => assert.equal(greet(''), 'hello !'));\n" });
  f.orca.post('ctx_1', 'worker_done', `COMMIT=${head}`);
  await pass(autopilot);
  assert.deepEqual(f.status('grant'), { status: 'needs_decision', reworkCount: 0, verdict: 'falsified' });
  const before = f.service.getTask('grant').verdictEvidence as { checks: { id: string; status: string }[] };
  assert.ok(before.checks.some(c => c.id === 'protected_files' && c.status === 'failed'));
  f.service.allowProtectedFiles('grant', grant);
  assert.equal(f.status('grant').status, 'needs_decision');
  const [card] = f.service.listDecisions({}) as unknown as { id: string }[];
  f.service.answerDecision(card!.id, { answer: '重跑审查' });
  await pass(autopilot);
  assert.deepEqual(f.status('grant'), { status: 'done', reworkCount: 0, verdict: 'verified' });
  const after = f.service.getTask('grant').verdictEvidence as { headCommit: string; exemptedProtectedFiles: string[] };
  assert.equal(after.headCommit, head);
  assert.deepEqual(after.exemptedProtectedFiles, [path]);
  assert.match([...f.orca.briefs.values()][0]!, /Authorized baseline edits[\s\S]*tests\/app\.test\.mjs/);
  assert.equal(f.orca.starts.length, 2);
});

test('rejects sensitive configuration outright and redispatches on the owner rework answer', async (t) => {
  const f = fixture(t);
  f.enqueue('sneaky');
  const autopilot = f.make();
  await pass(autopilot);
  f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource, '.mcp.json': '{}\n' });
  f.orca.post('ctx_1', 'worker_done', 'done');
  await pass(autopilot);
  assert.deepEqual(f.status('sneaky'), { status: 'needs_decision', reworkCount: 0, verdict: 'falsified' });
  assert.equal(f.orca.sent.length, 0);
  const [card] = f.service.listDecisions({}) as unknown as { id: string; contextMd: string }[];
  assert.match(card!.contextMd, /sensitive_paths/);

  for (const answer of ['Do not fail the task', '再派一轮', '再派一轮返工 或 重跑审查', '结案为失败。先确认']) {
    const response = f.service.answerDecision(card!.id, { answer }) as { status?: string; question?: string };
    assert.equal(response.status, 'open');
    assert.match(String(response.question), /请回复一个选项/);
    await pass(autopilot);
    assert.equal(f.status('sneaky').status, 'needs_decision');
  }
  assert.equal(f.events('sneaky').filter((event) => event === 'decision.unparsed').length, 4);
  f.service.answerDecision(card!.id, { answer: '再派一轮返工。Revert .mcp.json and keep only the source fix. WSL 不算失败。' });
  await pass(autopilot);
  assert.equal(f.status('sneaky').status, 'running');
  const retry = f.orca.authorStarts()[1]!;
  assert.equal(retry.baseBranch, 'ak-sneaky-1');
  assert.ok(retry.spec?.includes('Owner guidance: Revert .mcp.json'));
  assert.ok(retry.spec?.includes('sensitive_paths'));
});

test('delivers the reviewed commit only after the owner accepts its Windows test checklist',
  t => checkExternalDelivery(t, 'wsl-local'));

test('win-native delivers the approved pending commit to a local branch with only repoPath configured',
  t => checkExternalDelivery(t, 'win-native'));

async function checkExternalDelivery(t: TestContext, localEnvironment: 'wsl-local' | 'win-native') {
  const f = fixture(t, { localEnvironment });
  f.ledger.db.prepare("UPDATE projects SET execution_environment=? WHERE id='p1'").run(localEnvironment);
  const { repoPath, projectOrigins } = localEnvironment === 'win-native'
    ? { repoPath: f.repo, projectOrigins: new Map() } : makeOrigin(f.root, f.repo);
  f.service.updateProjectContract('p1', { verifyCommand: 'node --test', contract: {
    commands: [{ file: process.execPath, args: ['--test', 'tests/app.test.mjs'] }],
    protectedPaths: ['tests'], externalVerification: ['Run Android JUnit on Windows.'],
    externalTestDirectories: ['tests/windows'],
  } });
  const autopilot = f.make(f.orca, { projectOrigins });
  f.enqueue('windows-check', 'p1', {}, 0);
  await pass(autopilot);
  const file = 'tests/windows/PolicyTest.kt';
  const commit = f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource,
    [file]: 'import org.junit.Test\nclass PolicyTest { @Test fun verifiesPolicy() { assert(true) } }\n' });
  f.orca.post('ctx_1', 'worker_done', `COMMIT=${commit}`);
  await pass(autopilot);
  assert.deepEqual(f.status('windows-check'), { status: 'needs_decision', verdict: 'unverified', reworkCount: 0 });
  assert.equal(f.orca.sent.length, 0);
  const review = f.orca.starts.find(({taskId}) => taskId.includes('#review#'))!;
  assert.match(f.orca.briefs.get(review)!, /New tests awaiting Windows execution[\s\S]*tests\/windows\/PolicyTest\.kt/);
  assert.match(f.orca.briefs.get(review)!, /\+class PolicyTest/);
  assert.doesNotMatch(git(repoPath, 'show-ref'), /kernel\/windows-check/);
  const [card] = f.service.listDecisions({}) as { id: string; kind: string; options: string[] }[];
  assert.equal(card?.kind, 'verification_external_pending');
  assert.deepEqual(card!.options, ['交付到原仓库，标注待项目经理在 Windows 补验', '结案为失败']);
  f.service.answerDecision(card!.id, { answer: '1' });
  // Restart the loop before applying the choice. The approval and original submission live in the ledger.
  const restarted = f.make(f.orca, { projectOrigins });
  await pass(restarted);
  assert.deepEqual(f.status('windows-check'), { status: 'done', verdict: 'unverified', reworkCount: 0 });
  const complete = f.service.pollEvents({ limit: 1000 }).find((event) => event.eventType === 'task.completed');
  const result = complete?.payload as Record<string, unknown>;
  assert.deepEqual(result.delivery, { repoPath, branch: 'kernel/windows-check', commit });
  assert.deepEqual(result.pendingExternalTests, [file]);
  assert.equal(result.deliveryStatus, 'pending_external_verification');
  assert.equal(result.pendingDecisionId, card!.id);
  assert.equal(git(repoPath, 'rev-parse', 'refs/heads/kernel/windows-check'), commit);
  assert.equal(git(repoPath, 'rev-parse', 'HEAD'), f.baseCommit);
  assert.equal(git(repoPath, 'rev-parse', 'refs/heads/main'), f.baseCommit);
  assert.ok(!f.events('windows-check').includes('task.delivery_failed'));
  assert.equal(f.orca.authorStarts().length, 1);
}

test('turns a worker question into a decision card and relays the answer to that worker', async (t) => {
  const f = fixture(t);
  f.enqueue('ask');
  const autopilot = f.make();
  await pass(autopilot);
  const messageId = f.orca.post('ctx_1', 'question', 'Should greet also trim the name?', { options: ['yes', 'no'] });
  await pass(autopilot);
  const [card] = f.service.listDecisions({}) as unknown as { id: string; kind: string; question: string; options: string[] }[];
  assert.equal(card?.kind, 'worker_question');
  assert.equal(card?.question, 'Should greet also trim the name?');
  assert.deepEqual(card?.options, ['yes', 'no']);
  assert.equal(f.status('ask').status, 'running');

  f.service.answerDecision(card!.id, { answer: 'no' });
  await pass(autopilot);
  assert.deepEqual(f.orca.replies, [{ messageId, body: 'no' }]);
  await pass(autopilot);
  assert.equal(f.orca.replies.length, 1);
  assert.ok(f.events('ask').includes('decision.applied'));
});

test('cools a quota-exhausted provider down and redispatches the task to the fallback provider', async (t) => {
  const f = fixture(t);
  f.enqueue('quota');
  const autopilot = f.make();
  await pass(autopilot);
  f.orca.post('ctx_1', 'escalation', "You've hit your usage limit. Try again in 2 hours.");
  await pass(autopilot);
  assert.equal(f.status('quota').status, 'running');
  const [first, second] = f.orca.authorStarts();
  assert.equal(first?.agent, 'codex');
  assert.equal(second?.agent, 'claude');
  assert.equal(second?.baseBranch, 'ak-quota-1');
  assert.ok(f.orca.stopped.includes('ctx_1'));
  assert.equal(f.status('quota').reworkCount, 0);
  const dispatches = f.ledger.queryEvents({ taskId: 'quota' }).filter((event) => event.eventType === 'task.dispatched')
    .map((event) => event.payload as Record<string, unknown>);
  assert.equal(dispatches[1]?.fallbackFrom, 'codex');
  assert.equal(dispatches[1]?.baseCommit, f.baseCommit);
});

test('trips the circuit on authentication failures and opens a card', async (t) => {
  const f = fixture(t);
  f.enqueue('auth');
  const autopilot = f.make();
  await pass(autopilot);
  f.orca.post('ctx_1', 'escalation', 'Worker needs a person before it can start', { stopReason: 'start-blocked' });
  await pass(autopilot);
  assert.equal(f.status('auth').status, 'needs_decision');
  assert.ok(f.ledger.queryEvents().some((event) => event.eventType === 'circuit.tripped'));
  const [card] = f.service.listDecisions({}) as unknown as { kind: string }[];
  assert.equal(card?.kind, 'circuit_tripped');
});

test('stops a worker blocked at an interactive prompt and trips the circuit for that provider', async (t) => {
  const f = fixture(t);
  f.orca.blockedAgents.add('codex');
  f.enqueue('blocked');
  await pass(f.make());
  assert.equal(f.status('blocked').status, 'needs_decision');
  assert.deepEqual(f.orca.stopped, ['ctx_1']);
  assert.deepEqual(f.orca.released, ['ctx_1']);
  const execution = f.ledger.db.prepare("SELECT dispatch_id AS dispatchId, failure_class AS failureClass FROM executions WHERE task_id='blocked'").get();
  assert.deepEqual({ ...execution }, { dispatchId: 'ctx_1', failureClass: 'auth_invalid' });
});

test('escalates a delivery no other provider can review instead of spending rework rounds', async (t) => {
  const f = fixture(t, { reviewerProviders: ['codex'] });
  f.enqueue('lonely');
  const autopilot = f.make();
  await pass(autopilot);
  f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
  f.orca.post('ctx_1', 'worker_done', 'done');
  await pass(autopilot);
  assert.deepEqual(f.status('lonely'), { status: 'needs_decision', reworkCount: 0, verdict: 'unverified' });
  assert.equal(f.orca.sent.length, 0);
  const [card] = f.service.listDecisions({}) as unknown as { title: string; contextMd: string }[];
  assert.match(card!.title, /跨模型审查/);
  assert.match(card!.contextMd, /cross_model_review/);
});

test('falls through to the next reviewer when one is stuck at an interactive prompt', async (t) => {
  const f = fixture(t, { reviewerProviders: ['claude', 'antigravity'] });
  f.orca.blockedAgents.add('claude');
  f.enqueue('fallback-review');
  const autopilot = f.make();
  await pass(autopilot);
  f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
  f.orca.post('ctx_1', 'worker_done', 'done');
  await pass(autopilot);
  assert.deepEqual(f.status('fallback-review'), { status: 'done', reworkCount: 0, verdict: 'verified' });
  const reviews = f.orca.starts.filter((start) => start.taskId.includes('#review#')).map((start) => start.agent);
  assert.deepEqual(reviews, ['claude', 'antigravity']);
  assert.ok(f.orca.stopped.includes('ctx_2'));
  const completed = f.ledger.queryEvents({ taskId: 'fallback-review' }).find((event) => event.eventType === 'task.completed')!.payload as Record<string, unknown>;
  assert.equal(completed.reviewer, 'antigravity');
  const tripped = f.ledger.queryEvents().find((event) => event.eventType === 'circuit.tripped')!;
  assert.equal(tripped.entityId, 'claude');
  assert.equal((tripped.payload as { role: string }).role, 'reviewer');
  assert.notEqual(providerCooldownUntil(f.ledger, 'claude'), null);
});

test('treats a reviewer start escalated as stuck at a startup menu like a blocked start', async (t) => {
  const f = fixture(t, { reviewerProviders: ['claude', 'antigravity'] });
  f.orca.startupMenuAgents.add('claude');
  f.enqueue('menu');
  const autopilot = f.make();
  await pass(autopilot);
  f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
  f.orca.post('ctx_1', 'worker_done', 'done');
  await pass(autopilot);
  assert.deepEqual(f.status('menu'), { status: 'done', reworkCount: 0, verdict: 'verified' });
  const completed = f.ledger.queryEvents({ taskId: 'menu' }).find((event) => event.eventType === 'task.completed')!.payload as Record<string, unknown>;
  assert.equal(completed.reviewer, 'antigravity');
  assert.ok(f.orca.stopped.includes('ctx_2'));
  assert.notEqual(providerCooldownUntil(f.ledger, 'claude'), null);
});

const COUNCIL = [{ provider: 'claude', model: 'chair-model', effort: 'high' }, { provider: 'codex', model: 'coder-model' },
  { provider: 'grok', model: 'redteam-model' }];

test('selects reviewers from the council without excluded providers, then the env backup, one per provider', () => {
  const all = () => true;
  const pick = (author: string, available: (provider: string) => boolean, exclude: readonly string[] = ['grok'],
    fallback: readonly string[] = ['claude', 'antigravity', 'codex']) =>
    selectReviewerCandidates({ council: COUNCIL, fallback, exclude, author, available });
  // The council's grok is never chosen; council entries keep their model and the backup adds antigravity once.
  assert.deepEqual(pick('codex', all), [{ provider: 'claude', model: 'chair-model', effort: 'high' }, { provider: 'antigravity' }]);
  assert.deepEqual(pick('antigravity', all), [COUNCIL[0], COUNCIL[1]]);
  // Author claude with codex and grok cooling: the backup's antigravity reviews.
  assert.deepEqual(pick('claude', (provider) => provider !== 'codex' && provider !== 'grok'), [{ provider: 'antigravity' }]);
  // Every council candidate is unavailable: fall back to the env list, deduplicated by provider name (agy = antigravity).
  assert.deepEqual(pick('claude', (provider) => provider === 'agy' || provider === 'antigravity', ['grok'], ['codex', 'agy', 'antigravity']),
    [{ provider: 'agy' }]);
  assert.deepEqual(pick('claude', () => false), []);
  // Exclusion matches provider names case-insensitively.
  assert.deepEqual(pick('claude', all, ['GROK', 'antigravity']), [COUNCIL[1]]);
  // An empty exclusion list keeps the old order: council first (grok included), legacy list alone without model settings.
  assert.deepEqual(pick('claude', (provider) => provider !== 'codex', []), [COUNCIL[2], { provider: 'antigravity' }]);
  assert.deepEqual(selectReviewerCandidates({ council: [], fallback: ['claude', 'grok', 'codex'], exclude: [], author: 'codex', available: all }),
    [{ provider: 'claude' }, { provider: 'grok' }]);
});

test('reviews a claude delivery with antigravity when the council codex is cooling and grok is excluded', async (t) => {
  const f = fixture(t, { reviewerProviders: ['claude', 'antigravity', 'codex'] });
  const modelSettingsPath = join(f.root, 'model-config.json');
  writeFileSync(modelSettingsPath, JSON.stringify({ version: 1, roles: {
    backend: { agent: 'claude', model: 'author-model' }, frontend: { agent: 'claude', model: 'author-model' },
    council: COUNCIL.map(({ provider, model, effort }, index) => ({ id: `seat-${index}`, agent: provider, model, ...(effort ? { effort } : {}) })),
  } }));
  const autopilot = f.make(f.orca, { modelSettingsPath });
  f.enqueue('no-grok-review');
  await pass(autopilot);
  assert.equal(f.orca.authorStarts()[0]!.agent, 'claude');
  recordProviderCooldown(f.ledger, 'codex', Date.now() + 3_600_000);
  f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
  f.orca.post('ctx_1', 'worker_done', 'done');
  await pass(autopilot);
  const reviews = f.orca.starts.filter((start) => start.taskId.includes('#review#'));
  assert.deepEqual(reviews.map((start) => start.agent), ['antigravity']);
  assert.equal(reviews[0]!.model, undefined);
  assert.deepEqual(f.status('no-grok-review'), { status: 'done', reworkCount: 0, verdict: 'verified' });
});

test('sends a worker that gives up on its own unanswered question to the owner and supersedes stale questions', async (t) => {
  const f = fixture(t);
  f.enqueue('stuck');
  f.enqueue('requeued', 'p2');
  const autopilot = f.make();
  await pass(autopilot);
  const stuck = `ctx_${f.orca.authorStarts().findIndex((start) => start.taskId === 'stuck') + 1}`;
  const requeued = `ctx_${f.orca.authorStarts().findIndex((start) => start.taskId === 'requeued') + 1}`;
  f.orca.post(stuck, 'escalation', 'The required assertion is protected; the contract needs revision.');
  f.orca.post(stuck, 'worker_done', 'Blocked by the protected test.', { outcome: 'failed' });
  f.orca.post(requeued, 'question', 'Which greeting style?');
  await pass(autopilot);
  assert.deepEqual(f.status('stuck'), { status: 'needs_decision', reworkCount: 0, verdict: null });
  assert.ok(f.orca.stopped.includes(stuck));
  f.orca.post(requeued, 'escalation', "You've hit your usage limit. Try again in 1 hour.");
  await pass(autopilot);
  const cards = f.ledger.db.prepare('SELECT task_id AS taskId, kind, status FROM decision_cards ORDER BY created_at, id').all()
    .map((row) => ({ ...row }));
  assert.deepEqual(cards.filter((card) => card.taskId === 'stuck').map(({ kind, status }) => [kind, status]).sort(),
    [['verification_failed', 'open'], ['worker_escalation', 'superseded']]);
  assert.deepEqual(cards.filter((card) => card.taskId === 'requeued').map(({ kind, status }) => [kind, status]),
    [['worker_question', 'superseded']]);
  const [open] = f.service.listDecisions({}) as unknown as { contextMd: string }[];
  assert.match(open!.contextMd, /contract needs revision/);
  assert.ok(f.ledger.queryEvents().filter((event) => event.eventType === 'decision.superseded').length === 2);
});

test('escalates unavailable and timed-out acceptance commands without sending work back to the author', async (t) => {
  const f = fixture(t);
  const passing = { commands: [{ file: process.execPath, args: ['--test', 'tests/app.test.mjs'] }], protectedPaths: ['tests'],
    externalVerification: ['Project manager runs Android device acceptance on Windows.'] };
  const cases = [
    { id: 'missing', projectId: 'p1', command: { file: join(f.root, 'missing-verifier') }, timedOut: false },
    { id: 'timeout', projectId: 'p2', command: { file: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'],
      timeoutMs: 100 }, timedOut: true },
  ];
  const autopilot = f.make();
  for (const { id, projectId, command } of cases) {
    f.service.updateProjectContract(projectId, { verifyCommand: command.file, contract: { ...passing, commands: [command] } });
    f.enqueue(id, projectId);
  }
  await pass(autopilot);
  const commits = new Map<string, string>();
  for (const { id } of cases) {
    const dispatch = `ctx_${f.orca.authorStarts().findIndex((start) => start.taskId === id) + 1}`;
    const commit = f.orca.commit(dispatch, { 'src/app.mjs': fixedSource });
    commits.set(id, commit);
    f.orca.post(dispatch, 'worker_done', `COMMIT=${commit}`);
  }
  await pass(autopilot);
  for (const { id, timedOut } of cases) {
    assert.deepEqual(f.status(id), { status: 'needs_decision', reworkCount: 0, verdict: 'unverified' });
    assert.ok(!f.events(id).includes('task.rework_requested'));
    const event = f.ledger.queryEvents({ taskId: id }).find(({ eventType }) => eventType === 'task.verification_environment_failed');
    assert.equal((event?.payload as { timedOut?: boolean } | undefined)?.timedOut, timedOut);
    assert.equal((event?.payload as { error?: string } | undefined)?.error === 'ENOENT', !timedOut);
  }
  assert.equal(f.orca.sent.length, 0);
  assert.equal(f.orca.stopped.length, 2);
  assert.equal(f.orca.starts.length, 2);
  const cards = f.service.listDecisions({}) as { id: string; taskId: string; kind: string; options: string[] }[];
  assert.equal(cards.length, 2);
  for (const card of cards) {
    assert.equal(card.kind, 'verification_environment_failed');
    assert.deepEqual(card.options, ['重跑审查', '结案为失败']);
  }
  f.service.updateProjectContract('p1', { verifyCommand: 'node --test', contract: passing, reason: 'Restored acceptance runtime' });
  const revision = f.ledger.queryEvents().filter(({ eventType }) => eventType === 'project.contract_updated').at(-1);
  assert.equal((revision?.payload as { reason?: string } | undefined)?.reason, 'Restored acceptance runtime');
  f.service.answerDecision(cards.find(({ taskId }) => taskId === 'missing')!.id, { answer: '重跑审查' });
  await pass(autopilot);
  assert.deepEqual(f.status('missing'), { status: 'done', reworkCount: 0, verdict: 'verified' });
  const completion = f.ledger.queryEvents({ taskId: 'missing' }).find(({ eventType }) => eventType === 'task.completed');
  assert.equal((completion?.payload as { commit?: string } | undefined)?.commit, commits.get('missing'));
  assert.match(f.orca.briefs.get(f.orca.starts.find(({ taskId }) => taskId.startsWith('missing#review#'))!)!,
    /Checks assigned to the project manager[\s\S]*Android device acceptance on Windows/);
  assert.equal(f.orca.authorStarts().length, 2);
});

test('reruns only the review on the same commit without spending a rework round', async (t) => {
  const f = fixture(t, { reviewerProviders: ['claude'] });
  f.orca.startupMenuAgents.add('claude');
  f.enqueue('rereview');
  f.enqueue('rereject', 'p2');
  const autopilot = f.make();
  await pass(autopilot);
  const commits = new Map<string, string>();
  for (const taskId of ['rereview', 'rereject']) {
    const dispatch = `ctx_${f.orca.authorStarts().findIndex((start) => start.taskId === taskId) + 1}`;
    commits.set(taskId, f.orca.commit(dispatch, { 'src/app.mjs': fixedSource }));
    f.orca.post(dispatch, 'worker_done', 'done');
  }
  await pass(autopilot);
  const cards = f.service.listDecisions({}) as unknown as { id: string; taskId: string; options: string[] }[];
  assert.equal(cards.length, 2);
  assert.deepEqual(cards[0]!.options, ['重跑审查', '再派一轮返工', '结案为失败']);
  assert.equal(f.status('rereview').verdict, 'unverified');

  // The reviewer is fixed and its cooldown has passed.
  f.orca.startupMenuAgents.delete('claude');
  f.advance(2 * 3_600_000);
  const card = (taskId: string) => cards.find((entry) => entry.taskId === taskId)!;
  f.service.answerDecision(card('rereview').id, { answer: '重跑审查' });
  await pass(autopilot);
  assert.deepEqual(f.status('rereview'), { status: 'done', reworkCount: 0, verdict: 'verified' });
  const completed = f.ledger.queryEvents({ taskId: 'rereview' }).find((event) => event.eventType === 'task.completed')!.payload as Record<string, unknown>;
  assert.equal(completed.commit, commits.get('rereview'));
  assert.equal(completed.reviewer, 'claude');
  const types = f.events('rereview');
  assert.ok(types.includes('task.reverification_requested'));
  assert.ok(f.ledger.queryEvents({ taskId: 'rereview' }).some((event) => event.eventType === 'decision.applied'
    && (event.payload as { action: string }).action === 'rereview'));
  assert.equal(f.orca.sent.length, 0);

  // A rerun review that rejects the commit sends the task to a new worker on the same branch and counts one rework.
  f.orca.reviewDecision = 'REJECT';
  f.service.answerDecision(card('rereject').id, { answer: '重跑审查' });
  await pass(autopilot);
  await pass(autopilot);
  assert.deepEqual(f.status('rereject'), { status: 'running', reworkCount: 1, verdict: 'falsified' });
  const retry = f.orca.authorStarts().filter((start) => start.taskId === 'rereject');
  assert.equal(retry.length, 2);
  assert.equal(retry[1]!.baseBranch, 'ak-rereject-1');
});

test('clears a provider cooldown only with an audit record, through the library and the operator CLI', (t) => {
  const f = fixture(t);
  const now = Date.now();
  assert.throws(() => clearProviderCooldown(f.ledger, 'codex', { reason: 'r', evidence: 'e', operator: 'o' }, now), /no active cooldown/);
  recordProviderCooldown(f.ledger, 'codex', now + 3_600_000, now - 10);
  assert.equal(providerCooldownUntil(f.ledger, 'codex', now), now + 3_600_000);
  assert.throws(() => clearProviderCooldown(f.ledger, 'codex', { reason: ' ', evidence: 'e', operator: 'o' }, now), RangeError);
  const budget = new ProviderBudget(f.ledger, { providers: { codex: { dailyLimit: 100, weeklyLimit: 100 } }, maxGlobalHandoffs: 1, maxTaskHandoffs: 1 });
  assert.equal(budget.canDispatchProvider('codex', { nowMs: now }).reason, 'provider_cooldown');
  const event = clearProviderCooldown(f.ledger, 'codex', { reason: 'Owner confirmed quota', evidence: 'codex exec replied OK', operator: 'ops' }, now);
  assert.equal(event.eventType, 'routing.cooldown_cleared');
  assert.deepEqual(event.payload, { clearedCooldownUntil: now + 3_600_000, reason: 'Owner confirmed quota', evidence: 'codex exec replied OK', operator: 'ops' });
  assert.equal(providerCooldownUntil(f.ledger, 'codex', now + 1), null);
  assert.equal(budget.canDispatchProvider('codex', { nowMs: now + 1 }).reason, 'live_quota_unavailable');
  recordProviderCooldown(f.ledger, 'codex', now + 60_000, now + 2);
  assert.equal(providerCooldownUntil(f.ledger, 'codex', now + 3), now + 60_000);

  const output = execFileSync(process.execPath, [join(process.cwd(), 'dist', 'src', 'cli.js'), 'provider-cooldown', 'clear',
    '--db', join(f.root, 'ledger.sqlite'), '--provider', 'codex', '--reason', 'Quota restored', '--evidence', 'reply OK', '--operator', 'tester'],
  { encoding: 'utf8', windowsHide: true });
  const printed = JSON.parse(output) as { event: string; payload: { operator: string; clearedCooldownUntil: number } };
  assert.equal(printed.event, 'routing.cooldown_cleared');
  assert.equal(printed.payload.operator, 'tester');
  assert.equal(printed.payload.clearedCooldownUntil, now + 60_000);
  assert.equal(providerCooldownUntil(f.ledger, 'codex'), null);
  assert.throws(() => execFileSync(process.execPath, [join(process.cwd(), 'dist', 'src', 'cli.js'), 'provider-cooldown', 'clear',
    '--db', join(f.root, 'ledger.sqlite'), '--provider', 'codex'], { stdio: 'pipe', windowsHide: true }));
});

test('resumes after a restart under the same lease and ignores a worker fenced off by an expired lease', async (t) => {
  const f = fixture(t);
  f.enqueue('resume');
  f.enqueue('fenced', 'p2');
  const first = f.make();
  await pass(first);
  await first.stop();
  const resumeDispatch = f.orca.authorStarts().findIndex((start) => start.taskId === 'resume') + 1;
  const fencedDispatch = f.orca.authorStarts().findIndex((start) => start.taskId === 'fenced') + 1;

  // An interrupted verification restarts from the recorded branch under the unchanged fencing token.
  f.orca.commit(`ctx_${resumeDispatch}`, { 'src/app.mjs': fixedSource });
  f.ledger.db.prepare("UPDATE tasks SET status='verifying' WHERE id='resume'").run();
  // The other task's lease expires while the kernel is down.
  f.ledger.db.prepare("UPDATE tasks SET lease_expires_at=? WHERE id='fenced'").run(Date.now() - 1);
  f.orca.commit(`ctx_${fencedDispatch}`, { 'src/app.mjs': fixedSource });
  f.orca.post(`ctx_${fencedDispatch}`, 'worker_done', 'late result');

  const second = f.make();
  await pass(second);
  assert.equal(f.status('resume').status, 'done');
  const resumed = f.ledger.queryEvents({ taskId: 'resume' }).filter((event) => event.eventType === 'task.completed');
  assert.equal(resumed[0]?.fencingToken, 2);
  assert.equal(f.status('fenced').status, 'running');
  const fenced = f.ledger.db.prepare("SELECT fencing_token AS token FROM tasks WHERE id='fenced'").get() as { token: number };
  assert.equal(fenced.token, 3);
  assert.ok(!f.ledger.queryEvents({ taskId: 'fenced' }).some((event) => event.eventType === 'autopilot.message_received'));
  assert.equal(f.orca.authorStarts().filter((start) => start.taskId === 'fenced').length, 2);
});

test('an HTTP enqueue wakes the autopilot without waiting for the next interval', async (t) => {
  const f = fixture(t, { intervalMs: 3_600_000 });
  const autopilot = f.make();
  const api = createKernelApiServer({ ledger: f.ledger, token: 'test-token', hooks: { taskEnqueued: () => autopilot.trigger() } });
  const address = await api.listen();
  t.after(async () => { await autopilot.stop(); await autopilot.idle(); await api.close(); });
  const response = await fetch(`http://127.0.0.1:${address.port}/api/tasks`, { method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'http', projectId: 'p1', title: 'HTTP task', spec: { kind: 'backend', goal: 'Fix greet' } }) });
  assert.equal(response.status, 201);
  for (let attempt = 0; attempt < 100 && f.status('http').status !== 'running'; attempt += 1) await delay(50);
  await autopilot.idle();
  assert.equal(f.status('http').status, 'running');
  assert.equal(f.orca.authorStarts()[0]?.taskId, 'http');
});

test('waits for a reviewer with spaced non-blocking peeks and parses its decision', async () => {
  const other: OrcaWorkerEvent = { id: 'old', dispatchId: 'ctx_old', type: 'worker_done', stopReason: undefined, subject: 'x', body: 'y',
    payload: { dispatchId: 'ctx_old', outcome: 'succeeded' } };
  const reply: OrcaWorkerEvent = { id: 'rev', dispatchId: 'ctx_rev', type: 'worker_done', stopReason: undefined, subject: 'Review',
    body: `${REVIEW_MARKER}REJECT\nThe test was weakened.`, payload: { dispatchId: 'ctx_rev', outcome: 'succeeded' } };
  let calls = 0;
  const started = performance.now();
  const settled = await waitForDispatchSettlement({ peekRunMessages: async () => (++calls >= 3 ? [other, reply] : [other]) },
    'run', 'ctx_rev', 5000, 40);
  assert.equal(calls, 3);
  assert.ok(performance.now() - started >= 70);
  assert.deepEqual(parseReviewReply(settled), { decision: 'reject', summary: `Review\n${REVIEW_MARKER}REJECT\nThe test was weakened.` });
  assert.equal(await waitForDispatchSettlement({ peekRunMessages: async () => [other] }, 'run', 'ctx_rev', 30, 10), null);
  assert.equal(parseReviewReply(null).decision, 'unavailable');
  assert.equal(parseReviewReply({ ...reply, body: 'looks good' }).decision, 'unavailable');
  assert.equal(parseReviewReply({ ...reply, body: 'example REVIEW_DECISION=APPROVE' }).decision, 'unavailable');
});

test('reads the autopilot switch with scratch and sandbox projects enabled by default', () => {
  assert.deepEqual(readAutopilotConfig({}).projectIds, [...DEFAULT_AUTOPILOT_PROJECTS]);
  assert.deepEqual(readAutopilotConfig({ KERNEL_AUTOPILOT_PROJECTS: 'off' }).projectIds, []);
  assert.deepEqual(readAutopilotConfig({ KERNEL_AUTOPILOT_PROJECTS: '' }).projectIds, []);
  assert.deepEqual(readAutopilotConfig({ KERNEL_AUTOPILOT_PROJECTS: 'a, b' }).projectIds, ['a', 'b']);
  const config = readAutopilotConfig({ KERNEL_AUTOPILOT_DEFAULT_ROUTES: '{"research":{"provider":"antigravity"}}' });
  assert.deepEqual(config.defaultRoutes.research, { provider: 'antigravity' });
  assert.equal(config.defaultRoutes.frontend?.provider, 'claude');
  assert.throws(() => readAutopilotConfig({ KERNEL_AUTOPILOT_INTERVAL_MS: '5' }));
  assert.throws(() => readAutopilotConfig({ KERNEL_AUTOPILOT_DEFAULT_ROUTES: '{"ops":{"provider":"x"}}' }));
  assert.deepEqual(readAutopilotConfig({}).reviewerExclude, ['grok']);
  assert.deepEqual(readAutopilotConfig({ KERNEL_AUTOPILOT_REVIEWER_EXCLUDE: '' }).reviewerExclude, []);
  assert.deepEqual(readAutopilotConfig({ KERNEL_AUTOPILOT_REVIEWER_EXCLUDE: 'grok, codex' }).reviewerExclude, ['grok', 'codex']);
  assert.equal(readAutopilotConfig({}).allowSameProviderReviewFallback, false);
  assert.equal(readAutopilotConfig({ KERNEL_AUTOPILOT_ALLOW_SAME_PROVIDER_REVIEW_FALLBACK: '0' }).allowSameProviderReviewFallback, false);
  assert.equal(readAutopilotConfig({ KERNEL_AUTOPILOT_ALLOW_SAME_PROVIDER_REVIEW_FALLBACK: 'false' }).allowSameProviderReviewFallback, false);
  assert.equal(readAutopilotConfig({ KERNEL_AUTOPILOT_ALLOW_SAME_PROVIDER_REVIEW_FALLBACK: 'yes' }).allowSameProviderReviewFallback, false);
  assert.equal(readAutopilotConfig({ KERNEL_AUTOPILOT_ALLOW_SAME_PROVIDER_REVIEW_FALLBACK: '1' }).allowSameProviderReviewFallback, true);
  assert.equal(readAutopilotConfig({ KERNEL_AUTOPILOT_ALLOW_SAME_PROVIDER_REVIEW_FALLBACK: 'true' }).allowSameProviderReviewFallback, true);
});

function observed(f: ReturnType<typeof fixture>) {
  const rows = new Map<string, Record<string, unknown>>();
  let output = 'Connecting';
  const orca = Object.assign(f.orca, {
    async showWorker(dispatchId: string) {
      return { dispatchId, runId: 'run_1', liveness: 'live', state: 'running', ...rows.get(dispatchId) };
    },
    async readWorkerOutput() { return { text: output, transcript: undefined }; },
    async stopWorker(dispatchId: string) { f.orca.stopped.push(dispatchId); return { dispatchId, state: 'stopped' }; },
  });
  return { rows, orca, setOutput(text: string) { output = text; } };
}

const balanceWarning = '⚠ Insufficient account balance';

const networkStop = 'Worker stopped on an error without reporting. There was a network issue connecting to the server, please try again. The Dispatch is still open.';

test('only explicit, recoverable upstream network escalations qualify for retries', () => {
  const matches = (body: string, patch: Partial<OrcaWorkerEvent> = {}) => isTransientNetworkEscalation({
    id: 'mail', type: 'escalation', dispatchId: 'ctx', subject: 'Worker stopped on an error without reporting',
    body, stopReason: undefined, payload: {}, ...patch,
  });
  for (const fault of ['network issue connecting to the server', 'fetch failed', 'ECONNRESET', 'ETIMEDOUT',
    'ECONNREFUSED', 'socket hang up', 'EAI_AGAIN', 'network error', 'service temporarily unavailable',
    'HTTP 502', '503 Service Unavailable', '504 Gateway Timeout']) {
    assert.ok(matches(`${fault}. The Dispatch is still open.`), fault);
  }
  for (const refusal of ['User location is not supported', '401', '403', 'invalid_api_key', 'quota', 'billing', 'HTTP 429',
    '审批被拒', '红线拦截', 'permission denied', 'Build failed', 'tests failed', '编译失败', '是否继续？',
    'Which account should I use?', 'The Dispatch was closed as failed']) {
    assert.ok(!matches(networkStop + ' ' + refusal), refusal);
  }
  assert.ok(!matches('fetch failed'));
  assert.ok(!matches('Task 502. The Dispatch is still open.'));
  assert.ok(!matches(networkStop, { type: 'question' }));
  assert.ok(!matches(networkStop, { stopReason: 'lost' }));
  assert.ok(!matches(networkStop, { payload: { statusCode: 401 } }));
  assert.deepEqual(readAutopilotConfig({ KERNEL_NETWORK_RETRY_DELAYS_MS: '1000, 2000,3000' }).networkRetryDelaysMs,
    [1000, 2000, 3000]);
  for (const raw of ['0', '1,,3', '1,2,3,4']) assert.throws(() => readAutopilotConfig({ KERNEL_NETWORK_RETRY_DELAYS_MS: raw }));
});

test('network retries persist through restarts, renew leases during backoff and escalate the fourth failure', async t => {
  let now = Date.now() + 60_000;
  const f = fixture(t, { clock: () => now, workerStallMs: 30_000, leaseDurationMs: 120_000 });
  const { orca } = observed(f);
  f.enqueue('network');
  const loop = f.make(orca);
  await pass(loop);
  const delays = [120_000, 300_000, 900_000];
  for (const [index, delayMs] of delays.entries()) {
    const messageId = orca.post('ctx_1', 'escalation', networkStop, { stopReason: 'error' });
    await pass(loop);
    const scheduled = f.ledger.queryEvents({ taskId: 'network' }).filter(e => e.eventType === 'execution.network_retry_scheduled');
    assert.equal(scheduled.length, index + 1);
    assert.deepEqual(scheduled.at(-1)?.payload, {
      dispatchId: 'ctx_1', messageId, attempt: index + 1, maxAttempts: 3, nextRetryAt: now + delayMs,
    });
    for (let elapsed = 60_000; elapsed < delayMs; elapsed += 60_000) {
      now += 60_000;
      await pass(loop);
      assert.equal(orca.sent.length, index);
      assert.equal(f.status('network').status, 'running');
    }
    now += 60_000;
    await pass(f.make(orca));
    assert.equal(orca.sent.length, index + 1);
    assert.match(orca.sent[index]!.body, /断点继续/);
    assert.equal(orca.sent[index]!.dispatchId, 'ctx_1');
    assert.equal(f.events('network').filter(e => e === 'execution.network_retry_sent').length, index + 1);
    assert.ok(!f.events('network').includes('decision.opened'));
  }
  orca.post('ctx_1', 'escalation', networkStop);
  await pass(loop);
  await pass(loop);
  assert.deepEqual(orca.stopped, []);
  assert.deepEqual((f.service.listDecisions({}) as unknown as { kind: string }[]).map(card => card.kind), ['worker_escalation']);
  assert.equal(orca.sent.length, 3);
});

test('new worker progress cancels pending network mail and resets the attempt budget', async t => {
  let now = Date.now() + 60_000;
  const f = fixture(t, { clock: () => now, networkRetryDelaysMs: [1000, 2000, 3000] });
  const { orca, setOutput } = observed(f);
  const loop = f.make(orca);
  f.enqueue('resume');
  await pass(loop);
  orca.post('ctx_1', 'escalation', networkStop);
  await pass(loop);
  now += 1000;
  await pass(loop);
  orca.post('ctx_1', 'escalation', networkStop);
  await pass(loop);
  setOutput('Compiled next module');
  now += 2000;
  await pass(loop);
  assert.equal(orca.sent.length, 1);
  orca.post('ctx_1', 'escalation', networkStop);
  await pass(loop);
  const scheduled = f.ledger.queryEvents({ taskId: 'resume' }).filter(e => e.eventType === 'execution.network_retry_scheduled');
  assert.deepEqual(scheduled.map(e => (e.payload as { attempt: number }).attempt), [1, 2, 1]);
  now += 1000;
  orca.post('ctx_1', 'escalation', networkStop + ' User location is not supported. HTTP 401');
  await pass(loop);
  assert.equal(orca.sent.length, 1);
  assert.deepEqual((f.service.listDecisions({}) as unknown as { kind: string }[]).map(card => card.kind), ['worker_escalation']);
});

test('unsuccessful network sends consume the retry budget and open one decision on the original mail', async t => {
  let now = Date.now() + 60_000;
  const f = fixture(t, { clock: () => now, networkRetryDelaysMs: [1000, 2000, 3000] });
  let attempts = 0;
  f.orca.sendToDispatch = async () => { attempts++; throw new Error('transport unavailable'); };
  const loop = f.make();
  f.enqueue('send-failure');
  await pass(loop);
  const messageId = f.orca.post('ctx_1', 'escalation', networkStop);
  await pass(loop);
  for (const ms of [1000, 2000, 3000, 4000]) {
    now += ms;
    await pass(loop);
  }
  assert.equal(attempts, 3);
  assert.equal(f.events('send-failure').filter(e => e === 'decision.opened').length, 1);
  assert.ok(!f.events('send-failure').includes('execution.network_retry_sent'));
  f.service.answerDecision('ask-' + messageId, { answer: 'continue' });
  await pass(loop);
  assert.equal(f.orca.replies[0]?.messageId, messageId);
});

test('diagnostic collection excludes prompt and tool echoes even if the terminal contains a warning', async () => {
  const sample = (role: string, type: string) => sampleWorker({
    async readWorkerOutput() {
      return { text: balanceWarning, transcript: { messages: [{ role, blocks: [{ type, text: balanceWarning }] }] } };
    },
  }, 'dispatch', {});
  assert.equal((await sample('user', 'text')).evidence, undefined);
  assert.equal((await sample('tool', 'text')).evidence, undefined);
  assert.equal((await sample('assistant', 'tool_result')).evidence, undefined);
  assert.deepEqual((await sample('system', 'text')).evidence, { fault: 'insufficient_balance' });
});

for (const body of ['HTTP 502', balanceWarning]) {
  test(`diagnostic collection keeps ${body} across waits, replies and replayed output`, async (t) => {
    const f = fixture(t);
    const { orca, rows, setOutput } = observed(f);
    const loop = f.make(orca);
    f.enqueue('collect');
    const read = () => readExecutionHealth(f.ledger, 'collect', Date.now() + 600_000)!;
    await pass(loop);
    setOutput('Compiled module A');
    await pass(loop);
    setOutput('Compiled module B');
    await pass(loop);
    const initial = read();
    assert.ok(initial.lastProgressAt);
    const check = () => {
      const current = read();
      assert.equal(current.health, 'model_failure');
      assert.equal(current.httpStatus, body === balanceWarning ? null : 502);
      if (body === balanceWarning) assert.equal(current.failureClass, 'insufficient_balance');
      assert.equal(current.lastProgress, initial.lastProgress);
      assert.equal(current.lastProgressAt, initial.lastProgressAt);
    };
    const id = orca.post('ctx_1', 'escalation', body);
    f.advance(460_000);
    await pass(loop);
    check();
    assert.ok(read().lastHeartbeatAt);
    f.service.answerDecision('ask-' + id, { answer: 'continue' });
    await pass(loop);
    assert.equal(orca.replies.length, 1);
    check();
    await pass(loop);
    check();
    rows.set('ctx_1', { updatedAt: Date.now(), activity: 'working' });
    for (const output of ['Compiled module B', 'Compiled module A', '[12:30:01] Compiled module B',
      'Error: build failed', 'Tests not passed', '测试未通过', 'Waiting for user', '']) {
      setOutput(output);
      await pass(loop);
      check();
    }
    setOutput('Compiled module C');
    f.advance(1);
    await pass(loop);
    assert.equal(read().health, 'progressing');
    assert.equal(read().failureClass, null);
    assert.equal(read().httpStatus, null);
    assert.ok(read().lastProgressAt! > initial.lastProgressAt);
    assert.deepEqual(orca.stopped, []);
    assert.equal(orca.authorStarts().length, 1);
  });
}

test('diagnostic collection recognizes standalone terminal balance errors without retaining warning text', async (t) => {
  const f = fixture(t);
  const { orca, rows, setOutput } = observed(f);
  const loop = f.make(orca);
  f.enqueue('terminal');
  const read = () => f.service.getTask('terminal').executionHealth!;
  await pass(loop);
  setOutput('Compiled first module');
  await pass(loop);
  const first = read();
  assert.ok(first.lastProgressAt);
  rows.set('ctx_1', { updatedAt: 500, activity: 'working' });
  await pass(loop);
  assert.deepEqual(read(), first);
  for (const text of ['Insufficient account balance', 'Order payment: ' + balanceWarning,
    '> ' + balanceWarning, 'Payment failed\n' + balanceWarning]) {
    setOutput(text);
    await pass(loop);
    assert.deepEqual(read(), first);
  }
  setOutput(balanceWarning);
  await pass(loop);
  assert.equal(read().health, 'model_failure');
  assert.equal(read().failureClass, 'insufficient_balance');
  assert.equal(read().httpStatus, null);
  assert.equal(read().lastProgressAt, first.lastProgressAt);
  assert.ok(!JSON.stringify(f.ledger.queryEvents()).includes(balanceWarning));
  assert.deepEqual(orca.stopped, []);
  setOutput('Compiled second module');
  await pass(loop);
  assert.equal(read().health, 'progressing');
  assert.equal(read().failureClass, null);
});

for (const pending of [false, true]) {
  test(`incrementing receipt clock keeps failure evidence inside the execution (pending=${pending})`, async (t) => {
    let now = 1_700_000_000_000;
    const f = fixture(t, { clock: () => ++now });
    const { orca } = observed(f);
    const loop = f.make(orca);
    const taskId = 'timed-balance';
    f.enqueue(taskId, 'p1', {}, 0);
    await pass(loop);
    if (pending) {
      orca.post('ctx_1', 'question', 'Which option?');
      await pass(loop);
    }
    orca.post('ctx_1', 'worker_done', balanceWarning, { outcome: 'failed' });
    await pass(loop);
    const receipt = f.ledger.queryEvents({ taskId }).filter(e => e.eventType === 'autopilot.message_received').at(-1)!;
    const row = f.ledger.db.prepare("SELECT finished_at, failure_class FROM executions WHERE dispatch_id='ctx_1'").get()!;
    const health = readExecutionHealth(f.ledger, taskId, now)!;
    assert.equal(row.failure_class, 'model_failure');
    assert.equal(receipt.ts, row.finished_at, `received=${receipt.ts}, finished=${row.finished_at}, diagnosis=${health.failureClass}`);
    assert.equal(health.failureClass, 'insufficient_balance');
    assert.equal(health.health, 'model_failure');
    assert.equal(health.current, false);

    // A different fault after settlement or from another token must not replace the original diagnosis.
    for (const [id, ts, token] of [
      ['late', receipt.ts + 1, health.fencingToken],
      ['old', receipt.ts, health.fencingToken - 1],
    ] as const) {
      f.ledger.appendEvent({ ts, taskId, fencingToken: token, entityType: 'orca_message', entityId: id,
        eventType: 'autopilot.message_received',
        payload: { dispatchId: 'ctx_1', type: 'worker_done', outcome: 'failed', body: 'HTTP 502' } });
      assert.deepEqual(readExecutionHealth(f.ledger, taskId, now + 10), health);
    }
  });
}

test('legacy activity without scoped evidence stays unknown despite a pre-start balance report', async (t) => {
  let now = 1_700_000_000_000;
  const f = fixture(t, { clock: () => ++now });
  const taskId = 'legacy-evidence';
  f.enqueue(taskId);
  await pass(f.make());
  const row = f.ledger.db.prepare("SELECT started_at FROM executions WHERE dispatch_id='ctx_1'").get()!;
  const initial = readExecutionHealth(f.ledger, taskId, now)!;
  assert.equal(initial.health, 'unknown');
  assert.equal(initial.failureClass, null);
  f.ledger.appendEvent({ ts: Number(row.started_at) - 1, taskId, fencingToken: initial.fencingToken,
    entityType: 'orca_message', entityId: 'before', eventType: 'autopilot.message_received',
    payload: { dispatchId: 'ctx_1', type: 'worker_done', outcome: 'failed', body: balanceWarning } });
  f.ledger.appendEvent({ ts: now, taskId, fencingToken: initial.fencingToken, entityType: 'execution',
    entityId: initial.executionId!, eventType: 'execution.progress', payload: { dispatchId: 'ctx_1', fingerprint: 'legacy' } });
  assert.deepEqual(readExecutionHealth(f.ledger, taskId, now), initial);
});

test('diagnostic collection classifies failed balance reports without changing the execution failure class', async (t) => {
  const f = fixture(t);
  const { orca } = observed(f);
  const loop = f.make(orca);
  f.enqueue('failed-balance', 'p1', {}, 0);
  await pass(loop);
  orca.post('ctx_1', 'worker_done', balanceWarning, { outcome: 'failed' });
  await pass(loop);
  const health = f.service.getTask('failed-balance').executionHealth!;
  assert.equal(health.health, 'model_failure');
  assert.equal(health.failureClass, 'insufficient_balance');
  assert.equal(health.httpStatus, null);
  assert.equal(f.ledger.db.prepare("SELECT failure_class FROM executions WHERE dispatch_id='ctx_1'").get()?.failure_class,
    'model_failure');
});

test('a stalled worker is fenced, cooled and retried after restart without spending a rework', async (t) => {
  assert.equal(readAutopilotConfig({}).workerStallMs, 1_200_000);
  assert.throws(() => readAutopilotConfig({ KERNEL_AUTOPILOT_WORKER_STALL_MS: '0' }));
  const thresholds = readAutopilotConfig({ KERNEL_MAX_CONSECUTIVE_RECONCILE_LOST: '4', KERNEL_PLANNER_MAX_STALL_RETRIES: '5' });
  assert.equal(thresholds.maxConsecutiveReconcileLost, 4);
  assert.equal(thresholds.plannerMaxStallRetries, 5);
  const f = fixture(t, { workerStallMs: 10_000 });
  const { orca } = observed(f);
  f.enqueue('stall');
  const loop = f.make(orca);
  await pass(loop);
  await pass(loop);
  f.advance(11_000);
  await pass(f.make(orca));
  assert.deepEqual(orca.stopped, ['ctx_1']);
  assert.deepEqual(orca.released, ['ctx_1']);
  assert.deepEqual(orca.authorStarts().map((start) => start.agent), ['codex', 'claude']);
  assert.equal(f.status('stall').reworkCount, 0);
  assert.equal(f.ledger.db.prepare("SELECT failure_class FROM executions WHERE dispatch_id='ctx_1'").get()?.failure_class, 'stalled');
  const change = f.ledger.queryEvents({ taskId: 'stall' }).find((event) => event.eventType === 'routing.provider_switched');
  assert.equal((change?.payload as { reason: string }).reason, 'stalled');
});

test('reading stale health is inert and late reports cannot replace the watchdog replacement', async (t) => {
  const f = fixture(t, { workerStallMs: 10_000 });
  const { orca, setOutput } = observed(f);
  f.enqueue('health');
  const loop = f.make(orca);
  await pass(loop);
  setOutput('Compiled first module');
  await pass(loop);
  const first = f.service.getTask('health').executionHealth!;
  assert.equal(first.dispatchId, 'ctx_1');
  assert.ok(first.lastProgressAt);
  const snapshot = f.ledger.queryEvents();
  const stale = readExecutionHealth(f.ledger, 'health', first.lastProgressAt + 10_000, 10_000)!;
  assert.equal(stale.health, 'report_stale');
  assert.deepEqual(f.service.listTasks({ compact: true })[0]?.executionHealth, first);
  assert.deepEqual(f.ledger.queryEvents(), snapshot);
  assert.deepEqual(orca.stopped, []);
  assert.deepEqual(orca.released, []);
  assert.equal(orca.authorStarts().length, 1);
  assert.equal(f.status('health').status, 'running');

  f.advance(11_000);
  await pass(loop);
  assert.deepEqual(orca.stopped, ['ctx_1']);
  assert.deepEqual(orca.released, ['ctx_1']);
  assert.equal(orca.authorStarts().length, 2);
  setOutput('Compiled replacement module');
  await pass(loop);
  const now = Date.now() + 12_000;
  const current = readExecutionHealth(f.ledger, 'health', now, 10_000)!;
  assert.equal(current.dispatchId, 'ctx_2');
  assert.ok(current.fencingToken > first.fencingToken);
  assert.equal(current.health, 'progressing');
  assert.ok(current.lastProgressAt! > first.lastProgressAt);
  f.ledger.appendEvent({ ts: now, taskId: 'health', fencingToken: first.fencingToken,
    entityType: 'orca_message', entityId: 'late', eventType: 'autopilot.message_received',
    payload: { dispatchId: first.dispatchId, type: 'worker_done', outcome: 'failed', body: 'HTTP 401' } });
  assert.deepEqual(readExecutionHealth(f.ledger, 'health', now, 10_000), current);
});

test('output, activity, human waits and pending answers each protect an otherwise idle worker', async (t) => {
  const f = fixture(t, { workerStallMs: 10_000 });
  const { orca, rows, setOutput } = observed(f);
  const loop = f.make(orca);
  f.enqueue('live');
  await pass(loop);
  await pass(loop);
  for (const change of [{}, { lastActivityAt: 42 }, { waitingOnHuman: true }, { state: 'waiting_on_human' }, {}]) {
    if (!rows.size) setOutput('build stage two');
    rows.set('ctx_1', change);
    f.advance(12_000);
    await pass(loop);
  }
  const id = orca.post('ctx_1', 'question', 'Proceed?');
  f.advance(12_000);
  await pass(loop);
  f.advance(12_000);
  await pass(loop);
  f.service.answerDecision('ask-' + id, { answer: 'yes' });
  await pass(loop);
  await pass(loop);
  assert.equal(orca.replies.length, 1);
  assert.deepEqual(orca.stopped, []);
  assert.equal(f.status('live').status, 'running');
  assert.ok(!JSON.stringify(f.ledger.queryEvents()).includes('build stage two'));
});

test('a new completion wins over the stall deadline and a failed stop never launches a second writer', async (t) => {
  const f = fixture(t, { workerStallMs: 10_000 });
  const { orca } = observed(f);
  orca.stopWorker = async () => { throw new Error('unconfirmed'); };
  const loop = f.make(orca);
  f.enqueue('safe');
  await pass(loop);
  await pass(loop);
  f.advance(12_000);
  await pass(loop);
  assert.equal(orca.authorStarts().length, 1);
  assert.equal(f.status('safe').status, 'running');
  orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
  orca.post('ctx_1', 'worker_done', 'finished');
  await pass(loop);
  assert.equal(f.status('safe').verdict, 'verified');
});

test('checkProgress skips stopWorker when strict pre-stop inbox peek reports incomplete history', async (t) => {
  const f = fixture(t, { workerStallMs: 10_000 });
  const { orca } = observed(f);
  const errors: unknown[] = [];
  const peekCalls: Array<{ runId: string; strict: boolean | undefined }> = [];
  let inboxIncomplete = true;
  const basePeek = orca.peekRunMessages.bind(orca);
  orca.peekRunMessages = async (runId = '', options?: { strict?: boolean }) => {
    peekCalls.push({ runId, strict: options?.strict });
    if (inboxIncomplete) {
      if (options?.strict) {
        throw new OrcaCommandError('inbox_incomplete', 'Orca inbox reached max limit=800 without covering older unread mail');
      }
      // Non-strict collect() sees a degraded partial window that hides a waiting question.
      return [];
    }
    return basePeek();
  };

  const loop = f.make(orca, { onError: (error) => errors.push(error) });
  f.enqueue('wait-question');
  await pass(loop);
  await pass(loop);

  // Worker has an unread question hidden behind deep unread history when stall threshold passes.
  const qId = orca.post('ctx_1', 'question', 'Need operator answer before continuing');
  f.advance(12_000);
  await pass(loop);

  assert.ok(peekCalls.some((call) => call.runId === 'run_1' && call.strict === true),
    'Expected checkProgress to call peekRunMessages with strict: true before stopWorker');
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof OrcaCommandError && errors[0].code === 'inbox_incomplete');
  assert.deepEqual(orca.stopped, [], 'Incomplete inbox peek must never stop a live worker');
  assert.equal(f.status('wait-question').status, 'running');

  // Once inbox recovery succeeds on a later pass, the waiting question is delivered normally.
  inboxIncomplete = false;
  await pass(loop);
  assert.deepEqual(orca.stopped, []);
  const openCards = f.service.listDecisions({ status: 'open' }) as unknown as { id: string }[];
  assert.equal(openCards.some((card) => card.id === 'ask-' + qId), true);
});

function softClaude(f: ReturnType<typeof fixture>) {
  const modelSettingsPath = join(f.root, 'model-config.json');
  writeFileSync(modelSettingsPath, JSON.stringify({ roles: {
    backend: { agent: 'claude', model: 'opus' }, frontend: { agent: 'codex', model: 'astra', effort: 'high' },
  } }));
  return f.make(f.orca, { modelSettingsPath, router: { fallbackProviders: ['codex', 'claude', 'antigravity'] } });
}

test('model-config soft route skips two cooldowns, while explicit provider and an exhausted list wait', async (t) => {
  const f = fixture(t);
  const loop = softClaude(f);
  const now = Date.now();
  for (const provider of ['codex', 'claude', 'antigravity']) {
    recordProviderCooldown(f.ledger, provider, now + (provider === 'antigravity' ? 10_000 : 60_000), now);
  }
  f.enqueue('soft', 'p1', { model: 'opus' });
  f.enqueue('hard', 'p2', { provider: 'claude' });
  await pass(loop);
  assert.equal(f.orca.starts.length, 0);
  f.advance(11_000);
  await pass(loop);
  assert.equal(f.orca.starts.length, 1);
  assert.equal(f.orca.starts[0]?.agent, 'antigravity');
  assert.equal(f.orca.starts[0]?.model, undefined);
  assert.equal(f.status('hard').status, 'queued');
});

test('model-config rework after a startup circuit uses the healthy fallback model', async (t) => {
  const f = fixture(t);
  const loop = softClaude(f);
  f.enqueue('circuit');
  await pass(loop);
  f.orca.post('ctx_1', 'escalation', 'startup menu', { stopReason: 'start-blocked' });
  await pass(loop);
  const [card] = f.service.listDecisions({}) as unknown as { id: string }[];
  f.service.answerDecision(card!.id, { answer: '再派一轮返工' });
  await pass(loop);
  assert.deepEqual(f.orca.authorStarts().map((r) => [r.agent, r.model]), [['claude', 'opus'], ['codex', 'astra']]);
  assert.equal(f.status('circuit').status, 'running');
  const change = f.ledger.queryEvents({ taskId: 'circuit' }).find((event) => event.eventType === 'routing.provider_switched');
  assert.deepEqual(change?.payload, { from: 'claude', to: 'codex', reason: 'auth_invalid',
    blocked: [{ provider: 'claude', reason: 'auth_invalid' }], routeSource: 'model_settings' });
});

test('an explicit HTTP 401 failure on a project route switches without an interactive decision', async (t) => {
  const f = fixture(t);
  const loop = f.make();
  f.enqueue('unauthorized', 'p2');
  await pass(loop);
  f.orca.post('ctx_1', 'worker_done', 'HTTP 401 Unauthorized', { outcome: 'failed' });
  await pass(loop);
  assert.deepEqual(f.orca.authorStarts().map((r) => r.agent), ['codex', 'claude']);
  assert.deepEqual(f.service.listDecisions({}), []);
});

test('a live worker reporting a provider 429 with no mail switches on the next poll', async (t) => {
  const f = fixture(t);
  const { orca, setOutput } = observed(f);
  const loop = softClaude(f);
  f.enqueue('limited');
  await pass(loop);
  setOutput('API Error: 429 Too Many Requests');
  await pass(loop);
  assert.deepEqual(orca.authorStarts().map((r) => r.agent), ['claude', 'codex']);
  assert.equal(f.ledger.db.prepare("SELECT failure_class FROM executions WHERE dispatch_id='ctx_1'").get()?.failure_class, 'rate_limited');
});

test('a rework handoff persists immediately and successor completion verifies exactly once after restart', async (t) => {
  const f = fixture(t);
  const { orca, rows } = observed(f);
  const loop = f.make(orca);
  f.enqueue('follow');
  await pass(loop);
  const send = orca.sendToDispatch.bind(orca);
  orca.sendToDispatch = async (...args) => {
    rows.set('ctx_1', { liveness: 'exited', handedOnTo: 'ctx_next' });
    return send(...args);
  };
  orca.commit('ctx_1', { 'src/app.mjs': baseSource + '\n' });
  orca.post('ctx_1', 'worker_done', 'first');
  await pass(loop);
  assert.equal(f.ledger.db.prepare("SELECT dispatch_id FROM executions WHERE task_id='follow'").get()?.dispatch_id, 'ctx_next');
  orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
  orca.post('ctx_next', 'worker_done', 'second');
  const restarted = f.make(orca);
  await pass(restarted);
  await pass(restarted);
  assert.equal(f.status('follow').verdict, 'verified');
  assert.equal(f.events('follow').filter((s) => s === 'execution.handed_on').length, 1);
  assert.equal(f.events('follow').filter((s) => s === 'task.completed').length, 1);
  assert.equal(orca.released.filter((id) => id === 'ctx_next').length, 1);
});

test('multi-hop handoff handles earlier questions, intermediate replies and successor failure only once', async (t) => {
  const f = fixture(t);
  const { orca, rows } = observed(f);
  const loop = f.make(orca);
  f.enqueue('chain');
  await pass(loop);
  rows.set('ctx_1', { handedOnTo: 'ctx_mid' });
  rows.set('ctx_mid', { handedOnTo: 'ctx_end' });
  const first = orca.post('ctx_1', 'question', 'One?');
  const second = orca.post('ctx_mid', 'question', 'Two?');
  await pass(loop);
  for (const id of [first, second]) f.service.answerDecision('ask-' + id, { answer: 'yes' });
  await pass(loop);
  assert.deepEqual(orca.replies.map((r) => r.messageId).sort(), [first, second]);
  orca.post('ctx_end', 'worker_done', 'HTTP 429', { outcome: 'failed' });
  await pass(loop);
  await pass(loop);
  assert.deepEqual(orca.stopped, ['ctx_end']);
  assert.equal(orca.authorStarts().length, 2);
  assert.equal(f.events('chain').filter((s) => s === 'execution.handed_on').length, 2);
  assert.equal(f.events('chain').filter((s) => s === 'autopilot.message_received').length, 3);
});

test('cyclic, excessive and cross-run handoffs never retarget the execution', async (t) => {
  const f = fixture(t);
  const { orca, rows } = observed(f);
  const loop = f.make(orca);
  f.enqueue('invalid');
  await pass(loop);
  rows.set('ctx_1', { handedOnTo: 'ctx_2' });
  rows.set('ctx_2', { handedOnTo: 'ctx_1' });
  await pass(loop);
  rows.set('ctx_2', { runId: 'other' });
  await pass(loop);
  for (let i = 2; i <= 10; i++) rows.set('ctx_' + i, { handedOnTo: 'ctx_' + (i + 1) });
  await pass(loop);
  assert.equal(f.ledger.db.prepare("SELECT dispatch_id FROM executions WHERE task_id='invalid'").get()?.dispatch_id, 'ctx_1');
  assert.deepEqual(orca.stopped, []);
});

test('reviewer peeks follow a live handoff to the final settlement', async (t) => {
  const f = fixture(t);
  const { orca, rows } = observed(f);
  rows.set('original', { handedOnTo: 'replacement' });
  orca.post('replacement', 'worker_done', REVIEW_MARKER + 'APPROVE');
  const event = await waitForDispatchSettlement(orca, 'run_1', 'original', 1000);
  assert.equal(event?.dispatchId, 'replacement');
});

test('worker activity changes count as progress but a ticking relative age and old 429 output do not', async (t) => {
  const f = fixture(t, { workerStallMs: 10_000 });
  const { rows, orca, setOutput } = observed(f);
  f.enqueue('ages');
  const loop = f.make(orca);
  await pass(loop);
  setOutput('HTTP 429 Too Many Requests\nCompiling...');
  rows.set('ctx_1', { activity: 'working', lastActivity: '2026-12-14T10:38:00Z' });
  await pass(loop);
  for (const update of [
    { activity: 'working', lastActivity: '2026-12-14T10:38:12Z' },
    { activity: 'working', lastActivity: '1m ago' },
    { activity: 'waiting_on_human', lastActivity: '2m ago' },
    { activity: 'waiting_on_human', lastActivity: '3m ago' },
    { activity: 'working', lastActivity: '4m ago' },
  ]) {
    rows.set('ctx_1', update);
    f.advance(update.lastActivity === '3m ago' ? 1_000 : 12_000);
    await pass(loop);
    assert.deepEqual(orca.stopped, []);
  }
  rows.set('ctx_1', { activity: 'working', lastActivity: '5m ago' });
  f.advance(12_000);
  await pass(loop);
  assert.deepEqual(orca.stopped, ['ctx_1']);
  assert.equal(f.ledger.db.prepare("SELECT failure_class FROM executions WHERE dispatch_id='ctx_1'").get()?.failure_class, 'stalled');
});

for (const tamper of [false, true]) {
  test('host worktree ' + (tamper ? 'blocks old test changes before acceptance' : 'keeps routing after a project move and delivers the verified OID'), async (t) => {
    const f = fixture(t);
    const original = join(f.root, 'host');
    git(f.root, 'clone', '--quiet', f.repo, original);
    const remote = Object.assign(new FakeOrca(original, f.root), {
      async worktreeBranch(selector: string) { return git(selector.split('::')[1]!, 'branch', '--show-current'); },
    });
    let checks = 0;
    const pilot = f.make(f.orca, {
      targets: new Map([['win-local', { orca: remote, mailboxWorktree: 'id:mail', host: {
        ...(process.platform === 'win32' ? {} : { reviewExchange: { exchange: f.root, distro: 'Ubuntu' } }),
        async inspect(): Promise<never> { throw new Error('unexpected inspection'); },
        async accept(repo, commit, commands) {
          checks++;
          assert.equal(git(repo, 'rev-parse', 'HEAD'), commit);
          return commands.map((c) => ({ file: c.file, args: [...c.args!], cwd: '.', exitCode: 0, timedOut: false,
            stdoutTail: '', stderrTail: '' }));
        },
      } }]]),
      projectOrigins: new Map([['p1', { repoPath: original, gitDir: join(original, '.git') }]]),
      reviewerProviders: ['grok', 'antigravity', 'claude'], reviewerExclude: [],
    });
    f.service.updateProjectTarget('p1', { execution_environment: 'win-local', orca_repo: 'id:repo-1' });
    f.enqueue('host', 'p1', { provider: 'codex' }, 0);
    await pass(pilot);
    assert.equal(remote.starts[0]?.baseBranch, f.baseCommit);
    assert.equal(remote.starts[0]?.repo, 'id:repo-1');
    f.service.updateProjectTarget('p1', { execution_environment: 'wsl-local' });
    const commit = remote.commit('ctx_1', { 'src/app.mjs': fixedSource, ...(tamper ? { 'tests/app.test.mjs': '' } : {}) });
    remote.post('ctx_1', 'worker_done', 'COMMIT=' + commit);
    await pass(pilot);
    assert.equal(checks, tamper ? 0 : 1);
    assert.equal(f.status('host').verdict, tamper ? 'falsified' : 'verified');
    assert.equal(f.orca.starts.length, 0);
    assert.equal(git(original, 'rev-parse', 'main'), f.baseCommit);
    assert.equal(git(original, 'status', '--porcelain'), '');
    if (!tamper) {
      assert.equal(remote.starts[1]?.agent, 'antigravity');
      if (process.platform !== 'win32') assert.match(remote.starts[1]!.spec!, /\\\\wsl\.localhost\\Ubuntu\\/);
      assert.ok(remote.paths.every(file => !existsSync(dirname(file))));
      assert.equal(git(original, 'rev-parse', 'kernel/host'), commit);
    }
  });
}

test('default-off same-provider fallback records 502/quota cooldowns and never invokes the author provider', async (t) => {
  const f = fixture(t, { reviewerProviders: ['claude', 'antigravity', 'codex'] });
  f.orca.reviewReplies.set('claude', { type: 'escalation', subject: '502', body: 'status 502 Bad Gateway' });
  f.orca.reviewReplies.set('codex', { type: 'escalation', subject: 'Quota', body: 'insufficient_quota' });
  f.enqueue('no-self-review', 'p1', { provider: 'antigravity' });
  const autopilot = f.make();
  await pass(autopilot);
  assert.equal(f.orca.authorStarts()[0]?.agent, 'antigravity');
  const commit = f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
  f.orca.post('ctx_1', 'worker_done', `COMMIT=${commit}`);
  await pass(autopilot);
  assert.deepEqual(f.status('no-self-review'), { status: 'needs_decision', reworkCount: 0, verdict: 'unverified' });
  assert.deepEqual(f.orca.starts.filter((start) => start.taskId.includes('#review#')).map((start) => start.agent), ['claude', 'codex']);
  assert.notEqual(providerCooldownUntil(f.ledger, 'claude'), null);
  assert.notEqual(providerCooldownUntil(f.ledger, 'codex'), null);

  // Subsequent task with claude & codex already cooling immediately yields unverified without calling antigravity.
  f.enqueue('no-self-review-2', 'p2', { provider: 'antigravity' });
  await pass(autopilot);
  const secondDispatch = `ctx_${f.orca.starts.findIndex((start) => start.taskId === 'no-self-review-2') + 1}`;
  const commit2 = f.orca.commit(secondDispatch, { 'src/app.mjs': fixedSource });
  f.orca.post(secondDispatch, 'worker_done', `COMMIT=${commit2}`);
  await pass(autopilot);
  assert.deepEqual(f.status('no-self-review-2'), { status: 'needs_decision', reworkCount: 0, verdict: 'unverified' });
  assert.deepEqual(f.orca.starts.filter((start) => start.taskId.startsWith('no-self-review-2#review#')), []);
});

test('opt-in same-provider fallback strictly prefers healthy cross-model reviewers first', async (t) => {
  const f = fixture(t, {
    reviewerProviders: ['claude', 'antigravity', 'codex'],
    allowSameProviderReviewFallback: true,
  });
  f.enqueue('prefer-cross', 'p1', { provider: 'antigravity' });
  const autopilot = f.make();
  await pass(autopilot);
  const commit = f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
  f.orca.post('ctx_1', 'worker_done', `COMMIT=${commit}`);
  await pass(autopilot);
  assert.deepEqual(f.status('prefer-cross'), { status: 'done', reworkCount: 0, verdict: 'verified' });
  const reviews = f.orca.starts.filter((start) => start.taskId.includes('#review#'));
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0]!.agent, 'claude');
  assert.equal(reviews[0]!.taskId, `prefer-cross#review#${commit}#claude`);
  const dispatched = f.ledger.queryEvents({ taskId: 'prefer-cross' })
    .find((event) => event.eventType === 'verify.review_dispatched')!.payload as Record<string, unknown>;
  assert.equal(dispatched.reviewer, 'claude');
  assert.equal(dispatched.sameProviderFallback, false);
  const completed = f.ledger.queryEvents({ taskId: 'prefer-cross' })
    .find((event) => event.eventType === 'task.completed')!.payload as Record<string, unknown>;
  assert.equal(completed.reviewer, 'claude');
  assert.doesNotMatch(String(completed.review), /同源应急审查/);
});

test('opt-in same-provider fallback cools down 502/quota reviewers and falls back to an isolated read-only session for approve and reject', async (t) => {
  const f = fixture(t, {
    reviewerProviders: ['claude', 'antigravity', 'codex'],
    allowSameProviderReviewFallback: true,
    cooldownMs: { quota: 3_600_000, rateLimit: 600_000, circuit: 3_600_000 },
  });
  const resetIso = new Date(Date.now() + 6 * 3_600_000).toISOString();
  f.orca.reviewReplies.set('claude', { type: 'escalation', subject: 'Upstream 502', body: 'API Error: 502 Bad Gateway (api_error)' });
  f.orca.reviewReplies.set('codex', { type: 'escalation', subject: 'Quota', body: `You've hit your usage limit. Resets at ${resetIso}` });
  const autopilot = f.make();

  // First task: claude hits 502, codex hits usage limit -> both cooled down, falls back to isolated antigravity (APPROVE).
  f.enqueue('fallback-approve', 'p1', { provider: 'antigravity' });
  await pass(autopilot);
  const approveCommit = f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
  f.orca.post('ctx_1', 'worker_done', `COMMIT=${approveCommit}`);
  await pass(autopilot);

  assert.deepEqual(f.status('fallback-approve'), { status: 'done', reworkCount: 0, verdict: 'verified' });
  const firstReviews = f.orca.starts.filter((start) => start.taskId.startsWith('fallback-approve#review#'));
  assert.deepEqual(firstReviews.map((start) => start.agent), ['claude', 'codex', 'antigravity']);
  const selfReview = firstReviews[2]!;
  assert.equal(selfReview.taskId, `fallback-approve#review#${approveCommit}#antigravity#same-provider-fallback`);
  assert.match(f.orca.briefs.get(selfReview)!, /异构审查器全不可用的同源应急审查/);
  assert.match(f.orca.briefs.get(selfReview)!, /不得偏袒|严禁偏袒/);

  const claudeUntil = providerCooldownUntil(f.ledger, 'claude');
  const codexUntil = providerCooldownUntil(f.ledger, 'codex');
  assert.notEqual(claudeUntil, null);
  assert.equal(codexUntil, Date.parse(resetIso));

  const dispatchedEvents = f.ledger.queryEvents({ taskId: 'fallback-approve' })
    .filter((event) => event.eventType === 'verify.review_dispatched')
    .map((event) => event.payload as Record<string, unknown>);
  assert.deepEqual(dispatchedEvents.map((event) => [event.reviewer, event.sameProviderFallback]), [
    ['claude', false], ['codex', false], ['antigravity', true],
  ]);
  const completed = f.ledger.queryEvents({ taskId: 'fallback-approve' })
    .find((event) => event.eventType === 'task.completed')!.payload as Record<string, unknown>;
  assert.equal(completed.reviewer, 'antigravity');
  assert.ok(String(completed.review).startsWith('[同源应急审查：异构审查器全不可用，由独立只读 antigravity 会话执行]\n'));

  // Second task: claude & codex are already cooled down -> skips directly to same-provider fallback (REJECT).
  f.orca.reviewDecision = 'REJECT';
  f.enqueue('fallback-reject', 'p2', { provider: 'antigravity' }, 0);
  await pass(autopilot);
  const rejectDispatch = `ctx_${f.orca.starts.findIndex((start) => start.taskId === 'fallback-reject') + 1}`;
  const rejectCommit = f.orca.commit(rejectDispatch, { 'src/app.mjs': fixedSource });
  f.orca.post(rejectDispatch, 'worker_done', `COMMIT=${rejectCommit}`);
  await pass(autopilot);

  assert.deepEqual(f.status('fallback-reject'), { status: 'needs_decision', reworkCount: 0, verdict: 'falsified' });
  const secondReviews = f.orca.starts.filter((start) => start.taskId.startsWith('fallback-reject#review#'));
  assert.deepEqual(secondReviews.map((start) => start.agent), ['antigravity']);
  assert.equal(secondReviews[0]!.taskId, `fallback-reject#review#${rejectCommit}#antigravity#same-provider-fallback`);
  const verdictPayload = f.ledger.queryEvents({ taskId: 'fallback-reject' })
    .find((event) => event.eventType === 'task.verdict_recorded')!.payload as { evidence: { review: { summary?: string; status: string } } };
  assert.equal(verdictPayload.evidence.review.status, 'rejected');
  assert.ok(verdictPayload.evidence.review.summary?.startsWith('[同源应急审查：异构审查器全不可用，由独立只读 antigravity 会话执行]\n'));
  const [card] = f.service.listDecisions({}) as unknown as { taskId: string; contextMd: string }[];
  assert.equal(card?.taskId, 'fallback-reject');
  assert.ok(card?.contextMd.includes('[同源应急审查：异构审查器全不可用，由独立只读 antigravity 会话执行]'));
});

test('opt-in same-provider fallback still strictly excludes grok as reviewer and fallback', async (t) => {
  const f = fixture(t, {
    reviewerProviders: ['grok', 'claude', 'antigravity', 'codex'],
    reviewerExclude: [],
    allowSameProviderReviewFallback: true,
  });
  const now = Date.now();
  for (const provider of ['claude', 'antigravity', 'codex']) {
    recordProviderCooldown(f.ledger, provider, now + 3_600_000, now);
  }
  f.enqueue('grok-author', 'p1', { provider: 'grok', model: 'grok-code' });
  const autopilot = f.make();
  await pass(autopilot);
  assert.equal(f.orca.authorStarts()[0]?.agent, 'grok');
  const commit = f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
  f.orca.post('ctx_1', 'worker_done', `COMMIT=${commit}`);
  await pass(autopilot);
  assert.deepEqual(f.status('grok-author'), { status: 'needs_decision', reworkCount: 0, verdict: 'unverified' });
  assert.deepEqual(f.orca.starts.filter((start) => start.taskId.includes('#review#')), []);
});

test('reviewer upstream 5xx applies 15m -> 30m -> 60m exponential backoff and resets after a successful review', async (t) => {
  let now = 1_700_000_000_000;
  const f = fixture(t, {
    reviewerProviders: ['claude', 'antigravity'],
    allowSameProviderReviewFallback: false,
    clock: () => now,
  });
  f.orca.reviewReplies.set('claude', { type: 'escalation', subject: 'Upstream 502', body: 'API Error: 502 Bad Gateway (api_error)' });
  const autopilot = f.make();

  const runTask = async (id: string, projectId: string) => {
    f.enqueue(id, projectId, { provider: 'codex' });
    await pass(autopilot);
    const dispatch = `ctx_${f.orca.starts.findIndex((start) => start.taskId === id) + 1}`;
    const commit = f.orca.commit(dispatch, { 'src/app.mjs': fixedSource });
    f.orca.post(dispatch, 'worker_done', `COMMIT=${commit}`);
    await pass(autopilot);
  };

  // Failure 1 -> 15m cooldown (900_000ms)
  await runTask('backoff-1', 'p1');
  assert.equal(providerCooldownUntil(f.ledger, 'claude', now), now + 15 * 60_000);

  // Advance past 15m cooldown -> Failure 2 -> 30m cooldown (1_800_000ms)
  now += 16 * 60_000;
  await runTask('backoff-2', 'p2');
  assert.equal(providerCooldownUntil(f.ledger, 'claude', now), now + 30 * 60_000);

  // Advance past 30m cooldown -> Failure 3 -> 60m cooldown (3_600_000ms)
  now += 31 * 60_000;
  await runTask('backoff-3', 'p1');
  assert.equal(providerCooldownUntil(f.ledger, 'claude', now), now + 60 * 60_000);

  // Advance past 60m cooldown -> claude recovers and approves review -> counter resets!
  now += 61 * 60_000;
  f.orca.reviewReplies.delete('claude');
  await runTask('backoff-ok', 'p2');
  const completedOk = f.ledger.queryEvents({ taskId: 'backoff-ok' })
    .find((event) => event.eventType === 'task.completed')!.payload as Record<string, unknown>;
  assert.equal(completedOk.reviewer, 'claude');

  // Next 502 failure starts back at 15m!
  now += 5 * 60_000;
  f.orca.reviewReplies.set('claude', { type: 'escalation', subject: 'Upstream 503', body: '503 Service Unavailable' });
  await runTask('backoff-reset', 'p1');
  assert.equal(providerCooldownUntil(f.ledger, 'claude', now), now + 15 * 60_000);
});

test('task verifyProfile defaults to standard and skips second-model review with audit trail when set to fast', async (t) => {
  const f = fixture(t, { reviewerProviders: ['claude', 'antigravity'] });
  const autopilot = f.make(f.orca, { policyStore: new PolicyStore(undefined, parsePolicy({ blastRadius: { enabled: false } })) });

  // Default / invalid verifyProfile -> standard (runs reviewer).
  f.enqueue('profile-std', 'p1', { provider: 'codex', verifyProfile: 'invalid-value' });
  await pass(autopilot);
  f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
  f.orca.post('ctx_1', 'worker_done', 'done');
  await pass(autopilot);
  assert.deepEqual(f.status('profile-std'), { status: 'done', reworkCount: 0, verdict: 'verified' });
  assert.equal(f.orca.starts.filter((s) => s.taskId.startsWith('profile-std#review#')).length, 1);
  const stdCompleted = f.ledger.queryEvents({ taskId: 'profile-std' })
    .find((event) => event.eventType === 'task.completed')!.payload as Record<string, unknown>;
  assert.equal(stdCompleted.verifyProfile, 'standard');

  // Explicit verifyProfile: 'fast' -> skips second-model review, still runs deterministic gates, audits verifyProfile='fast'.
  f.enqueue('profile-fast', 'p2', { provider: 'codex', verifyProfile: 'fast' });
  await pass(autopilot);
  const fastDispatch = `ctx_${f.orca.starts.findIndex((s) => s.taskId === 'profile-fast') + 1}`;
  f.orca.commit(fastDispatch, { 'src/app.mjs': fixedSource });
  f.orca.post(fastDispatch, 'worker_done', 'done');
  await pass(autopilot);
  assert.deepEqual(f.status('profile-fast'), { status: 'done', reworkCount: 0, verdict: 'verified' });
  assert.equal(f.orca.starts.filter((s) => s.taskId.startsWith('profile-fast#review#')).length, 0);
  const fastVerdict = f.ledger.queryEvents({ taskId: 'profile-fast' })
    .find((event) => event.eventType === 'task.verdict_recorded')!.payload as { evidence: { verifyProfile?: string } };
  assert.equal(fastVerdict.evidence.verifyProfile, 'fast');
  const fastCompleted = f.ledger.queryEvents({ taskId: 'profile-fast' })
    .find((event) => event.eventType === 'task.completed')!.payload as Record<string, unknown>;
  assert.equal(fastCompleted.verifyProfile, 'fast');
});

test('autopilot automatically prunes superseded and done wsl-local ak-<uuid>-<att> worktrees while keeping git branches',
  { skip: process.platform === 'win32' }, async (t) => {
    const f = fixture(t, { reviewerProviders: ['claude', 'antigravity'] });
    const autopilot = f.make();
    const taskId = '11111111-2222-3333-4444-555555555555';

    // First attempt fails -> queued for rework.
    f.enqueue(taskId, 'p1', { provider: 'codex', verifyProfile: 'fast' }, 2);
    await pass(autopilot);
    const firstPath = f.orca.worktrees.get('ctx_1')!;
    assert.ok(existsSync(firstPath));
    f.orca.post('ctx_1', 'worker_done', 'failed attempt', { outcome: 'failed' });
    await pass(autopilot);

    // Second attempt starts -> supersedes attempt 1 worktree and prunes it while keeping branch!
    await pass(autopilot);
    const secondDispatch = `ctx_${f.orca.starts.findIndex((s, i) => i > 0 && s.taskId === taskId) + 1}`;
    const secondPath = f.orca.worktrees.get(secondDispatch)!;
    assert.equal(existsSync(firstPath), false);
    assert.equal(existsSync(secondPath), true);
    assert.ok(git(f.repo, 'branch', '--list', `ak-${taskId}-1`).includes(`ak-${taskId}-1`));

    // Second attempt succeeds -> task becomes done -> prunes second worktree while keeping its branch!
    f.orca.commit(secondDispatch, { 'src/app.mjs': fixedSource });
    f.orca.post(secondDispatch, 'worker_done', 'done');
    await pass(autopilot);
    assert.deepEqual(f.status(taskId), { status: 'done', reworkCount: 1, verdict: 'verified' });
    assert.equal(existsSync(secondPath), false);
    assert.ok(git(f.repo, 'branch', '--list', `ak-${taskId}-3`).includes(`ak-${taskId}-3`));
    const prunedEvents = f.ledger.queryEvents({ taskId }).filter((e) => e.eventType === 'worktree.pruned');
    assert.equal(prunedEvents.length, 2);
  });

test('passes 90s default and configurable workerStartTimeoutMs when launching task workers', async (t) => {
  assert.equal(readAutopilotConfig({}).workerStartTimeoutMs, DEFAULT_WORKER_START_TIMEOUT_MS);
  assert.equal(DEFAULT_WORKER_START_TIMEOUT_MS, 90_000);
  assert.equal(readAutopilotConfig({ KERNEL_WORKER_START_TIMEOUT_MS: '120000' }).workerStartTimeoutMs, 120_000);
  assert.throws(() => readAutopilotConfig({ KERNEL_WORKER_START_TIMEOUT_MS: '500' }));

  const f = fixture(t);
  f.enqueue('default-timeout', 'p1');
  await pass(f.make());
  const defaultStart = f.orca.authorStarts().find((start) => start.taskId === 'default-timeout');
  assert.equal(defaultStart?.startTimeoutMs, 90_000);

  f.enqueue('custom-timeout', 'p2');
  await pass(f.make(f.orca, { workerStartTimeoutMs: 120_000 }));
  const customStart = f.orca.authorStarts().find((start) => start.taskId === 'custom-timeout');
  assert.equal(customStart?.startTimeoutMs, 120_000);
});

test('recovers a timed-out task worker launch via OrcaAdapter findWorker and transitions task to running', async (t) => {
  const f = fixture(t);
  f.enqueue('recover-timeout', 'p1');
  const expectedName = 'ak-recover-timeout-1';
  const worktreePath = join(f.root, 'wt', expectedName);
  git(f.repo, 'worktree', 'add', '--quiet', '-b', expectedName, worktreePath, 'main');
  const workspace = `repo-1::${worktreePath.replaceAll('\\', '/')}`;

  const seenCalls: { args: string[]; timeoutMs: number | undefined }[] = [];
  const runner: OrcaCommandRunner = {
    async run(args: readonly string[], options?: OrcaCommandOptions): Promise<OrcaRecord> {
      seenCalls.push({ args: [...args], timeoutMs: options?.timeoutMs });
      const cmd = args.slice(0, 2).join(' ');
      if (cmd === 'repo list') return { repos: [{ id: 'repo-1', path: f.repo }] };
      if (cmd === 'terminal create') return { terminal: { handle: 'term_mailbox' } };
      if (cmd === 'orchestration worker-start') {
        assert.equal(args[args.indexOf('--timeout-ms') + 1], '90000');
        assert.equal(options?.timeoutMs, 95_000);
        throw new OrcaCommandError('command_timeout', 'Orca orchestration worker-start failed (command_timeout)', { timedOut: true });
      }
      if (cmd === 'orchestration worker-list') {
        assert.equal(args[args.indexOf('--limit') + 1], '100');
        assert.equal(options?.timeoutMs, 30_000);
        if (!args.includes('--cursor')) {
          return {
            workers: [{ dispatchId: 'ctx_unrelated', workspace: 'repo-1::/tmp/ak-other-1', state: 'ready', liveness: 'live' }],
            nextCursor: 'cursor-page-2',
          };
        }
        assert.equal(args[args.indexOf('--cursor') + 1], 'cursor-page-2');
        return {
          workers: [{ dispatchId: 'ctx_recovered_live', workspace, state: 'ready', liveness: 'live' }],
        };
      }
      if (cmd === 'orchestration worker-show') {
        assert.equal(args[args.indexOf('--dispatch') + 1], 'ctx_recovered_live');
        assert.equal(options?.timeoutMs, 30_000);
        return { dispatchId: 'ctx_recovered_live', runId: 'run_recovered', workspace, state: 'ready', liveness: 'live' };
      }
      if (cmd === 'orchestration check') return { messages: [] };
      throw new Error(`Unexpected Orca command: ${args.join(' ')}`);
    },
  };

  const adapter = new OrcaAdapter({ runner, mailboxWorktree: 'current', retryDelayMs: 0, pollIntervalMs: 1 });
  const autopilot = f.make(adapter);
  await pass(autopilot);

  assert.equal(f.status('recover-timeout').status, 'running');
  const execution = f.ledger.db.prepare(
    'SELECT dispatch_id AS dispatchId, orca_run_id AS runId, worktree_path AS worktreePath, status FROM executions WHERE task_id = ? ORDER BY fencing_token DESC LIMIT 1',
  ).get('recover-timeout') as { dispatchId: string; runId: string; worktreePath: string; status: string };
  assert.equal(execution.status, 'running');
  assert.equal(execution.dispatchId, 'ctx_recovered_live');
  assert.equal(execution.runId, 'run_recovered');
  assert.equal(execution.worktreePath, worktreePath.replaceAll('\\', '/'));
  assert.ok(seenCalls.some((c) => c.args.slice(0, 2).join(' ') === 'orchestration worker-list'));
});

test('adopts a live outcome-unknown worker after lease reclaim instead of launching a duplicate', async (t) => {
  const f = fixture(t, { leaseDurationMs: 60_000, reviewerProviders: ['claude', 'antigravity'] });
  f.enqueue('adopt-live', 'p1', { provider: 'codex', verifyProfile: 'fast' });

  const orphanPath = join(f.root, 'wt', 'ak-adopt-live-1');
  let startCalls = 0;
  const queries: WorkerLookupQuery[] = [];
  let liveWorker: OrcaWorkerHandle | undefined;

  const orca: AutopilotOrca = {
    findRepoId: () => f.orca.findRepoId(),
    peekRunMessages: () => f.orca.peekRunMessages(),
    sendToDispatch: (d, s, b) => f.orca.sendToDispatch(d, s, b),
    replyToMessage: (m, b) => f.orca.replyToMessage(m, b),
    stopWorker: (d) => f.orca.stopWorker(d),
    releaseWorker: (d) => f.orca.releaseWorker(d),
    async startWorker(request: WorkerStartRequest): Promise<OrcaWorkerHandle> {
      if (request.taskId.includes('#review#')) return f.orca.startWorker(request);
      startCalls += 1;
      git(f.repo, 'worktree', 'add', '--quiet', '-b', request.name!, orphanPath, request.baseBranch!);
      f.orca.worktrees.set('ctx_orphan_1', orphanPath);
      liveWorker = {
        dispatchId: 'ctx_orphan_1',
        runId: 'run_1',
        requestId: undefined,
        terminalHandle: undefined,
        worktree: `repo-1::${orphanPath}`,
        state: 'ready',
        liveness: 'live',
      };
      throw new OrcaStartOutcomeUnknownError(request.taskId, undefined, undefined, undefined, new Error('timed out'));
    },
    async findWorker(query: WorkerLookupQuery): Promise<OrcaWorkerHandle | undefined> {
      queries.push(query);
      if (query.name === 'ak-adopt-live-1') return liveWorker;
      return undefined;
    },
  };

  const autopilot = f.make(orca);
  await pass(autopilot);
  assert.equal(startCalls, 1);
  assert.equal(f.status('adopt-live').status, 'claimed');

  // Lease expires and is reclaimed -> re-claimed under a new fencing token -> adopts live worker without calling startWorker again!
  f.advance(61_000);
  await pass(autopilot);
  assert.equal(startCalls, 1, 'must not spawn a second worker when the prior outcome-unknown worker is live');
  assert.equal(queries.length, 1);
  assert.equal(queries[0]!.name, 'ak-adopt-live-1');
  assert.equal(f.status('adopt-live').status, 'running');

  const execRows = f.ledger.db.prepare(
    'SELECT fencing_token AS token, status, dispatch_id AS dispatchId, orca_run_id AS runId FROM executions WHERE task_id = ? ORDER BY fencing_token ASC',
  ).all('adopt-live') as { token: number; status: string; dispatchId: string | null; runId: string | null }[];
  assert.equal(execRows.length, 2);
  assert.equal(execRows[0]!.status, 'adopted');
  assert.equal(execRows[0]!.dispatchId, null);
  assert.equal(execRows[1]!.status, 'running');
  assert.equal(execRows[1]!.dispatchId, 'ctx_orphan_1');
  assert.equal(execRows[1]!.runId, 'run_1');
  assert.ok(f.events('adopt-live').includes('execution.adopted'));

  // Adopted worker finishes -> autopilot collects worker_done and completes the task.
  const commit = f.orca.commit('ctx_orphan_1', { 'src/app.mjs': fixedSource });
  f.orca.post('ctx_orphan_1', 'worker_done', `COMMIT=${commit}`);
  await pass(autopilot);
  assert.deepEqual(f.status('adopt-live'), { status: 'done', reworkCount: 0, verdict: 'verified' });
  assert.equal(startCalls, 1);
  assert.equal(f.orca.briefs.size, 1);
  assert.match([...f.orca.briefs.values()][0]!, /Light review/);

  // When a prior outcome-unknown worker has already exited, autopilot does not adopt it and launches a new worker.
  f.enqueue('adopt-dead', 'p2', { provider: 'codex', verifyProfile: 'fast' });
  let deadStartCalls = 0;
  const deadOrca: AutopilotOrca = {
    findRepoId: () => f.orca.findRepoId(),
    peekRunMessages: () => f.orca.peekRunMessages(),
    sendToDispatch: (d, s, b) => f.orca.sendToDispatch(d, s, b),
    replyToMessage: (m, b) => f.orca.replyToMessage(m, b),
    stopWorker: (d) => f.orca.stopWorker(d),
    releaseWorker: (d) => f.orca.releaseWorker(d),
    async startWorker(request: WorkerStartRequest): Promise<OrcaWorkerHandle> {
      deadStartCalls += 1;
      if (deadStartCalls === 1) {
        throw new OrcaStartOutcomeUnknownError(request.taskId, undefined, undefined, undefined, new Error('timed out'));
      }
      return f.orca.startWorker(request);
    },
    async findWorker(query: WorkerLookupQuery): Promise<OrcaWorkerHandle | undefined> {
      if (query.name === 'ak-adopt-dead-1') {
        return {
          dispatchId: 'ctx_dead_1', runId: 'run_1', requestId: undefined, terminalHandle: undefined,
          worktree: `repo-1::${join(f.root, 'wt', 'ak-adopt-dead-1')}`, state: 'stopped', liveness: 'exited',
        };
      }
      return undefined;
    },
  };
  const deadLoop = f.make(deadOrca);
  await pass(deadLoop);
  assert.equal(deadStartCalls, 1);
  assert.equal(f.status('adopt-dead').status, 'claimed');
  f.advance(61_000);
  await pass(deadLoop);
  assert.equal(deadStartCalls, 2);
  assert.equal(f.status('adopt-dead').status, 'running');
  assert.ok(!f.events('adopt-dead').includes('execution.adopted'));
});

test('projectModels matches exact projectId first and falls back to case-insensitive and parenthesized display-name keys', (t) => {
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-model-settings-'));
  t.after(() => rmSync(root, { recursive: true }));
  const path = join(root, 'model-config.json');
  writeFileSync(path, JSON.stringify({
    version: 1,
    roles: {
      backend: { agent: 'codex', model: 'global-backend', effort: 'medium' },
      frontend: { agent: 'claude', model: 'global-frontend', effort: 'low' },
      council: [{ agent: 'claude', model: 'global-review', effort: 'high' }],
    },
    projectOverrides: {
      'exact-proj': { roles: { backend: { agent: 'codex', model: 'exact-model', effort: 'high' } } },
      '精确测试（exact-proj）': { roles: { backend: { agent: 'claude', model: 'legacy-shadowed' } } },
      '小灵 ERP（erp-ai-assistant）': { roles: { backend: { agent: 'antigravity', model: 'erp-model', effort: 'high' } } },
      'Demo Portal (demo-portal)': { roles: { frontend: { agent: 'codex', model: 'demo-fe', effort: 'medium' } } },
      'CaseProject': { roles: { backend: { agent: 'claude', model: 'case-model' } } },
      'legacy-prefix（旧展示名）': { roles: { backend: { agent: 'codex', model: 'prefix-model' } } },
    },
  }));
  const settings = readModelSettings(path);
  assert.equal(projectModels(settings, 'exact-proj').backend.model, 'exact-model');
  assert.equal(projectModels(settings, 'erp-ai-assistant').backend.model, 'erp-model');
  assert.equal(projectModels(settings, 'ERP-AI-ASSISTANT').backend.model, 'erp-model');
  assert.equal(projectModels(settings, 'demo-portal').frontend.model, 'demo-fe');
  assert.equal(projectModels(settings, 'caseproject').backend.model, 'case-model');
  assert.equal(projectModels(settings, 'legacy-prefix').backend.model, 'prefix-model');
  assert.equal(projectModels(settings, 'unmatched-proj').backend.model, 'global-backend');
});

test('respects council provider order without REVIEWER_POOL resorting and looks up fallback model/effort from council', async (t) => {
  const f = fixture(t, {
    reviewerProviders: ['claude', 'antigravity', 'codex'],
    router: { fallbackProviders: ['codex', 'claude', 'antigravity'] },
  });
  const modelSettingsPath = join(f.root, 'model-config.json');
  writeFileSync(modelSettingsPath, JSON.stringify({
    version: 1,
    roles: {
      backend: { agent: 'antigravity', model: 'agy-main', effort: 'high' },
      frontend: { agent: 'antigravity', model: 'agy-ui', effort: 'medium' },
      council: [
        { id: 'chair', agent: 'codex', model: 'codex-council', effort: 'high' },
        { id: 'second', agent: 'claude', model: 'claude-council', effort: 'low' },
      ],
    },
  }));
  const autopilot = f.make(f.orca, { modelSettingsPath });

  // 1) Author is antigravity -> council lists codex before claude -> must review with codex first (not claude).
  f.enqueue('council-order');
  await pass(autopilot);
  assert.equal(f.orca.authorStarts()[0]?.agent, 'antigravity');
  const commit = f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
  f.orca.post('ctx_1', 'worker_done', `COMMIT=${commit}`);
  await pass(autopilot);
  const reviews = f.orca.starts.filter((start) => start.taskId.startsWith('council-order#review#'));
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0]?.agent, 'codex');
  assert.equal(reviews[0]?.model, 'codex-council');
  assert.equal(reviews[0]?.effort, 'high');

  // 2) When antigravity is cooling, fallback to codex must recover model/effort from council.
  recordProviderCooldown(f.ledger, 'antigravity', Date.now() + 3_600_000);
  f.enqueue('council-fallback', 'p2');
  await pass(autopilot);
  const fallbackStart = f.orca.starts.find((start) => start.taskId === 'council-fallback');
  assert.equal(fallbackStart?.agent, 'codex');
  assert.equal(fallbackStart?.model, 'codex-council');
  assert.equal(fallbackStart?.effort, 'high');
});

test('fs.watch on modelSettingsPath debounces updates to wake Autopilot immediately and closes cleanly on stop', async (t) => {
  const f = fixture(t, { intervalMs: 60_000, modelSettingsWatchDebounceMs: 80 });
  const modelSettingsPath = join(f.root, 'model-config.json');
  // Start with invalid JSON so initial tick on start() cannot dispatch the queued task.
  writeFileSync(modelSettingsPath, '{invalid-json');
  f.enqueue('watch-wake', 'p1');
  const autopilot = f.make(f.orca, { modelSettingsPath });
  t.after(async () => { await autopilot.stop(); });
  autopilot.start();
  await delay(120);
  assert.equal(f.orca.starts.length, 0);

  // Rapidly write valid settings twice; debounced fs.watch should wake scheduling immediately without waiting 60s.
  const writeConfig = (model: string) => writeFileSync(modelSettingsPath, JSON.stringify({
    version: 1,
    roles: {
      backend: { agent: 'codex', model, effort: 'high' },
      frontend: { agent: 'claude', model: 'fe-model' },
      council: [{ agent: 'claude', model: 'rev-model' }],
    },
  }));
  writeConfig('model-v1');
  writeConfig('model-v2');

  const deadline = Date.now() + 4000;
  while (f.orca.starts.length === 0 && Date.now() < deadline) {
    await delay(40);
  }
  await autopilot.idle();
  assert.equal(f.orca.starts.length, 1);
  assert.equal(f.orca.starts[0]?.taskId, 'watch-wake');
  assert.equal(f.orca.starts[0]?.model, 'model-v2');

  // After stop(), watcher is closed and further file writes do not trigger dispatches.
  await autopilot.stop();
  f.enqueue('after-stop', 'p2');
  writeConfig('model-v3');
  await delay(250);
  assert.equal(f.orca.starts.filter((s) => s.taskId === 'after-stop').length, 0);
});

test('records the Orca effort fallback before retry and stores the effective effort on dispatch', async (t) => {
  const f = fixture(t);
  const modelSettingsPath = join(f.root, 'model-config.json');
  const route = { agent: 'antigravity', model: 'gemini-helium', effort: 'xhigh' };
  writeFileSync(modelSettingsPath, JSON.stringify({ version: 1, roles: { backend: route, frontend: route, council: [] } }));
  const efforts: string[] = [];
  const runner: OrcaCommandRunner = {
    async run(args) {
      switch (args.slice(0, 2).join(' ')) {
        case 'repo list': return { repos: [{ id: 'repo-1', path: f.repo }] };
        case 'terminal create': return { terminal: { handle: 'term_mailbox' } };
        case 'orchestration worker-start': {
          const effort = args[args.indexOf('--effort') + 1]!;
          assert.equal(args[args.indexOf('--model') + 1], route.model);
          efforts.push(effort);
          if (effort === 'xhigh') throw new OrcaCommandError('invalid_argument', 'Agent antigravity model gemini-helium does not support effort xhigh');
          assert.deepEqual(f.ledger.queryEvents({ taskId: 'effort-fallback' })
            .filter((event) => event.eventType === 'task.effort_downgraded').map((event) => event.payload), [{
            stage: 'dispatch', provider: 'antigravity', model: 'gemini-helium', from: 'xhigh', to: 'high',
            reason: 'Agent antigravity model gemini-helium does not support effort xhigh',
          }]);
          return { dispatchId: 'ctx_fallback', runId: 'run_fallback', workspace: `repo-1::${f.repo}`, state: 'ready' };
        }
        case 'orchestration check': return { messages: [] };
        default: throw new Error(`Unexpected Orca command: ${args.slice(0, 2).join(' ')}`);
      }
    },
  };
  f.enqueue('effort-fallback');
  await pass(f.make(new OrcaAdapter({ runner, mailboxWorktree: 'current' }), { modelSettingsPath }));
  assert.deepEqual(efforts, ['xhigh', 'high']);
  assert.equal(f.status('effort-fallback').status, 'running');
  const execution = f.ledger.db.prepare("SELECT json_extract(summary_json, '$.effort') AS effort FROM executions WHERE task_id = ?")
    .get('effort-fallback');
  assert.equal(execution?.effort, 'high');
  const dispatched = f.ledger.queryEvents({ taskId: 'effort-fallback' }).find((event) => event.eventType === 'task.dispatched');
  assert.equal((dispatched?.payload as { effort?: string })?.effort, 'high');
});

test('diagnoses worker-start --effort rejection with clear Chinese message and invalid_effort failure class', async (t) => {
  assert.equal(isInvalidEffortError("error: invalid value 'xhigh' for '--effort <EFFORT>'", 'xhigh'), true);
  assert.equal(isInvalidEffortError('Model does not support xhigh', 'xhigh'), true);
  assert.equal(isInvalidEffortError('ENOENT: orca executable not found', 'high'), false);

  const f = fixture(t);
  const modelSettingsPath = join(f.root, 'model-config.json');
  writeFileSync(modelSettingsPath, JSON.stringify({
    version: 1,
    roles: {
      backend: { agent: 'claude', model: 'claude-sonnet-4-6', effort: 'xhigh' },
      frontend: { agent: 'claude', model: 'claude-sonnet-4-6', effort: 'high' },
      council: [{ agent: 'codex', model: 'gpt-5.4', effort: 'high' }],
    },
  }));
  const failingOrca: AutopilotOrca = {
    findRepoId: () => f.orca.findRepoId(),
    peekRunMessages: () => f.orca.peekRunMessages(),
    sendToDispatch: (d, s, b) => f.orca.sendToDispatch(d, s, b),
    replyToMessage: (m, b) => f.orca.replyToMessage(m, b),
    stopWorker: (d) => f.orca.stopWorker(d),
    releaseWorker: (d) => f.orca.releaseWorker(d),
    async startWorker() {
      throw new OrcaCommandError('invalid_argument', "error: invalid value 'xhigh' for '--effort <EFFORT>': unsupported effort");
    },
  };
  const autopilot = f.make(failingOrca, { modelSettingsPath });
  f.enqueue('bad-effort');
  await pass(autopilot);

  assert.equal(f.status('bad-effort').status, 'needs_decision');
  const exec = f.ledger.db.prepare('SELECT failure_class, summary_json FROM executions WHERE task_id = ?').get('bad-effort') as
    { failure_class: string; summary_json: string };
  assert.equal(exec.failure_class, 'invalid_effort');
  assert.match(exec.summary_json, /--effort=xhigh/);
  const [card] = f.service.listDecisions({}) as unknown as { title: string; contextMd: string; question: string }[];
  assert.match(card!.title, /--effort/);
  assert.match(card!.contextMd, /非环境故障/);
  assert.match(card!.contextMd, /--effort=xhigh/);
  assert.match(card!.question, /effort/);
});

test('read-only research and opted-in contract work finish cleanly while dirty work must be committed', async t => {
  const f = fixture(t);
  f.enqueue('research', 'p1', { kind: 'research' });
  f.enqueue('contract', 'p2', { workflowMode: 'v0_direct', readOnly: true, allowNoRepoChanges: true });
  const autopilot = f.make();
  await pass(autopilot);
  for (const dispatch of f.orca.worktrees.keys()) f.orca.post(dispatch, 'worker_done', 'Findings recorded in the external handoff.');
  await pass(autopilot);
  for (const id of ['research', 'contract']) {
    assert.deepEqual(f.status(id), { status: 'done', reworkCount: 0, verdict: 'verified' });
  }
  assert.equal(f.orca.starts.length, 2);
  f.enqueue('dirty', 'p1', { kind: 'research' });
  await pass(autopilot);
  writeFileSync(join(f.orca.worktrees.get('ctx_3')!, 'uncommitted.txt'), 'not delivered');
  f.orca.post('ctx_3', 'worker_done', 'Findings.');
  await pass(autopilot);
  assert.equal(f.status('dirty').verdict, 'falsified');
});

test('low disk defers coding and verification, deduplicates the alert, and automatically resumes', async t => {
  const f = fixture(t);
  let freeGiB = 4;
  const autopilot = f.make(f.orca, { diskStat: () => ({ bsize: 1024 ** 2, bavail: freeGiB * 1024 }), maxPendingReview: 1 });
  const cards = () => f.ledger.db.prepare("SELECT status FROM decision_cards WHERE kind='low_disk_space'").all()
    .map(card => card.status);
  f.enqueue('disk-a');
  f.enqueue('disk-b', 'p2');
  assert.deepEqual((await pass(autopilot)).dispatched, []);
  assert.deepEqual((await pass(autopilot)).dispatched, []);
  assert.deepEqual(cards(), ['open']);
  const sent: string[] = [];
  const relay = new OutboxRelay(f.ledger.outbox, {}, { send: async m => { sent.push(m.body); } });
  relay.start();
  await new Promise<void>(resolve => setImmediate(resolve));
  await relay.stop();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /磁盘空间不足[\s\S]*请释放磁盘空间/);
  assert.match(String(f.ledger.outbox.list(['sent'], 1)[0]!.entityKey), /^system:disk:/);
  freeGiB = 5;
  assert.equal((await pass(autopilot)).dispatched.length, 2);
  assert.deepEqual(cards(), ['superseded']);
  const dispatch = String(f.ledger.db.prepare("SELECT dispatch_id FROM executions WHERE task_id='disk-a'").get()?.dispatch_id);
  const commit = f.orca.commit(dispatch, { 'src/app.mjs': fixedSource });
  f.orca.post(dispatch, 'worker_done', `Done. COMMIT=${commit}`);
  freeGiB = 4;
  await pass(autopilot);
  await pass(autopilot);
  assert.equal(f.status('disk-a').status, 'verifying');
  assert.deepEqual(cards(), ['superseded', 'open']);
  freeGiB = 6;
  await pass(autopilot);
  assert.equal(f.status('disk-a').status, 'done');
  assert.deepEqual(cards(), ['superseded', 'superseded']);
});

test('ADR-17: Wave 0 -> Wave 1 inherits immutable verified headCommit, skips read-only zero-commit, and preserves Wave 2 join baseline', async (t) => {
  const f = fixture(t);
  f.ledger.db.prepare("UPDATE projects SET max_concurrency = 4 WHERE id = 'p1'").run();
  const autopilot = f.make(f.orca, { maxGlobalCoding: 4 });

  // 1. Wave 0 produces a verified commit with a shared contract file.
  f.enqueue('w0', 'p1', { goal: 'create shared schema', workflowMode: 'v1_standard' });
  f.service.enqueueTask({
    id: 'w1-a',
    projectId: 'p1',
    title: 'Wave 1A',
    spec: { kind: 'backend', goal: 'use shared schema A', acceptance: ['pass'], constraints: [] },
    dependsOn: ['w0'],
  });
  f.service.enqueueTask({
    id: 'w1-b',
    projectId: 'p1',
    title: 'Wave 1B',
    spec: { kind: 'backend', goal: 'use shared schema B', acceptance: ['pass'], constraints: [] },
    dependsOn: ['w0'],
  });
  f.service.enqueueTask({
    id: 'w2-join',
    projectId: 'p1',
    title: 'Wave 2 Join',
    spec: { kind: 'test', goal: 'integrate wave 1', acceptance: ['pass'], constraints: [], waveRole: 'join' },
    dependsOn: ['w1-a', 'w1-b'],
  });

  await pass(autopilot);
  assert.equal(f.orca.authorStarts().length, 1);
  assert.equal(f.orca.authorStarts()[0]!.taskId, 'w0');
  const w0Commit = f.orca.commit('ctx_1', {
    'src/app.mjs': fixedSource,
    'src/shared.mjs': 'export const SHARED_VERSION = 1;\n',
  });
  f.orca.post('ctx_1', 'worker_done', `Shared contract ready. COMMIT=${w0Commit}`);
  await pass(autopilot);
  assert.equal(f.status('w0').status, 'done');

  // Wave 1 tasks should now dispatch with baseBranch === w0Commit and already have src/shared.mjs on disk.
  await pass(autopilot);
  const w1Starts = f.orca.authorStarts().filter((s) => s.taskId === 'w1-a' || s.taskId === 'w1-b');
  assert.equal(w1Starts.length, 2);
  for (const start of w1Starts) {
    assert.equal(start.baseBranch, w0Commit);
    const execRow = f.ledger.db.prepare('SELECT base_commit AS baseCommit, worktree_path AS worktreePath FROM executions WHERE task_id = ?')
      .get(start.taskId) as { baseCommit: string; worktreePath: string };
    assert.equal(execRow.baseCommit, w0Commit);
    assert.equal(existsSync(join(execRow.worktreePath, 'src', 'shared.mjs')), true);
    const dispatchEvent = f.ledger.queryEvents({ taskId: start.taskId }).find((e) => e.eventType === 'task.dispatched')!;
    const payload = dispatchEvent.payload as { inheritedFromTaskId?: string; inheritedCommit?: string; baseCommit?: string };
    assert.equal(payload.inheritedFromTaskId, 'w0');
    assert.equal(payload.inheritedCommit, w0Commit);
    assert.equal(payload.baseCommit, w0Commit);
  }

  // Complete both Wave 1 tasks so Wave 2 join (2 upstreams) dispatches without overriding its baseline.
  for (const id of ['w1-a', 'w1-b']) {
    const dispatchId = String(f.ledger.db.prepare('SELECT dispatch_id FROM executions WHERE task_id = ?').get(id)?.dispatch_id);
    const commit = f.orca.commit(dispatchId, { [`src/${id}.mjs`]: `export const id = "${id}";\n` });
    f.orca.post(dispatchId, 'worker_done', `Done ${id}. COMMIT=${commit}`);
  }
  await pass(autopilot);
  await pass(autopilot);
  assert.equal(f.status('w1-a').status, 'done');
  assert.equal(f.status('w1-b').status, 'done');

  const w2Start = f.orca.authorStarts().find((s) => s.taskId === 'w2-join');
  assert.ok(w2Start);
  assert.equal(w2Start.baseBranch, 'main');
  const w2Dispatch = f.ledger.queryEvents({ taskId: 'w2-join' }).find((e) => e.eventType === 'task.dispatched')!;
  assert.equal((w2Dispatch.payload as { inheritedCommit?: string }).inheritedCommit, undefined);

  // 2. Read-only zero-commit Wave 0 must NOT trigger headCommit inheritance.
  f.enqueue('ro-w0', 'p2', { kind: 'research', goal: 'read only analysis' });
  f.service.enqueueTask({
    id: 'ro-w1',
    projectId: 'p2',
    title: 'After Read-Only Wave 0',
    spec: { kind: 'backend', goal: 'implement', acceptance: ['pass'], constraints: [] },
    dependsOn: ['ro-w0'],
  });
  await pass(autopilot);
  const roDispatch = String(f.ledger.db.prepare("SELECT dispatch_id FROM executions WHERE task_id = 'ro-w0'").get()?.dispatch_id);
  f.orca.post(roDispatch, 'worker_done', 'Read-only findings complete.');
  await pass(autopilot);
  assert.equal(f.status('ro-w0').status, 'done');

  await pass(autopilot);
  const roW1Start = f.orca.authorStarts().find((s) => s.taskId === 'ro-w1');
  assert.ok(roW1Start);
  assert.equal(roW1Start.baseBranch, 'main');
  const roW1Dispatch = f.ledger.queryEvents({ taskId: 'ro-w1' }).find((e) => e.eventType === 'task.dispatched')!;
  assert.equal((roW1Dispatch.payload as { inheritedCommit?: string }).inheritedCommit, undefined);
});

test('a failed receipt is retried after card insertion aborts, and skipped re-review gets a usable replacement', async t => {
  const errors: unknown[] = [];
  const f = fixture(t, { onError: error => errors.push(error) });
  const autopilot = f.make();
  f.enqueue('receipt', 'p1', {}, 0);
  await pass(autopilot);
  const db = f.ledger.db;
  db.exec(`CREATE TEMP TRIGGER reject_card BEFORE INSERT ON decision_cards
    BEGIN SELECT RAISE(ABORT, 'simulated crash'); END`);
  f.orca.post('ctx_1', 'worker_done', 'could not implement', { outcome: 'failed' });
  await pass(autopilot);
  assert.ok(errors.some(e => String(e).includes('simulated crash')), String(errors));
  assert.equal(f.status('receipt').status, 'running');
  assert.equal(f.events('receipt').includes('autopilot.message_received'), false);
  assert.equal(f.ledger.outbox.list(['pending'], 10).length, 0);
  db.exec('DROP TRIGGER reject_card');
  await pass(autopilot);
  assert.equal(f.status('receipt').status, 'needs_decision');
  assert.equal(f.events('receipt').filter(e => e === 'autopilot.message_received').length, 1);
  const first = db.prepare("SELECT id FROM decision_cards WHERE status='open'").get()!;
  db.exec(`UPDATE decision_cards SET options_json='["重跑审查","结案为失败"]';
    UPDATE executions SET worktree_path=NULL`);
  f.service.answerDecision(String(first.id), { answer: '1' });
  await pass(autopilot);
  await pass(autopilot);
  const cards = db.prepare("SELECT id,question,options_json FROM decision_cards WHERE status='open'").all();
  assert.equal(cards.length, 1);
  assert.notEqual(cards[0]!.id, first.id);
  assert.match(String(cards[0]!.question), /证据/);
  assert.deepEqual(JSON.parse(String(cards[0]!.options_json)), ['再派一轮返工', '结案为失败']);
  assert.equal(f.ledger.outbox.list(['pending'], 10).filter(r => r.eventType === 'decision.opened').length, 2);
  f.service.answerDecision(String(cards[0]!.id), { answer: '2' });
  await pass(autopilot);
  assert.equal(f.status('receipt').status, 'failed');
});

test('persistent dispatch configuration failures notify once per task and reason across ticks and restarts', async t => {
  const f = fixture(t);
  f.ledger.db.exec('UPDATE projects SET contract_json=NULL');
  f.enqueue('contract');
  const pilot = f.make();
  await pass(pilot);
  await pass(pilot);
  await pass(f.make());
  assert.equal(f.orca.starts.length, 0);
  assert.deepEqual(f.ledger.outbox.list(['pending'], 10).map(r => r.eventType), ['autopilot.dispatch_blocked']);
  const sent: string[] = [];
  const relay = new OutboxRelay(f.ledger.outbox, {}, { send: async m => { sent.push(m.body); } });
  relay.start();
  await new Promise<void>(resolve => setImmediate(resolve));
  await relay.stop();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /contract[\s\S]*project_contract_missing/);
});

test('parallel dispatch waits retain audit events without notifying the outbox', async t => {
  const f = fixture(t, { maxGlobalCoding: 4, maxPerProvider: 1 });
  const pilot = f.make();
  const locks = { resourceLocks: ['db:shared'] };
  f.enqueue('active', 'p1', locks);
  f.enqueue('waiting-lock', 'p2', locks);
  f.enqueue('waiting-slot', 'p2');
  assert.deepEqual((await pass(pilot)).dispatched, ['active']);
  assert.deepEqual((await pass(pilot)).dispatched, []);
  const waits = f.ledger.queryEvents().filter(e => e.eventType === 'autopilot.dispatch_blocked');
  assert.deepEqual(waits.map(e => (e.payload as { reason: string }).reason).sort(),
    ['provider_concurrency', 'resource_conflict']);
  assert.equal(f.ledger.outbox.summary().pendingCount, 0);
});

test('ADR-23 parses JSON, retains legacy refusals and fails closed on malformed findings', () => {
  const reply = (body: string) => parseReviewReply({ id: 'msg', dispatchId: 'worker', type: 'worker_done',
    stopReason: undefined, subject: 'Review', body, payload: { outcome: 'succeeded' } });
  const findings = [{ severity: 'HIGH', category: 'nitpick', summary: 'Naming' }];
  const body = JSON.stringify({ verdict: 'reject', summary: 'Review', findings });
  assert.deepEqual(reply(body), { decision: 'reject', summary: 'Review', findings });
  const block = '```json\n' + body + '\n```';
  assert.deepEqual(reply('Report\n' + block + '\nEnd'), reply(body));
  assert.deepEqual(reply('```\n' + body + '\n```'), reply(body));
  assert.equal(reply('Report\n' + block + '\n' + block).decision, 'unavailable');
  assert.equal(reply('Report\n' + body).decision, 'unavailable');
  const example = 'Example\n' + block.replace('reject', 'approve');
  assert.equal(reply('REVIEW_DECISION=REJECT\n' + example).decision, 'reject');
  assert.equal(reply('reject\n' + example).decision, 'reject');
  assert.deepEqual(reply(`REVIEW_DECISION=REJECT\n${body}`), reply(body));
  assert.equal(reply('REVIEW_DECISION=REJECT\nNeeds work').decision, 'reject');
  assert.equal(reply('{"verdict":"reject","summary":"bad","findings":[{}]}').decision, 'reject');
  assert.equal(reply('{"verdict":"approve","summary":"bad","findings":[{}]}').decision, 'unavailable');
});

test('ADR-23 restores previous blockers and delta from verdict events, stops P1 oscillation before rework cap', async t => {
  const f = fixture(t);
  const autopilot = f.make();
  const findings = [{ severity: 'P1', category: 'bug', file: 'src/app.mjs', summary: 'Missing error handling' },
    { severity: 'P1', category: 'style', summary: 'Prefer shorter names' }];
  f.orca.reviewReplies.set('claude', { body: JSON.stringify({ verdict: 'reject', summary: 'Needs work', findings }) });
  f.enqueue('repeat', 'p1', { provider: 'codex', forceFullVerify: true }, 5);
  await pass(autopilot);
  const first = f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource, 'src/first.mjs': 'export const first = 1;' });
  f.orca.post('ctx_1', 'worker_done', `COMMIT=${first}`);
  await pass(autopilot);
  assert.equal(f.status('repeat').reworkCount, 1);
  const second = f.orca.commit('ctx_1', { 'src/second.mjs': 'export const second = 2;' });
  f.orca.post('ctx_1', 'worker_done', `COMMIT=${second}`);
  await pass(autopilot);
  const briefs = [...f.orca.briefs.entries()].filter(([start]) => start.taskId.includes('#review#')).map(([, text]) => text);
  assert.equal(briefs.length, 2);
  assert.match(briefs[0]!, /Full independent review/);
  assert.match(briefs[1]!, /Incremental re-review/);
  assert.ok(briefs[1]!.includes(first));
  assert.match(briefs[1]!, /Missing error handling/);
  assert.doesNotMatch(briefs[1]!, /Prefer shorter names|first\.mjs/);
  assert.match(briefs[1]!, /second\.mjs/);
  assert.deepEqual(f.status('repeat'), { status: 'needs_decision', verdict: 'falsified', reworkCount: 1 });
  assert.equal(f.events('repeat').filter(type => type === 'review_oscillation_detected').length, 1);
  const summary = f.service.listTasks({ compact: true }).find(task => task.id === 'repeat')!.verdictSummary as Record<string, unknown>;
  assert.equal(summary.tier, 'L2_full');
  assert.equal(summary.blockingCount, 1);
  assert.equal(summary.ceilingDowngradedCount, 1);
  const execution = f.ledger.db.prepare("SELECT summary_json FROM executions WHERE task_id='repeat'").get();
  assert.equal(JSON.parse(String(execution?.summary_json)).ceilingDowngradedCount, 1);
  const meta = JSON.parse(String(f.ledger.db.prepare("SELECT meta_json FROM step_token_usage WHERE stage='review'").get()?.meta_json));
  assert.equal(meta.reviewDepth, 'full');
  assert.equal(meta.advisoryCount, 1);
});

test('ADR-23 OPTION_REREVIEW after an empty rejection sends a nonempty baseline diff on the same commit', async t => {
  const f = fixture(t, { reviewerProviders: ['claude'] });
  const pilot = f.make();
  f.orca.reviewReplies.set('claude', { body: JSON.stringify({ verdict: 'reject', summary: 'Needs work', findings: [] }) });
  f.enqueue('again', 'p1', { provider: 'codex' }, 0);
  await pass(pilot);
  const head = f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
  f.orca.post('ctx_1', 'worker_done', 'COMMIT=' + head);
  await pass(pilot);
  assert.deepEqual(f.status('again'), { status: 'needs_decision', verdict: 'falsified', reworkCount: 0 });
  const card = f.ledger.db.prepare("SELECT id FROM decision_cards WHERE task_id='again' AND status='open'").get()!;
  f.orca.reviewReplies.clear();
  f.service.answerDecision(String(card.id), { answer: OPTION_REREVIEW });
  await pass(pilot);
  assert.deepEqual(f.status('again'), { status: 'done', verdict: 'verified', reworkCount: 0 });
  const briefs = [...f.orca.briefs.values()];
  assert.equal(briefs.length, 2);
  assert.match(briefs[1]!, /Baseline diff follows/);
  assert.match(briefs[1]!, /diff --git a\/src\/app\.mjs/);
  assert.ok(briefs[1]!.includes(head));
});

test('ADR-23 rewritten rework history never supplies the diff against a discarded candidate', async t => {
  const f = fixture(t, { reviewerProviders: ['claude'] });
  const pilot = f.make();
  f.orca.reviewDecision = 'REJECT';
  f.enqueue('rewrite', 'p1', { provider: 'codex' }, 3);
  await pass(pilot);
  const first = f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource, 'src/old.mjs': 'export const old = true;' });
  f.orca.post('ctx_1', 'worker_done', 'COMMIT=' + first);
  await pass(pilot);
  assert.equal(f.status('rewrite').reworkCount, 1);
  const worktree = f.orca.worktrees.get('ctx_1')!;
  git(worktree, 'rm', 'src/old.mjs');
  git(worktree, 'commit', '--amend', '--no-edit');
  f.orca.reviewDecision = 'APPROVE';
  f.orca.post('ctx_1', 'worker_done', 'COMMIT=' + git(worktree, 'rev-parse', 'HEAD'));
  await pass(pilot);
  assert.equal(f.status('rewrite').status, 'done');
  const briefs = [...f.orca.briefs.values()];
  assert.equal(briefs.length, 2);
  assert.match(briefs[1]!, /Baseline diff follows/);
  assert.match(briefs[1]!, /diff --git a\/src\/app\.mjs/);
  assert.doesNotMatch(briefs[1]!, /old\.mjs/);
});

test('ADR-23 full review skips same-provider fallback and retains the actual unavailable reason', async t => {
  const f = fixture(t, { reviewerProviders: ['claude', 'codex'], allowSameProviderReviewFallback: true });
  const pilot = f.make();
  f.orca.reviewReplies.set('claude', { type: 'escalation', body: 'Reviewer offline' });
  f.enqueue('offline', 'p1', { provider: 'codex', forceFullVerify: true });
  await pass(pilot);
  const head = f.orca.commit('ctx_1', { 'src/app.mjs': fixedSource });
  f.orca.post('ctx_1', 'worker_done', 'COMMIT=' + head);
  await pass(pilot);
  assert.equal(f.status('offline').verdict, 'unverified');
  assert.ok(f.events('offline').includes('verify.reviewer_unavailable'));
  assert.deepEqual(f.orca.starts.filter(s => s.taskId.includes('#review#')).map(s => s.agent), ['claude']);
  const row = f.ledger.db.prepare("SELECT verdict_evidence_json FROM tasks WHERE id='offline'").get();
  const evidence = JSON.parse(String(row?.verdict_evidence_json));
  assert.equal(evidence.reviewDepth, 'full');
  assert.match(evidence.review.summary, /Reviewer offline/);
});
test('ADR-25 readonly_fast prefers fast settings, falls back through regular providers and dispatches a concise scratch brief', async t => {
  const f = fixture(t);
  const spec = parseTaskSpec({ executionProfile: 'readonly_fast', kind: 'research' }, 'inspect');
  assert.deepEqual(chooseRoute(spec, null).route, {
    provider: 'antigravity', model: 'gemini-helium', effort: 'medium', source: 'default',
  });
  const fallback = chooseRoute(spec, null, { fallbackProviders: ['backup'],
    availability: provider => ({ allowed: provider === 'backup', reason: 'unavailable' }) });
  assert.equal(fallback.route?.provider, 'backup');
  assert.deepEqual(fallback.blocked.map(row => row.provider), ['antigravity', 'codex']);
  assert.throws(() => f.service.enqueueTask({ title: 'bad', spec: { executionProfile: 'invalid' } }), /executionProfile/);
  const modelSettingsPath = join(f.root, 'model-config.json');
  const normal = { agent: 'codex', model: 'regular' };
  writeFileSync(modelSettingsPath, JSON.stringify({ roles: { backend: normal, frontend: normal,
    fast: { agent: 'claude', model: 'quick', effort: 'low' } } }));
  f.service.enqueueTask({ id: 'read', title: 'inspect', spec });
  const pilot = f.make(f.orca, { projectIds: ['adhoc'], scratchRoot: f.root, modelSettingsPath,
    localEnvironment: process.platform === 'win32' ? 'win-native' : 'wsl-local' });
  assert.deepEqual((await pass(pilot)).dispatched, ['read']);
  const start = f.orca.starts[0]!;
  assert.deepEqual([start.agent, start.model, start.effort], ['claude', 'quick', 'low']);
  assert.match(start.spec!, /只读.*关键证据/);
  f.orca.post('ctx_1', 'worker_done', 'report');
  await pass(pilot);
  assert.equal(f.status('read').status, 'done');
  assert.equal(f.orca.starts.length, 1);
  await pilot.stop();
});
test('ADR-25 dispatch uses the checked-out warm path and falls back to new-top-level outside the pilot', async t => {
  const f = fixture(t);
  const policyStore = new PolicyStore(undefined, parsePolicy({ warmWorktreePool: { enabled: true, projects: { p1: { size: 1 } } } }));
  class WarmOrca extends FakeOrca {
    override async startWorker(request: WorkerStartRequest): Promise<OrcaWorkerHandle> {
      if (!request.worktree?.startsWith('path:')) return super.startWorker(request);
      this.starts.push(request);
      const path = request.worktree.slice(5);
      assert.equal(git(path, 'rev-parse', 'HEAD'), f.baseCommit);
      assert.equal(git(path, 'branch', '--show-current'), 'ak-warm-1');
      return { dispatchId: 'warm', runId: 'run', requestId: undefined, terminalHandle: undefined,
        worktree: 'repo-1::' + path, state: 'ready' };
    }
  }
  const orca = new WarmOrca(f.repo, f.root);
  const pilot = f.make(orca, { policyStore });
  try {
    await pass(pilot);
    f.enqueue('warm');
    f.enqueue('cold', 'p2');
    await pass(pilot);
    assert.equal(f.status('warm').status, 'running');
    assert.equal(f.status('cold').status, 'running');
    assert.match(orca.starts.find(r => r.taskId === 'warm')!.worktree!, /^path:/);
    assert.equal(orca.starts.find(r => r.taskId === 'cold')!.worktree, 'new-top-level');
  } finally { await pilot.stop(); }
});

test('ADR-25 queued additions retain the full goal and reach the worker beyond the original brief window', async t => {
  const f = fixture(t);
  const { IntakeGateway } = await import('../src/intake/gateway.js');
  const intake = new IntakeGateway(f.ledger, f.service);
  const pilot = f.make();
  try {
    const text = '修改按钮' + 'a'.repeat(7970);
    const { thread } = intake.receive({ text, projectId: 'p1' });
    await waitUntil(() => !!intake.detail(thread.id).thread.linkedTaskId, 'intake admission');
    const extra = '增加测试' + 'b'.repeat(80) + '仅改一处';
    const result = intake.receive({ threadId: thread.id, text: extra });
    const id = result.thread.linkedTaskId!;
    assert.equal(f.ledger.db.prepare("SELECT json_extract(spec_json,'$.goal') AS goal FROM tasks WHERE id=?")
      .get(id)?.goal, `[user] ${text}\n[user] ${extra}`);
    await pass(pilot);
    assert.ok(f.orca.starts.find(start => start.taskId === id)?.spec?.includes(extra));
  } finally { intake.close(); await pilot.stop(); }
});
