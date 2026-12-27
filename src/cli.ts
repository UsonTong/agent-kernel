import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { userInfo } from 'node:os';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ObservableLedger } from './api/event-hub.js';
import { OutboxRelay } from './outbox/relay.js';
import { Autopilot } from './autopilot/autopilot.js';
import { readAutopilotConfig } from './autopilot/config.js';
import { readProjectOrigins, syncProjectBaseline } from './autopilot/origin.js';
import { effectiveAutopilotProjects } from './autopilot/projects.js';
import { kernelEndpoint, loadKernelClientConfig, runMcpStdio } from './api/mcp-stdio.js';
import { createKernelApiServer } from './api/server.js';
import { acceptanceContract, object, stringField } from './api/service.js';
import { ProcessRegistry } from './control/process-registry.js';
import type { JsonValue } from './ledger/events.js';
import { Ledger, resolveDocsDir } from './ledger/ledger.js';
import { PolicyStore } from './policy/policy.js';
import {
  backfillStepUsage, exportStepUsageCsv, formatUsageReportTable, getUsageAnalytics, isStepRole, isStepStage, listStepUsage,
  type StepRole, type StepStage,
} from './telemetry/step-usage.js';
import { resolveWindowsNativeConfig, type WindowsNativeRuntimeConfig } from './runtime/windows-native.js';
import { WindowsRunner, type WindowsConfig } from './orca/windows.js';
import { ExecFileOrcaCommandRunner } from './orca/runner.js';
import { OrcaAdapter } from './orca/adapter.js';
import { initializePilotSuites, recordPilotBaseline, rejectUnstartedProbe, runPilotProbe } from './ops/pilot.js';
import { runDailySmoke, type DailySmokeReport } from './ops/smoke.js';
import { generateWeeklyReport } from './ops/weekly-report.js';
import { OrcaReconcileClient } from './reconcile/orca.js';
import { Reconciler } from './reconcile/reconciler.js';
import { clearProviderCooldown } from './routing/budget.js';
import { Scheduler } from './scheduler/scheduler.js';
import { expressLimits } from './scheduler/express.js';
import { checkProjectBaseline } from './verify/runner.js';
import { ADHOC_PROJECT_ID } from './v2/workflow-modes.js';

export function buildLocalOrcaOptions(config: Pick<WindowsNativeRuntimeConfig, 'runtimeMode' | 'orcaBin'>): {
  executable: string;
  environment?: string;
} {
  return config.runtimeMode === 'windows-native'
    ? { executable: config.orcaBin }
    : { executable: config.orcaBin, environment: 'wsl-local' };
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (!value?.trim()) throw new Error(`${key} is required`);
  return value;
}

function hostTargets(env: NodeJS.ProcessEnv) {
  const config = JSON.parse(env.KERNEL_WINDOWS_TARGETS ?? '{}') as Record<string, WindowsConfig>;
  const executable = env.KERNEL_ORCA_BIN ?? 'orca-ide';
  return new Map(Object.entries(config).map(([environment, settings]) => {
    if (environment === 'wsl-local' || !settings.mailboxWorktree) throw new Error('Invalid Windows target');
    const { mailboxWorktree } = settings;
    const host = new WindowsRunner(settings, new ExecFileOrcaCommandRunner(executable), environment);
    return [environment, { host, mailboxWorktree, orca: new OrcaAdapter({ executable, environment,
      mailboxWorktree, mailboxTitle: 'kernel-autopilot-mailbox' }) }] as const;
  }));
}

