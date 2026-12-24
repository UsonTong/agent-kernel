import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  AgentAdapterRegistry, assertAllowedCodingProvider, assertValidSubtaskDepth, buildWorkerBrief,
  createKernelApiServer, detectStalledActiveTasks, DisallowedProviderError, generateHandoffCheckpoint,
  loadWorkflowMd, ObservableLedger, parseTaskSpec, parseWorkflowMd, recordTaskArtifact,
  resolveAdapterModelEffort, runTier0WatchdogPass, runWorkflowHook, SubtaskDepthExceededError,
  TaskStateMachine, WorkspaceManager, type KernelApiOptions,
} from '../src/index.js';

const token = 'v2-wave3-test-token';
const auth = { Authorization: `Bearer ${token}` };

function http(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number } = {},
): Promise<{ status: number; body: any }> {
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
          ...(body === undefined ? {} : {
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(body)),
          }),
        },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on('data', (part: Buffer) => parts.push(part));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(parts).toString('utf8');
          resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(options.timeoutMs ?? 15_000, () => req.destroy(new Error('HTTP request timed out')));
    req.end(body);
  });
}

async function apiFixture(t: TestContext, settings: Partial<KernelApiOptions> = {}) {
  const root = mkdtempSync(join(process.cwd(), '.test-tmp-v2-wave3-'));
  const ledger = new ObservableLedger(join(root, 'ledger.sqlite'));
  const api = createKernelApiServer({
    ledger,
    token,
    pollIntervalMs: 10,
    policyPath: join(root, 'policy.json'),
    ...settings,
  });
  const { port } = await api.listen();
  t.after(async () => {
    await api.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, ledger, api, port };
}

test('WORKFLOW.md parses YAML frontmatter + body, degrades gracefully when absent, and runs hooks with pipefail + policy guard', async (t) => {
  const dir = mkdtempSync(join(process.cwd(), '.test-tmp-v2-workflowmd-'));
  const emptyRepo = join(dir, 'empty-repo');
  const richRepo = join(dir, 'rich-repo');
  mkdirSync(emptyRepo);
  mkdirSync(richRepo);
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Missing WORKFLOW.md -> graceful zero-config defaults, never throws
  const absent = loadWorkflowMd(emptyRepo);
  assert.equal(absent.found, false);
  assert.equal(absent.path, null);
  assert.deepEqual(absent.config, {});
  assert.equal(absent.promptBody, '');

  // Valid WORKFLOW.md with all frontmatter fields + prompt body
  writeFileSync(join(richRepo, 'WORKFLOW.md'), [
    '---',
    'concurrency: 3',
    'defaultMode: v1_standard',
    'workspaceKind: git-worktree',
    'riskPaths:',
    '  - prisma/schema.prisma',
    '  - src/billing',
    'hooks:',
    '  after_create: "echo created"',
    '  before_run: "echo before"',
    '  after_run: "echo after"',
    '  before_remove: "echo cleanup"',
    '  verify: "pnpm test"',
    '  preview_deploy: "curl -f http://43.142.38.41:1212/health"',
    'rules:',
    '  - Never bypass SQLite transactions',
    '  - Always add regression tests for bugfixes',
    '---',
    '# Repo Instructions',
    'Keep patches focused and self-contained.',
    '',
  ].join('\n'));

  const loaded = loadWorkflowMd(richRepo);
  assert.equal(loaded.found, true);
  assert.equal(loaded.config.concurrency, 3);
  assert.equal(loaded.config.defaultMode, 'v1_standard');
  assert.equal(loaded.config.workspaceKind, 'git-worktree');
  assert.deepEqual(loaded.config.riskPaths, ['prisma/schema.prisma', 'src/billing']);
  assert.equal(loaded.config.hooks?.verify, 'pnpm test');
  assert.equal(loaded.config.rules?.length, 2);
  assert.match(loaded.promptBody, /Keep patches focused/);

  // Boundary & invalid frontmatter Zod validation
  assert.equal(parseWorkflowMd('---\nconcurrency: 24\n---\nbody').config.concurrency, 24);
  assert.throws(() => parseWorkflowMd('---\nconcurrency: 25\n---\nbody'), /concurrency|too_big|<=24/i);
  assert.throws(() => parseWorkflowMd('---\nconcurrency: 99\n---\nbody'), /concurrency|too_big|<=24/i);

  // Hook execution passes benign command
  const okHook = await runWorkflowHook('after_create', 'echo hook-ok', { cwd: richRepo });
  assert.equal(okHook.ok, true);
  assert.equal(okHook.blocked, false);
  assert.equal(okHook.exitCode, 0);
  assert.match(okHook.stdoutTail, /hook-ok/);

  // Hook execution enforces hardDeny policy BEFORE spawning
  const blockedRm = await runWorkflowHook('before_remove', 'rm -rf /srv/kernel', { cwd: richRepo });
  assert.equal(blockedRm.ok, false);
  assert.equal(blockedRm.blocked, true);
  assert.equal(blockedRm.ruleId, 'outside_workspace_delete');
  assert.equal(blockedRm.exitCode, null);

  const blockedCaddy = await runWorkflowHook('preview_deploy', 'systemctl restart caddy', { cwd: richRepo });
  assert.equal(blockedCaddy.blocked, true);
  assert.equal(blockedCaddy.ruleId, 'infra_chassis_43');

  // Strict non-zero exit code / bash pipefail prevents false green
  let hasBash = false;
  try {
    execFileSync('bash', ['--version'], { stdio: 'ignore', windowsHide: true });
    hasBash = true;
  } catch {
    hasBash = false;
  }
  if (hasBash) {
    const pipedFail = await runWorkflowHook('verify', 'false | cat', { cwd: richRepo, shell: 'bash' });
    assert.equal(pipedFail.ok, false);
    assert.equal(pipedFail.blocked, false);
    assert.notEqual(pipedFail.exitCode, 0);
  }
  const strictFail = await runWorkflowHook('before_run', 'exit 7', { cwd: richRepo });
  assert.equal(strictFail.ok, false);
  assert.equal(strictFail.exitCode, 7);
});

test('zero-config 1-line project registration and idempotent project_rules API/MCP + brief injection work end-to-end', async (t) => {
  const { root, ledger, port } = await apiFixture(t);
  const post = (path: string, body?: unknown) => http(port, path, { method: 'POST', headers: auth, body });
  const get = (path: string) => http(port, path, { headers: auth });
  const del = (path: string) => http(port, path, { method: 'DELETE', headers: auth });
  const rpc = (name: string, args: unknown) => post('/mcp', {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  });

  // 1. Zero-config 1-line registration WITHOUT name, contract, or verifyCommand (no WORKFLOW.md)
  const plainRepo = join(root, 'plain-repo');
  mkdirSync(plainRepo);
  const plainReg = await post('/api/projects', { id: 'plain-one', repoPath: plainRepo });
  assert.equal(plainReg.status, 201, JSON.stringify(plainReg.body));
  assert.equal(plainReg.body.id, 'plain-one');
  assert.equal(plainReg.body.name, 'plain-one');
  assert.equal(plainReg.body.verifyCommand, 'none');

  // 2. Zero-config registration WITH WORKFLOW.md auto-loads concurrency, verifyCommand, riskPaths, and rules
  const wfRepo = join(root, 'wf-repo');
  mkdirSync(wfRepo);
  writeFileSync(join(wfRepo, 'WORKFLOW.md'), [
    '---',
    'concurrency: 3',
    'riskPaths: [src/auth]',
    'hooks:',
    '  verify: "pnpm run test:unit"',
    'rules:',
    '  - Keep migrations additive',
    '---',
    'Always run typecheck before commit.',
  ].join('\n'));
  const mcpReg = JSON.parse((await rpc('register_project', { id: 'wf-proj', repoPath: wfRepo })).body.result.content[0].text);
  assert.equal(mcpReg.id, 'wf-proj');
  assert.equal(mcpReg.maxConcurrency, 3);
  assert.equal(mcpReg.verifyCommand, 'pnpm run test:unit');
  assert.deepEqual(mcpReg.contract.riskPaths, ['src/auth']);

  // Seeded rule from WORKFLOW.md is present immediately
  const initialRules = await get('/api/projects/wf-proj/rules');
  assert.equal(initialRules.status, 200);
  assert.equal(initialRules.body.length, 1);
  assert.equal(initialRules.body[0].ruleText, 'Keep migrations additive');

  // 3. append_project_rule is idempotent (deduplicated) and emits project.rule_added
  const added1 = await post('/api/projects/wf-proj/rules', { rule: 'Never mock SQLite in integration tests' });
  assert.equal(added1.status, 201);
  assert.equal(added1.body.created, true);

  const addedDup = await post('/api/projects/wf-proj/rules', { rule: '  Never mock SQLite in integration tests  ' });
  assert.equal(addedDup.status, 200);
  assert.equal(addedDup.body.created, false);
  assert.equal(addedDup.body.rule.id, added1.body.rule.id);

  const mcpAdded = JSON.parse((await rpc('append_project_rule', {
    projectId: 'wf-proj', rule: 'Use strict pipefail in bash hooks',
  })).body.result.content[0].text);
  assert.equal(mcpAdded.created, true);

  const listedMcp = JSON.parse((await rpc('list_project_rules', { projectId: 'wf-proj' })).body.result.content[0].text);
  assert.equal(listedMcp.length, 3);

  // Brief automatically includes learned project rules + WORKFLOW.md prompt body
  const brief = buildWorkerBrief({
    taskId: 't-brief',
    title: 'Add endpoint',
    spec: parseTaskSpec({ goal: 'Add endpoint' }, 'Add endpoint'),
    projectName: 'wf-proj',
    defaultBranch: 'main',
    branch: 'ak-t-brief-1',
    contract: { commands: [] },
    projectRules: listedMcp.map((r: { ruleText: string }) => r.ruleText),
    workflowPrompt: loadWorkflowMd(wfRepo).promptBody,
  });
  assert.match(brief, /## Project learned rules/);
  assert.match(brief, /Never mock SQLite in integration tests/);
  assert.match(brief, /Always run typecheck before commit/);

  // 4. DELETE /api/projects/:id/rules/:ruleId removes outdated rule
  const deleted = await del(`/api/projects/wf-proj/rules/${added1.body.rule.id}`);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.deleted, true);
  assert.equal((await get('/api/projects/wf-proj/rules')).body.length, 2);
  assert.ok(ledger.queryEvents().some((e) => e.eventType === 'project.rule_added'));
  assert.ok(ledger.queryEvents().some((e) => e.eventType === 'project.rule_deleted'));
});

test('coding brief delegates full regression to the kernel for standard and guarded workflows', () => {
  for (const workflowMode of ['v0_direct', 'v1_standard', 'v2_guarded'] as const) {
    const brief = buildWorkerBrief({
      taskId: 'task', title: 'Add endpoint', spec: parseTaskSpec({ workflowMode }, 'Add endpoint'),
      projectName: 'project', defaultBranch: 'main', branch: 'task-branch', contract: { commands: [] },
    });
    const expected = workflowMode !== 'v0_direct';
    assert.equal(brief.includes('精准单测、类型检查或目标文件测试'), expected);
    assert.equal(brief.includes('严禁在工位重跑整仓全量回归测试'), expected);
    assert.equal(brief.includes('verifying 关口仅运行一次'), expected);
  }
});

test('AgentAdapter enforces Grok ban, subtask depth <= 3, explicit model/effort resolution, and protocol-specific steer/cancel', async (t) => {
  const dir = mkdtempSync(join(process.cwd(), '.test-tmp-v2-adapter-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const modelConfigPath = join(dir, 'model-config.json');
  writeFileSync(modelConfigPath, JSON.stringify({
    roles: {
      backend: { agent: 'codex', model: 'gpt-5.4', effort: 'high' },
      frontend: { agent: 'claude', model: 'claude-sonnet-4-6', effort: 'medium' },
      council: [{ agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' }],
    },
    projectOverrides: {},
  }));

  // Hard iron law: Grok is barred from both coding and review
  assert.throws(() => assertAllowedCodingProvider('grok', 'coding'), DisallowedProviderError);
  assert.throws(() => assertAllowedCodingProvider('grok-4', 'review'), DisallowedProviderError);
  assert.throws(() => assertAllowedCodingProvider('xai', 'coding'), DisallowedProviderError);

  const registry = new AgentAdapterRegistry();
  assert.throws(() => registry.get('grok'), DisallowedProviderError);

  // Hard iron law: subtask nesting depth <= 3
  assert.equal(assertValidSubtaskDepth(0), 0);
  assert.equal(assertValidSubtaskDepth(3), 3);
  assert.throws(() => assertValidSubtaskDepth(4), SubtaskDepthExceededError);
  assert.throws(() => assertValidSubtaskDepth(-1), SubtaskDepthExceededError);

  // Explicit model & effort loaded from model-config.json
  const codexResolved = resolveAdapterModelEffort('codex', { modelSettingsPath: modelConfigPath });
  assert.equal(codexResolved.model, 'gpt-5.4');
  assert.equal(codexResolved.effort, 'high');
  assert.equal(codexResolved.source, 'model-config');

  // 1. Codex: native turn/steer & turn/interrupt
  const codex = registry.get('codex');
  assert.equal(codex.capabilities().nativeSteer, true);
  const codexHandle = await codex.spawn({ taskId: 't1', prompt: 'build api', cwd: dir, modelSettingsPath: modelConfigPath, depth: 3 });
  assert.equal(codexHandle.model, 'gpt-5.4');
  assert.equal(codexHandle.effort, 'high');
  const codexSteer = await codex.steer(codexHandle, 'Switch to SQLite');
  assert.equal(codexSteer.mode, 'native_steer');
  assert.equal(codexSteer.payload.method, 'turn/steer');
  const codexCancel = await codex.cancel(codexHandle, 'done');
  assert.equal(codexCancel.payload.method, 'turn/interrupt');
  await assert.rejects(() => codex.spawn({ taskId: 't-deep', prompt: 'too deep', cwd: dir, depth: 4 }), SubtaskDepthExceededError);

  // 2. Antigravity: ACP JSON-RPC 2.0 + Soft-Steer downgrade
  const agy = registry.get('agy');
  assert.equal(agy.capabilities().protocol, 'acp-jsonrpc-2.0');
  assert.equal(agy.capabilities().nativeSteer, false);
  const agyHandle = await agy.spawn({ taskId: 't2', prompt: 'review', cwd: dir, modelSettingsPath: modelConfigPath });
  const agySteer = await agy.steer(agyHandle, 'Focus on concurrency');
  assert.equal(agySteer.mode, 'soft_steer');
  assert.equal(agyHandle.transportLog.some((p) => p.method === 'session/cancel'), true);

  // 3. Claude: stream-json + interrupt + same session_id Soft-Steer
  const claude = registry.get('claude');
  assert.equal(claude.capabilities().protocol, 'claude-stream-json');
  const claudeHandle = await claude.spawn({ taskId: 't3', prompt: 'ui tweak', cwd: dir, role: 'frontend', modelSettingsPath: modelConfigPath });
  assert.equal(claudeHandle.model, 'claude-sonnet-4-6');
  const claudeSteer = await claude.steer(claudeHandle, 'Keep existing spacing');
  assert.equal(claudeSteer.mode, 'soft_steer');
  assert.equal(claudeSteer.payload.session_id, claudeHandle.sessionId);
  assert.equal(claudeHandle.transportLog.some((p) => p.type === 'interrupt' && p.session_id === claudeHandle.sessionId), true);
});

test('generateHandoffCheckpoint deterministically writes handoff-checkpoint.md with historical steer signals and records task_artifact', async (t) => {
  const { root, ledger, port } = await apiFixture(t);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=test', '-c', 'user.email=test@local',
    '-C', repo, ...args,
  ], { encoding: 'utf8', windowsHide: true }).trim();

  git('init', '--quiet', '--initial-branch=main');
  writeFileSync(join(repo, 'index.ts'), 'export const v = 1;\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'base');
  const baseCommit = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'index.ts'), 'export const v = 2;\nexport const extra = true;\n');

  await http(port, '/api/projects', { method: 'POST', headers: auth, body: { id: 'p-hand', repoPath: repo } });
  await http(port, '/api/projects/p-hand/rules', { method: 'POST', headers: auth, body: { rule: 'Always keep strict types' } });
  await http(port, '/api/tasks', {
    method: 'POST', headers: auth,
    body: { id: 't-hand', projectId: 'p-hand', title: 'Implement checkout', spec: { goal: 'Build resilient checkout' } },
  });

  const state = new TaskStateMachine(ledger);
  const claimed = state.claimTask('t-hand', 'kernel', 60_000, Date.now());
  state.transitionTask('t-hand', 'running', { ownerId: 'kernel', fencingToken: claimed.fencingToken, nowMs: Date.now() });
  state.recordExecution('t-hand', {
    id: 'exec-h1', provider: 'claude', worktreePath: repo, baseCommit, status: 'running', startedAt: Date.now(),
  }, { ownerId: 'kernel', fencingToken: claimed.fencingToken, nowMs: Date.now() });

  // Record 2 historical steer/follow_up signals and 1 prior artifact
  await http(port, '/api/tasks/t-hand/steer', { method: 'POST', headers: auth, body: { message: 'Use idempotency key header', mode: 'follow_up' } });
  await http(port, '/api/tasks/t-hand/steer', { method: 'POST', headers: auth, body: { message: 'Drop legacy XML path completely', mode: 'steer' } });
  recordTaskArtifact(ledger, 't-hand', { kind: 'plan', summary: 'Checkout architecture plan', uri: join(repo, 'plan.md') });

  const checkpoint = await generateHandoffCheckpoint(ledger, {
    taskId: 't-hand',
    outputDir: join(root, 'handoff-out'),
    fromProvider: 'claude',
    toProvider: 'codex',
    reason: 'HTTP 502 upstream circuit breaker',
    lastFailureTail: 'Error: 502 Bad Gateway from upstream relay',
  });

  assert.equal(existsSync(checkpoint.path), true);
  assert.equal(checkpoint.steerCount, 2);
  assert.equal(checkpoint.artifactCount, 1);
  assert.equal(checkpoint.artifact.kind, 'handoff_checkpoint');
  const content = readFileSync(checkpoint.path, 'utf8');
  assert.match(content, /Build resilient checkout/);
  assert.match(content, new RegExp(baseCommit));
  assert.match(content, /index\.ts/);
  assert.match(content, /Use idempotency key header/);
  assert.match(content, /Drop legacy XML path completely/);
  assert.match(content, /502 Bad Gateway/);
  assert.match(content, /Always keep strict types/);

  const artifactsRes = await http(port, '/api/tasks/t-hand/artifacts', { headers: auth });
  assert.equal(artifactsRes.status, 200);
  assert.ok(artifactsRes.body.some((a: { kind: string; uri: string }) => a.kind === 'handoff_checkpoint' && a.uri === checkpoint.path));
  t.diagnostic(`handoff-checkpoint bytes=${checkpoint.artifact.sizeBytes} steers=${checkpoint.steerCount}`);
});

test('Tier 0 0-Token watchdog detects stalled tasks and real dual-worktree file collisions via REST and MCP', async (t) => {
  const { root, ledger, port } = await apiFixture(t);
  const originRepo = join(root, 'origin');
  const wtBase = join(root, 'worktrees');
  mkdirSync(originRepo);

  const git = (cwd: string, ...args: string[]) => execFileSync('git', [
    '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=test', '-c', 'user.email=test@local',
    '-C', cwd, ...args,
  ], { encoding: 'utf8', windowsHide: true }).trim();

  git(originRepo, 'init', '--quiet', '--initial-branch=main');
  git(originRepo, 'config', 'core.autocrlf', 'false');
  mkdirSync(join(originRepo, 'src', 'shared'), { recursive: true });
  writeFileSync(join(originRepo, 'src', 'shared', 'router.ts'), 'export const route = "v1";\n');
  writeFileSync(join(originRepo, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(originRepo, 'src', 'b.ts'), 'export const b = 1;\n');
  git(originRepo, 'add', '-A');
  git(originRepo, 'commit', '--quiet', '-m', 'base');
  const baseCommit = git(originRepo, 'rev-parse', 'HEAD');

  const manager = new WorkspaceManager({ worktreesDir: wtBase });
  const ws1 = await manager.prepare({ taskId: 't-col-1', projectId: 'col-proj', workspaceKind: 'git-worktree', repoPath: originRepo, baseBranch: 'main' });
  const ws2 = await manager.prepare({ taskId: 't-col-2', projectId: 'col-proj', workspaceKind: 'git-worktree', repoPath: originRepo, baseBranch: 'main' });
  t.after(async () => {
    await ws1.cleanup?.();
    await ws2.cleanup?.();
  });

  // Both worktrees modify the SAME file src/shared/router.ts (ws1 uncommitted, ws2 committed) + disjoint files
  writeFileSync(join(ws1.path, 'src', 'shared', 'router.ts'), 'export const route = "v2-task1";\n');
  writeFileSync(join(ws1.path, 'src', 'a.ts'), 'export const a = 2;\n');

  writeFileSync(join(ws2.path, 'src', 'shared', 'router.ts'), 'export const route = "v2-task2";\n');
  writeFileSync(join(ws2.path, 'src', 'b.ts'), 'export const b = 2;\n');
  git(ws2.path, 'add', '-A');
  git(ws2.path, 'commit', '--quiet', '-m', 'task 2 edit');

  await http(port, '/api/projects', { method: 'POST', headers: auth, body: { id: 'col-proj', repoPath: originRepo, maxConcurrency: 3 } });
  await http(port, '/api/tasks', { method: 'POST', headers: auth, body: { id: 't-col-1', projectId: 'col-proj', title: 'Task 1' } });
  await http(port, '/api/tasks', { method: 'POST', headers: auth, body: { id: 't-col-2', projectId: 'col-proj', title: 'Task 2' } });

  const state = new TaskStateMachine(ledger);
  const oldTime = 1_000_000;
  for (const [id, wt] of [['t-col-1', ws1.path], ['t-col-2', ws2.path]] as const) {
    const claimed = state.claimTask(id, 'kernel', 600_000, oldTime);
    state.transitionTask(id, 'running', { ownerId: 'kernel', fencingToken: claimed.fencingToken, nowMs: oldTime });
    state.recordExecution(id, {
      id: `exec-${id}`, provider: 'codex', worktreePath: wt, baseCommit, status: 'running', startedAt: oldTime,
    }, { ownerId: 'kernel', fencingToken: claimed.fencingToken, nowMs: oldTime });
  }

  // 1. REST GET /api/collisions and GET /api/projects/:id/collisions
  const allCollisions = await http(port, '/api/collisions', { headers: auth });
  assert.equal(allCollisions.status, 200);
  assert.equal(allCollisions.body.length, 1);
  assert.equal(allCollisions.body[0].projectId, 'col-proj');
  assert.equal(allCollisions.body[0].file, 'src/shared/router.ts');
  assert.deepEqual(allCollisions.body[0].taskIds, ['t-col-1', 't-col-2']);
  assert.equal(allCollisions.body[0].worktreePaths.length, 2);

  const projCollisions = await http(port, '/api/projects/col-proj/collisions', { headers: auth });
  assert.equal(projCollisions.status, 200);
  assert.deepEqual(projCollisions.body, allCollisions.body);

  // 2. MCP list_file_collisions
  const mcpResp = await http(port, '/mcp', {
    method: 'POST', headers: auth,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_file_collisions', arguments: { projectId: 'col-proj' } } },
  });
  const mcpCollisions = JSON.parse(mcpResp.body.result.content[0].text);
  assert.deepEqual(mcpCollisions, allCollisions.body);

  // 3. Tier 0 mechanical stall detection emits watchdog.stalled with 0 LLM tokens
  const stalled = detectStalledActiveTasks(ledger, { stallThresholdMs: 60_000, nowMs: oldTime + 120_000 });
  assert.deepEqual(stalled.map((s) => s.taskId), ['t-col-1', 't-col-2']);
  assert.equal(ledger.queryEvents().filter((e) => e.eventType === 'watchdog.stalled').length, 2);

  const pass = await runTier0WatchdogPass(ledger, { projectId: 'col-proj', stallThresholdMs: 60_000, nowMs: oldTime + 120_000, emitEvents: false });
  assert.equal(pass.collisions.length, 1);
  assert.equal(pass.stalledTasks.length, 2);
  t.diagnostic(`watchdog-collisions project=col-proj file=${pass.collisions[0]!.file} tasks=${pass.collisions[0]!.taskIds.join(',')}`);
});
