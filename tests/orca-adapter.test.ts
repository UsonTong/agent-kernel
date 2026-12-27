import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ExecFileOrcaCommandRunner, OrcaAdapter, OrcaCommandError, OrcaStartOutcomeUnknownError, OrcaUnavailableError,
  OrcaVersionMismatchError, OrcaWorkerBlockedError, type OrcaAdapterOptions, type OrcaCommandOptions,
  type OrcaCommandRunner, type OrcaRecord, type WorkerStartRequest,
} from '../src/index.js';

type Step = {
  command: string;
  reply: OrcaRecord | Error;
  inspect?: (args: readonly string[], options: OrcaCommandOptions | undefined) => void;
};

class ScriptedRunner implements OrcaCommandRunner {
  readonly calls: string[][] = [];

  constructor(private readonly steps: Step[]) {}

  async run(args: readonly string[], options?: OrcaCommandOptions): Promise<OrcaRecord> {
    this.calls.push([...args]);
    const step = this.steps.shift();
    assert.ok(step, `Unexpected Orca call: ${args.join(' ')}`);
    assert.equal(args.slice(0, args[0] === 'status' ? 1 : 2).join(' '), step.command);
    assert.equal(args.at(-1), '--json');
    step.inspect?.(args, options);
    if (step.reply instanceof Error) throw step.reply;
    return step.reply;
  }

  assertFinished(): void {
    assert.equal(this.steps.length, 0, 'Every expected Orca command must be called');
  }
}

const mailbox = { command: 'terminal create', reply: { terminal: { handle: 'term_mailbox' } } };
const worker = { dispatchId: 'ctx_target', runId: 'run_kernel', terminal: 'term_worker', workspace: 'id:repo::/worker', state: 'ready' };
const requestedWorker: WorkerStartRequest = {
  taskId: 'kernel-task', fencingToken: 12, agent: 'codex', spec: 'Implement the documented change.', worktree: 'new-top-level',
};

function adapterFor(steps: Step[], options: OrcaAdapterOptions = {}) {
  const runner = new ScriptedRunner(steps);
  return { runner, adapter: new OrcaAdapter({ runner, mailboxWorktree: 'current', retryDelayMs: 0, pollIntervalMs: 1, ...options }) };
}