export async function startKernel(env: NodeJS.ProcessEnv = process.env) {
  const kernelStartedAtMs = Date.now();
  const nativeConfig = resolveWindowsNativeConfig(env);
  const explicitNative = env.KERNEL_RUNTIME_MODE?.trim().toLowerCase() === 'windows-native';
  const dbPath = explicitNative ? nativeConfig.dbPath : resolve(required(env, 'KERNEL_DB_PATH'));
  mkdirSync(dirname(dbPath), { recursive: true });
  const token = required(env, 'KERNEL_TOKEN');
  if (/\s/.test(token)) throw new Error('KERNEL_TOKEN must not contain whitespace');
  if (env.KERNEL_TEMP_ROOT?.trim()) mkdirSync(nativeConfig.tempRoot, { recursive: true });
  const port = nativeConfig.port;
  const onError = (error: unknown): void => { process.stderr.write(`Agent kernel: ${error instanceof Error ? error.message : String(error)}\n`); };
  const config = readAutopilotConfig(env);
  const projectOrigins = readProjectOrigins(env.KERNEL_PROJECT_ORIGINS);
  const targets = hostTargets(env);
  const docsDir = resolveDocsDir(dbPath, env.KERNEL_PROJECT_DOCS_DIR, env);
  const ledger = new ObservableLedger(dbPath, docsDir, env);
  const outboxRelay = new OutboxRelay(ledger.outbox, env);
  const policyStore = new PolicyStore(explicitNative ? nativeConfig.policyPath : env.KERNEL_POLICY_PATH);
  const processRegistry = new ProcessRegistry();
  const limits = {
    express: expressLimits(env),
    maxPerProvider: config.maxPerProvider, maxGlobalCoding: config.maxGlobalCoding, maxPendingReview: config.maxPendingReview,
  };
  const scheduler = new Scheduler(ledger, limits);
  const orcaOptions = buildLocalOrcaOptions(nativeConfig);
  const localEnvironment = nativeConfig.executionEnvironment;
  const orca = new OrcaReconcileClient(orcaOptions);
  const reconciler = new Reconciler(ledger, orca, { onError, localEnvironment, maxConsecutiveReconcileLost: config.maxConsecutiveReconcileLost,
    tempRoot: nativeConfig.tempRoot, kernelStartedAtMs,
    scratchRoot: nativeConfig.scratchDir, dataDir: nativeConfig.dataDir, scratchRetentionMs: nativeConfig.scratchRetentionMs,
    targets: new Map([...targets].map(([environment, { host }]) =>
      [environment, { host, orca: new OrcaReconcileClient({ ...orcaOptions, environment }) }])) });
  let autopilot: Autopilot | undefined;
  // Effective autopilot list = KERNEL_AUTOPILOT_PROJECTS united with the persistent projects.autopilot_enabled switch, re-read on every pass.
  const effectiveProjectIds = (): string[] => effectiveAutopilotProjects(ledger.db, config.projectIds);
  const startupProjectIds = effectiveProjectIds();
  if (startupProjectIds.length) {
    const first = ledger.db.prepare(`SELECT id, repo_path AS repoPath FROM projects WHERE id != 'adhoc' AND id IN (${startupProjectIds.map(() => '?').join(',')})
      ORDER BY execution_environment=? DESC, created_at, id LIMIT 1`).get(...startupProjectIds, localEnvironment) as { repoPath: string } | undefined;
    const scratchMailbox = !first && !config.mailboxWorktree && startupProjectIds.includes(ADHOC_PROJECT_ID)
      ? resolve(nativeConfig.scratchDir, 'kernel-mailbox') : undefined;
    const mailboxFolder = process.platform === 'win32' ? scratchMailbox?.replaceAll('\\', '/') : scratchMailbox;
    const mailboxPath = first?.repoPath ?? mailboxFolder;
    const mailboxWorktree = config.mailboxWorktree ?? (mailboxPath ? `path:${mailboxPath}` : undefined);
    if (mailboxWorktree) {
      if (mailboxFolder) mkdirSync(mailboxFolder, { recursive: true });
      autopilot = new Autopilot(ledger, new OrcaAdapter({ ...orcaOptions, mailboxWorktree,
        ...(mailboxFolder ? { mailboxFolder } : {}), mailboxTitle: 'kernel-autopilot-mailbox' }), {
        projectIds: effectiveProjectIds, projectOrigins, targets, localEnvironment, intervalMs: config.intervalMs, leaseDurationMs: config.leaseDurationMs,
        tempRoot: nativeConfig.tempRoot, scratchRoot: nativeConfig.scratchDir,
        ...(process.platform === 'linux' && userInfo().username === 'kernel' ? { reviewReader: env.KERNEL_REVIEW_READER ?? 'agent' } : {}),
        ...(nativeConfig.modelSettingsPath ? { modelSettingsPath: nativeConfig.modelSettingsPath } : {}),
        workerStartTimeoutMs: config.workerStartTimeoutMs, workerStallMs: config.workerStallMs, reviewTimeoutMs: config.reviewTimeoutMs, reviewerProviders: config.reviewerProviders,
        networkRetryDelaysMs: config.networkRetryDelaysMs,
        maxConsecutiveReconcileLost: config.maxConsecutiveReconcileLost, plannerMaxStallRetries: config.plannerMaxStallRetries,
        reviewerExclude: config.reviewerExclude, allowSameProviderReviewFallback: config.allowSameProviderReviewFallback,
        ...limits,
        policyStore,
        processRegistry,
        router: { defaultRoutes: config.defaultRoutes, fallbackProviders: config.fallbackProviders }, mailboxWorktree, onError,
      });
    } else onError(new Error('Autopilot disabled: none of KERNEL_AUTOPILOT_PROJECTS is registered'));
  }
  const autopilotProjects = autopilot ? [...config.projectIds] : [];
  const startupSummary = autopilot ? startupProjectIds : [];
  const api = createKernelApiServer({ ledger, scheduler, token, port, host: nativeConfig.host, onError, autopilotProjects,
    policyStore, processRegistry, runtimeMode: nativeConfig.runtimeMode,
    hooks: { projectOrigins, scratchRoot: nativeConfig.scratchDir,
      taskEnqueued: () => autopilot?.trigger(), decisionAnswered: () => autopilot?.trigger(),
      concurrencyUpdated: () => autopilot?.trigger(), autopilotUpdated: () => autopilot?.trigger(),
      policyUpdated: () => autopilot?.trigger(),
      ...(autopilot ? { triggerAutopilot: () => autopilot.trigger() } : {}),
      getSchedulerLimits: () => (autopilot ? autopilot.schedulerLimits() : scheduler.limits()),
      deliverSteer: async (request) => autopilot
        ? autopilot.deliverSteer(request)
        : { delivered: false, detail: 'Autopilot is not running' },
      cancelDispatch: async (request) => { await autopilot?.cancelDispatch(request.dispatchId, request.executionEnvironment); } },
    ...(env.KERNEL_ALLOWED_HOSTS ? { allowedHosts: env.KERNEL_ALLOWED_HOSTS.split(',').map((value) => value.trim()) } : {}),
    ...(env.KERNEL_ALLOWED_ORIGINS ? { allowedOrigins: env.KERNEL_ALLOWED_ORIGINS.split(',').map((value) => value.trim()) } : {}) });
  let closed: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    closed ??= (async () => {
      try {
        // The autopilot mailbox terminal stays open so a restarted kernel can keep reading its workers' mail.
        const results = await Promise.allSettled([api.close(), reconciler.stop(), autopilot?.stop(), outboxRelay.stop()]);
        const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
        if (errors.length) throw new AggregateError(errors, 'Agent kernel shutdown did not complete cleanly');
      } finally { ledger.close(); }
    })();
    return closed;
  };
  try {
    const address = await api.listen();
    outboxRelay.start();
    void reconciler.start().catch(onError);
    autopilot?.start();
    return { address, stop, autopilotProjects: startupSummary };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function serve(): Promise<void> {
  const daemon = await startKernel();
  const stop = () => {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    void daemon.stop().catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.stdout.write(`Agent kernel listening on ${daemon.address.address}:${daemon.address.port}; autopilot projects: ${
    daemon.autopilotProjects.join(',') || 'off'}\n`);
}

async function smoke(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: {
    db: { type: 'string' }, orca: { type: 'boolean' }, 'node-version': { type: 'string' },
  } });
  const env = process.env;
  const dbPath = values.db ?? env.KERNEL_DB_PATH;
  let report: DailySmokeReport;
  try {
    const client = env.AGENT_KERNEL_CLIENT_CONFIG !== undefined || env.AGENT_KERNEL_URL !== undefined
      || env.AGENT_KERNEL_TOKEN !== undefined ? await loadKernelClientConfig(env) : undefined;
    report = await runDailySmoke({
      ...(dbPath !== undefined ? { dbPath } : {}),
      ...(client ? { apiUrl: client.url, token: client.token } : {}),
      probeOrca: values.orca ?? false,
      ...(values['node-version'] ? { versions: [{ name: 'node', executable: process.execPath, expectedVersion: values['node-version'] }] } : {}),
      orcaOptions: {
        ...(env.KERNEL_ORCA_BIN ? { executable: env.KERNEL_ORCA_BIN } : {}),
        environment: 'wsl-local',
        ...(env.KERNEL_ORCA_EXPECTED_VERSION ? { expectedVersion: env.KERNEL_ORCA_EXPECTED_VERSION } : {}),
      },
    });
  } catch {
    const time = new Date().toISOString();
    report = { ok: false, startedAt: time, finishedAt: time,
      checks: [{ name: 'configuration', ok: false, durationMs: 0, detail: 'Smoke could not use the configured ledger or kernel client' }] };
  }
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  process.exitCode = report.ok ? 0 : 1;
}

