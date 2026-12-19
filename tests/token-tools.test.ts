import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkpoint, handoffMs, inspectSnapshot, readEvents, targets } from '../src/autopilot/token-precheck.js';
import { evaluate } from '../scripts/token-inspect.js';
import { guidance, tokenBrief } from '../src/autopilot/token-budget.js';
import { buildWorkerBrief, buildReworkMessage } from '../src/autopilot/brief.js';

const now = Date.UTC(2026, 11, 19);
const guarded = Object.entries(targets).flatMap(([projectId, prefixes]) => prefixes.map(id => ({
  id, projectId, title: '禁止接单', updatedAt: now, status: 'paused', spec: { constraints: ['禁止 adb'] }, executionHealth: null,
})));
const sample = {
  health: { status: 'ok', runtimeMode: 'win-native', platform: 'win32', now: new Date(now).toISOString(),
    activeTasks: 0, pendingDecisions: 0, projects: Object.keys(targets).map(id => ({ id })),
    autopilotProjects: Object.keys(targets), planRequests: { queued: 0 } },
  cards: [], tasks: guarded, freeGiB: 25, processes: ['node'], port5037: false, events: { seq: 0, fingerprint: '0'.repeat(64) },
};
const task = { id: 't', projectId: 'p', title: 'build', updatedAt: now, status: 'running', spec: {} };
const card = { id: 'c', title: 'review', question: 'fixture', status: 'open' };

