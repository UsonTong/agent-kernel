import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  classifyFailure, ExecFileQuotaCommandRunner, Ledger, parseAgyUsage, parseCodexRateLimits, probeAgyUsage,
  probeCodexRateLimits, probeProviderQuota, ProviderBudget, type BudgetOptions, type FailureClassification,
  type FailureSignal, type ProviderQuota, type QuotaCommandRunner,
} from '../src/index.js';

test('classifies the six failure classes and keeps Claude API-key throttling separate from subscription limits', () => {
  const nowMs = Date.parse('2026-12-11T00:00:00Z');
  const cases: [FailureSignal, FailureClassification][] = [
    [{ provider: 'claude', authMode: 'api_key', stdout: '{"type":"result","api_error_status":429,"api_error":"rate_limit_error","is_error":true}' },
      { category: 'rate_limited', action: 'retry_backoff' }],
    [{ provider: 'claude', authMode: 'api_key', httpStatus: 429, message: 'usage limit reached' },
      { category: 'rate_limited', action: 'retry_backoff' }],
    [{ provider: 'claude', authMode: 'subscription', stdout: [
      '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1796947200}}',
      '{"type":"result","subtype":"success","is_error":true,"api_error":"usage_limit_reached","api_error_status":429}',
    ].join('\n') }, { category: 'quota_exhausted', action: 'handoff_or_cooldown', resetAt: new Date(1796947200_000).toISOString() }],
    [{ provider: 'codex', exitCode: 1, stdout: '{"type":"error","message":"You’ve hit your usage limit. Try again in 2h30m."}\n{"type":"turn.failed"}', nowMs },
      { category: 'quota_exhausted', action: 'handoff_or_cooldown', resetAt: '2026-12-11T02:30:00.000Z' }],
    [{ provider: 'agy', exitCode: 3, event: { status: 'ERROR' } }, { category: 'quota_exhausted', action: 'handoff_or_cooldown' }],
    [{ provider: 'antigravity', exitCode: 3, event: { status: 'ERROR', response: 'Individual quota reached. Resets in 111h1m51s.' }, nowMs },
      { category: 'quota_exhausted', action: 'handoff_or_cooldown', resetAt: '2026-12-15T15:01:51.000Z' }],
    [{ provider: 'agy', exitCode: 1, event: { status: 'ERROR', response: 'API error (status 429 Too Many Requests)' } },
      { category: 'rate_limited', action: 'retry_backoff' }],
    [{ provider: 'grok', exitCode: 0, stdout: '{"type":"result","is_error":true,"result":"Provider could not complete the turn"}' },
      { category: 'model_failure', action: 'fail_or_rework' }],
    [{ provider: 'codex', event: { blockedReason: 'agent-interactive-prompt' } }, { category: 'auth_invalid', action: 'trip_circuit' }],
    [{ provider: 'codex', event: { payload: { stopReason: 'start-blocked' } } }, { category: 'auth_invalid', action: 'trip_circuit' }],
    [{ provider: 'claude', httpStatus: 401, stderr: 'Bad credentials' }, { category: 'auth_invalid', action: 'trip_circuit' }],
    [{ provider: 'claude', event: { error: { code: 'authentication_failed' } } }, { category: 'auth_invalid', action: 'trip_circuit' }],
    [{ provider: 'grok', stderr: 'Invalid API key' }, { category: 'auth_invalid', action: 'trip_circuit' }],
    [{ provider: 'grok', stderr: 'Incorrect API key' }, { category: 'auth_invalid', action: 'trip_circuit' }],
    [{ provider: 'codex', stderr: 'Not logged in' }, { category: 'auth_invalid', action: 'trip_circuit' }],
    [{ provider: 'agy', stderr: 'Not signed in' }, { category: 'auth_invalid', action: 'trip_circuit' }],
    [{ provider: 'codex', watchdog: 'no_output' }, { category: 'stalled', action: 'retry_backoff' }],
    [{ provider: 'codex', message: 'total runtime timeout' }, { category: 'stalled', action: 'retry_backoff' }],
    [{ provider: 'codex', message: 'Tool error' }, { category: 'model_failure', action: 'fail_or_rework' }],
    [{ provider: 'codex', message: 'You hit your usage limit. Resets at 2026-12-22T08:00:00Z', nowMs },
      { category: 'quota_exhausted', action: 'handoff_or_cooldown', resetAt: '2026-12-22T08:00:00.000Z' }],
    [{ provider: 'codex', message: 'insufficient_quota', nowMs }, { category: 'quota_exhausted', action: 'handoff_or_cooldown' }],
    [{ provider: 'grok', exitCode: 137, stderr: 'Unknown termination reason' }, { category: 'unknown', action: 'trip_circuit' }],
  ];
  for (const [signal, expected] of cases) assert.deepEqual(classifyFailure(signal), expected, JSON.stringify(signal));
});