function timestamp(value: string): number {
  return /^-?\d+$/.test(value) ? Number(value) : Date.parse(value);
}

function weeklyReport(args: string[]): void {
  const { values } = parseArgs({ args, options: {
    db: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, json: { type: 'boolean' },
  } });
  const db = new DatabaseSync(resolve(values.db ?? required(process.env, 'KERNEL_DB_PATH')), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const report = generateWeeklyReport({ db }, {
      ...(values.from !== undefined ? { fromMs: timestamp(values.from) } : {}),
      ...(values.to !== undefined ? { toMs: timestamp(values.to) } : {}),
    });
    process.stdout.write(values.json ? JSON.stringify(report, null, 2) + '\n' : report.markdown);
  } finally { db.close(); }
}

export function runUsageReportCli(args: string[], env: NodeJS.ProcessEnv = process.env): string {
  const { values } = parseArgs({ args, options: {
    db: { type: 'string' },
    days: { type: 'string' },
    since: { type: 'string' },
    until: { type: 'string' },
    project: { type: 'string' },
    stage: { type: 'string' },
    role: { type: 'string' },
    model: { type: 'string' },
    format: { type: 'string' },
  } });
  const format = (values.format ?? 'table').trim().toLowerCase();
  if (format !== 'table' && format !== 'json' && format !== 'csv') {
    throw new Error('Invalid --format: expected table, json or csv');
  }
  const now = Date.now();
  let since: number | null = null;
  let until: number | null = null;
  if (values.since !== undefined) {
    since = timestamp(values.since);
    if (!Number.isFinite(since)) throw new Error('Invalid --since timestamp');
  } else if (values.days !== undefined) {
    const days = Number(values.days);
    if (!Number.isFinite(days) || days <= 0 || days > 3650) throw new Error('Invalid --days: expected positive number');
    since = Math.trunc(now - days * 86_400_000);
  } else {
    since = Math.trunc(now - 7 * 86_400_000);
  }
  if (values.until !== undefined) {
    until = timestamp(values.until);
    if (!Number.isFinite(until)) throw new Error('Invalid --until timestamp');
  }
  if (since !== null && until !== null && since >= until) {
    throw new Error('--since must be earlier than --until');
  }
  let stage: StepStage | null = null;
  if (values.stage !== undefined) {
    if (!isStepStage(values.stage)) throw new Error('Invalid --stage');
    stage = values.stage;
  }
  let role: StepRole | null = null;
  if (values.role !== undefined) {
    if (!isStepRole(values.role)) throw new Error('Invalid --role');
    role = values.role;
  }
  const nativeConfig = resolveWindowsNativeConfig(env);
  const dbPath = resolve(values.db ?? env.KERNEL_DB_PATH ?? nativeConfig.dbPath);
  const filter = {
    since,
    until,
    projectId: values.project?.trim() || null,
    stage,
    role,
    model: values.model?.trim() || null,
  };
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    if (format === 'csv') {
      const { rows } = listStepUsage({ db }, filter);
      return exportStepUsageCsv(rows);
    }
    const report = getUsageAnalytics({ db }, filter);
    return format === 'json' ? `${JSON.stringify(report, null, 2)}\n` : formatUsageReportTable(report);
  } finally {
    db.close();
  }
}

