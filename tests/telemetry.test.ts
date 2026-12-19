import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { KernelApiService } from '../src/api/service.js';
import { runUsageReportCli } from '../src/cli.js';
import {
  Autopilot, calculateStepCost, collectAndRecordStepUsage, createKernelApiServer, DEFAULT_PRICING_CONFIG,
  extractNativeUsage, getTaskUsageReport, getUsageAnalytics, Ledger, ObservableLedger, parsePricingConfig,
  PricingStore, queryCcSwitchSessionUsage, recordProviderCooldown, recordStepUsage, resolveModelPrice,
  resolveStepUsage, safeRecordStepUsage, TaskStateMachine, verifyCommit,
  type AutopilotOrca, type OrcaWorkerEvent, type WorkerStartRequest,
} from '../src/index.js';
import { writeDoc } from '../src/planner/memory.js';

const TOKEN = 'telemetry-test-token';
const AUTH = { Authorization: `Bearer ${TOKEN}` };

function createTempScope(t: TestContext, prefix = '.test-tmp-telemetry-') {
  const dir = mkdtempSync(join(process.cwd(), prefix));
  const closers: (() => void | Promise<void>)[] = [];
  t.after(async () => {
    for (let i = closers.length - 1; i >= 0; i -= 1) {
      try { await closers[i]!(); } catch { /* ignore close error during cleanup */ }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    defer(fn: () => void | Promise<void>) { closers.push(fn); },
  };
}

function httpRaw(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; buffer: Buffer; text: string }> {
  return new Promise((resolve, reject) => {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: {
          ...options.headers,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) }),
        },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on('data', (part: Buffer) => parts.push(part));
        res.on('error', reject);
        res.on('end', () => {
          const buffer = Buffer.concat(parts);
          resolve({ status: res.statusCode!, headers: res.headers, buffer, text: buffer.toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(6000, () => req.destroy(new Error('HTTP fixture timed out')));
    req.end(body);
  });
}

async function httpJson(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; body: any; headers: Record<string, string | string[] | undefined> }> {
  const res = await httpRaw(port, path, options);
  return { status: res.status, headers: res.headers, body: res.text ? JSON.parse(res.text) : null };
}

async function openWsEventReader(port: number): Promise<{ nextEvent: () => Promise<{ eventType: string; payload: any }>; close: () => void }> {
  const socket: Socket = connect(port, '127.0.0.1');
  await once(socket, 'connect');
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => { buffer = Buffer.concat([buffer, chunk]); });
  socket.on('error', () => {});

  const key = Buffer.from('telemetry-ws-key').toString('base64');
  socket.write([
    'GET /ws HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Authorization: Bearer ${TOKEN}`,
    `Sec-WebSocket-Key: ${key}`,
    'Sec-WebSocket-Version: 13',
    '',
    '',
  ].join('\r\n'));

  const waitFor = async <T>(reader: () => T | undefined): Promise<T> => {
    const signal = AbortSignal.timeout(6000);
    for (;;) {
      const value = reader();
      if (value !== undefined) return value;
      if (socket.destroyed) throw new Error('WebSocket closed early');
      await once(socket, 'data', { signal });
    }
  };

  await waitFor(() => {
    const end = buffer.indexOf('\r\n\r\n');
    if (end === -1) return undefined;
    const head = buffer.subarray(0, end).toString('ascii');
    buffer = buffer.subarray(end + 4);
    assert.ok(head.includes('101 Switching Protocols'), `Unexpected WS handshake: ${head}`);
    return head;
  });

  const nextEvent = async () => waitFor(() => {
    if (buffer.length < 2) return undefined;
    let length = buffer[1]! & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buffer.length < 4) return undefined;
      length = buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buffer.length < 10) return undefined;
      length = Number(buffer.readBigUInt64BE(2));
      offset = 10;
    }
    if (buffer.length < offset + length) return undefined;
    const payload = buffer.subarray(offset, offset + length);
    buffer = buffer.subarray(offset + length);
    return JSON.parse(payload.toString('utf8')) as { eventType: string; payload: any };
  });

  return { nextEvent, close: () => socket.destroy() };
}