function argument(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

function failedStart(data: OrcaRecord): OrcaCommandError {
  return new OrcaCommandError('transport_timeout', 'The start response was lost', {
    timedOut: true, response: { ok: false, error: { code: 'transport_timeout', data } },
  });
}

test('registers scratch folders without Git and reuses an existing Windows folder', async () => {
  const { adapter, runner } = adapterFor([
    { command: 'repo list', reply: { repos: [] } },
    { command: 'repo add', reply: {}, inspect: (args) => {
      assert.equal(argument(args, '--kind'), 'folder');
      assert.equal(argument(args, '--path'), 'D:/scratch/output');
    } },
    { command: 'repo list', reply: { repos: [{ id: 'folder-1', path: 'D:/scratch/output' }] } },
  ]);
  await adapter.registerFolder('D:/scratch/output');
  await adapter.registerFolder('d:\\scratch\\output');
  runner.assertFinished();
});

test('scratch cleanup hides only exact visible folder IDs and continues after an Orca failure', async () => {
  const { adapter, runner } = adapterFor([
    { command: 'repo list', reply: { repos: [
      { id: 'git', kind: 'git', path: 'D:/scratch/a' },
      { id: 'hidden', kind: 'folder', path: 'D:/scratch/a', hiddenAt: 42 },
      { id: 'sibling', kind: 'folder', path: 'D:/scratch/abc' },
      { id: 'first', kind: 'folder', path: 'D:/scratch/a' },
      { id: 'second', kind: 'folder', path: 'D:/scratch/b' },
    ] } },
    { command: 'repo hide', reply: new Error('unavailable') },
    { command: 'repo hide', reply: {} },
  ]);
  const errors: unknown[] = [];
  await adapter.hideScratchFolders(['d:\\SCRATCH\\a', 'D:/scratch/b'], error => errors.push(error));
  runner.assertFinished();
  assert.deepEqual(runner.calls.slice(1), ['first', 'second'].map(id => ['repo', 'hide', '--repo', 'id:' + id, '--json']));
  assert.equal(errors.length, 1);
});

test('probes ready runtime capabilities, enforces exact version and rejects unavailable runtime', async () => {
  const { adapter, runner } = adapterFor([{
    command: 'status',
    reply: { runtime: {
      state: 'ready', reachable: true, appVersion: '1.4.304', runtimeId: 'runtime-id', connectionState: 'connected',
      automaticUpdates: false, remoteUpdateSupport: { automatic: true }, capabilities: ['orchestration.replay-only-retry.v1'],
    } },
    inspect: (args) => assert.deepEqual(args, ['status', '--environment', 'wsl-kernel', '--json']),
  }], { environment: 'wsl-kernel', expectedVersion: '1.4.304', startRequestMode: 'caller-id' });
  assert.deepEqual(await adapter.probeCapabilities(), {
    appVersion: '1.4.304', runtimeId: 'runtime-id', connectionState: 'connected', automaticUpdates: false,
    remoteUpdateSupport: { automatic: true }, capabilities: ['orchestration.replay-only-retry.v1'], replayOnlyRetry: true,
  });
  runner.assertFinished();

  const versionMismatch = adapterFor([{
    command: 'status', reply: { runtime: { state: 'ready', reachable: true, appVersion: '1.4.305' } },
  }], { expectedVersion: '1.4.304' });
  await assert.rejects(versionMismatch.adapter.probeCapabilities(), (error) => error instanceof OrcaVersionMismatchError
    && error.expectedVersion === '1.4.304' && error.actualVersion === '1.4.305');
  const unreachable = adapterFor([{ command: 'status', reply: { runtime: { state: 'ready', reachable: false } } }]);
  await assert.rejects(unreachable.adapter.probeCapabilities(), OrcaUnavailableError);
  const notReady = adapterFor([{ command: 'status', reply: { runtime: { state: 'connecting', reachable: true } } }]);
  await assert.rejects(notReady.adapter.probeCapabilities(), OrcaUnavailableError);
});

test('execFile runner removes inherited ORCA variables and parses warned JSON and nonzero errors', async () => {
  const names = ['ORCA_TERMINAL_HANDLE', 'ORCA_ENVIRONMENT', 'ORCA_TEST_SCOPE', 'KERNEL_TEST_MARKER'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  for (const name of names) process.env[name] = name;
  const runner = new ExecFileOrcaCommandRunner(process.execPath);
  try {
    const result = await runner.run(['-e', `
      console.log('Warning: preliminary output');
      console.log(JSON.stringify({ ok: true, result: {
        leaked: Object.keys(process.env).filter((key) => key.startsWith('ORCA_')),
        marker: process.env.KERNEL_TEST_MARKER, message: 'brace } in a string'
      } }));
      console.log('Warning: trailing output');
    `]);
    assert.deepEqual(result, { leaked: [], marker: 'KERNEL_TEST_MARKER', message: 'brace } in a string' });
    await assert.rejects(runner.run(['-e', `
      console.log(JSON.stringify({ ok: false, error: { code: 'fixture_error', message: 'recorded failure' } }));
      process.exitCode = 7;
    `]), (error) => error instanceof OrcaCommandError && error.code === 'fixture_error' && error.failure.exitCode === 7);
    await assert.rejects(runner.run(['-e', `
      console.error('error: invalid_argument: Agent antigravity model gemini-helium does not support effort xhigh');
      process.exitCode = 1;
    `]), { code: 'invalid_argument', message: 'Agent antigravity model gemini-helium does not support effort xhigh' });
    await assert.rejects(runner.run(['-e', `
      console.error('Agent antigravity model gemini-helium does not support effort xhigh');
      process.exitCode = 1;
    `]), { code: 'command_failed', message: 'Agent antigravity model gemini-helium does not support effort xhigh' });
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('creates and caches one mailbox handle and explicitly closes the same handle', async () => {
  const { adapter, runner } = adapterFor([
    { ...mailbox, inspect: (args) => assert.deepEqual(args, [
      'terminal', 'create', '--worktree', 'current', '--title', 'test-mailbox', '--environment', 'wsl-kernel', '--json',
    ]) },
    { command: 'terminal close', reply: { closed: true }, inspect: (args) => assert.equal(argument(args, '--terminal'), 'term_mailbox') },
    { command: 'terminal create', reply: { terminal: { handle: 'term_recreated' } } },
  ], { mailboxTitle: 'test-mailbox', environment: 'wsl-kernel' });
  assert.deepEqual(await Promise.all([
    adapter.ensureMailboxTerminal('current'), adapter.ensureMailboxTerminal('current'),
  ]), ['term_mailbox', 'term_mailbox']);
  await assert.rejects(adapter.ensureMailboxTerminal('another-worktree'), { code: 'mailbox_worktree_changed' });
  await Promise.all([adapter.closeMailboxTerminal(), adapter.closeMailboxTerminal()]);
  assert.equal(await adapter.ensureMailboxTerminal('another-worktree'), 'term_recreated');
  runner.assertFinished();
});

test('rejects each inactive mailbox terminal state before adopting a handle', async () => {
  for (const state of [
    { orphaned: true }, { connected: false }, { writable: false },
    { exitCause: { kind: 'operator_close' } }, { paneRuntimeId: -1 },
  ]) {
    const terminal = { handle: 'term_stale', ...state };
    const { adapter, runner } = adapterFor([
      { command: 'terminal show', reply: { terminal } },
      { command: 'terminal show', reply: terminal },
      mailbox,
    ]);
    assert.equal(await adapter.adoptMailboxTerminal('current', 'term_stale'), false, JSON.stringify(state));
    assert.equal(await adapter.adoptMailboxTerminal('current', 'term_stale'), false, JSON.stringify(state));
    assert.equal(await adapter.ensureMailboxTerminal('current'), 'term_mailbox');
    runner.assertFinished();
  }
});

const inactiveMailbox = new OrcaCommandError('invalid_argument', 'The coordinator terminal has no stable pane identity.');
const replacementMailbox = { command: 'terminal create', reply: { terminal: { handle: 'term_replacement' } } };
const runMismatch = new OrcaCommandError('consumer_fenced', 'This caller is bound to Run run_new, not Run run_old. Nothing changed.');

test('cross-Run peek orders unread worker mail and remembers the mismatch until the mailbox closes', async () => {
  const payload = { taskId: 'task_old', dispatchId: 'ctx_old' };
  const inbox: Step = {
    command: 'orchestration inbox',
    inspect: (args) => assert.deepEqual(args, [
      'orchestration', 'inbox', '--terminal', 'run:run_old', '--limit', '100', '--full', '--json',
    ]),
    reply: { messages: [
      { id: 'done', type: 'worker_done', read: 0, sequence: 30, payload: JSON.stringify(payload) },
      { id: 'read', type: 'question', read: 1, handled: false, sequence: 25, payload },
      { id: 'status', type: 'status', read: 0, sequence: 24, payload },
      { id: 'answered', type: 'question', handled: true, sequence: 23, payload },
      { id: 'question', type: 'question', read: 0, sequence: 20, subject: 'Question', body: 'Body', payload },
      { id: 'malformed', type: 'worker_done', read: 0, sequence: 15, payload: '{invalid' },
      { id: 'escalation', type: 'escalation', handled: false, sequence: 10, payload },
    ] },
  };
  const { adapter, runner } = adapterFor([
    mailbox, { command: 'orchestration check', reply: runMismatch }, inbox, inbox,
    { command: 'terminal close', reply: {} }, replacementMailbox,
    { command: 'orchestration check', reply: { messages: [] },
      inspect: (args) => assert.equal(argument(args, '--terminal'), 'term_replacement') },
  ]);
  const events = await adapter.peekRunMessages('run_old');
  assert.deepEqual(events.map(({ id }) => id), ['escalation', 'question', 'done']);
  assert.deepEqual(events[2]?.payload, payload);
  assert.equal(events[1]?.subject, 'Question');
  assert.equal(events[1]?.body, 'Body');
  assert.deepEqual(await adapter.peekRunMessages('run_old'), events);
  await adapter.closeMailboxTerminal();
  assert.deepEqual(await adapter.peekRunMessages('run_old'), []);
  runner.assertFinished();
});

test('cross-Run poll retries inbox until its dispatch appears and reverses rows without a sequence', async () => {
  const other = { id: 'other', type: 'worker_done', read: 0, payload: { dispatchId: 'ctx_other' } };
  const target = (id: string) => ({ id, type: 'question', read: 0, payload: { dispatchId: 'ctx_target' } });
  const { adapter, runner } = adapterFor([
    mailbox,
    { command: 'orchestration check', reply: runMismatch, inspect: (args) => assert.ok(args.includes('--wait')) },
    { command: 'orchestration inbox', reply: { messages: [other] } },
    { command: 'orchestration inbox', reply: { messages: [target('newest'), other, target('oldest')] } },
  ]);
  assert.deepEqual((await adapter.pollEvents('run_old', 'ctx_target', 500)).map(({ id }) => id), ['oldest', 'newest']);
  runner.assertFinished();
});

test('ambiguous Run mismatch results are surfaced without retry', async () => {
  for (const failure of [{ timedOut: true }, { response: { ok: true } }]) {
    const error = new OrcaCommandError(runMismatch.code, runMismatch.message, failure);
    const { adapter, runner } = adapterFor([mailbox, { command: 'orchestration check', reply: error }]);
    await assert.rejects(adapter.peekRunMessages('run_old'), error);
    runner.assertFinished();
  }
});

test('reply recovers the inactive mailbox and answers a different Run through a temporary coordinator', async () => {
  const { adapter, runner } = adapterFor([
    mailbox, { command: 'orchestration reply', reply: inactiveMailbox }, replacementMailbox,
    { command: 'orchestration reply', reply: runMismatch },
    { command: 'terminal create', reply: { terminal: { handle: 'term_temporary' } } },
    { command: 'orchestration run-use', reply: {}, inspect: (args) => assert.deepEqual(args, [
      'orchestration', 'run-use', '--id', 'run_old', '--from', 'term_temporary', '--json',
    ]) },
    { command: 'orchestration reply', reply: { replied: true }, inspect: (args) => assert.deepEqual(args, [
      'orchestration', 'reply', '--from', 'term_temporary', '--id', 'msg_old', '--body', 'Answer', '--run', 'run_old', '--json',
    ]) },
    { command: 'terminal close', reply: {}, inspect: (args) => assert.equal(argument(args, '--terminal'), 'term_temporary') },
  ]);
  assert.deepEqual(await adapter.replyToMessage('msg_old', 'Answer'), { replied: true });
  assert.equal(argument(runner.calls[3]!, '--from'), 'term_replacement');
  assert.equal(await adapter.mailboxTerminalHandle(), 'term_replacement');
  runner.assertFinished();
});

test('dispatch mail closes its temporary coordinator even if the cross-Run send fails', async () => {
  const rejected = new OrcaCommandError('dispatch_inactive', 'Dispatch settled');
  const { adapter, runner } = adapterFor([
    mailbox, { command: 'orchestration send', reply: runMismatch },
    { command: 'terminal create', reply: { terminal: { handle: 'term_temporary' } } },
    { command: 'orchestration run-use', reply: {} },
    { command: 'orchestration send', reply: rejected, inspect: (args) => {
      assert.equal(argument(args, '--from'), 'term_temporary');
      assert.equal(argument(args, '--run'), 'run_old');
      assert.equal(argument(args, '--to'), 'dispatch:ctx_old');
    } },
    { command: 'terminal close', reply: {}, inspect: (args) => assert.equal(argument(args, '--terminal'), 'term_temporary') },
  ]);
  await assert.rejects(adapter.sendToDispatch('ctx_old', 'Subject', 'Body'), rejected);
  runner.assertFinished();
});

test('concurrent peek and poll failures rebuild the adopted mailbox once in its original worktree', async () => {
  const check = (handle: string) => (args: readonly string[]) => assert.equal(argument(args, '--terminal'), handle);
  const { adapter, runner } = adapterFor([
    { command: 'terminal show', reply: { terminal: { handle: 'term_stale', paneRuntimeId: 0, exitCause: null } } },
    { command: 'orchestration check', reply: inactiveMailbox, inspect: check('term_stale') },
    { command: 'orchestration check', reply: inactiveMailbox, inspect: check('term_stale') },
    { ...replacementMailbox, inspect: (args) => assert.equal(argument(args, '--worktree'), 'adopted-worktree') },
    { command: 'orchestration check', reply: { messages: [] }, inspect: check('term_replacement') },
    { command: 'orchestration check', reply: { messages: [] }, inspect: check('term_replacement') },
  ]);
  assert.equal(await adapter.adoptMailboxTerminal('adopted-worktree', 'term_stale'), true);
  assert.deepEqual(await Promise.all([
    adapter.peekRunMessages('run_kernel'), adapter.pollEvents('run_kernel', 'ctx_target', 500),
  ]), [[], []]);
  assert.equal(await adapter.mailboxTerminalHandle(), 'term_replacement');
  runner.assertFinished();
});

test('worker start retries on the replacement mailbox with the same request ID and coalesces the lease', async () => {
  const { adapter, runner } = adapterFor([
    mailbox,
    { command: 'orchestration worker-start', reply: inactiveMailbox },
    replacementMailbox,
    { command: 'orchestration worker-start', reply: worker },
  ], { startRequestMode: 'caller-id' });
  const request = { ...requestedWorker, requestId: 'kernel-mailbox-retry' };
  const results = await Promise.all([adapter.startWorker(request), adapter.startWorker(request)]);
  assert.deepEqual(results.map(({ dispatchId }) => dispatchId), ['ctx_target', 'ctx_target']);
  assert.deepEqual([runner.calls[1]!, runner.calls[3]!].map((args) => [argument(args, '--from'), argument(args, '--retry-request')]),
    [['term_mailbox', request.requestId], ['term_replacement', request.requestId]]);
  runner.assertFinished();
});

test('dispatch mail retries terminal_not_found once and surfaces a second inactive mailbox error', async () => {
  const { adapter, runner } = adapterFor([
    mailbox,
    { command: 'orchestration send', reply: new OrcaCommandError('terminal_not_found', 'Terminal lookup failed') },
    replacementMailbox,
    { command: 'orchestration send', reply: inactiveMailbox },
  ]);
  await assert.rejects(adapter.sendToDispatch('ctx_target', 'Subject', 'Body'), inactiveMailbox);
  const expected = [...runner.calls[1]!];
  expected[expected.indexOf('--from') + 1] = 'term_replacement';
  assert.deepEqual(runner.calls[3], expected);
  runner.assertFinished();
});

test('uses the already-created dispatch after a failed first call and coalesces the same lease', async () => {
  const { adapter, runner } = adapterFor([
    mailbox,
    { command: 'orchestration worker-start', reply: new OrcaCommandError('command_failed', 'Response was interrupted', {
      exitCode: 1, response: { ok: true, result: { mutation: { requestId: 'orca-generated' } } },
    }), inspect: (args) => {
      assert.equal(argument(args, '--from'), 'term_mailbox');
      assert.equal(argument(args, '--agent'), 'codex');
      assert.equal(argument(args, '--retry-request'), undefined);
    } },
    { command: 'orchestration request-show', reply: { state: 'completed', receipt: { result: worker } }, inspect: (args) => {
      assert.equal(argument(args, '--request'), 'orca-generated');
    } },
  ]);
  const pair = await Promise.all([adapter.startWorker(requestedWorker), adapter.startWorker({ ...requestedWorker })]);
  assert.equal(pair[0].dispatchId, 'ctx_target');
  assert.equal(pair[0].requestId, 'orca-generated');
  assert.deepEqual(pair[0], pair[1]);
  assert.equal((await adapter.startWorker(requestedWorker)).dispatchId, 'ctx_target');
  await assert.rejects(adapter.startWorker({ ...requestedWorker, agent: 'claude' }), { code: 'start_request_changed' });
  runner.assertFinished();
});

test('passes xhigh through and coalesces the one high fallback under a different request ID', async () => {
  const request = { ...requestedWorker, agent: 'antigravity', model: 'gemini-helium', effort: 'xhigh' };
  const rejection = new OrcaCommandError('invalid_argument', 'Agent antigravity model gemini-helium does not support effort xhigh');
  let firstArgs: readonly string[] = [];
  const { adapter, runner } = adapterFor([mailbox,
    { command: 'orchestration worker-start', reply: rejection, inspect: (args) => { firstArgs = args; } },
    { command: 'orchestration worker-start', reply: worker, inspect: (args) => {
      assert.equal(argument(firstArgs, '--effort'), 'xhigh');
      assert.equal(argument(firstArgs, '--model'), 'gemini-helium');
      assert.ok(argument(firstArgs, '--retry-request'));
      assert.notEqual(argument(args, '--retry-request'), argument(firstArgs, '--retry-request'));
      const expected = [...firstArgs];
      expected[expected.indexOf('--effort') + 1] = 'high';
      expected[expected.indexOf('--retry-request') + 1] = argument(args, '--retry-request')!;
      assert.deepEqual(args, expected);
    } },
  ], { startRequestMode: 'caller-id' });
  const fallbacks: string[] = [];
  const start = { ...request, onEffortFallback: (effort: string) => { fallbacks.push(effort); } };
  const pair = await Promise.all([adapter.startWorker(start), adapter.startWorker(start)]);
  assert.equal(pair[0].dispatchId, worker.dispatchId);
  assert.deepEqual(pair[0], pair[1]);
  assert.deepEqual(fallbacks, ['high']);
  runner.assertFinished();
});

test('keeps accepted xhigh, surfaces a rejected high, and does not fall back after an ambiguous start', async () => {
  const request = { ...requestedWorker, effort: 'xhigh', onEffortFallback: () => assert.fail('Unexpected fallback') };
  const accepted = adapterFor([mailbox, { command: 'orchestration worker-start', reply: worker,
    inspect: (args) => assert.equal(argument(args, '--effort'), 'xhigh') }]);
  await accepted.adapter.startWorker(request);
  accepted.runner.assertFinished();

  const rejected = adapterFor([mailbox,
    { command: 'orchestration worker-start', reply: new OrcaCommandError('invalid_argument', "invalid value 'xhigh' for '--effort <EFFORT>'") },
    { command: 'orchestration worker-start', reply: new OrcaCommandError('invalid_argument', 'Model does not support effort high') },
  ]);
  const fallbacks: string[] = [];
  await assert.rejects(rejected.adapter.startWorker({ ...request, onEffortFallback: (effort) => { fallbacks.push(effort); } }),
    { code: 'invalid_argument', message: 'Model does not support effort high' });
  assert.deepEqual(fallbacks, ['high']);
  rejected.runner.assertFinished();

  for (const error of [
    new OrcaCommandError('invalid_argument', 'Invalid model for this agent'),
    new OrcaCommandError('invalid_argument', 'Model does not support effort xhigh', { timedOut: true }),
    new OrcaCommandError('invalid_argument', 'Model does not support effort xhigh', {
      response: { error: { data: { requestId: 'orca-pending' } } },
    }),
  ]) {
    const ambiguous = adapterFor([mailbox, { command: 'orchestration worker-start', reply: error },
      ...(error.failure.response ? [{ command: 'orchestration request-show', reply: { state: 'completed', receipt: worker } }] : []),
    ]);
    if (error.failure.response) assert.equal((await ambiguous.adapter.startWorker(request)).dispatchId, worker.dispatchId);
    else await assert.rejects(ambiguous.adapter.startWorker(request), OrcaStartOutcomeUnknownError);
    ambiguous.runner.assertFinished();
  }
});

test('replays a pending receipt with the exact Orca-generated request ID', async () => {
  const { adapter, runner } = adapterFor([
    mailbox,
    { command: 'orchestration worker-start', reply: failedStart({ requestId: 'orca-pending' }), inspect: (args) => {
      assert.equal(argument(args, '--retry-request'), undefined);
    } },
    { command: 'orchestration request-show', reply: { requestId: 'orca-pending', state: 'pending' } },
    { command: 'orchestration worker-start', reply: worker, inspect: (args) => {
      assert.equal(argument(args, '--retry-request'), 'orca-pending');
      assert.equal(argument(args, '--from'), 'term_mailbox');
    } },
  ]);
  assert.equal((await adapter.startWorker(requestedWorker)).dispatchId, 'ctx_target');
  runner.assertFinished();
});

test('recovers an exact worker-list match after absent and never substitutes a different dispatch', async () => {
  const { adapter, runner } = adapterFor([
    mailbox,
    { command: 'orchestration worker-start', reply: failedStart({
      requestId: 'orca-start', dispatchId: 'ctx_target', runId: 'run_kernel',
    }) },
    { command: 'orchestration request-show', reply: { state: 'absent' } },
    { command: 'orchestration worker-list', reply: { workers: [{ ...worker, dispatchId: 'ctx_other' }], nextCursor: 'cursor' }, inspect: (args) => {
      assert.equal(argument(args, '--run'), 'run_kernel');
    } },
    { command: 'orchestration worker-list', reply: { workers: [worker] }, inspect: (args) => {
      assert.equal(argument(args, '--cursor'), 'cursor');
    } },
  ]);
  assert.equal((await adapter.startWorker(requestedWorker)).dispatchId, 'ctx_target');
  runner.assertFinished();
});

test('reports bare absent or timeout without a request ID as unknown without launching again', async () => {
  const absent = adapterFor([
    mailbox,
    { command: 'orchestration worker-start', reply: failedStart({ requestId: 'orca-absent' }) },
    { command: 'orchestration request-show', reply: { state: 'absent' } },
    { command: 'orchestration worker-list', reply: { workers: [{ ...worker, dispatchId: 'ctx_unrelated' }] } },
  ]);
  const request = { ...requestedWorker, runId: 'run_kernel' };
  await assert.rejects(absent.adapter.startWorker(request), (error) => error instanceof OrcaStartOutcomeUnknownError
    && error.requestId === 'orca-absent' && error.runId === 'run_kernel' && error.code === 'outcome_unknown');
  await assert.rejects(absent.adapter.startWorker(request), OrcaStartOutcomeUnknownError);
  absent.runner.assertFinished();

  const timeout = adapterFor([
    mailbox,
    { command: 'orchestration worker-start', reply: new OrcaCommandError('command_timeout', 'Timed out', { timedOut: true }) },
  ]);
  await assert.rejects(timeout.adapter.startWorker(requestedWorker), (error) => error instanceof OrcaStartOutcomeUnknownError
    && error.requestId === undefined);
  timeout.runner.assertFinished();
});

test('retries only after proof of no side effects and reuses caller-provided IDs for supporting runners', async () => {
  const noEffect = adapterFor([
    mailbox,
    { command: 'orchestration worker-start', reply: failedStart({ requestId: 'orca-unused' }) },
    { command: 'orchestration request-show', reply: { state: 'absent', applied: false } },
    { command: 'orchestration worker-start', reply: worker, inspect: (args) => {
      assert.equal(argument(args, '--retry-request'), undefined);
    } },
  ]);
  assert.equal((await noEffect.adapter.startWorker(requestedWorker)).dispatchId, 'ctx_target');
  noEffect.runner.assertFinished();

  const sameId = adapterFor([
    mailbox,
    { command: 'orchestration worker-start', reply: failedStart({}), inspect: (args) => {
      assert.equal(argument(args, '--retry-request'), 'my-lease-request');
    } },
    { command: 'orchestration request-show', reply: { state: 'not_applied' }, inspect: (args) => {
      assert.equal(argument(args, '--request'), 'my-lease-request');
    } },
    { command: 'orchestration worker-start', reply: worker, inspect: (args) => {
      assert.equal(argument(args, '--retry-request'), 'my-lease-request');
    } },
  ], { startRequestMode: 'caller-id' });
  assert.equal((await sameId.adapter.startWorker({ ...requestedWorker, requestId: 'my-lease-request' })).dispatchId, 'ctx_target');
  sameId.runner.assertFinished();
});

test('derives a stable caller request ID from the task and fencing token', async () => {
  const keys: (string | undefined)[] = [];
  for (const fencingToken of [12, 12, 13]) {
    const { adapter, runner } = adapterFor([
      mailbox,
      { command: 'orchestration worker-start', reply: worker, inspect: (args) => {
        keys.push(argument(args, '--retry-request'));
      } },
    ], { startRequestMode: 'caller-id' });
    await adapter.startWorker({ ...requestedWorker, fencingToken });
    runner.assertFinished();
  }
  assert.ok(keys[0]?.startsWith('kernel-'));
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[1], keys[2]);
});

test('lets Orca report a worker readiness timeout before the client deadline', async () => {
  const { adapter, runner } = adapterFor([mailbox, {
    command: 'orchestration worker-start', reply: worker,
    inspect: (args, options) => {
      assert.equal(argument(args, '--timeout-ms'), '90000');
      assert.equal(options?.timeoutMs, 95000);
    },
  }]);
  await adapter.startWorker({ ...requestedWorker, startTimeoutMs: 90_000 });
  runner.assertFinished();
});

test('stops retrying at the configured start attempt limit', async () => {
  const { adapter, runner } = adapterFor([
    mailbox,
    { command: 'orchestration worker-start', reply: failedStart({ requestId: 'orca-pending' }) },
    { command: 'orchestration request-show', reply: { state: 'pending' } },
  ], { maxStartAttempts: 1 });
  await assert.rejects(adapter.startWorker(requestedWorker), OrcaStartOutcomeUnknownError);
  runner.assertFinished();
});

test('reports an interactive login block immediately without inquiry or retry', async () => {
  const { adapter, runner } = adapterFor([
    mailbox,
    { command: 'orchestration worker-start', reply: {
      ...worker, state: 'starting', blockedReason: 'agent-interactive-prompt', screen: 'Sign in to continue',
    } },
  ]);
  await assert.rejects(adapter.startWorker(requestedWorker), (error) => error instanceof OrcaWorkerBlockedError
    && error.dispatchId === 'ctx_target' && error.blockedReason === 'agent-interactive-prompt' && error.screen === 'Sign in to continue');
  runner.assertFinished();
});

test('peeks without consuming mail, filters dispatch payloads and recognizes completion and start-blocked', async () => {
  const other = { id: 'old-1', type: 'worker_done', dispatchId: 'ctx_target', payload: { dispatchId: 'ctx_old' } };
  const question = { id: 'question-1', type: 'question', payload: { dispatchId: 'ctx_target' }, body: 'Which option?' };
  const done = { id: 'done-1', type: 'worker_done', payload: { dispatchId: 'ctx_target', outcome: 'succeeded' } };
  const blocked = { id: 'block-1', type: 'escalation', payload: { dispatchId: 'ctx_target', stopReason: 'start-blocked' } };
  const { adapter, runner } = adapterFor([
    mailbox,
    { command: 'orchestration check', reply: { messages: [other, question] }, inspect: (args, options) => {
      assert.deepEqual(args, ['orchestration', 'check', '--terminal', 'term_mailbox', '--run', 'run_kernel', '--peek', '--wait',
        '--types', 'worker_done,escalation,question', '--timeout-ms', '500', '--environment', 'wsl-kernel', '--json']);
      assert.equal(options?.timeoutMs, 5500);
    } },
    { command: 'orchestration check', reply: { messages: [other] } },
    { command: 'orchestration check', reply: { messages: [other, question, done] } },
    { command: 'orchestration check', reply: { messages: [other, blocked] } },
  ], { environment: 'wsl-kernel' });
  assert.deepEqual((await adapter.pollEvents('run_kernel', 'ctx_target', 500)).map(({ type }) => type), ['question']);
  assert.equal((await adapter.waitForWorkerSettlement('run_kernel', 'ctx_target', 500))?.id, 'done-1');
  const escalation = await adapter.waitForWorkerSettlement('run_kernel', 'ctx_target', 500);
  assert.equal(escalation?.type, 'escalation');
  assert.equal(escalation.stopReason, 'start-blocked');
  runner.assertFinished();
});

test('falls back from worker_identity_changed to the exact terminal and wraps guarded cleanup commands', async () => {
  const { adapter, runner } = adapterFor([
    mailbox,
    { command: 'orchestration worker-start', reply: worker },
    { command: 'orchestration worker-read', reply: new OrcaCommandError('worker_identity_changed', 'Cannot locate exact process'),
      inspect: (args) => assert.equal(argument(args, '--dispatch'), 'ctx_target') },
    { command: 'terminal read', reply: { terminal: { tail: ['line one', 'line two'] } }, inspect: (args) => {
      assert.equal(argument(args, '--terminal'), 'term_worker');
      assert.equal(argument(args, '--limit'), '50');
      assert.equal(argument(args, '--cursor'), undefined);
    } },
    { command: 'orchestration worker-show', reply: { state: 'running' } },
    { command: 'orchestration worker-stop', reply: { state: 'stopped' } },
    { command: 'orchestration worker-release', reply: { state: 'released' } },
    { command: 'worktree rm', reply: { removed: true }, inspect: (args) => {
      assert.deepEqual(args, ['worktree', 'rm', '--worktree', 'id:repo::/worker', '--force', '--delete-branch', '--json']);
    } },
  ]);
  await adapter.startWorker(requestedWorker);
  const result = await adapter.readWorkerOutput('ctx_target', { limit: 50, cursor: 'worker-cursor' });
  assert.equal(result.source, 'terminal_fallback');
  assert.equal(result.text, 'line one\nline two');
  assert.equal((await adapter.showWorker('ctx_target')).state, 'running');
  assert.equal((await adapter.stopWorker('ctx_target')).state, 'stopped');
  assert.equal((await adapter.releaseWorker('ctx_target')).state, 'released');
  assert.equal((await adapter.removeWorktree('id:repo::/worker', { force: true, deleteBranch: true })).removed, true);
  runner.assertFinished();
});

test('resolves Windows display names against the host path and reads the prefixed workspace branch', async () => {
  const path = 'C:/Repos/app';
  const id = 'r2::C:/Worktrees/app';
  const repos = [{ id: 'r1', displayName: 'app', path: 'C:/Other' }, { id: 'r2', displayName: 'app', path }];
  const { adapter, runner } = adapterFor([
    { command: 'repo list', reply: { repos } },
    { command: 'repo list', reply: { repos } },
    { command: 'worktree show', reply: { worktree: { id, branch: 'refs/heads/user/ak-1' } } },
  ], { environment: 'win-local' });
  assert.equal(await adapter.findRepoId(path, 'name:app'), 'r2');
  assert.equal(await adapter.findRepoId(path, 'id:r1'), undefined);
  assert.equal(await adapter.worktreeBranch('id:' + id), 'user/ak-1');
  assert.ok(runner.calls.every((args) => argument(args, '--environment') === 'win-local'));
  runner.assertFinished();
});

test('recovers a timed-out start across paginated worker-list by workspace name and hydrates runId via worker-show', async () => {
  const { adapter, runner } = adapterFor([
    mailbox,
    {
      command: 'orchestration worker-start',
      reply: new OrcaCommandError('command_timeout', 'Timed out', { timedOut: true }),
      inspect: (args, options) => {
        assert.equal(argument(args, '--timeout-ms'), '90000');
        assert.equal(options?.timeoutMs, 95_000);
      },
    },
    {
      command: 'orchestration worker-list',
      reply: {
        workers: [
          {
            dispatchId: 'ctx_stale_attempt',
            state: 'ready',
            liveness: 'live',
            workspace: 'repo-1::C:/Users/dev/orca/workspaces/app/ak-task-42-5',
            taskTitle: 'Fix timeout [task-42]',
          },
        ],
        page: { nextCursor: 'page-2' },
      },
      inspect: (args, options) => {
        assert.equal(argument(args, '--run'), undefined);
        assert.equal(argument(args, '--limit'), '100');
        assert.equal(argument(args, '--cursor'), undefined);
        assert.equal(options?.timeoutMs, 30_000);
      },
    },
    {
      command: 'orchestration worker-list',
      reply: {
        workers: [
          {
            dispatchId: 'ctx_recovered',
            state: 'ready',
            liveness: 'live',
            terminal: 'structworker_abc',
            workspace: 'repo-1::C:/Users/dev/orca/workspaces/app/ak-task-42-7',
          },
        ],
      },
      inspect: (args, options) => {
        assert.equal(argument(args, '--cursor'), 'page-2');
        assert.equal(options?.timeoutMs, 30_000);
      },
    },
    {
      command: 'orchestration worker-show',
      reply: {
        dispatchId: 'ctx_recovered',
        runId: 'run_hydrated',
        state: 'ready',
        liveness: 'live',
        workspace: 'repo-1::C:/Users/dev/orca/workspaces/app/ak-task-42-7',
      },
      inspect: (args, options) => {
        assert.equal(argument(args, '--dispatch'), 'ctx_recovered');
        assert.equal(options?.timeoutMs, 30_000);
      },
    },
  ]);

  const handle = await adapter.startWorker({
    taskId: 'task-42',
    fencingToken: 7,
    agent: 'codex',
    repo: 'id:repo-1',
    worktree: 'new-top-level',
    name: 'ak-task-42-7',
    taskTitle: 'Fix timeout [task-42]',
    startTimeoutMs: 90_000,
    spec: 'Fix worker timeout.',
  });
  assert.equal(handle.dispatchId, 'ctx_recovered');
  assert.equal(handle.runId, 'run_hydrated');
  assert.equal(handle.worktree, 'repo-1::C:/Users/dev/orca/workspaces/app/ak-task-42-7');
  assert.equal(handle.liveness, 'live');
  runner.assertFinished();
});

test('recovers a timed-out start by requestId or taskTitle tag across pages without early exit', async () => {
  const byRequestId = adapterFor([
    mailbox,
    { command: 'orchestration worker-start', reply: failedStart({ requestId: 'orca-req-99' }) },
    { command: 'orchestration request-show', reply: { state: 'absent' } },
    {
      command: 'orchestration worker-list',
      reply: { workers: [{ dispatchId: 'ctx_other', requestId: 'orca-req-01' }], nextCursor: 'c-1' },
    },
    {
      command: 'orchestration worker-list',
      reply: { workers: [{ ...worker, dispatchId: 'ctx_by_req', requestId: 'orca-req-99' }] },
      inspect: (args) => assert.equal(argument(args, '--cursor'), 'c-1'),
    },
  ]);
  const recoveredByReq = await byRequestId.adapter.startWorker(requestedWorker);
  assert.equal(recoveredByReq.dispatchId, 'ctx_by_req');
  assert.equal(recoveredByReq.requestId, 'orca-req-99');
  byRequestId.runner.assertFinished();

  const byTaskTitle = adapterFor([
    mailbox,
    { command: 'orchestration worker-start', reply: new OrcaCommandError('command_timeout', 'Timed out', { timedOut: true }) },
    {
      command: 'orchestration worker-list',
      reply: {
        workers: [
          { dispatchId: 'ctx_wrong_task', runId: 'run_1', workspace: 'repo-1::/wt/other', taskTitle: 'Other [task-other]', state: 'ready' },
        ],
        nextCursor: 'c-title',
      },
    },
    {
      command: 'orchestration worker-list',
      reply: {
        workers: [
          { dispatchId: 'ctx_by_title', runId: 'run_1', workspace: 'repo-1::/wt/existing', taskTitle: 'Investigate [task-title-1]', state: 'ready' },
        ],
      },
      inspect: (args) => assert.equal(argument(args, '--cursor'), 'c-title'),
    },
  ]);
  const recoveredByTitle = await byTaskTitle.adapter.startWorker({
    taskId: 'task-title-1',
    fencingToken: 3,
    agent: 'codex',
    worktree: 'id:repo-1::/wt/existing',
    taskTitle: 'Investigate [task-title-1]',
    spec: 'Inspect issue.',
  });
  assert.equal(recoveredByTitle.dispatchId, 'ctx_by_title');
  byTaskTitle.runner.assertFinished();
});