test('15 minute replay includes a missed acknowledgement, same-count card replacement, recurring risks and handoff', t => {
  const dir = mkdtempSync(join(process.cwd(), '.token-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, 'v1.json');
  const pending = () => JSON.parse(readFileSync(state, 'utf8')).pending;
  const outcomes: string[] = [];
  function tick(data = {}, ack = true) {
    const time = now + outcomes.length * 900000;
    const input = { ...sample, ...data };
    const result = inspectSnapshot({ ...input, health: { ...input.health, now: new Date(time).toISOString() } }, time);
    const reason = typeof result === 'string' ? result : checkpoint(dir, time, result);
    outcomes.push(reason);
    if (ack && typeof result !== 'string' && pending()) checkpoint(dir, time, { ack: pending() });
    return reason;
  }
  assert.equal(tick({}, false), 'first');
  const first = pending();
  assert.equal(tick(), 'pending');
  for (let i = 0; i < 7; i++) assert.equal(tick(), 'stable');
  assert.equal(tick(), 'handoff');
  const open = { health: { ...sample.health, pendingDecisions: 1 }, cards: [card] };
  assert.equal(tick(open), 'changed');
  assert.equal(tick({ ...open, cards: [{ ...card, id: 'replacement' }] }), 'changed');
  assert.throws(() => checkpoint(dir, now + 3 * handoffMs, { ack: first }));
  for (let i = 0; i < 2; i++) {
    assert.equal(tick({ freeGiB: 1 }), 'disk');
    assert.equal(tick({ processes: ['adb.exe'] }), 'device-or-order');
    assert.equal(tick({ ...open, cards: [{ ...card, question: '接单' }] }), 'device-or-order');
    assert.equal(tick({ health: { ...sample.health, activeTasks: 1 } }), 'uncertain');
  }
  assert.equal(tick({ tasks: [...guarded, { ...task, status: 'queued' }] }), 'changed');
  assert.ok(!readFileSync(state, 'utf8').includes('fixture'));
  console.log({ scheduled: outcomes.length, wakes: outcomes.filter(x => x !== 'stable').length, outcomes });
  writeFileSync(state, '{}');
  assert.throws(() => tick());
});

test('missing and stale execution data wake, renewal alone is not progress', () => {
  const inspect = (executionHealth?: object | null) => inspectSnapshot({ ...sample, health: { ...sample.health, activeTasks: 1 },
    tasks: [...guarded, { ...task, executionHealth }] }, now);
  assert.equal(inspect(null), 'execution');
  assert.equal(inspect(), 'execution');
  const progress = { current: true, health: 'progressing', leaseExpiresAt: now + 500, lastProgressAt: now };
  assert.equal(inspect({ ...progress, health: 'report_stale' }), 'execution');
  assert.equal(inspect({ ...progress, health: 'model_failure' }), 'execution');
  assert.deepEqual(inspect(progress), inspect({ ...progress, leaseExpiresAt: now + 900, lastHeartbeatAt: now }));
  assert.notDeepEqual(inspect(progress), inspect({ ...progress, lastProgressAt: now - 1 }));
  assert.throws(() => inspectSnapshot({ ...sample, health: null }, now));
  assert.throws(() => inspectSnapshot({ ...sample, processes: [] }, now));
});

test('dispatch keeps acceptance and completion protocol, budgets only advise', () => {
  const brief = buildWorkerBrief({ taskId: 't', title: 'work', projectName: 'p', branch: 'feature', defaultBranch: 'main',
    spec: { goal: 'goal', kind: 'test', dispatchable: true, verifyProfile: 'standard', acceptance: [], constraints: [] },
    contract: { commands: [{ file: 'pnpm', args: ['test'] }] } });
  assert.match(brief, /pnpm test/);
  for (const text of [brief, buildReworkMessage({ attempt: 1, maxRework: 2, branch: 'feature', verdict: 'failed', reasons: [] })]) {
    assert.ok(text.includes(tokenBrief) && text.includes('COMMIT='));
  }
  assert.equal(guidance(undefined, true).usage, null);
  assert.equal(guidance(50000, false).maxChars, 500);
  assert.equal(guidance(80000, false).handoff, true);
  assert.equal(guidance(120000, false).suggestNewSession, false);
  assert.equal(guidance(120000, true).suggestNewSession, true);
});

test('private full logs, bounded output, exit, timeout, cancel, handoff', t => {
  const home = mkdtempSync(join(process.cwd(), '.token-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  function run(body: string, expected: number, duration = 5000, input = '') {
    const result = spawnSync(process.execPath, ['dist/scripts/token-run.js', String(duration), '--', process.execPath, '-e', body],
      { encoding: 'utf8', timeout: 15000, input, env: { ...process.env, HOME: home, USERPROFILE: home,
        KERNEL_SESSION_TOKENS: '120000', KERNEL_SAFE_POINT: '1', KERNEL_CANCEL_STDIN: '1' } });
    assert.equal(result.status, expected, result.stderr);
    assert.ok(result.stdout.trim().length <= 120 && !result.stdout.includes('fixture'));
    const summary = JSON.parse(result.stdout);
    const dir = join(home, '.agent-kernel-logs', summary.run);
    const report = JSON.parse(readFileSync(join(dir, 'handoff.json'), 'utf8'));
    assert.equal(report.suggestNewSession, expected === 0);
    const raw = readFileSync(join(dir, 'output.log'), 'utf8');
    console.log({ expected, raw: raw.length, summary: result.stdout.trim().length });
    return raw;
  }
  assert.equal(run("process.stdout.write('fixture'.repeat(10000));process.stderr.write('end')", 0), 'fixture'.repeat(10000) + 'end');
  run('process.exit(17)', 17);
  run('setTimeout(()=>{},30000)', 124, 250);
  run('setTimeout(()=>{},30000)', 143, 5000, 'cancel');
});

test('guards, nullable execution, sockets, risk latch and real pending CLI in an isolated home', async t => {
  const home = mkdtempSync(join(process.cwd(), '.token-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.agent-kernel-inspection', 'f78ac350-e023-4330-933d-abf706a30e5b');
  const cli = (...args: string[]) => spawnSync(process.execPath, ['dist/scripts/token-inspect.js', ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 10000,
  });
  const time = Date.now();
  const input = { ...sample, health: { ...sample.health, now: new Date(time).toISOString() } };
  assert.equal(guarded.length, 12);
  for (const item of guarded) {
    assert.equal(inspectSnapshot({ ...sample, tasks: guarded.filter(x => x !== item) }, now), 'uncertain');
  }
  assert.equal(evaluate(dir, input, time), 'first');
  const pending = cli('pending').stdout.trim();
  assert.match(pending, /^[a-f0-9-]{36}$/);
  assert.equal(cli('ack', pending).stdout.trim(), 'acknowledged');
  assert.equal(cli('pending').stdout.trim(), '');
  assert.equal(cli('ack', pending).status, 1);
  const later = Date.now();
  assert.equal(evaluate(dir, { ...input, tasks: guarded.map(t => ({ ...t, updatedAt: later })) }, later), 'stable');
  for (const risk of [{ port5037: true }, { processes: ['scrcpy'] }, { processes: ['adb'] }]) {
    assert.equal(evaluate(dir, { ...input, ...risk }, later), 'device-or-order');
    assert.equal(evaluate(dir, input, later), 'changed');
    assert.equal(evaluate(dir, input, later), 'pending');
  }
  assert.throws(() => inspectSnapshot({ ...input, port5037: null }, later));
  const event = { seq: 1, eventId: 'one', eventType: 'autopilot.message_received', payload: { body: '接单' } };
  const events = await readEvents(async () => [event]);
  assert.equal(evaluate(dir, { ...input, events }, later), 'changed');
  assert.equal(evaluate(dir, { ...input, events }, later), 'pending');
  assert.deepEqual(await readEvents(async () => [event, { ...event, seq: 2, eventType: 'lease.heartbeat', payload: {} }], events), events);
  await assert.rejects(readEvents(async () => [], events));
  await assert.rejects(readEvents(async () => { throw new Error('offline'); }, events));
});