test('SQLite migration v6 creates step_token_usage with all 35 columns, 5 indexes, idempotency, and dedupe_key uniqueness', (t) => {
  const { dir, defer } = createTempScope(t);
  const dbPath = join(dir, 'ledger.sqlite');
  const ledger = new Ledger(dbPath);
  defer(() => ledger.close());

  const columns = ledger.db.prepare('PRAGMA table_info(step_token_usage)').all().map((c) => String(c.name));
  const expectedColumns = [
    'id', 'task_id', 'project_id', 'run_id', 'dispatch_id', 'session_id',
    'stage', 'role', 'attempt', 'provider', 'model', 'effort', 'workflow_mode',
    'outcome', 'exit_code', 'duration_ms', 'model_calls', 'tool_calls', 'command_calls',
    'input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'uncached_input_tokens',
    'output_tokens', 'thinking_tokens', 'total_tokens', 'usage_source', 'dedupe_key',
    'cost_usd_snapshot', 'cost_cny_snapshot', 'pricing_version',
    'started_at', 'ended_at', 'created_at', 'meta_json',
  ];
  assert.deepEqual(columns, expectedColumns);

  const indexes = ledger.db.prepare(`
    SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'step_token_usage' AND name NOT LIKE 'sqlite_%' ORDER BY name
  `).all().map((row) => String(row.name));
  assert.deepEqual(indexes, [
    'step_token_usage_project_started',
    'step_token_usage_session',
    'step_token_usage_stage_role_model',
    'step_token_usage_started',
    'step_token_usage_task_started',
  ]);

  // Re-opening runs migrate() idempotently
  const reopened = new Ledger(dbPath);
  reopened.close();

  // Deduplication prevents double-counting
  const first = recordStepUsage(ledger, {
    taskId: 'task-dedupe',
    projectId: 'proj-a',
    stage: 'coding',
    role: 'backend',
    attempt: 1,
    provider: 'claude',
    model: 'claude-sonnet-4-5',
    outcome: 'succeeded',
    durationMs: 4200,
    modelCalls: 3,
    toolCalls: 8,
    commandCalls: 2,
    inputTokens: 15_000,
    cacheReadTokens: 10_000,
    cacheWriteTokens: 2_000,
    uncachedInputTokens: 3_000,
    outputTokens: 1_500,
    thinkingTokens: 500,
    totalTokens: 17_000,
    usageSource: 'native_usage',
    dedupeKey: 'coding:task-dedupe:attempt-1',
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_004_200,
  });
  assert.equal(first.recorded, true);
  assert.equal(first.duplicate, false);
  assert.ok(first.costUsdSnapshot !== null && first.costUsdSnapshot > 0);

  const second = recordStepUsage(ledger, {
    taskId: 'task-dedupe',
    projectId: 'proj-a',
    stage: 'coding',
    role: 'backend',
    attempt: 1,
    provider: 'claude',
    model: 'claude-sonnet-4-5',
    outcome: 'succeeded',
    inputTokens: 99_999,
    totalTokens: 99_999,
    usageSource: 'native_usage',
    dedupeKey: 'coding:task-dedupe:attempt-1',
    startedAt: 1_700_000_000_000,
  });
  assert.equal(second.recorded, false);
  assert.equal(second.duplicate, true);
  const count = Number(ledger.db.prepare('SELECT COUNT(*) AS cnt FROM step_token_usage WHERE task_id = ?').get('task-dedupe')?.cnt);
  assert.equal(count, 1);

  // Side-channel error guard never throws
  const caught: unknown[] = [];
  const failed = safeRecordStepUsage(
    ledger,
    {
      taskId: 'task-bad',
      stage: 'coding',
      role: 'backend',
      outcome: 'succeeded',
      usageSource: 'unavailable',
      dedupeKey: '   ', // triggers non-empty dedupeKey validation error
      startedAt: Date.now(),
    },
    undefined,
    (err) => caught.push(err),
  );
  assert.equal(failed, null);
  assert.equal(caught.length, 1);

  // Backward-compatible upgrade from a v5 database without step_token_usage
  const v5Path = join(dir, 'v5-legacy.sqlite');
  const legacyInit = new Ledger(v5Path);
  legacyInit.db.exec(`
    INSERT INTO projects (id, name, repo_path, default_branch, verify_command, created_at, updated_at)
    VALUES ('p-old', 'Legacy', '/old', 'main', 'test', 1000, 1000);
    DROP TABLE step_token_usage;
    DELETE FROM schema_migrations WHERE version = 6;
  `);
  legacyInit.close();
  const upgraded = new Ledger(v5Path);
  defer(() => upgraded.close());
  assert.equal(upgraded.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='step_token_usage'").get()?.name, 'step_token_usage');
  assert.equal(upgraded.db.prepare("SELECT name FROM projects WHERE id='p-old'").get()?.name, 'Legacy');
});

test('usage extraction obeys strict 3-tier priority: native_usage -> cc_switch_session -> unavailable (never fakes estimates)', (t) => {
  const { dir, defer } = createTempScope(t);

  // 1a. Anthropic native usage
  const claudeUsage = extractNativeUsage({
    event: {
      id: 'evt-1',
      dispatchId: 'disp-1',
      type: 'worker_done',
      stopReason: undefined,
      subject: 'done',
      body: 'completed',
      payload: {
        dispatchId: 'disp-1',
        sessionId: 'sess-claude-1',
        model: 'claude-sonnet-4-5',
        usage: {
          input_tokens: 4_000,
          cache_read_input_tokens: 20_000,
          cache_creation_input_tokens: 3_000,
          output_tokens: 1_200,
        },
      },
    },
  });
  assert.ok(claudeUsage);
  assert.equal(claudeUsage.usageSource, 'native_usage');
  assert.equal(claudeUsage.sessionId, 'sess-claude-1');
  assert.equal(claudeUsage.uncachedInputTokens, 4_000);
  assert.equal(claudeUsage.cacheReadTokens, 20_000);
  assert.equal(claudeUsage.cacheWriteTokens, 3_000);
  assert.equal(claudeUsage.inputTokens, 27_000);
  assert.equal(claudeUsage.outputTokens, 1_200);
  assert.equal(claudeUsage.totalTokens, 28_200);

  // 1b. OpenAI/Codex native usage (prompt_tokens includes cached_tokens; reasoning_tokens inside completion_tokens)
  const openaiUsage = extractNativeUsage({
    usage: {
      prompt_tokens: 10_000,
      prompt_tokens_details: { cached_tokens: 7_500 },
      completion_tokens: 2_000,
      completion_tokens_details: { reasoning_tokens: 800 },
      total_tokens: 12_000,
    },
  });
  assert.ok(openaiUsage);
  assert.equal(openaiUsage.uncachedInputTokens, 2_500);
  assert.equal(openaiUsage.cacheReadTokens, 7_500);
  assert.equal(openaiUsage.inputTokens, 10_000);
  assert.equal(openaiUsage.outputTokens, 2_000);
  assert.equal(openaiUsage.thinkingTokens, 800);
  assert.equal(openaiUsage.totalTokens, 12_000);
  assert.equal(openaiUsage.thinkingIncludedInOutput, true);

  // 1c. Transcript aggregation with requestId deduplication and tool/command call counts
  const transcriptUsage = extractNativeUsage({
    workerOutput: {
      text: 'ok',
      transcript: {
        messages: [
          {
            id: 'req-1',
            role: 'assistant',
            model: 'gemini-3-pro',
            blocks: [
              { type: 'tool_use', name: 'read_file' },
              { type: 'tool_use', name: 'bash' },
            ],
            usage: { promptTokenCount: 5_000, cachedContentTokenCount: 2_000, candidatesTokenCount: 500, thoughtsTokenCount: 300 },
          },
          // Duplicate message ID should not double-count
          {
            id: 'req-1',
            role: 'assistant',
            model: 'gemini-3-pro',
            blocks: [],
            usage: { promptTokenCount: 5_000, cachedContentTokenCount: 2_000, candidatesTokenCount: 500, thoughtsTokenCount: 300 },
          },
          {
            id: 'req-2',
            role: 'assistant',
            model: 'gemini-3-pro',
            blocks: [{ type: 'tool_use', name: 'run_command' }],
            usage: { promptTokenCount: 6_000, cachedContentTokenCount: 4_000, candidatesTokenCount: 400, thoughtsTokenCount: 100 },
          },
        ],
      },
    },
  });
  assert.ok(transcriptUsage);
  assert.equal(transcriptUsage.usageSource, 'native_usage');
  assert.equal(transcriptUsage.model, 'gemini-3-pro');
  assert.equal(transcriptUsage.uncachedInputTokens, 5_000); // 3000 + 2000
  assert.equal(transcriptUsage.cacheReadTokens, 6_000);     // 2000 + 4000
  assert.equal(transcriptUsage.outputTokens, 900);
  assert.equal(transcriptUsage.thinkingTokens, 400);
  assert.equal(transcriptUsage.totalTokens, 12_300);
  assert.equal(transcriptUsage.toolCalls, 3);
  assert.equal(transcriptUsage.commandCalls, 2);

  // 2. Read-only CC Switch SQLite fallback with exact session_id and semantic_id deduplication
  const ccDbPath = join(dir, 'cc-switch.db');
  const ccDb = new DatabaseSync(ccDbPath);
  ccDb.exec(`
    CREATE TABLE proxy_request_logs (
      request_id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      app_type TEXT NOT NULL,
      model TEXT NOT NULL,
      request_model TEXT,
      pricing_model TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
      input_token_semantics INTEGER NOT NULL DEFAULT 0,
      session_id TEXT,
      provider_type TEXT,
      reasoning_effort TEXT,
      created_at INTEGER NOT NULL,
      data_source TEXT NOT NULL DEFAULT 'proxy'
    );
    CREATE TABLE session_usage_dedup (
      data_source TEXT NOT NULL,
      request_id TEXT NOT NULL,
      semantic_id TEXT NOT NULL,
      PRIMARY KEY (data_source, request_id)
    );
    -- Session A (Claude semantics=0): duplicate semantic_id across proxy and session_log -> keep proxy only!
    INSERT INTO proxy_request_logs VALUES
      ('r1', 'p1', 'claude', 'claude-sonnet-4-5', 'claude-sonnet-4-5', 'claude-sonnet-4-5', 1000, 300, 4000, 500, 0, 'sess-cc-1', 'claude', 'high', 1000, 'proxy'),
      ('r1-dup', 'p1', 'claude', 'claude-sonnet-4-5', 'claude-sonnet-4-5', 'claude-sonnet-4-5', 1000, 300, 4000, 500, 0, 'sess-cc-1', 'claude', 'high', 1001, 'session_log'),
      ('r2', 'p1', 'claude', 'claude-sonnet-4-5', 'claude-sonnet-4-5', 'claude-sonnet-4-5', 2000, 400, 6000, 0, 0, 'sess-cc-1', 'claude', 'high', 2000, 'session_log'),
      ('r-other', 'p1', 'claude', 'claude-sonnet-4-5', 'claude-sonnet-4-5', 'claude-sonnet-4-5', 99999, 99999, 0, 0, 0, 'sess-other', 'claude', 'high', 2500, 'proxy');
    INSERT INTO session_usage_dedup VALUES
      ('proxy', 'r1', 'sem-1'),
      ('session_log', 'r1-dup', 'sem-1'),
      ('session_log', 'r2', 'sem-2');
    -- Session B (Codex semantics=1): input_tokens includes cache_read_tokens
    INSERT INTO proxy_request_logs VALUES
      ('c1', 'p2', 'codex', 'gpt-5.3-codex', 'gpt-5.3-codex', 'gpt-5.3-codex', 10000, 800, 8000, 0, 1, 'sess-cc-codex', 'codex', 'medium', 3000, 'codex_session');
  `);
  ccDb.close();

  const ccResolved = resolveStepUsage(
    { workerRow: { sessionId: 'sess-cc-1' } },
    { ccSwitchDbPath: ccDbPath },
  );
  assert.equal(ccResolved.usageSource, 'cc_switch_session');
  assert.equal(ccResolved.modelCalls, 2); // r1 + r2 (r1-dup skipped!)
  assert.equal(ccResolved.uncachedInputTokens, 3_000);
  assert.equal(ccResolved.cacheReadTokens, 10_000);
  assert.equal(ccResolved.cacheWriteTokens, 500);
  assert.equal(ccResolved.inputTokens, 13_500);
  assert.equal(ccResolved.outputTokens, 700);
  assert.equal(ccResolved.totalTokens, 14_200);

  const codexCc = queryCcSwitchSessionUsage('sess-cc-codex', { dbPath: ccDbPath });
  assert.ok(codexCc);
  assert.equal(codexCc.uncachedInputTokens, 2_000);
  assert.equal(codexCc.cacheReadTokens, 8_000);
  assert.equal(codexCc.inputTokens, 10_000);
  assert.equal(codexCc.outputTokens, 800);
  assert.equal(codexCc.totalTokens, 10_800);

  // Missing CC Switch DB skips gracefully
  assert.equal(queryCcSwitchSessionUsage('sess-cc-1', { dbPath: join(dir, 'nonexistent.db') }), null);

  // 3. Unavailable fallback: NEVER fabricates token counts even when text body is huge
  const unavailable = resolveStepUsage(
    {
      event: {
        id: 'evt-no-usage',
        dispatchId: 'disp-no-usage',
        type: 'worker_done',
        stopReason: undefined,
        subject: 'Done',
        body: 'A'.repeat(20_000),
        payload: { dispatchId: 'disp-no-usage', sessionId: 'sess-unknown' },
      },
    },
    { ccSwitchDbPath: ccDbPath },
  );
  assert.equal(unavailable.usageSource, 'unavailable');
  assert.equal(unavailable.inputTokens, null);
  assert.equal(unavailable.cacheReadTokens, null);
  assert.equal(unavailable.cacheWriteTokens, null);
  assert.equal(unavailable.uncachedInputTokens, null);
  assert.equal(unavailable.outputTokens, null);
  assert.equal(unavailable.thinkingTokens, null);
  assert.equal(unavailable.totalTokens, null);

  // Persisting unavailable row enforces null tokens & null cost snapshot
  const ledger = new Ledger(join(dir, 'unavailable.sqlite'));
  defer(() => ledger.close());
  const rec = recordStepUsage(ledger, {
    taskId: 't-unavail',
    stage: 'coding',
    role: 'backend',
    model: 'claude-sonnet-4-5',
    outcome: 'succeeded',
    inputTokens: 1234, // even if someone passes a bogus number, unavailable must null it out
    totalTokens: 1234,
    usageSource: 'unavailable',
    dedupeKey: 'unavail-1',
    startedAt: Date.now(),
  });
  assert.equal(rec.costUsdSnapshot, null);
  assert.equal(rec.costCnySnapshot, null);
  const stored = ledger.db.prepare('SELECT input_tokens, total_tokens, cost_usd_snapshot FROM step_token_usage WHERE dedupe_key = ?').get('unavail-1');
  assert.equal(stored?.input_tokens, null);
  assert.equal(stored?.total_tokens, null);
  assert.equal(stored?.cost_usd_snapshot, null);
});

test('PricingStore hot-reloads by mtime+size, matches model aliases/prefixes, and recalculates historical step costs', async (t) => {
  const { dir, defer } = createTempScope(t);
  const pricingPath = join(dir, 'model-pricing.json');
  const store = new PricingStore(pricingPath);

  assert.equal(store.get().usdToCny, 7.25);
  assert.equal(store.get().multiplier, 1.0);
  assert.ok(resolveModelPrice('claude-sonnet-4-5-20250929', store.get()));
  assert.ok(resolveModelPrice('anthropic/claude-opus-4.6', store.get()));
  assert.ok(resolveModelPrice('gpt-5.3-codex', store.get()));

  // OpenAI thinkingIncludedInOutput avoids double-counting reasoning tokens
  const openaiCost = calculateStepCost(
    {
      usageSource: 'native_usage',
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      uncachedInputTokens: 1_000_000,
      outputTokens: 1_000_000,
      thinkingTokens: 400_000,
      totalTokens: 2_000_000,
      thinkingIncludedInOutput: true,
    },
    'gpt-5.3-codex',
    DEFAULT_PRICING_CONFIG,
  );
  // 1M input ($1.75) + 1M output ($14) = $15.75 (NOT $15.75 + 0.4M*$14)
  assert.equal(openaiCost.costUsd, 15.75);

  const ledger = new Ledger(join(dir, 'pricing.sqlite'));
  defer(() => ledger.close());

  // Record a historical step with default pricing (claude-sonnet-4-5: $3/M in, $15/M out, usdToCny=7.25)
  recordStepUsage(ledger, {
    taskId: 'task-recalc',
    projectId: 'proj-p',
    stage: 'coding',
    role: 'backend',
    model: 'claude-sonnet-4-5',
    outcome: 'succeeded',
    inputTokens: 1_000_000,
    uncachedInputTokens: 1_000_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 1_000_000,
    thinkingTokens: 0,
    totalTokens: 2_000_000,
    usageSource: 'native_usage',
    dedupeKey: 'recalc-1',
    startedAt: 1_700_000_000_000,
  }, store);

  // Snapshot should be $18.00 / ¥130.50
  const before = getTaskUsageReport(ledger, 'task-recalc', { pricingStore: store, recalc: true });
  assert.equal(before.totals.costUsd, 18);
  assert.equal(before.totals.costCny, 130.5);

  // Persist initial file, then mutate externally on disk to verify mtime+size hot reload
  store.update({ version: 'v2-disk', usdToCny: 8.0, multiplier: 1.0 });
  assert.equal(existsSync(pricingPath), true);
  await delay(30);
  const disk = parsePricingConfig(JSON.parse(readFileSync(pricingPath, 'utf8')));
  writeFileSync(pricingPath, `${JSON.stringify({ ...disk, version: 'v3-hot', usdToCny: 7.5, multiplier: 2.0 }, null, 2)}\n`, 'utf8');

  assert.equal(store.get().version, 'v3-hot');
  assert.equal(store.get().multiplier, 2.0);

  // Recalc=true reflects v3-hot ($18 * 2 = $36, ¥36 * 7.5 = ¥270), while snapshot stays $18 / ¥130.5
  const afterRecalc = getTaskUsageReport(ledger, 'task-recalc', { pricingStore: store, recalc: true });
  assert.equal(afterRecalc.pricingVersion, 'v3-hot');
  assert.equal(afterRecalc.totals.costUsd, 36);
  assert.equal(afterRecalc.totals.costCny, 270);
  assert.equal(afterRecalc.steps[0]!.costUsdSnapshot, 18);
  assert.equal(afterRecalc.steps[0]!.costCnySnapshot, 130.5);

  // Recalc=false returns historical snapshot
  const snapshotOnly = getTaskUsageReport(ledger, 'task-recalc', { pricingStore: store, recalc: false });
  assert.equal(snapshotOnly.totals.costUsd, 18);
  assert.equal(snapshotOnly.totals.costCny, 130.5);
});

test('REST API endpoints enforce Bearer auth, return waterfall/analytics/CSV-BOM export, and hot-update pricing with WebSocket broadcast', async (t) => {
  const { dir, defer } = createTempScope(t);
  const ledger = new ObservableLedger(join(dir, 'api.sqlite'));
  defer(() => ledger.close());
  const pricingPath = join(dir, 'model-pricing.json');
  const pricingUpdates: string[] = [];
  const api = createKernelApiServer({
    ledger,
    token: TOKEN,
    pricingPath,
    pollIntervalMs: 10,
    hooks: { pricingUpdated: (p) => { pricingUpdates.push(p.version); } },
  });
  const { port } = await api.listen();
  defer(() => api.close());

  // 1. Bearer auth enforced across all new endpoints
  for (const path of ['/api/tasks/t1/usage', '/api/analytics/usage', '/api/analytics/usage/export?format=csv', '/api/pricing']) {
    const unauth = await httpRaw(port, path);
    assert.equal(unauth.status, 401, `Expected 401 on ${path}`);
  }
  assert.equal((await httpJson(port, '/api/tasks/does-not-exist/usage', { headers: AUTH })).status, 404);

  // Seed project + task + multi-stage steps
  const proj = await httpJson(port, '/api/projects', {
    method: 'POST', headers: AUTH,
    body: { id: 'proj-alpha', name: '项目甲', repoPath: dir, verifyCommand: 'test' },
  });
  assert.equal(proj.status, 201);
  const taskRes = await httpJson(port, '/api/tasks', {
    method: 'POST', headers: AUTH,
    body: { id: 'task-1', projectId: 'proj-alpha', title: '实现账本接口' },
  });
  assert.equal(taskRes.status, 201);

  const baseTs = 1_750_000_000_000;
  recordStepUsage(ledger, {
    taskId: 'task-1', projectId: 'proj-alpha', stage: 'coding', role: 'backend', attempt: 1,
    provider: 'claude', model: 'claude-sonnet-4-5', outcome: 'succeeded', exitCode: 0,
    durationMs: 10_000, modelCalls: 4, toolCalls: 12, commandCalls: 3,
    inputTokens: 80_000, cacheReadTokens: 10_000, cacheWriteTokens: 10_000, uncachedInputTokens: 60_000,
    outputTokens: 4_000, thinkingTokens: 0, totalTokens: 84_000,
    usageSource: 'native_usage', dedupeKey: 't1-coding-1', startedAt: baseTs, endedAt: baseTs + 10_000,
    meta: { note: '中文备注,含逗号' },
  }, api.pricingStore);
  recordStepUsage(ledger, {
    taskId: 'task-1', projectId: 'proj-alpha', stage: 'verify', role: 'other', attempt: 1,
    outcome: 'succeeded', exitCode: 0, durationMs: 2_500, modelCalls: 0, toolCalls: 0, commandCalls: 2,
    inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, uncachedInputTokens: 0,
    outputTokens: 0, thinkingTokens: 0, totalTokens: 0,
    usageSource: 'native_usage', dedupeKey: 't1-verify-1', startedAt: baseTs + 11_000, endedAt: baseTs + 13_500,
  }, api.pricingStore);
  recordStepUsage(ledger, {
    taskId: 'task-1', projectId: 'proj-alpha', stage: 'review', role: 'reviewer', attempt: 1,
    provider: 'codex', model: 'gpt-5.3-codex', outcome: 'rejected', exitCode: 0,
    durationMs: 5_000, modelCalls: 1, toolCalls: 2, commandCalls: 0,
    inputTokens: 20_000, cacheReadTokens: 16_000, cacheWriteTokens: 0, uncachedInputTokens: 4_000,
    outputTokens: 1_000, thinkingTokens: 200, totalTokens: 21_000, thinkingIncludedInOutput: true,
    usageSource: 'native_usage', dedupeKey: 't1-review-1', startedAt: baseTs + 14_000, endedAt: baseTs + 19_000,
  }, api.pricingStore);
  recordStepUsage(ledger, {
    taskId: 'task-1', projectId: 'proj-alpha', stage: 'rework', role: 'backend', attempt: 1,
    provider: 'claude', model: 'claude-sonnet-4-5', outcome: 'succeeded', exitCode: 0,
    durationMs: 12_000, modelCalls: 5, toolCalls: 9, commandCalls: 2,
    inputTokens: 90_000, cacheReadTokens: 10_000, cacheWriteTokens: 5_000, uncachedInputTokens: 75_000,
    outputTokens: 5_000, thinkingTokens: 0, totalTokens: 95_000,
    usageSource: 'native_usage', dedupeKey: 't1-rework-1', startedAt: baseTs + 20_000, endedAt: baseTs + 32_000,
  }, api.pricingStore);
  recordStepUsage(ledger, {
    taskId: 'task-1', projectId: 'proj-alpha', stage: 'failover', role: 'backend', attempt: 2,
    provider: 'antigravity', model: 'gemini-4-neon', outcome: 'rate_limited', exitCode: null,
    durationMs: 3_000, usageSource: 'unavailable', dedupeKey: 't1-failover-1', startedAt: baseTs + 33_000, endedAt: baseTs + 36_000,
  }, api.pricingStore);

  // 2. GET /api/tasks/:id/usage waterfall + anomalies
  const taskUsage = await httpJson(port, '/api/tasks/task-1/usage', { headers: AUTH });
  assert.equal(taskUsage.status, 200);
  assert.deepEqual(taskUsage.body.steps.map((s: any) => s.stage), ['coding', 'verify', 'review', 'rework', 'failover']);
  assert.equal(taskUsage.body.totals.runs, 5);
  assert.equal(taskUsage.body.totals.rejectedRuns, 1);
  assert.equal(taskUsage.body.totals.failedRuns, 1);
  assert.equal(taskUsage.body.totals.knownUsageSteps, 4);
  assert.equal(taskUsage.body.totals.unavailableSteps, 1);
  assert.equal(taskUsage.body.totals.coverageRate, 0.8);
  assert.equal(taskUsage.body.totals.totalTokens, 200_000);
  const anomalyCodes = new Set(taskUsage.body.anomalies.map((a: any) => a.code));
  assert.ok(anomalyCodes.has('high_rework_ratio'));
  assert.ok(anomalyCodes.has('high_uncached_input'));
  assert.ok(anomalyCodes.has('missing_usage_coverage'));

  // 3. GET /api/analytics/usage
  const analytics = await httpJson(
    port,
    `/api/analytics/usage?since=${baseTs - 1000}&until=${baseTs + 100_000}&projectId=proj-alpha&recalc=1`,
    { headers: AUTH },
  );
  assert.equal(analytics.status, 200);
  assert.equal(analytics.body.summary.totalRuns, 5);
  assert.equal(analytics.body.summary.taskCount, 1);
  assert.equal(analytics.body.summary.coverageRate, 0.8);
  assert.equal(analytics.body.byStage.length, 5);
  assert.equal(analytics.body.byProject[0].projectId, 'proj-alpha');
  assert.equal(analytics.body.topTasks[0].taskId, 'task-1');
  const codexModel = analytics.body.byModel.find((m: any) => m.model === 'gpt-5.3-codex');
  assert.ok(codexModel);
  assert.equal(codexModel.cacheHitRate, 0.8); // 16000 / (16000 + 4000)

  // Filter by stage & invalid stage returns 400
  const reviewOnly = await httpJson(port, '/api/analytics/usage?stage=review', { headers: AUTH });
  assert.equal(reviewOnly.status, 200);
  assert.equal(reviewOnly.body.summary.totalRuns, 1);
  assert.equal((await httpJson(port, '/api/analytics/usage?stage=bogus', { headers: AUTH })).status, 400);

  // 4. Export CSV with UTF-8 BOM + JSON export
  const csvRes = await httpRaw(port, '/api/analytics/usage/export?format=csv&projectId=proj-alpha', { headers: AUTH });
  assert.equal(csvRes.status, 200);
  assert.ok(String(csvRes.headers['content-type']).startsWith('text/csv'));
  assert.equal(csvRes.buffer[0], 0xef);
  assert.equal(csvRes.buffer[1], 0xbb);
  assert.equal(csvRes.buffer[2], 0xbf);
  assert.ok(csvRes.text.includes('"{\"\"note\"\":\"\"中文备注,含逗号\"\"}"') || csvRes.text.includes('中文备注,含逗号'));

  const jsonExport = await httpJson(port, '/api/analytics/usage/export?format=json&projectId=proj-alpha', { headers: AUTH });
  assert.equal(jsonExport.status, 200);
  assert.equal(jsonExport.body.count, 5);

  // 5. GET & PUT /api/pricing with strict validation + WS broadcast + real-time recalc
  const initialPricing = await httpJson(port, '/api/pricing', { headers: AUTH });
  assert.equal(initialPricing.status, 200);
  assert.equal(initialPricing.body.usdToCny, 7.25);

  // Invalid pricing rejected with 400
  assert.equal((await httpJson(port, '/api/pricing', { method: 'PUT', headers: AUTH, body: { usdToCny: -5 } })).status, 400);
  assert.equal((await httpJson(port, '/api/pricing', { method: 'PUT', headers: AUTH, body: { unknownField: 123 } })).status, 400);

  const ws = await openWsEventReader(port);
  defer(() => ws.close());
  // Drain existing project/task events until queue is quiet, or just wait for pricing.updated
  const oldCostUsd = analytics.body.summary.costUsd;
  const putPricing = await httpJson(port, '/api/pricing', {
    method: 'PUT',
    headers: AUTH,
    body: { version: '2026-04-double', multiplier: 2.0, usdToCny: 8.0, reason: 'promo adjustment' },
  });
  assert.equal(putPricing.status, 200);
  assert.equal(putPricing.body.version, '2026-04-double');
  assert.deepEqual(pricingUpdates, ['2026-04-double']);

  let sawPricingEvent = false;
  for (let i = 0; i < 20; i += 1) {
    const evt = await ws.nextEvent();
    if (evt.eventType === 'pricing.updated') {
      sawPricingEvent = true;
      assert.equal(evt.payload.reason, 'promo adjustment');
      break;
    }
  }
  assert.equal(sawPricingEvent, true);

  const recalcAnalytics = await httpJson(port, '/api/analytics/usage?projectId=proj-alpha&recalc=1', { headers: AUTH });
  assert.equal(recalcAnalytics.body.pricingVersion, '2026-04-double');
  assert.ok(Math.abs(recalcAnalytics.body.summary.costUsd - oldCostUsd * 2) < 1e-4);
});

test('CLI usage-report outputs table, json, and UTF-8 BOM csv accurately', (t) => {
  const { dir } = createTempScope(t);
  const dbPath = join(dir, 'cli.sqlite');
  const pricingPath = join(dir, 'model-pricing.json');
  const ledger = new Ledger(dbPath);
  const now = Date.now();
  recordStepUsage(ledger, {
    taskId: 'cli-task-1',
    projectId: 'proj-cli',
    stage: 'planning',
    role: 'planner',
    provider: 'claude',
    model: 'claude-sonnet-4-5',
    outcome: 'succeeded',
    durationMs: 2_000,
    modelCalls: 1,
    inputTokens: 10_000,
    cacheReadTokens: 6_000,
    cacheWriteTokens: 0,
    uncachedInputTokens: 4_000,
    outputTokens: 1_000,
    thinkingTokens: 0,
    totalTokens: 11_000,
    usageSource: 'native_usage',
    dedupeKey: 'cli-1',
    startedAt: now - 60_000,
    endedAt: now - 58_000,
  });
  ledger.close();

  const tableOut = runUsageReportCli(['--db', dbPath, '--pricing', pricingPath, '--days', '7', '--project', 'proj-cli', '--format', 'table']);
  assert.ok(tableOut.includes('Agent Kernel 分步用量账本报告'));
  assert.ok(tableOut.includes('planning'));
  assert.ok(tableOut.includes('claude-sonnet-4-5'));

  const jsonOut = runUsageReportCli(['--db', dbPath, '--pricing', pricingPath, '--days', '7', '--format', 'json']);
  const parsed = JSON.parse(jsonOut);
  assert.equal(parsed.summary.totalRuns, 1);
  assert.equal(parsed.summary.totalTokens, 11_000);

  const csvOut = runUsageReportCli(['--db', dbPath, '--pricing', pricingPath, '--days', '7', '--format', 'csv']);
  assert.equal(csvOut.charCodeAt(0), 0xfeff);
  assert.ok(csvOut.includes('cli-task-1'));
});

test('main-flow hooks record verify, planning, coding, review, rework, and failover steps automatically', async (t) => {
  const { dir, defer } = createTempScope(t);
  const docs = join(dir, 'docs');
  const dbPath = join(dir, 'e2e.sqlite');
  const ledger = new Ledger(dbPath, docs);
  defer(() => ledger.close());
  const api = new KernelApiService(ledger);

  const repo = join(dir, 'repo');
  const git = (...args: string[]) => execFileSync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=t@local', '-c', 'commit.gpgsign=false', ...args],
    { cwd: dir, windowsHide: true, stdio: 'pipe' },
  );
  git('init', '-b', 'main', repo);
  writeFileSync(join(repo, 'app.js'), 'export const v = 0;\n');
  git('-C', repo, 'add', 'app.js');
  git('-C', repo, 'commit', '-m', 'base');
  const baseCommit = git('-C', repo, 'rev-parse', 'HEAD').toString('utf8').trim();

  // Direct verifyCommit hook test (passing & failing commands)
  writeFileSync(join(repo, 'app.js'), 'export const v = 1;\n');
  git('-C', repo, 'add', 'app.js');
  git('-C', repo, 'commit', '-m', 'direct verify commit');
  const directHead = git('-C', repo, 'rev-parse', 'HEAD').toString('utf8').trim();

  const directVerify = await verifyCommit({
    repoPath: repo,
    baseCommit,
    headCommit: directHead,
    contract: {
      commands: [{ file: process.execPath, args: ['-e', 'process.exit(0)'] }],
    },
    projectId: 'proj-direct',
    taskId: 'task-direct-verify',
    executionId: 'exec-direct-1',
    authorProvider: 'claude',
    reviewerProvider: 'codex',
    verifyProfile: 'fast',
    ledger,
  });
  assert.equal(directVerify.verdict, 'verified');
  const verifyRows = ledger.db.prepare('SELECT * FROM step_token_usage WHERE task_id = ?').all('task-direct-verify');
  assert.equal(verifyRows.length, 1);
  assert.equal(verifyRows[0]!.stage, 'verify');
  assert.equal(verifyRows[0]!.model_calls, 0);
  assert.equal(verifyRows[0]!.command_calls, 1);
  assert.equal(verifyRows[0]!.total_tokens, 0);
  assert.equal(verifyRows[0]!.exit_code, 0);
  assert.equal(verifyRows[0]!.outcome, 'succeeded');
  assert.equal(verifyRows[0]!.usage_source, 'native_usage');

  // Direct failing verifyCommit records non-zero exit_code and outcome='failed'
  const failVerify = await verifyCommit({
    repoPath: repo,
    baseCommit,
    headCommit: directHead,
    contract: {
      commands: [{ file: process.execPath, args: ['-e', 'process.exit(2)'] }],
    },
    projectId: 'proj-direct',
    taskId: 'task-direct-verify-fail',
    executionId: 'exec-direct-2',
    authorProvider: 'claude',
    reviewerProvider: 'codex',
    verifyProfile: 'fast',
    ledger,
  });
  assert.equal(failVerify.verdict, 'falsified');
  const failVerifyRow = ledger.db.prepare('SELECT * FROM step_token_usage WHERE task_id = ?').get('task-direct-verify-fail');
  assert.equal(failVerifyRow?.stage, 'verify');
  assert.equal(failVerifyRow?.outcome, 'failed');
  assert.equal(failVerifyRow?.exit_code, 2);
  assert.equal(failVerifyRow?.command_calls, 1);
  assert.equal(failVerifyRow?.total_tokens, 0);

  // Reset main back to baseCommit for Autopilot + Planner flow
  git('-C', repo, 'reset', '--hard', baseCommit);

  const projectId = 'proj-flow';
  api.registerProject({
    id: projectId,
    name: projectId,
    repoPath: repo,
    verifyCommand: 'node ok',
    contract: { commands: [{ file: process.execPath, args: ['-e', 'process.exit(0)'] }] },
  });
  for (const doc of ['PROFILE', 'STATE', 'DECISIONS'] as const) writeDoc(docs, projectId, doc, `## ${doc}`);

  let now = 1_760_000_000_000;
  const starts: WorkerStartRequest[] = [];
  const messages: OrcaWorkerEvent[] = [];
  const worktrees = new Map<string, string>();
  const orca: AutopilotOrca = {
    async findRepoId() { return 'repo-id'; },
    async startWorker(req) {
      starts.push(req);
      const id = `d-${starts.length}`;
      const wt = join(dir, `wt-${starts.length}`);
      if (req.taskId.startsWith('planner:')) {
        git('-C', repo, 'worktree', 'add', '--detach', wt, req.baseBranch!);
      } else {
        git('-C', repo, 'worktree', 'add', '-b', req.name!, wt, req.baseBranch!);
      }
      worktrees.set(id, wt);
      return { dispatchId: id, runId: 'run-1', worktree: `repo-id::${wt}`, state: 'running', terminalHandle: undefined, requestId: undefined };
    },
    async peekRunMessages() { return messages; },
    async sendToDispatch() {},
    async replyToMessage() {},
    async stopWorker() {},
    async releaseWorker() {},
    async removeWorktree(selector) {
      const wt = selector.split('::')[1]!;
      git('-C', repo, 'worktree', 'remove', '--force', wt);
    },
  };

  let reviewCalls = 0;
  const errors: unknown[] = [];
  const autopilot = new Autopilot(ledger, orca, {
    projectIds: [projectId],
    clock: () => { now += 1000; return now; },
    leaseDurationMs: 60_000,
    workerStallMs: 60_000,
    tempRoot: dir,
    router: {
      defaultRoutes: { backend: { provider: 'claude', model: 'claude-sonnet-4-5' }, research: { provider: 'claude', model: 'claude-sonnet-4-5' } },
      fallbackProviders: ['claude', 'codex', 'antigravity'],
    },
    reviewerProviders: ['codex', 'antigravity'],
    reviewerFactory: () => async () => {
      reviewCalls += 1;
      if (reviewCalls === 1) return { decision: 'reject', summary: 'Need another pass' };
      return { decision: 'approve', summary: 'Looks good' };
    },
    onError: (err) => errors.push(err),
  });
  defer(() => autopilot.stop());

  const tick = async () => {
    await autopilot.tick();
    await autopilot.idle();
    assert.deepEqual(errors, []);
  };

  // A) Planning stage
  const reqId = api.submitRequest({ projectId, prompt: 'Plan feature' }).id;
  await tick();
  const planDispatch = 'd-1';
  messages.push({
    id: 'msg-plan-1',
    dispatchId: planDispatch,
    type: 'worker_done',
    stopReason: undefined,
    subject: 'Plan ready',
    body: `BEGIN_PLAN_RESULT_JSON\n${JSON.stringify({ action: 'answer', summary: 'planned' })}\nEND_PLAN_RESULT_JSON`,
    payload: {
      dispatchId: planDispatch,
      usage: { input_tokens: 2_000, cache_read_input_tokens: 500, output_tokens: 400 },
    },
  });
  await tick();

  // B) Coding -> Verify -> Review (reject) -> Rework -> Verify -> Review (approve)
  const taskId = 'task-e2e';
  api.enqueueTask({
    id: taskId,
    projectId,
    title: 'Implement telemetry',
    spec: { kind: 'backend', goal: 'Add telemetry', acceptance: ['node ok'] },
  });
  await tick();
  const codingDispatch = 'd-2';
  const codingWt = worktrees.get(codingDispatch)!;
  writeFileSync(join(codingWt, 'app.js'), 'export const v = 2;\n');
  git('-C', codingWt, 'add', 'app.js');
  git('-C', codingWt, 'commit', '-m', 'coding attempt 1');
  messages.push({
    id: 'msg-coding-1',
    dispatchId: codingDispatch,
    type: 'worker_done',
    stopReason: undefined,
    subject: 'Coding done',
    body: 'Done round 1',
    payload: {
      dispatchId: codingDispatch,
      usage: { input_tokens: 10_000, cache_read_input_tokens: 4_000, output_tokens: 1_500 },
    },
  });
  await tick();

  // Rework turn on same resumed dispatch
  writeFileSync(join(codingWt, 'app.js'), 'export const v = 3;\n');
  git('-C', codingWt, 'add', 'app.js');
  git('-C', codingWt, 'commit', '-m', 'rework attempt 1');
  messages.push({
    id: 'msg-rework-1',
    dispatchId: codingDispatch,
    type: 'worker_done',
    stopReason: undefined,
    subject: 'Rework done',
    body: 'Done rework',
    payload: {
      dispatchId: codingDispatch,
      usage: { input_tokens: 5_000, cache_read_input_tokens: 8_000, output_tokens: 900 },
    },
  });
  await tick();

  // C) Failover stage: put primary provider 'claude' in cooldown, enqueue frontend task -> switches to 'codex' with stage='failover'
  recordProviderCooldown(ledger, 'claude', now + 3_600_000, now, { reason: 'rate_limited' });
  const failoverTaskId = 'task-failover';
  api.enqueueTask({
    id: failoverTaskId,
    projectId,
    title: 'Frontend failover task',
    spec: { kind: 'frontend', goal: 'Build UI', acceptance: ['node ok'] },
  });
  await tick();
  const failoverDispatch = `d-${starts.length}`;
  const failoverWt = worktrees.get(failoverDispatch)!;
  writeFileSync(join(failoverWt, 'app.js'), 'export const ui = 1;\n');
  git('-C', failoverWt, 'add', 'app.js');
  git('-C', failoverWt, 'commit', '-m', 'failover work');
  messages.push({
    id: 'msg-failover-1',
    dispatchId: failoverDispatch,
    type: 'worker_done',
    stopReason: undefined,
    subject: 'Failover done',
    body: 'Done after failover',
    payload: {
      dispatchId: failoverDispatch,
      usage: { prompt_tokens: 6_000, prompt_tokens_details: { cached_tokens: 2_000 }, completion_tokens: 700, total_tokens: 6_700 },
    },
  });
  await tick();

  // Verify all stages recorded in step_token_usage
  const planSteps = getTaskUsageReport(ledger, `planner:${reqId}`);
  assert.equal(planSteps.steps.length, 1);
  assert.equal(planSteps.steps[0]!.stage, 'planning');
  assert.equal(planSteps.steps[0]!.role, 'planner');
  assert.equal(planSteps.steps[0]!.usageSource, 'native_usage');
  assert.equal(planSteps.steps[0]!.totalTokens, 2_900);

  const e2eSteps = getTaskUsageReport(ledger, taskId);
  const stages = e2eSteps.steps.map((s) => `${s.stage}:${s.role}:${s.outcome}`);
  assert.ok(stages.includes('coding:backend:succeeded'), `Missing coding step in ${JSON.stringify(stages)}`);
  assert.ok(stages.includes('verify:other:succeeded'), `Missing verify step in ${JSON.stringify(stages)}`);
  assert.ok(stages.includes('review:reviewer:rejected'), `Missing rejected review step in ${JSON.stringify(stages)}`);
  assert.ok(stages.includes('rework:backend:succeeded'), `Missing rework step in ${JSON.stringify(stages)}`);
  assert.ok(stages.includes('review:reviewer:succeeded'), `Missing approved review step in ${JSON.stringify(stages)}`);

  const failoverSteps = getTaskUsageReport(ledger, failoverTaskId);
  const foStep = failoverSteps.steps.find((s) => s.stage === 'failover');
  assert.ok(foStep, `Expected failover stage in ${JSON.stringify(failoverSteps.steps)}`);
  assert.equal(foStep.role, 'frontend');
  assert.equal(foStep.outcome, 'succeeded');
  assert.equal(foStep.usageSource, 'native_usage');
  assert.equal(foStep.totalTokens, 6_700);
});