async function pilot(command: string, args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: {
    db: { type: 'string' }, config: { type: 'string' }, report: { type: 'string' }, project: { type: 'string' },
    approval: { type: 'string' },
    task: { type: 'string' }, worktree: { type: 'string' }, detail: { type: 'string' },
  } });
  const need = (key: keyof typeof values): string => {
    const value = values[key];
    if (!value) throw new Error(`--${key} is required`);
    return value;
  };
  const print = (value: unknown) => { process.stdout.write(JSON.stringify(value, null, 2) + '\n'); };
  if (command === 'pilot-check') {
    const config = object(JSON.parse(await readFile(need('config'), 'utf8')));
    const report = await checkProjectBaseline(stringField(config, 'repoPath'), stringField(config, 'defaultBranch'),
      acceptanceContract(config.contract));
    print({ ...report, commands: report.commands.map(({ file, args, cwd, exitCode, timedOut, error, testRun }) =>
      ({ file, args, cwd, exitCode, timedOut, error, testRun })) });
    process.exitCode = report.ok ? 0 : 1;
    return;
  }
  const ledger = new Ledger(resolve(values.db ?? required(process.env, 'KERNEL_DB_PATH')));
  try {
    if (command === 'pilot-initialize-suites') {
      const config = object(JSON.parse(await readFile(need('config'), 'utf8')));
      const event = initializePilotSuites(ledger, stringField(config, 'id'), acceptanceContract(config.contract), need('approval'));
      print({ seq: event.seq, project: event.entityId, event: event.eventType });
    } else if (command === 'pilot-record-baseline') {
      const input = JSON.parse(await readFile(need('report'), 'utf8')) as JsonValue;
      const projectId = need('project');
      const origin = readProjectOrigins(process.env.KERNEL_PROJECT_ORIGINS).get(projectId);
      const event = await recordPilotBaseline(ledger, projectId, input, origin);
      const payload = event.payload as { ok: boolean; commit: string };
      print({ seq: event.seq, ok: payload.ok, commit: payload.commit });
      process.exitCode = payload.ok ? 0 : 1;
    } else if (command === 'pilot-incident') {
      const projectId = need('project');
      const detail = need('detail').trim();
      if (!detail || detail.length > 1000 || !ledger.db.prepare('SELECT 1 FROM projects WHERE id=? AND pilot_since IS NOT NULL').get(projectId)) {
        throw new Error('A registered pilot project and an incident description of up to 1000 characters are required');
      }
      print(ledger.appendEvent({ entityType: 'project', entityId: projectId, eventType: 'pilot.erroneous_deletion', payload: { detail } }));
    } else if (command === 'pilot-reject-unstarted') {
      print(rejectUnstartedProbe(ledger, need('task'), need('detail')));
    } else {
      const row = ledger.db.prepare(`SELECT p.execution_environment FROM projects p JOIN tasks t ON t.project_id=p.id
        WHERE t.id=?`).get(need('task'));
      if (!row) throw new Error('Unknown probe task');
      const environment = String(row.execution_environment);
      const target = hostTargets(process.env).get(environment);
      const orca = new OrcaAdapter({ executable: process.env.KERNEL_ORCA_BIN ?? (process.platform === 'win32' ? 'orca' : 'orca-ide'),
        environment, mailboxWorktree: target?.mailboxWorktree ?? need('worktree') });
      try {
        const report = await runPilotProbe(ledger, orca, need('task'), need('worktree'), target?.host, readProjectOrigins(process.env.KERNEL_PROJECT_ORIGINS));
        print(report);
        process.exitCode = report.passed ? 0 : 1;
      } finally { await orca.closeMailboxTerminal(); }
    }
  } finally { ledger.close(); }
}

