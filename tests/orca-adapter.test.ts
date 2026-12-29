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

test('cross-Run cleanup errors preserve the original send receipt or rejection', async () => {
  const rejected = new OrcaCommandError('dispatch_inactive', 'Dispatch settled');
  const cleanup = new Error('Failed to close temporary terminal');
  for (const result of [{ sent: true }, rejected]) {
    const warnings: unknown[] = [];
    const { adapter, runner } = adapterFor([
      mailbox, { command: 'orchestration send', reply: runMismatch },
      { command: 'terminal create', reply: { terminal: { handle: 'term_temporary' } } },
      { command: 'orchestration run-use', reply: {} },
      { command: 'orchestration send', reply: result },
      { command: 'terminal close', reply: cleanup },
    ], { onError: error => warnings.push(error) });
    const send = adapter.sendToDispatch('ctx_old', 'Rework', 'Try again');
    if (result instanceof Error) await assert.rejects(send, rejected);
    else assert.deepEqual(await send, result);
    assert.deepEqual(warnings, [cleanup]);
    runner.assertFinished();
  }
});

test('strict cross-Run peek expands a short inbox window marked as truncated', async () => {
  const question = { id: 'hidden', type: 'question', read: 0, payload: { dispatchId: 'ctx_old' } };
  const { adapter, runner } = adapterFor([
    mailbox, { command: 'orchestration check', reply: runMismatch },
    { command: 'orchestration inbox', reply: { messages: [], truncated: true } },
    { command: 'orchestration inbox', reply: { messages: [question] },
      inspect: args => assert.equal(argument(args, '--limit'), '200') },
  ]);
  assert.deepEqual((await adapter.peekRunMessages('run_old', { strict: true })).map(e => e.id), ['hidden']);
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

test('peekRunMessages merges inbox and deduplicates overlapping IDs when check returns a saturated batch', async () => {
  const older = Array.from({ length: 50 }, (_, index) => {
    const seq = index + 1;
    return {
      id: `old-${seq}`,
      type: 'worker_done',
      payload: { dispatchId: `ctx_old_${seq}`, outcome: 'succeeded' },
    };
  });
  const { adapter, runner } = adapterFor([
    mailbox,
    {
      command: 'orchestration check',
      reply: { messages: older },
      inspect: (args) => assert.deepEqual(args, [
        'orchestration', 'check', '--terminal', 'term_mailbox', '--run', 'run_kernel', '--peek',
        '--types', 'worker_done,escalation,question', '--json',
      ]),
    },
    {
      command: 'orchestration inbox',
      inspect: (args) => assert.deepEqual(args, [
        'orchestration', 'inbox', '--terminal', 'run:run_kernel', '--limit', '100', '--full', '--json',
      ]),
      reply: {
        messages: [
          { id: 'new-escalation', type: 'escalation', read: 0, sequence: 53, payload: { dispatchId: 'ctx_new_3', stopReason: 'start-blocked' } },
          { id: 'new-question', type: 'question', read: 0, sequence: 52, subject: 'Need decision', body: 'Proceed?', payload: { dispatchId: 'ctx_new_2' } },
          { id: 'new-done', type: 'worker_done', read: 0, sequence: 51, payload: { dispatchId: 'ctx_new_1', outcome: 'succeeded' } },
          { id: 'already-read', type: 'worker_done', read: 1, sequence: 50, payload: { dispatchId: 'ctx_read' } },
          { id: 'old-50', type: 'worker_done', read: 0, sequence: 49, payload: { dispatchId: 'ctx_old_50', outcome: 'succeeded' } },
          { id: 'old-49', type: 'worker_done', read: 0, sequence: 48, payload: { dispatchId: 'ctx_old_49', outcome: 'succeeded' } },
        ],
      },
    },
  ]);

  const events = await adapter.peekRunMessages('run_kernel');
  assert.deepEqual(
    events.map(({ id }) => id),
    [...older.map(({ id }) => id), 'new-done', 'new-question', 'new-escalation'],
  );
  assert.deepEqual(events.slice(-3).map(({ type }) => type), ['worker_done', 'question', 'escalation']);
  assert.equal(events[51]?.subject, 'Need decision');
  assert.equal(events[51]?.body, 'Proceed?');
  assert.equal(events[52]?.stopReason, 'start-blocked');
  runner.assertFinished();
});

test('peekRunMessages merges inbox when check returns fewer than 50 rows with explicit truncation metadata', async () => {
  const earlier = { id: 'earlier-1', type: 'worker_done', payload: { dispatchId: 'ctx_earlier' } };
  const newer = { id: 'newer-1', type: 'question', read: 0, sequence: 20, payload: { dispatchId: 'ctx_newer' } };
  const overlap = { ...earlier, read: 0, sequence: 10 };
  for (const metadata of [
    { hasMore: true },
    { truncated: true },
    { totalUnread: 2 },
    { unreadCount: 2 },
  ]) {
    const { adapter, runner } = adapterFor([
      mailbox,
      { command: 'orchestration check', reply: { messages: [earlier], ...metadata } },
      {
        command: 'orchestration inbox',
        inspect: (args) => assert.deepEqual(args, [
          'orchestration', 'inbox', '--terminal', 'run:run_kernel', '--limit', '100', '--full', '--json',
        ]),
        reply: { messages: [newer, overlap] },
      },
    ]);
    const events = await adapter.peekRunMessages('run_kernel');
    assert.deepEqual(events.map(({ id }) => id), ['earlier-1', 'newer-1'], JSON.stringify(metadata));
    runner.assertFinished();
  }
});

test('peekRunMessages judges saturation from raw check messages before parseEvent filtering', async () => {
  const rawMessages: OrcaRecord[] = [
    { id: 'valid-1', type: 'worker_done', payload: { dispatchId: 'ctx_valid_1' } },
    { id: 'valid-2', type: 'question', payload: { dispatchId: 'ctx_valid_2' } },
    ...Array.from({ length: 24 }, (_, index) => ({
      id: `status-${index + 1}`,
      type: 'status',
      payload: { dispatchId: `ctx_status_${index + 1}` },
    })),
    ...Array.from({ length: 24 }, (_, index) => ({
      id: `malformed-${index + 1}`,
      type: 'worker_done',
      payload: '{invalid-json',
    })),
  ];
  assert.equal(rawMessages.length, 50);

  const { adapter, runner } = adapterFor([
    mailbox,
    { command: 'orchestration check', reply: { messages: rawMessages } },
    {
      command: 'orchestration inbox',
      inspect: (args) => assert.deepEqual(args, [
        'orchestration', 'inbox', '--terminal', 'run:run_kernel', '--limit', '100', '--full', '--json',
      ]),
      reply: {
        messages: [
          { id: 'dropped-done', type: 'worker_done', read: 0, sequence: 60, payload: { dispatchId: 'ctx_dropped' } },
          { id: 'valid-2', type: 'question', read: 0, sequence: 2, payload: { dispatchId: 'ctx_valid_2' } },
        ],
      },
    },
  ]);

  const events = await adapter.peekRunMessages('run_kernel');
  assert.deepEqual(events.map(({ id }) => id), ['valid-1', 'valid-2', 'dropped-done']);
  runner.assertFinished();
});

test('peekRunMessages skips inbox when check returns fewer than 50 messages without truncation markers', async () => {
  const underThreshold = Array.from({ length: 49 }, (_, index) => ({
    id: `small-${index + 1}`,
    type: 'worker_done',
    payload: { dispatchId: `ctx_small_${index + 1}` },
  }));
  const first = adapterFor([
    mailbox,
    { command: 'orchestration check', reply: { messages: underThreshold } },
  ]);
  const firstEvents = await first.adapter.peekRunMessages('run_kernel');
  assert.equal(firstEvents.length, 49);
  first.runner.assertFinished();

  const second = adapterFor([
    mailbox,
    {
      command: 'orchestration check',
      reply: {
        messages: underThreshold.slice(0, 2),
        hasMore: false,
        truncated: false,
        totalUnread: 2,
        unreadCount: 2,
      },
    },
  ]);
  const secondEvents = await second.adapter.peekRunMessages('run_kernel');
  assert.deepEqual(secondEvents.map(({ id }) => id), ['small-1', 'small-2']);
  second.runner.assertFinished();
});

test('pollEvents and waitForWorkerSettlement fall back to inbox polling when saturated check misses target dispatch', async () => {
  const saturatedOthers = Array.from({ length: 50 }, (_, index) => ({
    id: `other-${index + 1}`,
    type: 'worker_done',
    payload: { dispatchId: `ctx_other_${index + 1}` },
  }));
  const otherUnread = { id: 'other-50', type: 'worker_done', read: 0, sequence: 50, payload: { dispatchId: 'ctx_other_50' } };
  const targetDone = {
    id: 'done-target',
    type: 'worker_done',
    read: 0,
    sequence: 51,
    payload: { dispatchId: 'ctx_target', outcome: 'succeeded' },
  };
  const inspectCheck = (args: readonly string[]) => {
    assert.ok(args.includes('--peek'));
    assert.ok(args.includes('--wait'));
  };
  const inspectInbox = (args: readonly string[]) => assert.deepEqual(args, [
    'orchestration', 'inbox', '--terminal', 'run:run_kernel', '--limit', '100', '--full', '--json',
  ]);

  const polled = adapterFor([
    mailbox,
    { command: 'orchestration check', reply: { messages: saturatedOthers }, inspect: inspectCheck },
    { command: 'orchestration inbox', reply: { messages: [otherUnread] }, inspect: inspectInbox },
    { command: 'orchestration inbox', reply: { messages: [targetDone, otherUnread] }, inspect: inspectInbox },
  ]);
  const polledEvents = await polled.adapter.pollEvents('run_kernel', 'ctx_target', 500);
  assert.deepEqual(polledEvents.map(({ id }) => id), ['done-target']);
  polled.runner.assertFinished();

  const settled = adapterFor([
    mailbox,
    { command: 'orchestration check', reply: { messages: saturatedOthers }, inspect: inspectCheck },
    { command: 'orchestration inbox', reply: { messages: [otherUnread] }, inspect: inspectInbox },
    { command: 'orchestration inbox', reply: { messages: [targetDone, otherUnread] }, inspect: inspectInbox },
  ]);
  const settlement = await settled.adapter.waitForWorkerSettlement('run_kernel', 'ctx_target', 500);
  assert.equal(settlement?.id, 'done-target');
  assert.equal(settlement?.type, 'worker_done');
  assert.equal(settlement?.dispatchId, 'ctx_target');
  settled.runner.assertFinished();

  const immediateMatch = adapterFor([
    mailbox,
    {
      command: 'orchestration check',
      reply: { messages: [...saturatedOthers.slice(0, 49), targetDone] },
      inspect: inspectCheck,
    },
  ]);
  assert.deepEqual(
    (await immediateMatch.adapter.pollEvents('run_kernel', 'ctx_target', 500)).map(({ id }) => id),
    ['done-target'],
  );
  immediateMatch.runner.assertFinished();

  const expiredCalls: string[][] = [];
  const expiredDeadlineAdapter = new OrcaAdapter({
    mailboxWorktree: 'current',
    retryDelayMs: 0,
    pollIntervalMs: 1,
    runner: {
      async run(args) {
        expiredCalls.push([...args]);
        if (args[0] === 'terminal') return { terminal: { handle: 'term_mailbox' } };
        if (args[1] === 'check') {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return { messages: saturatedOthers };
        }
        assert.deepEqual(args, [
          'orchestration', 'inbox', '--terminal', 'run:run_kernel', '--limit', '100', '--full', '--json',
        ]);
        return { messages: [targetDone, otherUnread] };
      },
    },
  });
  assert.deepEqual(
    (await expiredDeadlineAdapter.pollEvents('run_kernel', 'ctx_target', 1)).map(({ id }) => id),
    ['done-target'],
  );
  assert.equal(expiredCalls.length, 3);
});

test('peekRunMessages adaptively doubles inbox limit across middle blind spot without being fooled by high-priority overlap', async () => {
  const oldDone = (seq: number): OrcaRecord => ({
    id: `old-${seq}`,
    type: 'worker_done',
    priority: 'normal',
    read: 0,
    sequence: seq,
    payload: { dispatchId: `ctx_old_${seq}`, outcome: 'succeeded' },
  });
  const statusRow = (seq: number): OrcaRecord => ({
    id: `status-${seq}`,
    type: 'status',
    priority: 'normal',
    read: 0,
    sequence: seq,
    payload: { dispatchId: `ctx_status_${seq}` },
  });
  const target101: OrcaRecord = {
    id: 'target-101',
    type: 'worker_done',
    priority: 'normal',
    read: 0,
    sequence: 101,
    payload: { dispatchId: 'ctx_target_101', outcome: 'succeeded' },
  };

  // Scenario A: 100 old unread worker_done + 101st target worker_done + 100 newest status messages.
  const fullLogA: OrcaRecord[] = [
    ...Array.from({ length: 100 }, (_, i) => oldDone(i + 1)),
    target101,
    ...Array.from({ length: 100 }, (_, i) => statusRow(i + 102)),
  ];
  const warningsA: unknown[] = [];
  const scenarioA = adapterFor([
    mailbox,
    { command: 'orchestration check', reply: { messages: fullLogA.slice(0, 100) } },
    {
      command: 'orchestration inbox',
      inspect: (args) => assert.equal(argument(args, '--limit'), '100'),
      reply: { messages: fullLogA.slice(-100).reverse() },
    },
    {
      command: 'orchestration inbox',
      inspect: (args) => assert.equal(argument(args, '--limit'), '200'),
      reply: { messages: fullLogA.slice(-200).reverse() },
    },
  ], { onError: (error) => warningsA.push(error) });
  const eventsA = await scenarioA.adapter.peekRunMessages('run_kernel');
  assert.equal(eventsA.length, 101);
  assert.equal(eventsA[0]?.id, 'old-1');
  assert.equal(eventsA[99]?.id, 'old-100');
  assert.equal(eventsA[100]?.id, 'target-101');
  assert.equal(warningsA.length, 0);
  scenarioA.runner.assertFinished();

  // Scenario B: high-priority escalation #150 jumps into check batch and overlaps limit=100;
  // expansion must NOT stop early on the high-priority false overlap and must still find #101.
  const highEscalation150: OrcaRecord = {
    id: 'high-esc-150',
    type: 'escalation',
    priority: 'high',
    read: 0,
    sequence: 150,
    payload: { dispatchId: 'ctx_high_150', stopReason: 'start-blocked' },
  };
  const fullLogB: OrcaRecord[] = [
    ...Array.from({ length: 100 }, (_, i) => oldDone(i + 1)),
    target101,
    ...Array.from({ length: 48 }, (_, i) => statusRow(i + 102)),
    highEscalation150,
    ...Array.from({ length: 51 }, (_, i) => statusRow(i + 151)),
  ];
  const checkBatchB = [highEscalation150, ...fullLogB.slice(0, 99)];
  const warningsB: unknown[] = [];
  const scenarioB = adapterFor([
    mailbox,
    { command: 'orchestration check', reply: { messages: checkBatchB } },
    {
      command: 'orchestration inbox',
      inspect: (args) => assert.equal(argument(args, '--limit'), '100'),
      reply: { messages: fullLogB.slice(-100).reverse() },
    },
    {
      command: 'orchestration inbox',
      inspect: (args) => assert.equal(argument(args, '--limit'), '200'),
      reply: { messages: fullLogB.slice(-200).reverse() },
    },
  ], { onError: (error) => warningsB.push(error) });
  const eventsB = await scenarioB.adapter.peekRunMessages('run_kernel');
  assert.equal(eventsB.length, 102);
  assert.deepEqual(eventsB.slice(-4).map(({ id }) => id), ['old-99', 'old-100', 'target-101', 'high-esc-150']);
  assert.equal(warningsB.length, 0);
  scenarioB.runner.assertFinished();

  // Scenario C: hitting max limit (800) without reaching normal boundary emits a clear rotation warning.
  const deepStatus = (count: number) => Array.from({ length: count }, (_, i) => statusRow(1000 - i));
  const warningsC: unknown[] = [];
  const callsC: string[][] = [];
  const repliesC: (OrcaRecord | Error)[] = [
    { terminal: { handle: 'term_mailbox' } },
    { messages: fullLogA.slice(0, 100) },
    { messages: deepStatus(100) },
    { messages: deepStatus(200) },
    { messages: deepStatus(400) },
    { messages: deepStatus(800) },
  ];
  const adapterC = new OrcaAdapter({
    mailboxWorktree: 'current',
    retryDelayMs: 0,
    pollIntervalMs: 1,
    onError: (error) => warningsC.push(error),
    runner: {
      async run(args) {
        callsC.push([...args]);
        const next = repliesC.shift();
        if (!next) throw new Error(`Unexpected extra call: ${args.join(' ')}`);
        if (next instanceof Error) throw next;
        return next;
      },
    },
  });
  const eventsC = await adapterC.peekRunMessages('run_kernel');
  assert.equal(repliesC.length, 0);
  assert.deepEqual(
    callsC.slice(2).map((args) => [args.slice(0, 2).join(' '), argument(args, '--limit')]),
    [
      ['orchestration inbox', '100'],
      ['orchestration inbox', '200'],
      ['orchestration inbox', '400'],
      ['orchestration inbox', '800'],
    ],
  );
  assert.equal(eventsC.length, 100);
  assert.equal(warningsC.length, 1);
  assert.ok(warningsC[0] instanceof OrcaCommandError);
  assert.equal(warningsC[0].code, 'inbox_incomplete');
  assert.match(warningsC[0].message, /max limit=800.*rotating the Run/i);

  // Scenario D: stdout maxBuffer error during expansion keeps partial limit=100 window and warns.
  const maxBufferCause = Object.assign(new RangeError('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
  const maxBufferError = new OrcaCommandError('command_failed', 'Orca orchestration inbox failed (command_failed)', { cause: maxBufferCause });
  const latestDone: OrcaRecord = {
    id: 'latest-999',
    type: 'worker_done',
    priority: 'normal',
    read: 0,
    sequence: 999,
    payload: { dispatchId: 'ctx_latest', outcome: 'succeeded' },
  };
  const warningsD: unknown[] = [];
  const callsD: string[][] = [];
  const repliesD: (OrcaRecord | Error)[] = [
    { terminal: { handle: 'term_mailbox' } },
    { messages: fullLogA.slice(0, 100) },
    { messages: [latestDone, ...deepStatus(99)] },
    maxBufferError,
  ];
  const adapterD = new OrcaAdapter({
    mailboxWorktree: 'current',
    retryDelayMs: 0,
    pollIntervalMs: 1,
    onError: (error) => warningsD.push(error),
    runner: {
      async run(args) {
        callsD.push([...args]);
        const next = repliesD.shift();
        if (!next) throw new Error(`Unexpected extra call: ${args.join(' ')}`);
        if (next instanceof Error) throw next;
        return next;
      },
    },
  });
  const eventsD = await adapterD.peekRunMessages('run_kernel');
  assert.equal(repliesD.length, 0);
  assert.deepEqual(
    callsD.slice(2).map((args) => [args.slice(0, 2).join(' '), argument(args, '--limit')]),
    [['orchestration inbox', '100'], ['orchestration inbox', '200']],
  );
  assert.equal(eventsD.length, 101);
  assert.equal(eventsD[100]?.id, 'latest-999');
  assert.equal(warningsD.length, 1);
  assert.ok(warningsD[0] instanceof Error);
  assert.equal(warningsD[0].cause, maxBufferError);
  assert.match(warningsD[0].message, /stdout output limit.*limit=200.*rotating the Run/i);
});

test('mergeEventsById preserves true arrival order when high-priority escalation jumps ahead of normal message in check', async () => {
  const normalPrefix = Array.from({ length: 99 }, (_, i) => ({
    id: `norm-${i + 1}`,
    type: 'worker_done',
    priority: 'normal',
    read: 0,
    sequence: i + 1,
    payload: { dispatchId: `ctx_other_${i + 1}`, outcome: 'succeeded' },
  }));
  const normal100 = {
    id: 'norm-100',
    type: 'worker_done',
    priority: 'normal',
    read: 0,
    sequence: 100,
    payload: { dispatchId: 'ctx_race', outcome: 'succeeded' },
  };
  const high101 = {
    id: 'high-101',
    type: 'escalation',
    priority: 'high',
    read: 0,
    sequence: 101,
    payload: { dispatchId: 'ctx_race', stopReason: 'late-warning' },
  };
  const inboxSlice = [high101, normal100, ...normalPrefix.slice(1).reverse()];

  for (const checkedBatch of [
    [high101, ...normalPrefix],
    [...normalPrefix, high101],
  ]) {
    const { adapter, runner } = adapterFor([
      mailbox,
      { command: 'orchestration check', reply: { messages: checkedBatch } },
      { command: 'orchestration inbox', reply: { messages: inboxSlice } },
    ]);
    const events = await adapter.peekRunMessages('run_kernel');
    assert.equal(events.length, 101);
    assert.deepEqual(events.slice(-3).map(({ id }) => id), ['norm-99', 'norm-100', 'high-101']);
    const firstForRace = events.find((event) => event.dispatchId === 'ctx_race');
    assert.equal(firstForRace?.id, 'norm-100');
    assert.equal(firstForRace?.type, 'worker_done');
    runner.assertFinished();
  }
});

test('pollEvents and waitForWorkerSettlement do not short-circuit on non-terminal question when check batch is saturated', async () => {
  const otherRows = Array.from({ length: 49 }, (_, i) => ({
    id: `other-${i + 1}`,
    type: 'worker_done',
    priority: 'normal',
    read: 0,
    sequence: i + 1,
    payload: { dispatchId: `ctx_other_${i + 1}`, outcome: 'succeeded' },
  }));
  const targetQuestion = {
    id: 'target-question',
    type: 'question',
    priority: 'normal',
    read: 0,
    sequence: 50,
    subject: 'Need input',
    body: 'Proceed?',
    payload: { dispatchId: 'ctx_target' },
  };
  const targetDone = {
    id: 'target-done',
    type: 'worker_done',
    priority: 'normal',
    read: 0,
    sequence: 51,
    payload: { dispatchId: 'ctx_target', outcome: 'succeeded' },
  };
  const saturatedWithQuestion = [...otherRows, targetQuestion];

  // pollEvents merges inbox and continues polling until terminal worker_done arrives.
  const polled = adapterFor([
    mailbox,
    { command: 'orchestration check', reply: { messages: saturatedWithQuestion } },
    { command: 'orchestration inbox', reply: { messages: [targetQuestion, otherRows[48]!] } },
    { command: 'orchestration inbox', reply: { messages: [targetDone, targetQuestion, otherRows[48]!] } },
  ]);
  const polledEvents = await polled.adapter.pollEvents('run_kernel', 'ctx_target', 500);
  assert.deepEqual(polledEvents.map(({ id }) => id), ['target-question', 'target-done']);
  polled.runner.assertFinished();

  // waitForWorkerSettlement receives worker_done without getting stuck re-checking saturated question.
  const settled = adapterFor([
    mailbox,
    { command: 'orchestration check', reply: { messages: saturatedWithQuestion } },
    { command: 'orchestration inbox', reply: { messages: [targetDone, targetQuestion, otherRows[48]!] } },
  ]);
  const settlement = await settled.adapter.waitForWorkerSettlement('run_kernel', 'ctx_target', 500);
  assert.equal(settlement?.id, 'target-done');
  assert.equal(settlement?.type, 'worker_done');
  settled.runner.assertFinished();

  // When deadline expires without terminal event, pollEvents still preserves the matched question.
  const timedOut = new OrcaAdapter({
    mailboxWorktree: 'current',
    retryDelayMs: 0,
    pollIntervalMs: 1,
    runner: {
      async run(args) {
        if (args[0] === 'terminal') return { terminal: { handle: 'term_mailbox' } };
        if (args[1] === 'check') return { messages: saturatedWithQuestion };
        return { messages: [targetQuestion, otherRows[48]!] };
      },
    },
  });
  const fallbackEvents = await timedOut.pollEvents('run_kernel', 'ctx_target', 25);
  assert.deepEqual(fallbackEvents.map(({ id }) => id), ['target-question']);
});

test('peekRunMessages degrades gracefully to checked events when saturated inbox fallback fails', async () => {
  const checkedRows = Array.from({ length: 50 }, (_, i) => ({
    id: `checked-${i + 1}`,
    type: 'worker_done',
    priority: 'normal',
    payload: { dispatchId: `ctx_checked_${i + 1}`, outcome: 'succeeded' },
  }));

  for (const inboxFailure of [
    new OrcaCommandError('command_failed', 'transient IPC disconnect'),
    new OrcaCommandError('command_failed', 'stdout maxBuffer length exceeded'),
  ]) {
    const warnings: unknown[] = [];
    const calls: string[][] = [];
    const replies: (OrcaRecord | Error)[] = [
      { terminal: { handle: 'term_mailbox' } },
      { messages: checkedRows },
      inboxFailure,
    ];
    const adapter = new OrcaAdapter({
      mailboxWorktree: 'current',
      retryDelayMs: 0,
      pollIntervalMs: 1,
      onError: (error) => warnings.push(error),
      runner: {
        async run(args) {
          calls.push([...args]);
          const next = replies.shift();
          if (!next) throw new Error(`Unexpected extra call: ${args.join(' ')}`);
          if (next instanceof Error) throw next;
          return next;
        },
      },
    });
    const events = await adapter.peekRunMessages('run_kernel');
    assert.equal(replies.length, 0);
    assert.deepEqual(
      calls.map((args) => args.slice(0, 2).join(' ')),
      ['terminal create', 'orchestration check', 'orchestration inbox'],
    );
    assert.equal(argument(calls[2]!, '--limit'), '100');
    assert.equal(events.length, 50);
    assert.equal(events[0]?.id, 'checked-1');
    assert.equal(events[49]?.id, 'checked-50');
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0] instanceof Error);
    assert.match(warnings[0].message, /inbox fallback failed.*returning 50 checked event/i);
    const cause = warnings[0].cause;
    assert.ok(
      cause === inboxFailure || (cause instanceof Error && cause.cause === inboxFailure),
      `Expected warning cause to link to inboxFailure, got ${String(cause)}`,
    );
  }
});

test('pollEvents backs off default inbox polling to 1000ms-2000ms while preserving explicit pollIntervalMs', async () => {
  const saturatedOthers = Array.from({ length: 50 }, (_, i) => ({
    id: `other-${i + 1}`,
    type: 'worker_done',
    priority: 'normal',
    payload: { dispatchId: `ctx_other_${i + 1}`, outcome: 'succeeded' },
  }));
  const otherUnread = { id: 'other-50', type: 'worker_done', read: 0, sequence: 50, payload: { dispatchId: 'ctx_other_50' } };
  const targetDone = {
    id: 'done-target',
    type: 'worker_done',
    read: 0,
    sequence: 51,
    payload: { dispatchId: 'ctx_target', outcome: 'succeeded' },
  };

  // Default (omitted pollIntervalMs): backs off 1000ms -> 2000ms between saturated inbox polls.
  const defaultTimestamps: number[] = [];
  let defaultInboxCalls = 0;
  const defaultAdapter = new OrcaAdapter({
    mailboxWorktree: 'current',
    retryDelayMs: 0,
    runner: {
      async run(args) {
        if (args[0] === 'terminal') return { terminal: { handle: 'term_mailbox' } };
        if (args[1] === 'check') return { messages: saturatedOthers };
        defaultTimestamps.push(performance.now());
        defaultInboxCalls += 1;
        return { messages: defaultInboxCalls < 3 ? [otherUnread] : [targetDone, otherUnread] };
      },
    },
  });
  const defaultEvents = await defaultAdapter.pollEvents('run_kernel', 'ctx_target', 5000);
  assert.deepEqual(defaultEvents.map(({ id }) => id), ['done-target']);
  assert.equal(defaultInboxCalls, 3);
  assert.ok(defaultTimestamps[1]! - defaultTimestamps[0]! >= 900,
    `Expected first default backoff >= 900ms, got ${defaultTimestamps[1]! - defaultTimestamps[0]!}ms`);
  assert.ok(defaultTimestamps[2]! - defaultTimestamps[1]! >= 1800,
    `Expected second default backoff >= 1800ms, got ${defaultTimestamps[2]! - defaultTimestamps[1]!}ms`);

  // Explicit pollIntervalMs: honored without artificial 1000ms slowdown.
  let explicitInboxCalls = 0;
  const explicitAdapter = new OrcaAdapter({
    mailboxWorktree: 'current',
    retryDelayMs: 0,
    pollIntervalMs: 10,
    runner: {
      async run(args) {
        if (args[0] === 'terminal') return { terminal: { handle: 'term_mailbox' } };
        if (args[1] === 'check') return { messages: saturatedOthers };
        explicitInboxCalls += 1;
        return { messages: explicitInboxCalls < 3 ? [otherUnread] : [targetDone, otherUnread] };
      },
    },
  });
  const explicitStarted = performance.now();
  const explicitEvents = await explicitAdapter.pollEvents('run_kernel', 'ctx_target', 500);
  const explicitElapsed = performance.now() - explicitStarted;
  assert.deepEqual(explicitEvents.map(({ id }) => id), ['done-target']);
  assert.equal(explicitInboxCalls, 3);
  assert.ok(explicitElapsed < 250, `Expected explicit pollIntervalMs=10 to stay fast, got ${explicitElapsed}ms`);
});

test('peekRunMessages strict mode throws inbox_incomplete on uncovered 800 cap or fallback failure while succeeding when covered', async () => {
  const oldRows = Array.from({ length: 100 }, (_, i) => ({
    id: `old-${i + 1}`,
    type: 'worker_done',
    priority: 'normal',
    read: 0,
    sequence: i + 1,
    payload: { dispatchId: `ctx_old_${i + 1}`, outcome: 'succeeded' },
  }));
  const statusWindow = (count: number) => Array.from({ length: count }, (_, i) => ({
    id: `status-${2000 - i}`,
    type: 'status',
    priority: 'normal',
    read: 0,
    sequence: 2000 - i,
    payload: { dispatchId: `ctx_status_${2000 - i}` },
  }));

  // 1. Uncovered 800 limit throws OrcaCommandError('inbox_incomplete') under strict: true.
  const capCalls: string[][] = [];
  const capReplies: OrcaRecord[] = [
    { terminal: { handle: 'term_mailbox' } },
    { messages: oldRows },
    { messages: statusWindow(100) },
    { messages: statusWindow(200) },
    { messages: statusWindow(400) },
    { messages: statusWindow(800) },
  ];
  const capAdapter = new OrcaAdapter({
    mailboxWorktree: 'current',
    retryDelayMs: 0,
    pollIntervalMs: 1,
    runner: {
      async run(args) {
        capCalls.push([...args]);
        return capReplies.shift()!;
      },
    },
  });
  await assert.rejects(
    capAdapter.peekRunMessages('run_kernel', { strict: true }),
    (error: unknown) => error instanceof OrcaCommandError && error.code === 'inbox_incomplete'
      && /max limit=800/i.test(error.message),
  );
  assert.equal(capReplies.length, 0);
  assert.deepEqual(
    capCalls.slice(2).map((args) => argument(args, '--limit')),
    ['100', '200', '400', '800'],
  );

  // 2. Fallback failure on 1st window or 2nd window throws OrcaCommandError('inbox_incomplete') under strict: true.
  const transient = new OrcaCommandError('command_failed', 'transient IPC disconnect');
  const firstFailCalls: string[][] = [];
  const firstFailReplies: (OrcaRecord | Error)[] = [
    { terminal: { handle: 'term_mailbox' } },
    { messages: oldRows },
    transient,
  ];
  const firstFailAdapter = new OrcaAdapter({
    mailboxWorktree: 'current',
    retryDelayMs: 0,
    pollIntervalMs: 1,
    runner: {
      async run(args) {
        firstFailCalls.push([...args]);
        const next = firstFailReplies.shift()!;
        if (next instanceof Error) throw next;
        return next;
      },
    },
  });
  await assert.rejects(
    firstFailAdapter.peekRunMessages('run_kernel', { strict: true }),
    (error: unknown) => error instanceof OrcaCommandError && error.code === 'inbox_incomplete'
      && error.failure.cause === transient,
  );
  assert.equal(firstFailReplies.length, 0);
  assert.equal(argument(firstFailCalls[2]!, '--limit'), '100');

  // 3. When adaptive expansion covers the normal boundary, strict: true succeeds cleanly.
  const targetQuestion = {
    id: 'target-q-101',
    type: 'question',
    priority: 'normal',
    read: 0,
    sequence: 101,
    payload: { dispatchId: 'ctx_target_q' },
  };
  const coveredCalls: string[][] = [];
  const coveredReplies: OrcaRecord[] = [
    { terminal: { handle: 'term_mailbox' } },
    { messages: oldRows },
    { messages: statusWindow(100) },
    { messages: [...statusWindow(100), targetQuestion, ...oldRows.slice(1).reverse()] },
  ];
  const coveredAdapter = new OrcaAdapter({
    mailboxWorktree: 'current',
    retryDelayMs: 0,
    pollIntervalMs: 1,
    runner: {
      async run(args) {
        coveredCalls.push([...args]);
        return coveredReplies.shift()!;
      },
    },
  });
  const covered = await coveredAdapter.peekRunMessages('run_kernel', { strict: true });
  assert.equal(coveredReplies.length, 0);
  assert.equal(covered.length, 101);
  assert.equal(covered[100]?.id, 'target-q-101');
  assert.deepEqual(coveredCalls.slice(2).map((args) => argument(args, '--limit')), ['100', '200']);
});

test('peekRunInbox preserves first-window events when second expansion window omits messages array', async () => {
  const oldRows = Array.from({ length: 100 }, (_, i) => ({
    id: `old-${i + 1}`,
    type: 'worker_done',
    priority: 'normal',
    read: 0,
    sequence: i + 1,
    payload: { dispatchId: `ctx_old_${i + 1}`, outcome: 'succeeded' },
  }));
  const latestDone = {
    id: 'latest-done-500',
    type: 'worker_done',
    priority: 'normal',
    read: 0,
    sequence: 500,
    payload: { dispatchId: 'ctx_latest', outcome: 'succeeded' },
  };
  const windowOne = [
    latestDone,
    ...Array.from({ length: 99 }, (_, i) => ({
      id: `status-${499 - i}`,
      type: 'status',
      priority: 'normal',
      read: 0,
      sequence: 499 - i,
      payload: { dispatchId: `ctx_status_${499 - i}` },
    })),
  ];

  // Default (non-strict): retains window 1's latestDone merged with checked.events and emits invalid_response warning.
  const warnings: unknown[] = [];
  const calls: string[][] = [];
  const replies: OrcaRecord[] = [
    { terminal: { handle: 'term_mailbox' } },
    { messages: oldRows },
    { messages: windowOne },
    { unexpected: true },
  ];
  const adapter = new OrcaAdapter({
    mailboxWorktree: 'current',
    retryDelayMs: 0,
    pollIntervalMs: 1,
    onError: (error) => warnings.push(error),
    runner: {
      async run(args) {
        calls.push([...args]);
        return replies.shift()!;
      },
    },
  });
  const events = await adapter.peekRunMessages('run_kernel');
  assert.equal(replies.length, 0);
  assert.deepEqual(calls.slice(2).map((args) => argument(args, '--limit')), ['100', '200']);
  assert.equal(events.length, 101);
  assert.equal(events[100]?.id, 'latest-done-500');
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0] instanceof Error);
  assert.ok(warnings[0].cause instanceof OrcaCommandError);
  assert.equal(warnings[0].cause.code, 'invalid_response');

  // Strict mode: rejects with inbox_incomplete caused by invalid_response.
  const strictReplies: OrcaRecord[] = [
    { terminal: { handle: 'term_mailbox' } },
    { messages: oldRows },
    { messages: windowOne },
    { unexpected: true },
  ];
  const strictAdapter = new OrcaAdapter({
    mailboxWorktree: 'current',
    retryDelayMs: 0,
    pollIntervalMs: 1,
    runner: {
      async run() {
        return strictReplies.shift()!;
      },
    },
  });
  await assert.rejects(
    strictAdapter.peekRunMessages('run_kernel', { strict: true }),
    (error: unknown) => error instanceof OrcaCommandError
      && error.code === 'inbox_incomplete'
      && error.failure.cause instanceof OrcaCommandError
      && error.failure.cause.code === 'invalid_response',
  );
  assert.equal(strictReplies.length, 0);
});