const resetAt = '2026-12-12T09:30:00.000Z';
const agyOutput = JSON.stringify({
  conversation_id: '', status: 'SUCCESS', response: '', duration_seconds: 1.1, num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  command: { name: 'usage', data: { description: 'Model usage and quota', groups: [
    { name: 'Gemini', description: 'Gemini models', buckets: [{
      id: 'gemini_window', name: 'Gemini', description: 'Quota window', window: 'weekly', remaining_fraction: 0.07, reset_time: resetAt,
    }] },
    { name: 'Claude', description: 'Claude models', buckets: [{
      id: 'claude_window', name: 'Claude', description: 'Quota window', window: 'weekly', remaining_fraction: 0.65, reset_time: resetAt,
    }] },
  ] } },
});
const codexPrimary = { usedPercent: 25, windowDurationMins: 300, resetsAt: Date.parse(resetAt) / 1000 };
const codexSecondary = { usedPercent: 80, windowDurationMins: 10080, resetsAt: Date.parse(resetAt) / 1000 };
const codexOutput = [
  '{"id":1,"result":{"userAgent":"codex_cli/0.177.0","platformFamily":"windows"}}',
  '{"method":"account/rateLimits/updated","params":{}}',
  JSON.stringify({ id: 2, result: {
    rateLimits: { limitId: 'codex', primary: codexPrimary, secondary: codexSecondary },
    rateLimitsByLimitId: {
      codex: { limitId: 'codex', primary: codexPrimary, secondary: codexSecondary },
      another_bucket: { limitId: 'another_bucket', primary: { ...codexPrimary, usedPercent: 0 }, secondary: null },
    },
  } }),
].join('\n');

test('parses real provider quota response shapes and uses no live query for Claude or Grok', async () => {
  const calls: unknown[] = [];
  const runner: QuotaCommandRunner = {
    async run(file, args, options) {
      calls.push([file, args, options]);
      return file === 'agy-fixture' ? agyOutput : codexOutput;
    },
  };
  const agy = await probeAgyUsage({ runner, agyExecutable: 'agy-fixture' });
  assert.equal(agy.liveProbeSupported, true);
  assert.deepEqual(agy.windows.map(({ group, bucket, remainingPercent, resetAt }) => [group, bucket, Math.round(remainingPercent), resetAt]), [
    ['Gemini', 'gemini_window', 7, resetAt], ['Claude', 'claude_window', 65, resetAt],
  ]);
  const codex = await probeCodexRateLimits({ runner, codexExecutable: 'codex-fixture', timeoutMs: 500 });
  assert.deepEqual(codex.windows, [
    { group: 'codex', bucket: 'primary', remainingPercent: 75, resetAt, windowDurationMins: 300 },
    { group: 'codex', bucket: 'secondary', remainingPercent: 20, resetAt, windowDurationMins: 10080 },
    { group: 'another_bucket', bucket: 'primary', remainingPercent: 100, resetAt, windowDurationMins: 300 },
  ]);
  for (const provider of ['claude', 'grok'] as const) {
    assert.deepEqual(await probeProviderQuota(provider, { runner }), { provider, liveProbeSupported: false, windows: [] });
  }
  assert.deepEqual(calls, [
    ['agy-fixture', ['usage', '--json'], {}],
    ['codex-fixture', ['app-server'], { rpcMethod: 'account/rateLimits/read', timeoutMs: 500 }],
  ]);
  assert.throws(() => parseAgyUsage('{"status":"ERROR"}'), /Invalid agy/);
  assert.throws(() => parseCodexRateLimits('{"id":2,"error":{"message":"not logged in"}}'), /rateLimits\/read failed/);
});