/** Local operator only: needs the kernel account's ledger file and is not reachable through HTTP or MCP. */
function providerCooldown(args: string[]): void {
  const [action, ...rest] = args;
  if (action !== 'clear') throw new Error('Expected provider-cooldown clear');
  const { values } = parseArgs({ args: rest, options: {
    db: { type: 'string' }, provider: { type: 'string' }, reason: { type: 'string' }, evidence: { type: 'string' }, operator: { type: 'string' },
  } });
  if (!values.provider || !values.reason || !values.evidence) throw new Error('--provider, --reason and --evidence are required');
  const ledger = new Ledger(resolve(values.db ?? required(process.env, 'KERNEL_DB_PATH')));
  try {
    const event = clearProviderCooldown(ledger, values.provider, { reason: values.reason, evidence: values.evidence,
      operator: values.operator ?? process.env.SUDO_USER ?? process.env.USER ?? 'local-operator' });
    process.stdout.write(JSON.stringify({ seq: event.seq, provider: event.entityId, event: event.eventType, payload: event.payload }, null, 2) + '\n');
  } finally { ledger.close(); }
}

async function setProjectConcurrency(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { project: { type: 'string' }, 'max-concurrency': { type: 'string' } } });
  const limit = values['max-concurrency'];
  if (!values.project?.trim() || !limit || !/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 24) {
    throw new Error('Expected set-project-concurrency --project <id> --max-concurrency <1-24>');
  }
  const { url, token } = await loadKernelClientConfig();
  const response = await fetch(kernelEndpoint(url, `/api/projects/${encodeURIComponent(values.project)}/concurrency`), {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxConcurrency: Number(limit) }), redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Project concurrency update failed (HTTP ${response.status})`);
  process.stdout.write(JSON.stringify(await response.json()) + '\n');
}

async function main(): Promise<void> {
  const [command = 'serve', ...args] = process.argv.slice(2);
  switch (command) {
    case 'serve': await serve(); break;
    case 'smoke': await smoke(args); break;
    case 'weekly-report': weeklyReport(args); break;
    case 'usage-report': process.stdout.write(runUsageReportCli(args)); break;
    case 'backfill-usage': {
      const { values } = parseArgs({ args, options: { db: { type: 'string' } } });
      if (!values.db || !existsSync(values.db)) throw new Error('backfill-usage requires --db pointing to an existing ledger');
      const db = new DatabaseSync(resolve(values.db), { timeout: 1000 });
      try { process.stdout.write(JSON.stringify(backfillStepUsage({ db })) + '\n'); }
      finally { db.close(); }
      break;
    }
    case 'provider-cooldown': providerCooldown(args); break;
    case 'set-project-concurrency': await setProjectConcurrency(args); break;
    case 'sync-baseline': {
      const { values } = parseArgs({ args, options: { project: { type: 'string' } } });
      if (!values.project) throw new Error('Expected sync-baseline --project <id>');
      const origin = readProjectOrigins(process.env.KERNEL_PROJECT_ORIGINS).get(values.project);
      if (!origin) throw new Error('The project has no configured original repository');
      const ledger = new Ledger(required(process.env, 'KERNEL_DB_PATH'));
      try {
        const project = ledger.db.prepare('SELECT repo_path AS repoPath, default_branch AS branch FROM projects WHERE id = ?')
          .get(values.project) as { repoPath: string; branch: string } | undefined;
        if (!project) throw new Error('Project not found');
        const baseline = await syncProjectBaseline(project.repoPath, project.branch, origin);
        const event = ledger.appendEvent({ entityType: 'project', entityId: values.project, eventType: 'project.baseline_synced',
          payload: baseline });
        process.stdout.write(JSON.stringify({ ...baseline, seq: event.seq }) + '\n');
      } finally { ledger.close(); }
      break;
    }
    case 'pilot-check':
    case 'pilot-initialize-suites':
    case 'pilot-record-baseline':
    case 'pilot-reject-unstarted':
    case 'pilot-probe':
    case 'pilot-incident': await pilot(command, args); break;
    case 'mcp-stdio':
      try {
        if (args.length) throw new Error('Unexpected MCP stdio arguments');
        await runMcpStdio({ config: await loadKernelClientConfig() });
      } catch { throw new Error('MCP stdio bridge failed. Use AGENT_KERNEL_CLIENT_CONFIG or AGENT_KERNEL_URL and AGENT_KERNEL_TOKEN.'); }
      break;
    default: throw new Error('Expected serve, smoke, weekly-report, usage-report, backfill-usage, provider-cooldown, set-project-concurrency, sync-baseline, mcp-stdio or a pilot command');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