test('pollEvents and waitForWorkerSettlement merge inbox when saturated check matches high-priority escalation ahead of normal worker_done', async () => {
  const normalPrefix = Array.from({ length: 99 }, (_, i) => ({
    id: `norm-${i + 1}`,
    type: 'worker_done',
    priority: 'normal',
    read: 0,
    sequence: i + 1,
    payload: { dispatchId: `ctx_other_${i + 1}`, outcome: 'succeeded' },
  }));
  const normalDone100 = {
    id: 'norm-100',
    type: 'worker_done',
    priority: 'normal',
    read: 0,
    sequence: 100,
    payload: { dispatchId: 'ctx_race', outcome: 'succeeded' },
  };
  const highEscalation101 = {
    id: 'high-101',
    type: 'escalation',
    priority: 'high',
    read: 0,
    sequence: 101,
    payload: { dispatchId: 'ctx_race', stopReason: 'late-escalation' },
  };
  const checkBatch = [highEscalation101, ...normalPrefix];
  const inboxWindow = [highEscalation101, normalDone100, ...normalPrefix.slice(1).reverse()];

  const polled = adapterFor([
    mailbox,
    { command: 'orchestration check', reply: { messages: checkBatch } },
    { command: 'orchestration inbox', reply: { messages: inboxWindow } },
  ]);
  const polledEvents = await polled.adapter.pollEvents('run_kernel', 'ctx_race', 500);
  assert.deepEqual(polledEvents.map(({ id }) => id), ['norm-100', 'high-101']);
  polled.runner.assertFinished();

  const settled = adapterFor([
    mailbox,
    { command: 'orchestration check', reply: { messages: checkBatch } },
    { command: 'orchestration inbox', reply: { messages: inboxWindow } },
  ]);
  const settlement = await settled.adapter.waitForWorkerSettlement('run_kernel', 'ctx_race', 500);
  assert.equal(settlement?.id, 'norm-100');
  assert.equal(settlement?.type, 'worker_done');
  settled.runner.assertFinished();

  // Even when both high-101 and an earlier normal worker_done appear in saturated check out of order,
  // merging inbox restores chronological order so worker_done wins.
  const bothInCheck = [highEscalation101, ...normalPrefix.slice(0, 98), normalDone100];
  const reordered = adapterFor([
    mailbox,
    { command: 'orchestration check', reply: { messages: bothInCheck } },
    { command: 'orchestration inbox', reply: { messages: inboxWindow } },
  ]);
  const orderedSettlement = await reordered.adapter.waitForWorkerSettlement('run_kernel', 'ctx_race', 500);
  assert.equal(orderedSettlement?.id, 'norm-100');
  assert.equal(orderedSettlement?.type, 'worker_done');
  reordered.runner.assertFinished();
});