test('execFile app-server transport initializes before sending the read-only quota request', async () => {
  const runner = new ExecFileQuotaCommandRunner();
  const stdout = await runner.run(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const lines = require('node:readline').createInterface({ input: process.stdin });
    const expected = ['initialize', 'initialized', 'account/rateLimits/read'];
    lines.on('line', (line) => {
      const msg = JSON.parse(line);
      assert.equal(msg.method, expected.shift());
      if (msg.method === 'initialize') {
        assert.equal(msg.params.clientInfo.name, 'agent_kernel');
        process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
      }
      if (msg.method === 'account/rateLimits/read') {
        assert.equal(expected.length, 0);
        process.stdout.write(JSON.stringify({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 20 } } } }) + '\\n');
      }
    });
  `], { rpcMethod: 'account/rateLimits/read', timeoutMs: 5000 });
  assert.deepEqual(parseCodexRateLimits(stdout).windows, [{ group: 'codex', bucket: 'primary', remainingPercent: 80, resetAt: null }]);
});

function budgetFixture(t: TestContext) {
  const directory = mkdtempSync(join(process.cwd(), '.test-tmp-budget-'));
  const ledger = new Ledger(join(directory, 'budget.sqlite'));
  t.after(() => {
    ledger.close();
    rmSync(directory, { recursive: true });
  });
  ledger.db.exec(`
    INSERT INTO projects (id, name, repo_path, default_branch, verify_command, created_at, updated_at)
    VALUES ('p', 'P', '/repo', 'main', 'pnpm test', 0, 0);
    INSERT INTO tasks (id, project_id, title, spec_json, created_at, updated_at)
    VALUES ('a', 'p', 'A', '{}', 0, 0), ('b', 'p', 'B', '{}', 0, 0), ('c', 'p', 'C', '{}', 0, 0);
  `);
  const config: BudgetOptions = {
    providers: { claude: { dailyLimit: 100, weeklyLimit: 120 }, grok: { dailyLimit: 100, weeklyLimit: 200 },
      codex: { dailyLimit: 100, weeklyLimit: 200 }, agy: { dailyLimit: 100, weeklyLimit: 200, reserveRatio: 0.3 } },
    maxGlobalHandoffs: 3, maxTaskHandoffs: 2,
  };
  return { ledger, config, budget: new ProviderBudget(ledger, config) };
}

test('enforces daily and weekly reserve thresholds and expires cooldowns across UTC boundaries', (t) => {
  const { ledger, budget, config } = budgetFixture(t);
  const saturday = Date.parse('2026-12-12T12:00:00Z');
  const sunday = Date.parse('2026-12-13T00:00:00Z');
  const monday = Date.parse('2026-12-14T00:00:00Z');
  budget.recordUsage('claude', 79, saturday);
  assert.equal(budget.canDispatchProvider('claude', { nowMs: saturday, estimatedCost: 1 }).allowed, true);
  assert.deepEqual(budget.canDispatchProvider('claude', { nowMs: saturday, estimatedCost: 2 }), { allowed: false, reason: 'daily_budget_reserved' });
  budget.recordUsage('claude', 1, saturday);
  assert.deepEqual(budget.canDispatchProvider('claude', { nowMs: sunday - 1 }), { allowed: false, reason: 'daily_budget_reserved' });
  assert.equal(budget.canDispatchProvider('claude', { nowMs: sunday }).allowed, true);
  budget.recordUsage('claude', 16, sunday);
  assert.deepEqual(budget.canDispatchProvider('claude', { nowMs: sunday }), { allowed: false, reason: 'weekly_budget_reserved' });
  budget.recordUsage('claude', 80, monday + 60_000);
  assert.equal(budget.canDispatchProvider('claude', { nowMs: monday }).allowed, true);

  const reset = new Date(monday + 5000).toISOString();
  budget.recordCooldown('grok', reset, monday);
  const rebuilt = new ProviderBudget(ledger, config);
  assert.deepEqual(rebuilt.canDispatchProvider('grok', { nowMs: monday + 4999 }), { allowed: false, reason: 'provider_cooldown' });
  assert.equal(rebuilt.canDispatchProvider('grok', { nowMs: monday + 5000 }).allowed, true);
  assert.equal(ledger.queryEvents().filter(({ eventType }) => eventType === 'routing.usage_recorded').length, 4);
});

test('rejects at the live boundary and retains global and per-task handoff counts in SQLite', (t) => {
  const { ledger, budget, config } = budgetFixture(t);
  const live = (remainingPercent: number, provider: ProviderQuota['provider'] = 'codex'): ProviderQuota => ({
    provider, liveProbeSupported: true, windows: [{ group: 'primary', bucket: 'main', remainingPercent, resetAt: null }],
  });
  assert.deepEqual(budget.canDispatchProvider('codex', { nowMs: 0, liveQuota: live(20) }), { allowed: false, reason: 'live_quota_reserved' });
  assert.equal(budget.canDispatchProvider('codex', { nowMs: 0, liveQuota: live(21) }).allowed, true);
  assert.deepEqual(budget.canDispatchProvider('agy', { nowMs: 0, liveQuota: live(30, 'antigravity') }),
    { allowed: false, reason: 'live_quota_reserved' });
  assert.deepEqual(budget.canDispatchProvider('agy', { nowMs: 0, liveQuota: live(99, 'antigravity'), quotaGroup: 'missing' }),
    { allowed: false, reason: 'live_quota_unavailable' });
  assert.deepEqual(budget.recordHandoff('a', 'agy', 'antigravity', 0), { allowed: false, reason: 'same_provider' });
  assert.equal(budget.recordHandoff('a', 'claude', 'codex', 1).allowed, true);
  assert.equal(budget.recordHandoff('a', 'codex', 'grok', 2).allowed, true);
  assert.deepEqual(budget.recordHandoff('a', 'grok', 'claude', 3), { allowed: false, reason: 'task_handoff_limit' });
  assert.equal(budget.recordHandoff('b', 'claude', 'codex', 3).allowed, true);
  const rebuilt = new ProviderBudget(ledger, config);
  assert.deepEqual(rebuilt.recordHandoff('c', 'grok', 'claude', 4), { allowed: false, reason: 'global_handoff_limit' });
  assert.equal(ledger.queryEvents({ taskId: 'a' }).length, 2);
  assert.equal(ledger.queryEvents({ taskId: 'c' }).length, 0);
});
