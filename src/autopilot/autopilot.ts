import { randomUUID } from 'node:crypto';
import { existsSync, statfsSync, statSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname, parse, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { ScratchWorkspaceProvider } from '../workspace/provider.js';
import { WarmWorktreePool } from '../worktree/warm-pool.js';
import { ADHOC_PROJECT_ID, defaultScratchBaseDir, resolveWorkflowMode } from '../v2/workflow-modes.js';
import { Planner } from '../planner/worker.js';
import { flushMemory } from '../planner/memory.js';
import { ProcessRegistry } from '../control/process-registry.js';
import type { HostRunner } from '../orca/windows.js';
import { withKernelGit } from '../handoff/git.js';
import type { JsonValue } from '../ledger/events.js';
import type { Ledger } from '../ledger/ledger.js';
import { writeTransaction } from '../ledger/transaction.js';
import { observeDispatch, sampleWorker, type WorkerObserver } from '../orca/observation.js';
import type { OrcaWorkerEvent } from '../orca/adapter.js';
import { isStopUnknown, OrcaCommandError, OrcaStartOutcomeUnknownError, OrcaWorkerBlockedError, record, string, type OrcaRecord } from '../orca/runner.js';
import type { OrcaWorkerHandle, WorkerLookupQuery, WorkerStartRequest } from '../orca/start.js';
import { adjudicateReview, previousRejection, reviewTelemetry } from '../verify/review.js';
import { PolicyStore, type KernelPolicy } from '../policy/policy.js';
import {
  collectAndRecordStepUsage, mapFailureToOutcome, type StepOutcome, type StepRole, type StepStage,
} from '../telemetry/step-usage.js';
import { listProjectRules, loadWorkflowMd } from '../v2/workflow-md.js';
import { ProviderBudget, providerCooldownUntil, recordProviderCooldown, type BudgetOptions } from '../routing/budget.js';
import { classifyFailure, type FailureClassification } from '../routing/failures.js';
import { chooseRoute, type Route, type RouteChoice, type RouterOptions } from '../routing/router.js';
import { Scheduler, type DispatchPlan, type SchedulerLimitsSnapshot } from '../scheduler/scheduler.js';
import type { expressLimits } from '../scheduler/express.js';
import { TaskStateMachine, type DecisionCardInput, type ExecutionInput, type LeaseWriteOptions } from '../state/state-machine.js';
import { choiceDecisionKinds, environmentCard, OPTION_DELIVER_PENDING, OPTION_FAIL, OPTION_REDELIVER, OPTION_REREVIEW, OPTION_REWORK,
  parseDecisionOption, pendingExternalCard, recordUnparsedDecision } from '../state/decision-options.js';
import type { AcceptanceContract, CrossModelReviewer, CrossModelReviewResult, VerificationEvidence, VerificationResult } from '../verify/contract.js';
import { canDeliverPendingExternalTests, decideRework } from '../verify/contract.js';
import { projectContract } from '../verify/project-contract.js';
import { verifyCommit } from '../verify/runner.js';
import { passedCommand } from '../verify/vitest-baseline.js';
import { pruneManagedWorktrees } from '../reconcile/worktree-cleanup.js';
import { buildReworkMessage, buildWorkerBrief } from './brief.js';
import { projectModels, readModelSettings } from './model-settings.js';
import { BranchDeliveryError, deliverVerifiedBranch, importHostBranch, prepareTaskBase, syncProjectBaseline, type ProjectOrigin } from './origin.js';
import { DEFAULT_REVIEWER_EXCLUDE, DEFAULT_WORKER_START_TIMEOUT_MS } from './config.js';
import { defaultNetworkRetryDelays, isTransientNetworkEscalation, networkRetry } from './network-retry.js';
import { resolveProjectList, type AutopilotProjectList } from './projects.js';
import { applySameProviderNotice, createOrcaReviewer, type ReviewContext, type ReviewSettlementInfo } from './reviewer.js';
import { allowsReadOnlyDelivery, parseTaskSpec, type TaskSpec } from './spec.js';

export interface AutopilotOrca extends WorkerObserver {
  registerFolder?(path: string): Promise<void>;
  removeWorktree?(selector: string, options: { force: boolean; deleteBranch: boolean }): Promise<unknown>;
  worktreeBranch?(selector: string): Promise<string>;
  findRepoId(repoPath: string, selector?: string): Promise<string | undefined>;
  startWorker(request: WorkerStartRequest): Promise<OrcaWorkerHandle>;
  findWorker?(query: WorkerLookupQuery): Promise<OrcaWorkerHandle | undefined>;
  peekRunMessages(runId: string, options?: { strict?: boolean }): Promise<OrcaWorkerEvent[]>;
  sendToDispatch(dispatchId: string, subject: string, body: string, type?: 'question' | 'handoff' | 'status'): Promise<unknown>;
  /** Optional structured steer adapter for immediate interruptive redirect on a running dispatch. */
  steerDispatch?(dispatchId: string, message: string, mode: 'follow_up' | 'steer'): Promise<unknown>;
  replyToMessage(messageId: string, body: string): Promise<unknown>;
  stopWorker(dispatchId: string): Promise<unknown>;
  releaseWorker(dispatchId: string): Promise<unknown>;
  mailboxTerminalHandle?(): Promise<string>;
  adoptMailboxTerminal?(worktreeSelector: string, handle: string): Promise<boolean>;
}

export interface AutopilotOptions {
  /** Only these projects are dispatched automatically. A function is re-evaluated on every pass (hot switch). */
  projectIds: AutopilotProjectList;
  targets?: ReadonlyMap<string, { orca: AutopilotOrca; host: HostRunner; mailboxWorktree: string }>;
  /** Local execution environment handled directly by the primary Orca client ('wsl-local' or 'win-native'). */
  localEnvironment?: string;
  projectOrigins?: ReadonlyMap<string, ProjectOrigin>;
  modelSettingsPath?: string;
  /** Debounce interval (ms) for fs.watch on modelSettingsPath. Defaults to 300ms. */
  modelSettingsWatchDebounceMs?: number;
  ownerId?: string;
  intervalMs?: number;
  leaseDurationMs?: number;
  maxGlobalCoding?: number;
  express?: ReturnType<typeof expressLimits>;
  maxPendingReview?: number;
  maxPerProvider?: number | Readonly<Record<string, number>>;
  router?: Omit<RouterOptions, 'availability'>;
  /** Optional daily and weekly provider budgets; cooldowns always apply. */
  budgets?: BudgetOptions;
  /**
   * Reviewer providers in preference order. With model settings they back up the council; without, they are the whole list.
   * The first one that differs from the author and is available is used.
   */
  reviewerProviders?: readonly string[];
  /** Providers never used as reviewers, even when the council or reviewerProviders list them. Defaults to grok. */
  reviewerExclude?: readonly string[];
  /** Opt-in emergency fallback to a fresh isolated same-provider read-only review only when all cross-model reviewers are unavailable. Defaults to false. */
  allowSameProviderReviewFallback?: boolean;
  /** Test seam: builds the cross-model reviewer for one verification. */
  reviewerFactory?: (context: ReviewContext) => CrossModelReviewer;
  reviewTimeoutMs?: number;
  reviewReader?: string;
  workerStartTimeoutMs?: number;
  workerStallMs?: number;
  networkRetryDelaysMs?: readonly number[];
  maxConsecutiveReconcileLost?: number;
  plannerMaxStallRetries?: number;
  maxAutomaticRetries?: number;
  cooldownMs?: {
    quota?: number;
    rateLimit?: number;
    circuit?: number;
    /** Exponential backoff schedule (ms) for reviewer upstream 5xx / start-blocked failures. Default: [15m, 30m, 60m]. */
    reviewerUnavailableBackoff?: readonly number[];
    /** Lookback window (ms) for counting consecutive reviewer unavailable cooldowns. Default: 3 hours. */
    reviewerBackoffWindowMs?: number;
  };
  /** The Orca selector the mailbox terminal lives in, persisted so a restart can reuse the mailbox. */
  mailboxWorktree?: string;
  policyStore?: PolicyStore;
  ccSwitchDbPath?: string;
  processRegistry?: ProcessRegistry;
  clock?: () => number;
  tempRoot?: string;
  scratchRoot?: string;
  /** Local filesystem probe override for isolated tests. */
  diskStat?: (path: string) => { bsize: number; bavail: number };
  onError?: (error: unknown) => void;
}

export interface AutopilotPassReport {
  dispatched: string[];
  messages: number;
  relayed: string[];
  errors: string[];
}

type TaskRow = {
  priority: number;
  lane: string | null;
  taskId: string; projectId: string; title: string; specJson: string; status: string; fencingToken: number;
  leaseOwner: string | null; leaseExpiresAt: number | null; reworkCount: number; maxRework: number; fanoutDepth: number;
  executionEnvironment: string; orcaRepo: string | null; projectName: string; repoPath: string; defaultBranch: string;
};

type ExecutionRow = {
  executionEnvironment: string;
  executionId: string; taskId: string; executionToken: number; provider: string; model: string | null; dispatchId: string | null;
  runId: string | null; worktreePath: string | null; baseCommit: string | null; executionStatus: string; startedAt: number;
  summaryJson: string | null;
};

type ExecutionSummary = { branch: string; worktreeSelector: string; baseBranch: string; effort: string | null; attempt: number;
  expectedCommit?: string; verificationOnly?: boolean; fallbackFrom?: string };

type SubmissionEvidence = VerificationEvidence & { branch: string; dispatchId: string | null };
type RecordedVerdict = { verdict: VerificationResult['verdict']; evidence: SubmissionEvidence };
type ReviewerCandidate = Route & { sameProviderFallback?: boolean };
const REVIEWER_POOL = ['claude', 'antigravity', 'codex'] as const;
const REVIEWER_UPSTREAM_UNAVAILABLE_RE = /\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?|API Error)\s*[:=]?\s*(50[234]|529)\b|\b(?:api_error|overloaded_error|bad gateway|service unavailable|gateway timeout)\b|\b50[234]\s+(?:bad gateway|service unavailable|gateway timeout)\b/i;
const REVIEWER_START_BLOCKED_RE = /\bstart[-_]blocked\b|needs a person before it can start/i;
const EFFORT_MENTION_RE = /(?:--effort|\breasoning[_ -]?effort\b|\beffort\b)/i;
const EFFORT_INVALID_RE = /\b(?:invalid|unsupported|unknown|illegal|unrecognized|does not support|not supported|not support|not valid|not allowed|must be one of|allowed values|possible values|expected one of|bad option|bad argument)\b|不支持|无效|非法/i;
const DEFAULT_MODEL_SETTINGS_WATCH_DEBOUNCE_MS = 300;
const DEFAULT_REVIEWER_UNAVAILABLE_BACKOFF_MS = [15 * 60_000, 30 * 60_000, 60 * 60_000] as const;
const DEFAULT_REVIEWER_BACKOFF_WINDOW_MS = 3 * 60 * 60_000;
const kinds = ['worker_question', 'worker_escalation', ...choiceDecisionKinds];

function providerAliases(provider: string): string[] {
  const canonical = providerName(provider);
  if (canonical === 'claude') return ['claude', 'claude-code'];
  if (canonical === 'codex') return ['codex', 'codex-app'];
  if (canonical === 'antigravity') return ['antigravity', 'agy'];
  return [canonical];
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2000);
}

function diagnosticText(error: unknown): string {
  const parts = [message(error)];
  if (error instanceof Error && error.cause && typeof error.cause === 'object') {
    const cause = error.cause as { message?: unknown; stderr?: unknown };
    if (typeof cause.stderr === 'string' && cause.stderr.trim()) parts.push(cause.stderr.trim());
    if (typeof cause.message === 'string' && cause.message.trim() && !parts.includes(cause.message.trim())) {
      parts.push(cause.message.trim());
    }
  }
  return parts.join('\n').slice(0, 2000);
}

/** Detects worker-start rejections caused by an unsupported or invalid --effort argument (e.g. xhigh). */
export function isInvalidEffortError(errorMessage: string, effort?: string): boolean {
  if (!errorMessage) return false;
  if (EFFORT_MENTION_RE.test(errorMessage) && EFFORT_INVALID_RE.test(errorMessage)) return true;
  if (effort && /^xhigh$/i.test(effort) && /\bxhigh\b/i.test(errorMessage) && EFFORT_INVALID_RE.test(errorMessage)) return true;
  return false;
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task';
}

function providerName(provider: string): string {
  const name = provider.trim().toLowerCase();
  if (name === 'agy') return 'antigravity';
  if (name === 'claude-code') return 'claude';
  if (name === 'codex-app') return 'codex';
  return name;
}

/**
 * Reviewer order: the model-settings council, then the configured reviewer providers as a backup, one entry per provider
 * (a council entry keeps its model and effort). Excluded providers, the author and unavailable providers are dropped.
 */
export function selectReviewerCandidates(input: { council: readonly Route[]; fallback: readonly string[]; exclude: readonly string[];
  author: string; available: (provider: string) => boolean }): Route[] {
  const excluded = new Set(input.exclude.map(providerName));
  const seen = new Set<string>([providerName(input.author)]);
  const candidates: Route[] = [];
  for (const route of [...input.council, ...input.fallback.map((provider): Route => ({ provider }))]) {
    const name = providerName(route.provider);
    if (excluded.has(name) || seen.has(name)) continue;
    seen.add(name);
    if (input.available(route.provider)) candidates.push(route);
  }
  return candidates;
}

/** Reasons a verdict did not pass, phrased for the worker. */
export function verdictReasons(evidence: VerificationEvidence): string[] {
  const reasons: string[] = [];
  for (const check of evidence.checks) {
    if (check.status !== 'failed' && check.status !== 'unverified') continue;
    reasons.push(`${check.id}: ${check.detail}${check.paths?.length ? ` (${check.paths.slice(0, 20).join(', ')})` : ''}`);
    if (check.id === 'clean_commands') {
      const failed = evidence.commands.find((command) => !passedCommand(command));
      if (failed) {
        const output = [failed.stderrTail, failed.stdoutTail].filter(Boolean).join('\n').slice(-1500);
        reasons.push(`Command \`${[failed.file, ...failed.args].join(' ')}\` exited ${failed.exitCode ?? 'without a code'}${output ? `:\n${output}` : ''}`);
      }
    }
    if (check.id === 'cross_model_review') {
      const blockers = evidence.review.findings?.filter(item => item.severity !== 'P2');
      if (blockers?.length) reasons.push('Reviewer blockers: ' + JSON.stringify(blockers).slice(0, 4000));
      else if (evidence.review.summary) reasons.push(`Reviewer: ${evidence.review.summary.slice(0, 2000)}`);
    }
  }
  return reasons.length ? reasons : ['The delivery did not pass acceptance.'];
}

/** Drives enabled projects from queued to done, failed or a decision card without manual commands. */
export class Autopilot {
  readonly ownerId: string;
  readonly localEnvironment: string;
  private readonly state: TaskStateMachine;
  private readonly planner: Planner;
  private readonly scheduler: Scheduler;
  private readonly policyStore: PolicyStore;
  private readonly warmPool: WarmWorktreePool;
  private readonly processRegistry: ProcessRegistry;
  private readonly clock: () => number;
  private readonly leaseDurationMs: number;
  private readonly intervalMs: number;
  private readonly modelSettingsWatchDebounceMs: number;
  private readonly workerStartTimeoutMs: number;
  private readonly retryDelays: readonly number[];
  private readonly budget: ProviderBudget | undefined;
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly repoIds = new Map<string, string>();
  private readonly routeNotes = new Map<string, RouteChoice & { blocked?: { provider: string; reason: string }[] }>();
  private readonly blockedNotes = new Map<string, string>();
  private readonly turnStartedAt = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private modelSettingsWatcher: FSWatcher | undefined;
  private modelSettingsDebounce: NodeJS.Timeout | undefined;
  private running: Promise<AutopilotPassReport> | undefined;
  private stopped = false;
  private mailboxChecked = false;

  constructor(private readonly ledger: Ledger, private readonly orca: AutopilotOrca, private readonly options: AutopilotOptions) {
    this.ownerId = options.ownerId ?? 'kernel-autopilot';
    this.localEnvironment = options.localEnvironment ?? 'wsl-local';
    this.clock = options.clock ?? Date.now;
    this.leaseDurationMs = options.leaseDurationMs ?? 15 * 60_000;
    this.intervalMs = options.intervalMs ?? 20_000;
    this.modelSettingsWatchDebounceMs = options.modelSettingsWatchDebounceMs ?? DEFAULT_MODEL_SETTINGS_WATCH_DEBOUNCE_MS;
    this.workerStartTimeoutMs = options.workerStartTimeoutMs ?? DEFAULT_WORKER_START_TIMEOUT_MS;
    this.retryDelays = options.networkRetryDelaysMs?.slice(0, 3) ?? defaultNetworkRetryDelays;
    if (!Number.isSafeInteger(this.intervalMs) || this.intervalMs < 10 || this.intervalMs > 3_600_000) {
      throw new RangeError('Invalid autopilot interval');
    }
    if (!Number.isSafeInteger(this.modelSettingsWatchDebounceMs) || this.modelSettingsWatchDebounceMs < 0 || this.modelSettingsWatchDebounceMs > 60_000) {
      throw new RangeError('Invalid model settings watch debounce');
    }
    if (!Number.isSafeInteger(this.workerStartTimeoutMs) || this.workerStartTimeoutMs < 1000 || this.workerStartTimeoutMs > 600_000) {
      throw new RangeError('Invalid worker start timeout');
    }
    this.state = new TaskStateMachine(ledger, options.maxConsecutiveReconcileLost);
    this.policyStore = options.policyStore ?? new PolicyStore();
    this.warmPool = new WarmWorktreePool(options.tempRoot, options.onError);
    this.processRegistry = options.processRegistry ?? new ProcessRegistry();
    this.budget = options.budgets ? new ProviderBudget(ledger, options.budgets) : undefined;
    this.planner = new Planner(ledger, options, this.clock, env => this.client(env),
      provider => this.availability(provider), env => this.rememberMailbox(env));
    this.scheduler = new Scheduler(ledger, {
      ...(options.express ? { express: options.express } : {}),
      ownerId: this.ownerId, leaseDurationMs: this.leaseDurationMs, projectIds: options.projectIds,
      ...(options.maxGlobalCoding === undefined ? {} : { maxGlobalCoding: options.maxGlobalCoding }),
      ...(options.maxPendingReview === undefined ? {} : { maxPendingReview: options.maxPendingReview }),
      ...(options.maxPerProvider === undefined ? {} : { maxPerProvider: options.maxPerProvider }),
      resolveRoute: (candidate) => this.resolveRoute(candidate.taskId, candidate.projectId, candidate.title, candidate.spec, candidate.routes),
    });
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => this.trigger(), this.intervalMs);
    this.timer.unref();
    this.startModelSettingsWatch();
    this.trigger();
  }

  /** Point-in-time scheduler occupancy and backpressure snapshot for status endpoints. */
  schedulerLimits(nowMs = this.clock()): SchedulerLimitsSnapshot {
    return this.scheduler.limits(nowMs);
  }

  private startModelSettingsWatch(): void {
    const settingsPath = this.options.modelSettingsPath;
    if (!settingsPath || this.modelSettingsWatcher || this.stopped) return;
    const watchDir = dirname(settingsPath);
    const targetName = basename(settingsPath);
    if (!existsSync(watchDir)) return;
    const matchesTarget = (filename: string | Buffer | null | undefined): boolean => {
      if (!filename) return true;
      const name = typeof filename === 'string' ? filename : filename.toString('utf8');
      return process.platform === 'win32'
        ? name.toLowerCase() === targetName.toLowerCase()
        : name === targetName;
    };
    const scheduleWake = (): void => {
      if (this.stopped) return;
      if (this.modelSettingsDebounce) clearTimeout(this.modelSettingsDebounce);
      this.modelSettingsDebounce = setTimeout(() => {
        this.modelSettingsDebounce = undefined;
        if (!this.stopped) this.trigger();
      }, this.modelSettingsWatchDebounceMs);
      this.modelSettingsDebounce.unref();
    };
    try {
      const watcher = watch(watchDir, { persistent: false }, (_eventType, filename) => {
        if (matchesTarget(filename)) scheduleWake();
      });
      watcher.on('error', (error) => this.options.onError?.(error));
      this.modelSettingsWatcher = watcher;
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  /** Runs maintenance once at a time while allowing claims on every wake. */
  trigger(): void {
    if (this.stopped) return;
    void this.tick().catch((error: unknown) => this.options.onError?.(error));
  }

  async tick(): Promise<AutopilotPassReport> {
    if (this.running) {
      // A slow maintenance pass must not delay lease renewal or new claims.
      this.heartbeat();
      return { dispatched: this.dispatch(), messages: 0, relayed: [], errors: [] };
    }
    this.running = this.pass().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** Resolves once every background start and verification has settled. */
  async idle(): Promise<void> {
    while (this.inflight.size || this.running) {
      await Promise.allSettled([...this.inflight.values(), ...(this.running ? [this.running] : [])]);
    }
    await this.warmPool.idle();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
    if (this.modelSettingsDebounce) {
      clearTimeout(this.modelSettingsDebounce);
      this.modelSettingsDebounce = undefined;
    }
    if (this.modelSettingsWatcher) {
      try { this.modelSettingsWatcher.close(); } catch { /* ignore watcher close errors on shutdown */ }
      this.modelSettingsWatcher = undefined;
    }
    await this.running?.catch(() => undefined);
    await this.warmPool.close();
  }

  /** Protocol-level cancel hook invoked at T=0s when an active task is cancelled via API/MCP. */
  async cancelDispatch(dispatchId: string, executionEnvironment = this.localEnvironment): Promise<void> {
    const orca = this.client(executionEnvironment);
    await orca.stopWorker(dispatchId).catch(() => undefined);
    await orca.releaseWorker(dispatchId).catch(() => undefined);
  }

  /** Forwards a live follow_up or steer signal to a running Orca dispatch. */
  async deliverSteer(input: {
    taskId: string;
    signalId: string;
    message: string;
    mode: 'follow_up' | 'steer';
    dispatchId: string;
    executionEnvironment?: string;
  }): Promise<{ delivered: boolean; detail?: string }> {
    const orca = this.client(input.executionEnvironment ?? this.localEnvironment);
    if (orca.steerDispatch) {
      await orca.steerDispatch(input.dispatchId, input.message, input.mode);
      return { delivered: true, detail: `Delivered via structured steer adapter (${input.mode})` };
    }
    const subject = input.mode === 'steer'
      ? 'URGENT STEER: Redirect current task'
      : 'Follow-up guidance';
    const body = input.mode === 'steer'
      ? `[STEER - 立即改向] ${input.message}`
      : `[FOLLOW-UP - 温和追加] ${input.message}`;
    await orca.sendToDispatch(input.dispatchId, subject, body, 'handoff');
    return { delivered: true, detail: `Delivered via Orca dispatch mail (${input.mode})` };
  }

  private async pass(): Promise<AutopilotPassReport> {
    const report: AutopilotPassReport = { dispatched: [], messages: 0, relayed: [], errors: [] };
    const guard = async (label: string, step: () => unknown): Promise<void> => {
      try { await step(); } catch (error) {
        report.errors.push(`${label}: ${message(error)}`);
        this.options.onError?.(error);
      }
    };
    await guard('heartbeat', () => this.heartbeat());
    await guard('warmWorktrees', () => {
      const config = this.policyStore.get().warmWorktreePool;
      const projects = config.enabled ? this.ledger.db.prepare(`SELECT id,repo_path AS repo,default_branch AS defaultBranch
        FROM projects WHERE status='active' AND execution_environment=? AND id<>?`)
        .all(this.localEnvironment, ADHOC_PROJECT_ID) as { id: string; repo: string; defaultBranch: string }[] : [];
      this.warmPool.maintain(config, projects.filter(p => this.enabled(p.id)));
    });
    await guard('recover', () => this.recoverInterrupted());
    const mailbox = guard('mailbox', () => this.restoreMailbox());
    await guard('dispatch', () => { report.dispatched = this.dispatch(); });
    await mailbox;
    await Promise.all([
      guard('fence', () => this.fenceStaleWorkers()),
      guard('collect', async () => { report.messages = await this.collect(); }),
    ]);
    await guard('signals', () => this.deliverPendingSignals());
    await guard('decisions', async () => { report.relayed = await this.applyDecisions(); });
    await guard('memory', () => flushMemory(this.ledger));
    await guard('planner', () => this.planner.tick((key, op) => this.track(key, op)));
    await guard('dispatch', () => { report.dispatched.push(...this.dispatch()); });
    return report;
  }

  private track(taskId: string, operation: () => Promise<void>): void {
    if (this.inflight.has(taskId)) return;
    const promise = operation().catch((error: unknown) => this.options.onError?.(error))
      .finally(() => { this.inflight.delete(taskId); });
    this.inflight.set(taskId, promise);
  }

  private task(taskId: string): TaskRow {
    return this.ledger.db.prepare(`SELECT t.id AS taskId, t.project_id AS projectId, t.title, t.spec_json AS specJson, t.status,
      t.priority, json_extract(t.spec_json, '$.lane') AS lane,
      t.fencing_token AS fencingToken, t.lease_owner AS leaseOwner, t.lease_expires_at AS leaseExpiresAt,
      t.rework_count AS reworkCount, t.max_rework AS maxRework, t.fanout_depth AS fanoutDepth, p.name AS projectName, p.repo_path AS repoPath,
      p.execution_environment AS executionEnvironment, p.orca_repo AS orcaRepo, p.default_branch AS defaultBranch FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = ?`).get(taskId) as unknown as TaskRow;
  }

  private execution(taskId: string, fencingToken: number): ExecutionRow | undefined {
    return this.ledger.db.prepare(`SELECT execution_environment AS executionEnvironment, id AS executionId, task_id AS taskId, fencing_token AS executionToken, provider, model,
      dispatch_id AS dispatchId, orca_run_id AS runId, worktree_path AS worktreePath, base_commit AS baseCommit,
      status AS executionStatus, started_at AS startedAt, summary_json AS summaryJson
      FROM executions WHERE task_id = ? AND fencing_token = ? ORDER BY started_at DESC LIMIT 1`).get(taskId, fencingToken) as unknown as ExecutionRow | undefined;
  }

  private credentials(task: Pick<TaskRow, 'fencingToken'>): LeaseWriteOptions {
    return { ownerId: this.ownerId, fencingToken: task.fencingToken, nowMs: this.clock() };
  }

  private executionInput(row: ExecutionRow, patch: Partial<ExecutionInput>, evidence?: VerificationEvidence): ExecutionInput {
    const summary = row.summaryJson === null ? null : JSON.parse(row.summaryJson) as JsonValue;
    return {
      id: row.executionId, executionEnvironment: row.executionEnvironment, provider: row.provider, model: row.model, dispatchId: row.dispatchId, orcaRunId: row.runId,
      worktreePath: row.worktreePath, baseCommit: row.baseCommit, status: row.executionStatus, startedAt: row.startedAt,
      summary: evidence?.tier && summary && typeof summary === 'object' && !Array.isArray(summary)
        ? { ...summary, ...reviewTelemetry(evidence) } : summary,
      ...patch,
    };
  }

  private parseExecutionSummary(summaryJson: string | null): Partial<ExecutionSummary> {
    if (!summaryJson) return {};
    try {
      const parsed = JSON.parse(summaryJson) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Partial<ExecutionSummary>
        : {};
    } catch {
      return {};
    }
  }

  private codingRole(spec: TaskSpec): StepRole {
    if (spec.kind === 'frontend') return 'frontend';
    if (spec.kind === 'research') return 'other';
    return 'backend';
  }

  private codingStageAndAttempt(task: Pick<TaskRow, 'reworkCount'>, summary: Partial<ExecutionSummary>): { stage: StepStage; attempt: number } {
    if (summary.fallbackFrom) {
      return { stage: 'failover', attempt: Math.max(1, summary.attempt ?? 1) };
    }
    if (task.reworkCount > 0) {
      return { stage: 'rework', attempt: task.reworkCount };
    }
    return { stage: 'coding', attempt: Math.max(1, summary.attempt ?? 1) };
  }

  private async recordCodingTelemetry(
    task: TaskRow,
    execution: Pick<ExecutionRow, 'executionId' | 'executionEnvironment' | 'provider' | 'model' | 'dispatchId' | 'runId' | 'startedAt' | 'summaryJson'>
      & Partial<Pick<ExecutionRow, 'worktreePath'>>,
    outcome: StepOutcome,
    extras: {
      event?: OrcaWorkerEvent | null;
      workerRow?: OrcaRecord | null;
      dedupeSuffix?: string;
      meta?: Record<string, unknown>;
      readTranscript?: boolean;
    } = {},
  ): Promise<void> {
    try {
      const spec = parseTaskSpec(JSON.parse(task.specJson) as JsonValue, task.title);
      const summary = this.parseExecutionSummary(execution.summaryJson);
      const { stage, attempt } = this.codingStageAndAttempt(task, summary);
      const role = this.codingRole(spec);
      const endedAt = this.clock();
      const startedAt = this.turnStartedAt.get(execution.executionId) ?? execution.startedAt;
      const orca = (() => {
        try { return this.client(execution.executionEnvironment); } catch { return undefined; }
      })();
      const dedupeKey = `${stage}:${task.taskId}:${execution.executionId}:${attempt}:${extras.dedupeSuffix ?? extras.event?.id ?? outcome}`;
      await collectAndRecordStepUsage(
        this.ledger,
        {
          taskId: task.taskId,
          projectId: task.projectId,
          runId: execution.runId,
          dispatchId: execution.dispatchId,
          stage,
          role,
          attempt,
          provider: execution.provider,
          model: execution.model,
          effort: summary.effort ?? spec.effort ?? null,
          workflowMode: spec.workflowMode ?? null,
          outcome,
          exitCode: outcome === 'succeeded' ? 0 : null,
          startedAt,
          endedAt,
          durationMs: Math.max(0, endedAt - startedAt),
          dedupeKey,
          meta: {
            executionId: execution.executionId,
            worktreePath: execution.worktreePath,
            reworkCount: task.reworkCount,
            ...(summary.branch ? { branch: summary.branch } : {}),
            ...(summary.fallbackFrom ? { fallbackFrom: summary.fallbackFrom } : {}),
            ...(extras.meta ?? {}),
          },
        },
        {
          ...(extras.event ? { event: extras.event } : {}),
          ...(extras.workerRow ? { workerRow: extras.workerRow } : {}),
        },
        {
          local: this.isLocalEnvironment(execution.executionEnvironment),
          ...(orca ? { orca } : {}),
          ...(this.options.ccSwitchDbPath ? { ccSwitchDbPath: this.options.ccSwitchDbPath } : {}),
          ...(this.options.onError ? { onError: this.options.onError } : {}),
          ...(extras.readTranscript === undefined ? {} : { readTranscript: extras.readTranscript }),
        },
      );
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  private isLocalEnvironment(environment?: string): boolean {
    return !environment || environment === this.localEnvironment;
  }

  private client(environment = this.localEnvironment): AutopilotOrca {
    if (this.isLocalEnvironment(environment)) return this.orca;
    const target = this.options.targets?.get(environment);
    if (!target) throw new Error('Unconfigured execution environment: ' + environment);
    return target.orca;
  }

  private enabled(projectId: string): boolean {
    return resolveProjectList(this.options.projectIds).includes(projectId);
  }

  private availability(provider: string): { allowed: boolean; reason: string | null } {
    const now = this.clock();
    const until = providerCooldownUntil(this.ledger, provider, now);
    if (until !== null) {
      const reason = this.ledger.db.prepare(`SELECT json_extract(payload_json,'$.reason') AS reason FROM events
        WHERE entity_type='provider' AND entity_id=? AND event_type='routing.cooldown_set'
          AND json_extract(payload_json,'$.cooldownUntil')=? AND ts<=? ORDER BY seq DESC LIMIT 1`).get(providerName(provider), until, now)?.reason;
      return { allowed: false, reason: typeof reason === 'string' ? reason : 'provider_cooldown' };
    }
    if (this.budget && this.options.budgets?.providers[providerName(provider)]) {
      const decision = this.budget.canDispatchProvider(provider, { nowMs: now });
      if (!decision.allowed && decision.reason !== 'live_quota_unavailable') return { allowed: false, reason: decision.reason };
    }
    return { allowed: true, reason: null };
  }

  private noteBlocked(taskId: string, reason: string, payload: JsonValue): void {
    if (this.blockedNotes.get(taskId) === reason) return;
    this.ledger.appendEvent({ ts: this.clock(), entityType: 'task', entityId: taskId, taskId, eventType: 'autopilot.dispatch_blocked',
      payload: { reason, details: payload } });
    this.blockedNotes.set(taskId, reason);
  }

  private diskReady(path: string, projectId: string): boolean {
    const raw = process.env.KERNEL_MIN_FREE_DISK_GB?.trim();
    const configured = raw ? Number(raw) : 5;
    const minimum = Number.isFinite(configured) && configured >= 0 ? configured : 5;
    const absolute = resolve(path);
    let directory = absolute;
    while (!existsSync(directory) && dirname(directory) !== directory) directory = dirname(directory);
    let available: number;
    try {
      const stats = (this.options.diskStat ?? statfsSync)(directory);
      available = stats.bsize * stats.bavail / 1024 ** 3;
    } catch {
      return true;
    }
    // Windows volumes have a drive or UNC root. POSIX filesystems expose their device ID.
    const volume = process.platform === 'win32' ? parse(absolute).root.toUpperCase() : String(statSync(directory).dev);
    const kind = 'low_disk_space';
    const key = 'disk:' + encodeURIComponent(volume) + ':';
    const now = this.clock();
    const prefix = key.replaceAll('%', '!%').replaceAll('_', '!_');
    return writeTransaction(this.ledger.db, () => {
      if (available >= minimum) {
        const closed = this.ledger.db.prepare(`UPDATE decision_cards SET status='superseded', answered_at=?
          WHERE kind=? AND id LIKE ? ESCAPE '!' AND status IN ('open','answered') RETURNING id`).all(now, kind, prefix + '%');
        for (const { id } of closed) this.ledger.appendEvent({ entityType: 'decision', entityId: String(id), ts: now,
          eventType: 'decision.superseded', payload: { kind, volume, reason: 'disk_space_recovered' } });
        return true;
      }
      if (this.ledger.db.prepare("SELECT 1 FROM decision_cards WHERE kind=? AND id LIKE ? ESCAPE '!' AND status IN ('open','answered')")
        .get(kind, prefix + '%')) return false;
      const id = key + randomUUID();
      const title = `磁盘空间不足：${parse(absolute).root === volume ? volume : directory}`;
      const description = `可用空间 ${available.toFixed(2)} GiB，低于 ${minimum} GiB。请释放该卷空间，派单会自动恢复。`;
      this.ledger.db.prepare(`INSERT INTO decision_cards
        (id, project_id, kind, title, context_md, question, options_json, created_at) VALUES (?, ?, ?, ?, ?, ?, '[]', ?)`)
        .run(id, projectId, kind, title, description, '请释放磁盘空间', now);
      this.ledger.appendEvent({ entityType: 'decision', entityId: id, ts: now, eventType: 'decision.opened',
        payload: { projectId, kind, title, volume, path: absolute, available, minimum } });
      return false;
    });
  }

  private resolveRoute(taskId: string, projectId: string, title: string, rawSpec: JsonValue, routes: JsonValue | null): RouteChoice | undefined {
    if (this.inflight.has(taskId)) return undefined;
    const spec = parseTaskSpec(rawSpec, title);
    if (!spec.dispatchable) return undefined;
    const task = this.task(taskId);
    if (this.isLocalEnvironment(task.executionEnvironment)) {
      const destination = this.isDirectScratch(projectId, spec)
        ? this.scratchBase(task)
        : process.env.KERNEL_WORKTREES_DIR?.trim() || String(this.ledger.db.prepare(`
          SELECT e.worktree_path AS path FROM executions e JOIN tasks t ON t.id=e.task_id
          WHERE t.project_id=? AND e.execution_environment=? AND e.worktree_path IS NOT NULL
            AND json_extract(e.summary_json, '$.workspaceKind') IS NOT 'scratch'
          ORDER BY e.started_at DESC LIMIT 1`).get(projectId, task.executionEnvironment)?.path ?? task.repoPath);
      if (!this.diskReady(destination, projectId)) return undefined;
    }
    if (!this.isDirectScratch(projectId, spec) && !allowsReadOnlyDelivery(spec)
      && !projectContract(this.ledger, projectId)?.commands.length) {
      this.noteBlocked(taskId, 'project_contract_missing', { projectId });
      return undefined;
    }
    const availability = (provider: string) => this.availability(provider);
    let decision;
    if (this.options.modelSettingsPath) {
      try {
        const models = projectModels(readModelSettings(this.options.modelSettingsPath), projectId);
        const preferred = spec.kind === 'frontend' ? models.frontend : models.backend;
        const selected = spec.provider === undefined ? preferred : [preferred, models.backend, models.frontend, ...models.council]
          .find((route) => providerName(route.provider) === providerName(spec.provider!)) ?? preferred;
        if (spec.provider && !spec.model && providerName(spec.provider) !== providerName(selected.provider)) {
          this.noteBlocked(taskId, 'model_settings_provider_unmapped', { provider: spec.provider });
          return undefined;
        }
        decision = chooseRoute(spec, null, { ...this.options.router, defaultRoutes: { [spec.kind]: selected },
          ...(models.fast ? { fastRoute: models.fast } : {}), availability });
        const chosen = decision.route;
        if (chosen?.fallbackFrom) {
          const fallback = [models.backend, models.frontend, ...models.council].find((route) =>
            providerName(route.provider) === providerName(chosen.provider));
          if (fallback) Object.assign(chosen, fallback);
        }
        if (decision.route?.source === 'default') decision.route.source = 'model_settings';
      } catch (error) {
        this.noteBlocked(taskId, 'model_settings_unavailable', { error: message(error) });
        return undefined;
      }
    } else {
      decision = chooseRoute(spec, routes, { ...this.options.router, availability });
    }
    if (!decision.route) {
      this.noteBlocked(taskId, 'no_available_provider', { blocked: decision.blocked });
      return undefined;
    }
    this.routeNotes.set(taskId, { ...decision.route, blocked: decision.blocked });
    return decision.route;
  }

  private async restoreMailbox(): Promise<void> {
    if (this.mailboxChecked) return;
    this.mailboxChecked = true;
    await Promise.all([this.localEnvironment, ...(this.options.targets?.keys() ?? [])].map((environment) =>
      this.adoptMailbox(environment).catch((error: unknown) => this.options.onError?.(error))));
  }

  private async adoptMailbox(environment: string): Promise<void> {
    const orca = this.client(environment);
    const key = this.isLocalEnvironment(environment) ? this.ownerId : this.ownerId + '/' + environment;
    const worktree = this.options.targets?.get(environment)?.mailboxWorktree ?? this.options.mailboxWorktree;
    if (!orca.adoptMailboxTerminal || !worktree) return;
    const last = this.ledger.db.prepare(`SELECT json_extract(payload_json,'$.handle') AS handle, json_extract(payload_json,'$.worktree') AS worktree
      FROM events WHERE entity_type='kernel' AND entity_id=? AND event_type='autopilot.mailbox_opened' ORDER BY seq DESC LIMIT 1`)
      .get(key) as { handle: string | null; worktree: string | null } | undefined;
    if (last?.handle && last.worktree === worktree) {
      const adopted = await orca.adoptMailboxTerminal(last.worktree, last.handle);
      this.ledger.appendEvent({ ts: this.clock(), entityType: 'kernel', entityId: key,
        eventType: adopted ? 'autopilot.mailbox_adopted' : 'autopilot.mailbox_lost', payload: { handle: last.handle } });
    }
  }

  private async rememberMailbox(environment: string): Promise<void> {
    const orca = this.client(environment);
    const key = this.isLocalEnvironment(environment) ? this.ownerId : this.ownerId + '/' + environment;
    const worktree = this.options.targets?.get(environment)?.mailboxWorktree ?? this.options.mailboxWorktree;
    if (!orca.mailboxTerminalHandle || !worktree) return;
    const handle = await orca.mailboxTerminalHandle();
    const last = this.ledger.db.prepare(`SELECT json_extract(payload_json,'$.handle') AS handle FROM events WHERE entity_type='kernel'
      AND entity_id=? AND event_type IN ('autopilot.mailbox_opened','autopilot.mailbox_adopted') ORDER BY seq DESC LIMIT 1`).get(key);
    if (last?.handle === handle) return;
    this.ledger.appendEvent({ ts: this.clock(), entityType: 'kernel', entityId: key, eventType: 'autopilot.mailbox_opened',
      payload: { handle, worktree: worktree } });
  }

  private heartbeat(): void {
    const now = this.clock();
    const rows = this.ledger.db.prepare(`SELECT id, status, fencing_token AS fencingToken, lease_expires_at AS expiresAt FROM tasks
      WHERE lease_owner = ? AND status IN ('claimed','running','verifying') AND lease_expires_at > ?`).all(this.ownerId, now) as
      { id: string; status: string; fencingToken: number; expiresAt: number }[];
    for (const row of rows) {
      if (row.status === 'claimed' && !this.inflight.has(row.id)) continue;
      if (row.expiresAt - now > this.leaseDurationMs / 2) continue;
      if (row.status === 'running' && !this.inflight.has(row.id) && !this.pendingDecision(row.id, row.fencingToken)) {
        const execution = this.execution(row.id, row.fencingToken);
        if (execution && now - this.lastWorkerProgressAt(execution) >= this.workerStallMs()) continue;
      }
      this.state.heartbeatLease(row.id, this.ownerId, row.fencingToken, this.leaseDurationMs, now);
    }
  }

  /** After a restart: finish interrupted verifications and requeue starts whose outcome was never recorded. */
  private recoverInterrupted(): void {
    const now = this.clock();
    const rows = this.ledger.db.prepare(`SELECT id, status, fencing_token AS fencingToken FROM tasks
      WHERE lease_owner = ? AND status IN ('claimed','verifying') AND lease_expires_at > ?`).all(this.ownerId, now) as
      { id: string; status: string; fencingToken: number }[];
    for (const row of rows) {
      if (this.inflight.has(row.id)) continue;
      if (row.status === 'verifying') {
        this.track(row.id, () => this.verify(row.id));
        continue;
      }
      const execution = this.execution(row.id, row.fencingToken);
      // A dispatch ID or an unknown start outcome means a worker may exist; the reconciler or lease expiry settles it.
      if (execution?.dispatchId || execution?.summaryJson?.includes('"startError"')) continue;
      this.state.releaseForRetry(row.id, { reason: 'start_interrupted', countRework: false,
        ...(execution ? { execution: this.executionInput(execution, { status: 'reconciled_lost', failureClass: 'unknown', finishedAt: now }) } : {}) },
        { ownerId: this.ownerId, fencingToken: row.fencingToken, nowMs: now });
    }
  }

  /** Stops autopilot workers whose lease was reclaimed and settles their executions so they stop counting as active. */
  private async fenceStaleWorkers(): Promise<void> {
    this.state.reclaimExpiredLeases(this.clock());
    const rows = this.ledger.db.prepare(`SELECT e.execution_environment AS executionEnvironment, e.id AS executionId, e.task_id AS taskId, e.fencing_token AS executionToken,
        e.dispatch_id AS dispatchId, e.orca_run_id AS runId FROM executions e JOIN tasks t ON t.id = e.task_id
      WHERE e.status IN ('starting','running') AND e.dispatch_id IS NOT NULL AND t.fencing_token > e.fencing_token
        AND json_extract(e.summary_json, '$.worktreeSelector') IS NOT NULL`).all() as
      { executionEnvironment: string; executionId: string; taskId: string; executionToken: number; dispatchId: string; runId: string | null }[];
    await Promise.all(rows.map(async (row) => {
      let target = row.dispatchId;
      try {
        const orca = this.client(row.executionEnvironment);
        target = orca.showWorker
          ? (await observeDispatch(orca, row.dispatchId, row.runId)).worker.dispatchId : row.dispatchId;
        if (!this.state.isOrphanWorker(row, target, this.clock())) return;
        if (this.ledger.db.prepare(`SELECT 1 FROM events WHERE task_id=? AND entity_type='dispatch' AND entity_id=?
          AND event_type='reconcile.orphan_stop_unknown' LIMIT 1`).get(row.taskId, target)) return;
        await orca.stopWorker(target);
        this.state.reconcileLostExecution({ taskId: row.taskId, executionId: row.executionId, fencingToken: row.executionToken,
          dispatchId: row.dispatchId }, 'reconciled_lost', { reason: 'fenced_by_newer_lease', stoppedBy: this.ownerId }, this.clock());
        await orca.releaseWorker(target);
      } catch (error) {
        if (!isStopUnknown(error)) {
          this.options.onError?.(error);
          return;
        }
        this.ledger.appendEvent({ entityType: 'dispatch', entityId: target, taskId: row.taskId,
          fencingToken: row.executionToken, ts: this.clock(), eventType: 'reconcile.orphan_stop_unknown',
          payload: { executionId: row.executionId } });
      }
    }));
  }

  private dispatch(): string[] {
    const tick = this.scheduler.tick(this.clock());
    for (const { taskId, reason } of tick.skipped) {
      if (reason === 'provider_concurrency' || reason === 'resource_conflict') this.noteBlocked(taskId, reason, null);
    }
    for (const plan of tick.dispatches) {
      this.blockedNotes.delete(plan.taskId);
      this.track(plan.taskId, () => this.launch(plan));
    }
    return tick.dispatches.map(({ taskId }) => taskId);
  }

  private async repoId(repoPath: string): Promise<string> {
    const known = this.repoIds.get(repoPath);
    if (known) return known;
    const id = await this.orca.findRepoId(repoPath);
    if (!id) throw new Error(`The project repository ${repoPath} is not registered with Orca`);
    this.repoIds.set(repoPath, id);
    return id;
  }

  private previousExecution(taskId: string, beforeFencingToken: number): ExecutionRow | undefined {
    return this.ledger.db.prepare(`SELECT execution_environment AS executionEnvironment, id AS executionId, task_id AS taskId, fencing_token AS executionToken, provider, model,
      dispatch_id AS dispatchId, orca_run_id AS runId, worktree_path AS worktreePath, base_commit AS baseCommit,
      status AS executionStatus, started_at AS startedAt, summary_json AS summaryJson
      FROM executions WHERE task_id = ? AND fencing_token < ? ORDER BY fencing_token DESC, started_at DESC LIMIT 1`)
      .get(taskId, beforeFencingToken) as unknown as ExecutionRow | undefined;
  }

  private isOutcomeUnknownExecution(execution: ExecutionRow): boolean {
    if (execution.executionStatus !== 'starting' || !execution.summaryJson) return false;
    try {
      const parsed = JSON.parse(execution.summaryJson) as { outcomeUnknown?: unknown; startError?: unknown };
      return parsed.outcomeUnknown === true
        || (typeof parsed.startError === 'string' && parsed.startError.includes('Could not establish the outcome of the Orca start'));
    } catch {
      return false;
    }
  }

  private async findAdoptableWorker(
    orca: AutopilotOrca,
    task: TaskRow,
    fencingToken: number,
    repo: string,
    remote: boolean,
    origin: ProjectOrigin | undefined,
  ): Promise<{ worker: OrcaWorkerHandle; previous: ExecutionRow; worktreeName: string; baseBranch?: string } | undefined> {
    if (!orca.findWorker) return undefined;
    const prev = this.previousExecution(task.taskId, fencingToken);
    if (!prev || !this.isOutcomeUnknownExecution(prev) || prev.executionEnvironment !== task.executionEnvironment) return undefined;
    let prevSummary: { worktreeName?: unknown; baseBranch?: unknown } = {};
    try {
      prevSummary = JSON.parse(prev.summaryJson ?? '{}') as { worktreeName?: unknown; baseBranch?: unknown };
    } catch {
      prevSummary = {};
    }
    const worktreeName = typeof prevSummary.worktreeName === 'string' && prevSummary.worktreeName.trim()
      ? prevSummary.worktreeName.trim()
      : `ak-${slug(task.taskId)}-${prev.executionToken}`;
    const candidate = await orca.findWorker({
      taskId: task.taskId,
      ...(prev.runId ? { runId: prev.runId } : {}),
      ...(prev.dispatchId ? { dispatchId: prev.dispatchId } : {}),
      name: worktreeName,
      taskTitle: `${task.title} [${task.taskId}]`.slice(0, 200),
      repo,
    }).catch(() => undefined);
    if (!candidate) return undefined;

    let liveness = candidate.liveness;
    let state = candidate.state;
    let runId = candidate.runId;
    let worktree = candidate.worktree;
    let terminalState: string | undefined;
    if ((liveness === undefined || !runId || !worktree) && orca.showWorker) {
      const shown = await orca.showWorker(candidate.dispatchId).catch(() => undefined);
      if (shown) {
        liveness ??= string(shown.liveness);
        state = string(shown.state) ?? state;
        terminalState = string(shown.terminalState);
        runId ??= string(shown.runId);
        worktree ??= string(shown.workspace);
      }
    }
    const deadStates = new Set(['stopped', 'failed', 'cancelled', 'lost', 'exited', 'released']);
    const live = liveness !== 'exited'
      && terminalState !== 'released'
      && !(state && deadStates.has(state))
      && (liveness === 'live' || (liveness === undefined && state !== undefined && ['starting', 'ready', 'running'].includes(state)));
    if (!live || !runId || !worktree) return undefined;
    if (remote && (!origin || !worktree.startsWith(repo.slice(3) + '::') || worktree.endsWith('::' + origin.repoPath))) return undefined;
    const worktreePath = worktree.includes('::') ? worktree.slice(worktree.indexOf('::') + 2) : worktree;
    if (!worktreePath.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(worktreePath)) return undefined;
    const prevBaseBranch = typeof prevSummary.baseBranch === 'string' && prevSummary.baseBranch.trim() ? prevSummary.baseBranch.trim() : undefined;
    return {
      worker: { ...candidate, runId, worktree, state, ...(liveness ? { liveness } : {}) },
      previous: prev,
      worktreeName,
      ...(prevBaseBranch ? { baseBranch: prevBaseBranch } : {}),
    };
  }

  private previousDispatch(taskId: string): { branch: string; baseCommit: string; attempt: number } | undefined {
    const row = this.ledger.db.prepare(`SELECT json_extract(payload_json,'$.branch') AS branch, json_extract(payload_json,'$.baseCommit') AS baseCommit,
      json_extract(payload_json,'$.attempt') AS attempt FROM events WHERE task_id=? AND event_type='task.dispatched' ORDER BY seq DESC LIMIT 1`)
      .get(taskId) as { branch: string; baseCommit: string; attempt: number } | undefined;
    return row?.branch && row.baseCommit ? row : undefined;
  }

  private priorAttemptNote(taskId: string, previousBranch: string | undefined): string | undefined {
    const notes: string[] = [];
    if (previousBranch) notes.push(`An earlier attempt worked on branch \`${previousBranch}\`; this worktree starts from it. Continue that work.`);
    const verdict = this.ledger.db.prepare(`SELECT payload_json AS payload FROM events WHERE task_id=? AND event_type='task.verdict_recorded'
      ORDER BY seq DESC LIMIT 1`).get(taskId) as { payload: string } | undefined;
    if (verdict && previousBranch) {
      const parsed = JSON.parse(verdict.payload) as { verdict: string; evidence: VerificationEvidence };
      if (parsed.verdict !== 'verified') notes.push(`Its last acceptance result was ${parsed.verdict}:\n${verdictReasons(parsed.evidence).map((line) => `- ${line}`).join('\n')}`);
    }
    const guidance = this.ledger.db.prepare(`SELECT json_extract(payload_json,'$.guidance') AS guidance FROM events WHERE task_id=?
      AND event_type='decision.applied' AND json_extract(payload_json,'$.action')='rework' ORDER BY seq DESC LIMIT 1`).get(taskId);
    if (typeof guidance?.guidance === 'string' && guidance.guidance.trim()) notes.push(`Owner guidance: ${guidance.guidance.trim()}`);
    const signals = this.ledger.db.prepare(`SELECT id, kind, json_extract(payload_json, '$.message') AS message, status
      FROM signals WHERE task_id = ? AND kind IN ('steer', 'follow_up')
      AND status IN ('pending', 'applied') ORDER BY created_at ASC, rowid ASC`).all(taskId) as
      { id: string; kind: string; message: string | null; status: string }[];
    const steerNotes = signals.filter((s) => typeof s.message === 'string' && s.message.trim());
    if (steerNotes.length) {
      notes.push(`Operator steer/follow-up guidance:\n${steerNotes.map((s) => `- [${s.kind}] ${s.message!.trim()}`).join('\n')}`);
      const now = this.clock();
      for (const s of steerNotes) {
        if (s.status === 'pending') {
          this.ledger.db.prepare(`UPDATE signals SET status = 'applied', delivered_at = COALESCE(delivered_at, ?) WHERE id = ?`).run(now, s.id);
        }
      }
    }
    return notes.length ? notes.join('\n\n') : undefined;
  }

  private async deliverPendingSignals(): Promise<void> {
    const pending = this.ledger.db.prepare(`
      SELECT s.id AS signalId, s.task_id AS taskId, s.kind AS mode,
        json_extract(s.payload_json, '$.message') AS message,
        e.dispatch_id AS dispatchId, e.execution_environment AS executionEnvironment
      FROM signals s
      JOIN tasks t ON t.id = s.task_id
      JOIN executions e ON e.task_id = t.id AND e.fencing_token = t.fencing_token
      WHERE s.status = 'pending' AND s.kind IN ('follow_up', 'steer')
        AND t.status = 'running' AND t.lease_owner = ?
        AND e.status = 'running' AND e.dispatch_id IS NOT NULL
      ORDER BY s.created_at ASC, s.rowid ASC
    `).all(this.ownerId) as {
      signalId: string; taskId: string; mode: 'follow_up' | 'steer'; message: string | null;
      dispatchId: string; executionEnvironment: string;
    }[];
    for (const item of pending) {
      if (!item.message?.trim()) continue;
      try {
        const res = await this.deliverSteer({
          taskId: item.taskId,
          signalId: item.signalId,
          message: item.message,
          mode: item.mode,
          dispatchId: item.dispatchId,
          executionEnvironment: item.executionEnvironment,
        });
        if (res.delivered) {
          this.state.updateSignalStatus(item.signalId, 'delivered', {
            dispatchId: item.dispatchId,
            deliveryMode: item.mode,
            ...(res.detail ? { detail: res.detail } : {}),
          }, this.clock());
        }
      } catch (error) {
        this.options.onError?.(error);
      }
    }
  }

  private async resolveInheritedUpstreamBase(
    task: TaskRow,
    remote: boolean,
  ): Promise<{ fromTaskId: string; commit: string } | undefined> {
    const upstreams = this.ledger.db.prepare(`
      SELECT t.id AS taskId, t.status, t.verdict, t.verdict_evidence_json AS verdictEvidenceJson
      FROM task_edges e
      JOIN tasks t ON t.id = e.from_task_id
      WHERE e.to_task_id = ? AND e.kind = 'depends_on'
    `).all(task.taskId) as {
      taskId: string; status: string; verdict: string | null; verdictEvidenceJson: string | null;
    }[];
    if (upstreams.length !== 1) return undefined;
    const upstream = upstreams[0]!;
    if (upstream.status !== 'done') return undefined;

    const oidRe = /^(?:[a-f\d]{40}|[a-f\d]{64})$/i;
    const latestExec = this.ledger.db.prepare(`
      SELECT wip_commit AS wipCommit, base_commit AS baseCommit, summary_json AS summaryJson
      FROM executions
      WHERE task_id = ? AND status = 'completed'
      ORDER BY fencing_token DESC, started_at DESC
      LIMIT 1
    `).get(upstream.taskId) as {
      wipCommit: string | null; baseCommit: string | null; summaryJson: string | null;
    } | undefined;

    let headCommit: string | null = null;
    let baseCommit: string | null = latestExec?.baseCommit && oidRe.test(latestExec.baseCommit)
      ? latestExec.baseCommit : null;
    let isReadOnly = false;

    const parseEvidence = (raw: string | null): { head: string | null; base: string | null; readOnly: boolean } => {
      if (!raw) return { head: null, base: null, readOnly: false };
      try {
        const parsed = JSON.parse(raw) as { headCommit?: unknown; baseCommit?: unknown; fastPath?: unknown } | null;
        return {
          head: typeof parsed?.headCommit === 'string' && oidRe.test(parsed.headCommit) ? parsed.headCommit : null,
          base: typeof parsed?.baseCommit === 'string' && oidRe.test(parsed.baseCommit) ? parsed.baseCommit : null,
          readOnly: parsed?.fastPath === 'read_only',
        };
      } catch {
        return { head: null, base: null, readOnly: false };
      }
    };

    if (upstream.verdict === 'verified' && upstream.verdictEvidenceJson) {
      const ev = parseEvidence(upstream.verdictEvidenceJson);
      if (ev.readOnly) isReadOnly = true;
      if (ev.head) headCommit = ev.head;
      if (ev.base) baseCommit = ev.base;
    }
    if (!headCommit && !isReadOnly) {
      const verdictRow = this.ledger.db.prepare(`
        SELECT payload_json AS payload
        FROM events
        WHERE task_id = ? AND event_type = 'task.verdict_recorded'
        ORDER BY seq DESC
        LIMIT 1
      `).get(upstream.taskId) as { payload?: string } | undefined;
      if (typeof verdictRow?.payload === 'string') {
        try {
          const parsed = JSON.parse(verdictRow.payload) as { verdict?: unknown; evidence?: unknown } | null;
          if (parsed?.verdict === 'verified' && parsed.evidence && typeof parsed.evidence === 'object') {
            const ev = parseEvidence(JSON.stringify(parsed.evidence));
            if (ev.readOnly) isReadOnly = true;
            if (ev.head) headCommit = ev.head;
            if (ev.base) baseCommit = ev.base;
          }
        } catch {
          // Ignore malformed historical verdict payload.
        }
      }
    }
    if (isReadOnly) return undefined;
    if (!headCommit && latestExec) {
      if (latestExec.wipCommit && oidRe.test(latestExec.wipCommit)) {
        headCommit = latestExec.wipCommit;
      } else if (latestExec.summaryJson) {
        const summary = this.parseExecutionSummary(latestExec.summaryJson);
        if (typeof summary.expectedCommit === 'string' && oidRe.test(summary.expectedCommit)) {
          headCommit = summary.expectedCommit;
        }
      }
    }
    if (!headCommit) return undefined;
    if (baseCommit && headCommit.toLowerCase() === baseCommit.toLowerCase()) return undefined;
    if (remote && !this.options.projectOrigins?.get(task.projectId)) return undefined;

    try {
      const resolved = await withKernelGit(this.options.tempRoot, async (git) => {
        const commit = await git.commitOid(task.repoPath, `${headCommit}^{commit}`);
        if (baseCommit) {
          if (commit.toLowerCase() === baseCommit.toLowerCase()) return undefined;
          const isDescendant = await git.isAncestor(task.repoPath, baseCommit, commit);
          if (!isDescendant) return undefined;
        }
        return commit;
      });
      if (!resolved) return undefined;
      return { fromTaskId: upstream.taskId, commit: resolved };
    } catch {
      return undefined;
    }
  }

  private authorizedSpec(task: TaskRow): TaskSpec {
    const raw = JSON.parse(task.specJson) as JsonValue;
    // Keep the full queued conversation in SQLite. Only the intake brief uses the most recent window.
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.goal === 'string' && raw.goal.length > 8000
      && this.ledger.db.prepare('SELECT 1 FROM intake_threads WHERE linked_task_id=?').get(task.taskId)) {
      raw.goal = raw.goal.slice(-8000);
    }
    const spec = parseTaskSpec(raw, task.title);
    if (spec.allowedProtectedFiles && !this.state.hasProtectedFileGrant(task.taskId, spec.allowedProtectedFiles)) {
      delete spec.allowedProtectedFiles;
    }
    return spec;
  }

  private async launch(plan: DispatchPlan): Promise<void> {
    const task = this.task(plan.taskId);
    const credentials = { ownerId: this.ownerId, fencingToken: plan.task.fencingToken };
    const route = this.routeNotes.get(plan.taskId) ?? { provider: plan.provider, source: 'project' as const };
    this.routeNotes.delete(plan.taskId);
    const spec = this.authorizedSpec(task);
    if (this.isDirectScratch(task.projectId, spec)) {
      await this.launchScratch(task, plan, spec);
      return;
    }
    const contract = projectContract(this.ledger, task.projectId) ?? { commands: [] };
    const previous = this.previousDispatch(task.taskId);
    const attempt = (previous?.attempt ?? 0) + 1;
    const name = `ak-${slug(task.taskId)}-${plan.task.fencingToken}`;
    let baseBranch = previous?.branch ?? task.defaultBranch;
    const startedAt = this.clock();
    const execution: ExecutionInput = { id: `${task.taskId}/${plan.task.fencingToken}`, executionEnvironment: task.executionEnvironment, provider: plan.provider, model: plan.model ?? null,
      status: 'starting', startedAt, summary: { route: route.source, ...(route.fallbackFrom ? { fallbackFrom: route.fallbackFrom } : {}) } };
    const origin = this.options.projectOrigins?.get(task.projectId);
    const remote = !this.isLocalEnvironment(task.executionEnvironment);
    const inheritedBase = !previous ? await this.resolveInheritedUpstreamBase(task, remote) : undefined;
    let baseline: Awaited<ReturnType<typeof syncProjectBaseline>> | undefined;
    if (origin && !spec.baseRef && !inheritedBase) {
      try {
        const synced = await syncProjectBaseline(task.repoPath, task.defaultBranch, origin, this.options.tempRoot);
        baseline = synced;
        if (previous) {
          const prior = remote ? await importHostBranch(task.repoPath, origin, previous.branch, this.options.tempRoot)
            : 'refs/heads/' + previous.branch;
          const containsBaseline = await withKernelGit(this.options.tempRoot, (git) =>
            git.isAncestor(task.repoPath, synced.commit, prior));
          if (!containsBaseline) throw new Error(`Prior attempt ${previous.branch} does not contain integration commit ${baseline.commit}`);
        } else {
          baseBranch = remote ? baseline.commit : baseline.branch;
        }
      } catch (error) {
        const payload = { repoPath: origin.repoPath, integrationBranch: task.defaultBranch, error: message(error), baseline: baseline ?? null };
        this.state.escalateTask(task.taskId, this.card(task, 'dispatch_failed', `基线同步受阻：${task.title}`,
          `${origin.repoPath}: ${message(error)}`, '处理基线后重试派活，还是结案为失败？', payload),
        this.credentials(task), { ...execution, status: 'failed', failureClass: 'baseline_sync_failed', finishedAt: this.clock() },
        { type: 'task.baseline_sync_failed', payload });
        return;
      }
    }
    try {
      const explicitBase = !inheritedBase && spec.baseRef
        ? previous?.baseCommit ?? await prepareTaskBase(task.repoPath, spec.baseRef, origin, this.options.tempRoot)
        : undefined;
      if (inheritedBase) {
        baseBranch = inheritedBase.commit;
      } else if (explicitBase && !previous) {
        baseBranch = explicitBase;
      }
      if (explicitBase && previous) {
        const prior = remote && origin ? await importHostBranch(task.repoPath, origin, previous.branch, this.options.tempRoot)
          : 'refs/heads/' + previous.branch;
        const containsBase = await withKernelGit(this.options.tempRoot, (git) => git.isAncestor(task.repoPath, explicitBase, prior));
        if (!containsBase) throw new Error(`Prior attempt ${previous.branch} does not contain baseRef commit ${explicitBase}`);
      }
      const baseCommit = inheritedBase?.commit ?? explicitBase ?? baseline?.commit ?? previous?.baseCommit ?? await withKernelGit(this.options.tempRoot, (git) =>
        git.commitOid(task.repoPath, `refs/heads/${task.defaultBranch}`));
      execution.baseCommit = baseCommit;
      writeTransaction(this.ledger.db, () => {
        const nowMs = this.clock();
        this.state.recordExecution(task.taskId, execution, { ...credentials, nowMs });
        if (route.fallbackFrom) this.ledger.appendEvent({ ts: nowMs, entityType: 'task', entityId: task.taskId,
          taskId: task.taskId, fencingToken: credentials.fencingToken, eventType: 'routing.provider_switched',
          payload: { from: route.fallbackFrom, to: plan.provider, reason: route.blocked?.[0]?.reason ?? 'unavailable',
            blocked: route.blocked ?? [], routeSource: route.source } });
      });
      const orca = this.client(task.executionEnvironment);
      if (remote && (!origin || !task.orcaRepo || !orca.worktreeBranch)) throw new Error('Missing host origin or Orca repo');
      let repo = task.orcaRepo;
      if (remote && origin && repo) {
        const actual = await orca.findRepoId(origin.repoPath, repo);
        if (!actual || (task.orcaRepo?.startsWith('id:') && task.orcaRepo !== 'id:' + actual)) throw new Error('Host repo mismatch');
        repo = 'id:' + actual;
      }
      repo ??= 'id:' + await this.repoId(task.repoPath);
      const adopted = await this.findAdoptableWorker(orca, task, plan.task.fencingToken, repo, remote, origin);
      let worker: OrcaWorkerHandle;
      let effectiveProvider = plan.provider;
      let effectiveModel = plan.model ?? null;
      let effectiveEffort = plan.effort ?? null;
      let effectiveBaseBranch = baseBranch;
      let effectiveBaseCommit = baseCommit;
      let fallbackBranchName = name;
      if (adopted) {
        worker = adopted.worker;
        effectiveProvider = adopted.previous.provider;
        effectiveModel = adopted.previous.model;
        effectiveEffort = this.parseExecutionSummary(adopted.previous.summaryJson).effort ?? effectiveEffort;
        effectiveBaseBranch = adopted.baseBranch ?? baseBranch;
        effectiveBaseCommit = adopted.previous.baseCommit ?? baseCommit;
        fallbackBranchName = adopted.worktreeName;
      } else {
        const priorAttempt = this.priorAttemptNote(task.taskId, previous?.branch);
        const workflowMd = loadWorkflowMd(task.repoPath);
        const learnedRules = [
          ...new Set([
            ...listProjectRules(this.ledger.db, task.projectId).map((r) => r.ruleText),
            ...(workflowMd.config.rules ?? []),
          ]),
        ];
        const hasSpawnedSubtasks = task.fanoutDepth === 0
          && Boolean(this.ledger.db.prepare('SELECT 1 FROM tasks WHERE fanout_parent_id = ? LIMIT 1').get(task.taskId));
        const brief = buildWorkerBrief({ taskId: task.taskId, title: task.title,
          spec: { ...spec, constraints: [...spec.constraints, ...this.fanoutInputs(task.taskId)] },
          projectName: task.projectName,
          defaultBranch: task.defaultBranch, branch: name, contract,
          fanoutDepth: task.fanoutDepth,
          hasSpawnedSubtasks,
          ...(learnedRules.length ? { projectRules: learnedRules } : {}),
          ...(workflowMd.promptBody ? { workflowPrompt: workflowMd.promptBody } : {}),
          ...(priorAttempt ? { priorAttempt } : {}) });
        const warm = !remote && !previous ? await this.warmPool.claim(task.projectId, task.repoPath, name, baseCommit) : undefined;
        if (warm) {
          execution.worktreePath = warm;
          this.state.recordExecution(task.taskId, execution, { ...credentials, nowMs: this.clock() });
        }
        worker = await orca.startWorker({
          taskId: task.taskId, fencingToken: plan.task.fencingToken, agent: plan.provider,
          ...(plan.model ? { model: plan.model } : {}), ...(plan.effort ? { effort: plan.effort } : {}),
          ...(warm ? { worktree: 'path:' + warm.replaceAll('\\', '/') }
            : { repo, worktree: 'new-top-level', name, baseBranch, setup: 'skip' as const }),
          startTimeoutMs: this.workerStartTimeoutMs,
          taskTitle: `${task.title} [${task.taskId}]`.slice(0, 200), spec: brief, keepOpen: true,
          onEffortFallback: (effort, rejection) => {
            this.state.recordLeasedTaskEvent(task.taskId, 'task.effort_downgraded', {
              stage: 'dispatch', provider: plan.provider, model: effectiveModel,
              from: effectiveEffort, to: effort, reason: message(rejection),
            }, this.credentials(task));
            effectiveEffort = effort;
            plan = { ...plan, effort };
          },
        });
      }
      await this.rememberMailbox(task.executionEnvironment).catch((error: unknown) => this.options.onError?.(error));
      execution.dispatchId = worker.dispatchId;
      execution.orcaRunId = worker.runId ?? null;
      const workspace = worker.worktree ?? '';
      if (remote && (!workspace.startsWith(repo.slice(3) + '::') || workspace.endsWith('::' + origin!.repoPath))) {
        throw new Error('Orca did not create an isolated host worktree');
      }
      const worktreePath = workspace.includes('::') ? workspace.slice(workspace.indexOf('::') + 2) : workspace;
      if (execution.worktreePath && resolve(execution.worktreePath) !== resolve(worktreePath)) {
        throw new Error('Unexpected warm worktree in dispatch receipt');
      }
      if (!worktreePath.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(worktreePath)) throw new Error('Orca did not report the worker worktree path');
      const branch = remote ? await orca.worktreeBranch!('id:' + workspace) : await withKernelGit(this.options.tempRoot, async (git) =>
        (await git.run(worktreePath, ['symbolic-ref', '--short', 'HEAD'])).trim()).catch(() => fallbackBranchName);
      const summary: ExecutionSummary = {
        branch, worktreeSelector: `id:${workspace}`, baseBranch: effectiveBaseBranch, effort: effectiveEffort, attempt,
        ...(route.fallbackFrom ? { fallbackFrom: route.fallbackFrom } : {}),
      };
      writeTransaction(this.ledger.db, () => {
        const nowMs = this.clock();
        const nextExecution: ExecutionInput = {
          ...execution,
          provider: effectiveProvider,
          model: effectiveModel,
          baseCommit: effectiveBaseCommit,
          status: 'running',
          dispatchId: worker.dispatchId,
          orcaRunId: worker.runId ?? null,
          worktreePath,
          summary: {
            ...summary,
            route: route.source,
            ...(adopted ? { adoptedFromExecutionId: adopted.previous.executionId, adoptedFromFencingToken: adopted.previous.executionToken } : {}),
          },
        };
        const running = adopted
          ? this.state.adoptExecution(task.taskId, adopted.previous.executionId, nextExecution, { ...credentials, nowMs })
          : (() => {
            this.state.recordExecution(task.taskId, nextExecution, { ...credentials, nowMs });
            return this.state.transitionTask(task.taskId, 'running', { ...credentials, nowMs });
          })();
        this.ledger.appendEvent({ ts: nowMs, entityType: 'task', entityId: task.taskId, taskId: task.taskId, fencingToken: running.fencingToken,
          eventType: 'task.dispatched', payload: { dispatchId: worker.dispatchId, runId: worker.runId ?? null, provider: effectiveProvider,
            model: effectiveModel, effort: effectiveEffort, routeSource: route.source, fallbackFrom: route.fallbackFrom ?? null,
            executionEnvironment: task.executionEnvironment, kind: spec.kind, branch, worktreePath, baseBranch: effectiveBaseBranch,
            baseCommit: effectiveBaseCommit, attempt, ...(baseline ? { baseline } : {}), ...(spec.baseRef ? { baseRef: spec.baseRef } : {}),
            ...(inheritedBase ? { inheritedFromTaskId: inheritedBase.fromTaskId, inheritedCommit: inheritedBase.commit } : {}),
            ...(adopted ? { adopted: true, adoptedFromExecutionId: adopted.previous.executionId, adoptedFromFencingToken: adopted.previous.executionToken } : {}) } });
      });
      if (this.isLocalEnvironment(task.executionEnvironment)) {
        await this.cleanupWorktrees(task.taskId, plan.task.fencingToken);
      }
    } catch (error) {
      await this.startFailed(task, plan, execution, error);
    }
  }

  private isDirectScratch(projectId: string, spec: TaskSpec): boolean {
    const workspaceKind = spec.workspaceKind ?? (projectId === ADHOC_PROJECT_ID ? 'scratch' : undefined);
    return workspaceKind === 'scratch' && resolveWorkflowMode({ ...spec, workspaceKind, projectId }) === 'v0_direct';
  }

  private fanoutInputs(taskId: string): string[] {
    const inputs = this.ledger.db.prepare(`
      SELECT upstream.id, upstream.title, latest.worktree_path AS path,
        json_extract(latest.summary_json, '$.branch') AS branch
      FROM task_edges edge
      JOIN tasks downstream ON downstream.id = edge.to_task_id
      JOIN tasks upstream ON upstream.id = edge.from_task_id
        AND (
          upstream.fanout_parent_id = downstream.fanout_parent_id
          OR upstream.id = downstream.fanout_parent_id
          OR upstream.fanout_parent_id = downstream.id
        )
      LEFT JOIN executions latest ON latest.id = (
        SELECT id FROM executions WHERE task_id = upstream.id AND status = 'completed'
        ORDER BY fencing_token DESC, started_at DESC LIMIT 1
      )
      WHERE downstream.id = ? AND edge.kind = 'depends_on'
      ORDER BY upstream.queue_order
    `).all(taskId);
    return inputs.map((input) => `Upstream task ${input.id} (${input.title})${input.branch ? `, branch ${input.branch}` : ''}${input.path ? `, workspace ${input.path}` : ''}.`);
  }

  private scratchBase(task: TaskRow): string {
    // An existing built-in project's repo_path may still point to the pre-cutover volume.
    return this.options.scratchRoot ?? (task.projectId === ADHOC_PROJECT_ID ? task.repoPath : defaultScratchBaseDir());
  }

  private async launchScratch(task: TaskRow, plan: DispatchPlan, spec: TaskSpec): Promise<void> {
    const orca = this.client(task.executionEnvironment);
    const execution: ExecutionInput = {
      id: `${task.taskId}/${plan.task.fencingToken}`, executionEnvironment: task.executionEnvironment,
      provider: plan.provider, model: plan.model ?? null, status: 'starting', startedAt: this.clock(),
    };
    const credentials = () => this.credentials(task);
    try {
      if (!this.isLocalEnvironment(task.executionEnvironment)) throw new Error('Scratch workspaces require a local execution environment');
      if (!orca.registerFolder) throw new Error('Orca folder registration is unavailable');
      const provider = new ScratchWorkspaceProvider(this.scratchBase(task));
      const request = {
        taskId: `${slug(task.taskId).slice(0, 28)}-${randomUUID()}`, projectId: task.projectId, workspaceKind: 'scratch',
      } as const;
      const path = provider.pathFor(request);
      const folder = process.platform === 'win32' ? path.replaceAll('\\', '/') : path;
      const worktreeSelector = `path:${folder}`;
      const summary = { worktreeSelector, workspaceKind: 'scratch', workflowMode: 'v0_direct', effort: plan.effort ?? null };
      execution.worktreePath = path;
      execution.summary = summary;
      // Publish the starting reference before mkdir, even with zero retention and slow Orca registration.
      this.state.recordExecution(task.taskId, execution, credentials());
      await provider.prepare(request);
      await orca.registerFolder(folder);
      const worker = await orca.startWorker({
        taskId: task.taskId, fencingToken: plan.task.fencingToken, agent: plan.provider,
        ...(plan.model ? { model: plan.model } : {}), ...(plan.effort ? { effort: plan.effort } : {}),
        worktree: worktreeSelector, startTimeoutMs: this.workerStartTimeoutMs, keepOpen: true,
        taskTitle: `${task.title} [${task.taskId}]`.slice(0, 200),
        spec: [
          ...(spec.executionProfile === 'readonly_fast'
            ? ['只读排查，禁止更改文件、配置或外部状态。直接给出简短结论和关键证据，无需长篇报告或扩展调研。'] : []),
          spec.goal,
          ...(spec.ownerVerbatim ? [`## Owner verbatim request\n${spec.ownerVerbatim}`] : []),
          ...(spec.attachments?.length ? [`## Attached reference files\n${spec.attachments.join('\n')}`] : []),
          ...spec.acceptance,
          ...spec.constraints,
          ...this.fanoutInputs(task.taskId),
          `Work in the scratch folder ${path}.`,
          ...(spec.cwd ? [`Requested working context: ${spec.cwd}`] : []),
          'Report completion via Orca worker_done and include the output paths and any checks performed.',
        ].join('\n'),
        onEffortFallback: (effort, rejection) => {
          this.state.recordLeasedTaskEvent(task.taskId, 'task.effort_downgraded', {
            stage: 'dispatch', provider: plan.provider, model: plan.model ?? null,
            from: summary.effort, to: effort, reason: message(rejection),
          }, credentials());
          summary.effort = effort;
        },
      });
      execution.dispatchId = worker.dispatchId;
      execution.orcaRunId = worker.runId ?? null;
      writeTransaction(this.ledger.db, () => {
        this.state.recordExecution(task.taskId, { ...execution, status: 'running', worktreePath: path, summary }, credentials());
        this.state.transitionTask(task.taskId, 'running', credentials());
        this.state.recordLeasedTaskEvent(task.taskId, 'task.dispatched', {
          ...summary, dispatchId: worker.dispatchId, runId: worker.runId ?? null, worktreePath: path,
          provider: execution.provider, model: execution.model ?? null, executionEnvironment: task.executionEnvironment,
        }, credentials());
      });
      await this.rememberMailbox(task.executionEnvironment).catch((error: unknown) => this.options.onError?.(error));
    } catch (error) {
      await this.startFailed(task, plan, execution, error);
    }
  }

  private async cleanupWorktrees(taskId: string, onlySupersededBelowToken?: number): Promise<void> {
    // Native cleanup uses the reconciler's worker inventory to protect live and unknown worktrees.
    if (this.localEnvironment === 'win-native') return;
    try {
      await pruneManagedWorktrees(this.ledger, {
        taskId,
        ...(onlySupersededBelowToken === undefined ? {} : { onlySupersededBelowToken }),
        orca: this.orca,
        environment: this.localEnvironment,
        clock: this.clock,
        ...(this.options.tempRoot ? { tempRoot: this.options.tempRoot } : {}),
        onError: (error) => this.options.onError?.(error),
      });
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  private async startFailed(task: TaskRow, plan: DispatchPlan, execution: ExecutionInput, error: unknown): Promise<void> {
    const credentials = { ownerId: this.ownerId, fencingToken: plan.task.fencingToken, nowMs: this.clock() };
    if (execution.dispatchId) {
      const orca = this.client(task.executionEnvironment);
      await orca.stopWorker(execution.dispatchId).catch(() => undefined);
      await orca.releaseWorker(execution.dispatchId).catch(() => undefined);
    }
    if (error instanceof OrcaStartOutcomeUnknownError) {
      // The worker may exist. Keep the lease; the reconciler settles it by dispatch ID or the lease expires.
      this.state.recordExecution(task.taskId, { ...execution, dispatchId: error.dispatchId ?? null, orcaRunId: error.runId ?? null,
        summary: {
          ...record(execution.summary),
          startError: message(error),
          outcomeUnknown: true,
          effort: plan.effort ?? null,
          worktreeName: execution.worktreePath ? basename(execution.worktreePath) : `ak-${slug(task.taskId)}-${plan.task.fencingToken}`,
        } }, credentials);
      return;
    }
    // A start blocked at an interactive prompt leaves a live worker behind; record and stop it.
    const blockedDispatch = error instanceof OrcaWorkerBlockedError ? error.dispatchId ?? null : execution.dispatchId ?? null;
    const errDetail = diagnosticText(error);
    const failed = { ...execution, status: 'failed', finishedAt: credentials.nowMs, dispatchId: blockedDispatch,
      summary: { startError: message(error), ...(error instanceof OrcaWorkerBlockedError && error.screen ? { screen: error.screen.slice(-1500) } : {}) } };
    if (!(error instanceof OrcaWorkerBlockedError) && isInvalidEffortError(errDetail, plan.effort)) {
      const effortValue = plan.effort ?? '未指定';
      const targetModel = plan.model ? `${plan.provider} / ${plan.model}` : plan.provider;
      const diagnosticReason = `参数校验失败（非环境故障）：目标模型（${targetModel}）不支持思考强度 --effort=${effortValue}。请检查模型设置页并将该角色的 effort 改为目标模型支持的档位（如 high / medium / low 或 default）后重试。`;
      const details = {
        reason: 'invalid_effort',
        diagnosticReason,
        provider: plan.provider,
        model: plan.model ?? null,
        effort: plan.effort ?? null,
        error: errDetail,
      };
      this.state.escalateTask(task.taskId, this.card(task, 'dispatch_failed', `模型参数不支持（--effort）：${task.title}`,
        `${diagnosticReason}\n\n原始错误：${errDetail}`,
        '请调整 model-config.json 中的 effort 档位后重新派活，还是结案为失败？', details), credentials,
      { ...failed, failureClass: 'invalid_effort', summary: { ...failed.summary, diagnosticReason, effort: plan.effort ?? null } });
      return;
    }
    const classification = error instanceof OrcaWorkerBlockedError
      ? { category: 'auth_invalid', action: 'trip_circuit' } as const
      : classifyFailure({ provider: plan.provider, message: message(error), nowMs: credentials.nowMs });
    await this.recordCodingTelemetry(
      task,
      {
        executionId: execution.id,
        executionEnvironment: execution.executionEnvironment ?? task.executionEnvironment,
        provider: execution.provider,
        model: execution.model ?? null,
        dispatchId: blockedDispatch,
        runId: execution.orcaRunId ?? null,
        startedAt: execution.startedAt,
        summaryJson: JSON.stringify(execution.summary ?? {}),
      },
      mapFailureToOutcome(classification.category, errDetail),
      { dedupeSuffix: 'start_failed', readTranscript: false, meta: { phase: 'start', failureClass: classification.category } },
    );
    if (classification.category === 'unknown' || classification.category === 'model_failure') {
      this.state.escalateTask(task.taskId, this.card(task, 'dispatch_failed', `派活失败：${task.title}`,
        `内核无法经 Orca 启动 worker（${plan.provider}）。\n\n错误：${message(error)}`, '修正后重新派活，还是结案为失败？'), credentials,
      { ...failed, failureClass: classification.category });
      return;
    }
    await this.applyFailure(task, { ...failed, failureClass: classification.category }, plan.provider, classification, credentials, blockedDispatch,
      `Worker start failed: ${message(error)}`, error instanceof OrcaWorkerBlockedError);
  }

  private card(task: Pick<TaskRow, 'taskId' | 'projectName' | 'title'>, kind: string, title: string, context: string, question: string,
    details?: JsonValue, options: readonly string[] = [OPTION_REWORK, OPTION_FAIL]): DecisionCardInput {
    return { id: `${kind}-${task.taskId}-${this.clock()}`, kind, title: `[${task.projectName}] ${title}`.slice(0, 300),
      contextMd: context.slice(0, 16_000), question, options, recommendedOption: null,
      ...(details === undefined ? {} : { details }) };
  }

  /** Reruns acceptance, including review, on the recorded branch without counting a rework round. */
  private rereview(taskId: string, decisionId: string, now: number,
    action: 'rereview' | 'redeliver' | 'deliver_external_pending', verificationOnly = false): boolean {
    const previous = this.ledger.db.prepare(`SELECT execution_environment AS executionEnvironment, id AS executionId, task_id AS taskId, fencing_token AS executionToken, provider, model,
      dispatch_id AS dispatchId, orca_run_id AS runId, worktree_path AS worktreePath, base_commit AS baseCommit, status AS executionStatus,
      started_at AS startedAt, summary_json AS summaryJson, wip_commit AS wipCommit FROM executions WHERE task_id = ? AND worktree_path IS NOT NULL
      AND base_commit IS NOT NULL AND json_extract(summary_json, '$.branch') IS NOT NULL ORDER BY fencing_token DESC, started_at DESC LIMIT 1`)
      .get(taskId) as unknown as (ExecutionRow & { wipCommit: string | null }) | undefined;
    if (!previous) return false;
    const summary = JSON.parse(previous.summaryJson!) as Record<string, JsonValue>;
    const saved = action === 'rereview' ? undefined : this.recordedVerdict(taskId, previous.executionToken);
    const approved = action === 'deliver_external_pending'
      ? this.ledger.db.prepare(`SELECT json_extract(payload_json,'$.details.headCommit') AS headCommit FROM events
        WHERE entity_type='decision' AND entity_id=? AND task_id=? AND event_type='decision.opened'`).get(decisionId, taskId)
      : undefined;
    const pendingDecisionId = action === 'deliver_external_pending' && saved?.evidence.headCommit === approved?.headCommit
      ? decisionId : action === 'redeliver' ? this.pendingDeliveryApproval(taskId, previous.executionToken) : undefined;
    if (action === 'deliver_external_pending' && saved?.verdict !== 'unverified') return false;
    if (action !== 'rereview' && (!saved || !previous.wipCommit || saved.evidence.headCommit !== previous.wipCommit
      || (saved.verdict !== 'verified' && !(pendingDecisionId && canDeliverPendingExternalTests(saved.evidence))))) return false;
    writeTransaction(this.ledger.db, () => {
      const reopened = this.state.reopenForReverification(taskId, this.ownerId, this.leaseDurationMs, now,
        { decisionId, branch: summary.branch ?? null, previousExecution: previous.executionId, wipCommit: previous.wipCommit ?? null });
      const credentials = { ownerId: this.ownerId, fencingToken: reopened.fencingToken, nowMs: now };
      // The author worker was released when the card opened, so this execution has no dispatch of its own.
      this.state.recordExecution(taskId, { id: `${taskId}/${reopened.fencingToken}`, provider: previous.provider, model: previous.model,
        executionEnvironment: previous.executionEnvironment, worktreePath: previous.worktreePath, baseCommit: previous.baseCommit, wipCommit: previous.wipCommit, status: 'reverifying', startedAt: now,
        summary: { ...summary, reverifyOf: previous.executionId,
          ...(previous.wipCommit ? { expectedCommit: previous.wipCommit } : {}),
          ...(verificationOnly ? { verificationOnly: true } : {}) } }, credentials);
      if (saved) this.state.recordVerdict(taskId, saved.verdict, saved.evidence as unknown as JsonValue, credentials);
      this.ledger.appendEvent({ ts: now, entityType: 'decision', entityId: decisionId, taskId, fencingToken: reopened.fencingToken,
        eventType: 'decision.applied', payload: { action, previousExecution: previous.executionId,
          ...(pendingDecisionId ? { pendingDecisionId } : {}) } });
    });
    this.track(taskId, () => this.verify(taskId));
    return true;
  }

  private recordedVerdict(taskId: string, fencingToken: number): RecordedVerdict | undefined {
    const row = this.ledger.db.prepare(`SELECT payload_json AS payload FROM events
      WHERE task_id = ? AND fencing_token = ? AND event_type = 'task.verdict_recorded' ORDER BY seq DESC LIMIT 1`)
      .get(taskId, fencingToken);
    return row ? JSON.parse(String(row.payload)) as RecordedVerdict : undefined;
  }

  private previousReview(taskId: string) {
    // Failed deterministic checks and transport outages do not close open review items.
    const row = this.ledger.db.prepare(`SELECT json_extract(payload_json, '$.evidence.review') AS review,
      json_extract(payload_json, '$.evidence.headCommit') AS headCommit FROM events
      WHERE task_id = ? AND event_type = 'task.verdict_recorded'
      AND json_extract(payload_json, '$.evidence.review.status') IN ('approved', 'rejected')
      ORDER BY seq DESC LIMIT 1`).get(taskId);
    return row && typeof row.headCommit === 'string'
      ? previousRejection({ headCommit: row.headCommit, review: JSON.parse(String(row.review)) }) : undefined;
  }

  private pendingDeliveryApproval(taskId: string, fencingToken: number): string | undefined {
    const row = this.ledger.db.prepare(`SELECT json_extract(payload_json, '$.pendingDecisionId') AS id FROM events
      WHERE task_id=? AND fencing_token=? AND event_type='decision.applied'
      AND json_extract(payload_json, '$.action') IN ('deliver_external_pending','redeliver') ORDER BY seq DESC LIMIT 1`)
      .get(taskId, fencingToken);
    return typeof row?.id === 'string' ? row.id : undefined;
  }

  private async finishDelivery(task: TaskRow, execution: ExecutionRow, evidence: SubmissionEvidence, pendingDecisionId?: string): Promise<void> {
    const { branch, headCommit, baseCommit, dispatchId } = evidence;
    const executionResult = this.executionInput(execution, { status: 'completed', finishedAt: this.clock(), wipCommit: headCommit }, evidence);
    const summary = {
      branch, commit: headCommit, baseCommit, worktreePath: execution.worktreePath, dispatchId,
      provider: execution.provider, reviewer: evidence.review.reviewerProvider, verdict: pendingDecisionId ? 'unverified' : 'verified', merged: false,
      verifyProfile: evidence.verifyProfile ?? 'standard', ...reviewTelemetry(evidence),
      ...(evidence.fastPath ? { fastPath: evidence.fastPath } : {}),
      checks: evidence.checks.map(({ id, status }) => ({ id, status })),
      review: evidence.review.summary?.slice(0, 2000) ?? null, reworkCount: task.reworkCount,
      ...(pendingDecisionId ? { deliveryStatus: 'pending_external_verification', pendingExternalTests: evidence.pendingExternalTests!,
        pendingDecisionId } : {}),
    };
    const origin = this.options.projectOrigins?.get(task.projectId);
    const nativeRepo = task.executionEnvironment === 'win-native' && this.isLocalEnvironment(task.executionEnvironment);
    let completed = false;
    try {
      if ((origin || nativeRepo) && evidence.fastPath !== 'read_only') {
        await deliverVerifiedBranch(origin, task.repoPath, task.taskId, headCommit, (publish) =>
          this.state.completeVerifiedTask(task.taskId, executionResult, summary, this.credentials(task), () => ({ ...publish() })),
        this.options.tempRoot);
      } else {
        if (pendingDecisionId) throw new BranchDeliveryError({ repoPath: task.repoPath, branch: `kernel/${task.taskId}`, commit: headCommit },
          new Error('No original repository is configured for this project'));
        this.state.completeVerifiedTask(task.taskId, executionResult, summary, this.credentials(task));
      }
      completed = true;
      if (origin) {
        try { flushMemory(this.ledger, task.projectId); } catch (error) { this.options.onError?.(error); }
      }
    } catch (error) {
      if (!(error instanceof BranchDeliveryError)) throw error;
      const payload = { ...error.delivery, error: message(error) };
      this.state.escalateTask(task.taskId, this.card(task, 'delivery_failed', `交付失败：${task.title}`,
        `${payload.repoPath} 的 ${payload.branch}，提交 ${payload.commit}。\n\n${payload.error}`,
        '处理原仓库访问或分支冲突后，重试交付同一提交，或结案为失败。', payload, [OPTION_REDELIVER, OPTION_FAIL]),
      this.credentials(task), { ...executionResult, failureClass: 'delivery_failed' }, { type: 'task.delivery_failed', payload });
    }
    if (execution.dispatchId) await this.client(execution.executionEnvironment).releaseWorker(execution.dispatchId).catch(() => undefined);
    if (completed && this.isLocalEnvironment(execution.executionEnvironment)) {
      await this.cleanupWorktrees(task.taskId);
    }
  }

  private automaticRetries(taskId: string): number {
    return Number(this.ledger.db.prepare(`SELECT COUNT(*) AS total FROM events WHERE task_id=? AND event_type='task.transitioned'
      AND json_extract(payload_json,'$.toStatus')='rework_queued' AND json_extract(payload_json,'$.countRework')=0`).get(taskId)?.total ?? 0);
  }

  /** Applies the failures.ts action for one worker failure. The caller holds a current lease. */
  private async applyFailure(task: TaskRow, execution: ExecutionInput, provider: string, classification: FailureClassification,
    credentials: LeaseWriteOptions, dispatchId: string | null, detail: string, interactive = false, receipt?: OrcaWorkerEvent): Promise<void> {
    writeTransaction(this.ledger.db, () => {
      if (receipt) execution = { ...execution, finishedAt: this.receive(task, receipt) };
      this.settleFailure(task, execution, provider, classification, credentials, detail, interactive);
    });
    if (dispatchId) {
      await this.client(execution.executionEnvironment).stopWorker(dispatchId).catch(() => undefined);
      await this.client(execution.executionEnvironment).releaseWorker(dispatchId).catch(() => undefined);
    }
  }

  private settleFailure(task: TaskRow, execution: ExecutionInput, provider: string, classification: FailureClassification,
    credentials: LeaseWriteOptions, detail: string, interactive: boolean): void {
    const now = credentials.nowMs ?? this.clock();
    const cooldown = { quota: 3_600_000, rateLimit: 300_000, circuit: 3_600_000, ...this.options.cooldownMs };
    const details = { category: classification.category, action: classification.action, provider, detail: detail.slice(0, 2000) };
    if (classification.action === 'trip_circuit') {
      recordProviderCooldown(this.ledger, provider, now + cooldown.circuit, now, { reason: classification.category });
      this.ledger.appendEvent({ ts: now, entityType: 'provider', entityId: providerName(provider), taskId: task.taskId,
        eventType: 'circuit.tripped', payload: details });
      // An interactive startup prompt still needs a decision. An explicit auth rejection can switch immediately.
      if (!interactive && classification.category === 'auth_invalid'
        && !parseTaskSpec(JSON.parse(task.specJson) as JsonValue, task.title).provider
        && this.options.router?.fallbackProviders?.some((candidate) => this.availability(candidate).allowed)
        && this.automaticRetries(task.taskId) < (this.options.maxAutomaticRetries ?? 3)) {
        this.state.releaseForRetry(task.taskId, { reason: classification.category, countRework: false, execution, details }, credentials);
        return;
      }
      this.state.escalateTask(task.taskId, this.card(task, 'circuit_tripped', `熔断：${provider} ${classification.category}`,
        `任务「${task.title}」的 worker 因 ${classification.category} 停止，已熔断 ${provider} 并冷却。\n\n${detail}`,
        '请处理登录或配置后选择：再派一轮（换家或等冷却结束），还是结案为失败？', details), credentials, execution);
      return;
    }
    if (classification.action === 'fail_or_rework') {
      if (task.reworkCount < task.maxRework) {
        this.state.releaseForRetry(task.taskId, { reason: classification.category, countRework: true, execution, details }, credentials);
      } else {
        this.state.escalateTask(task.taskId, this.card(task, 'verification_failed', `返工已达上限：${task.title}`,
          `worker 报告失败，已返工 ${task.reworkCount} 轮。\n\n${detail}`, '再派一轮返工，还是结案为失败？', details), credentials, execution);
      }
      return;
    }
    const until = classification.action === 'handoff_or_cooldown'
      ? (classification.resetAt ? Math.max(Date.parse(classification.resetAt), now + 60_000) : now + cooldown.quota)
      : now + cooldown.rateLimit;
    recordProviderCooldown(this.ledger, provider, until, now, { reason: classification.category });
    if (this.automaticRetries(task.taskId) >= (this.options.maxAutomaticRetries ?? 3)) {
      this.state.escalateTask(task.taskId, this.card(task, 'circuit_tripped', `自动重试已达上限：${task.title}`,
        `worker 多次因 ${classification.category} 中断。\n\n${detail}`, '再派一轮，还是结案为失败？', details), credentials, execution);
      return;
    }
    this.state.releaseForRetry(task.taskId, { reason: classification.category, countRework: false, execution, details }, credentials);
  }

  private processed(messageId: string, taskId: string): boolean {
    return Boolean(this.ledger.db.prepare(`SELECT 1 FROM events WHERE entity_type='orca_message' AND entity_id=?
      AND task_id=? AND event_type='autopilot.message_received' LIMIT 1`).get(messageId, taskId));
  }

  private authorDispatches(execution: ExecutionRow): string[] {
    return [...this.state.dispatchHistory(execution.executionId), execution.dispatchId!];
  }

  private async followAuthor(execution: ExecutionRow): Promise<OrcaRecord | undefined> {
    const orca = this.client(execution.executionEnvironment);
    if (!orca.showWorker || !execution.dispatchId) return undefined;
    const { ids, worker } = await observeDispatch(orca, execution.dispatchId, execution.runId);
    if (ids.length > 1) {
      this.state.followWorker(execution.taskId, execution.executionId, ids, {
        ownerId: this.ownerId, fencingToken: execution.executionToken, nowMs: this.clock(),
      });
      execution.dispatchId = worker.dispatchId;
    }
    return worker.row;
  }

  private async collect(): Promise<number> {
    const rows = this.ledger.db.prepare(`SELECT e.execution_environment AS executionEnvironment, e.id AS executionId, e.task_id AS taskId, e.fencing_token AS executionToken, e.provider, e.model,
        e.dispatch_id AS dispatchId, e.orca_run_id AS runId, e.worktree_path AS worktreePath, e.base_commit AS baseCommit,
        e.status AS executionStatus, e.started_at AS startedAt, e.summary_json AS summaryJson
      FROM executions e JOIN tasks t ON t.id = e.task_id
      WHERE e.status = 'running' AND e.dispatch_id IS NOT NULL AND t.status = 'running'
        AND t.fencing_token = e.fencing_token AND t.lease_owner = ?`).all(this.ownerId) as unknown as ExecutionRow[];
    let handled = 0;
    const runs = new Map<string, Promise<OrcaWorkerEvent[]>>();
    await Promise.all(rows.map(async (execution) => {
      const { taskId, executionToken, runId } = execution;
      if (this.inflight.has(taskId)) return;
      try {
        const worker = await this.followAuthor(execution).catch((error: unknown) => {
          this.options.onError?.(error);
          return undefined;
        });
        const ids = this.authorDispatches(execution);
        if (runId) {
          const key = execution.executionEnvironment + "/" + runId;
          if (!runs.has(key)) runs.set(key, this.client(execution.executionEnvironment).peekRunMessages(runId));
          for (const event of await runs.get(key)!) {
            if (!ids.includes(event.dispatchId) || this.processed(event.id, taskId)) continue;
            const task = this.task(taskId);
            if (this.inflight.has(taskId) || task.status !== 'running' || task.fencingToken !== executionToken
              || task.leaseOwner !== this.ownerId) break;
            await this.handleMessage(task, execution, event, worker);
            handled += 1;
          }
        }
        if (this.inflight.has(taskId)) return;
        if (worker) await this.checkProgress(execution, worker);
        if (worker || !this.client(execution.executionEnvironment).showWorker) await this.retryNetwork(execution, worker);
      } catch (error) {
        // One unreachable worker must not starve the other runs.
        this.options.onError?.(error);
      }
    }));
    return handled;
  }

  private workerStallMs(): number {
    return this.options.workerStallMs ?? 20 * 60_000;
  }

  private lastWorkerProgressAt(execution: ExecutionRow): number {
    const row = this.ledger.db.prepare(`SELECT CASE WHEN event_type='execution.network_retry_scheduled'
      THEN json_extract(payload_json,'$.nextRetryAt') ELSE ts END AS ts FROM events WHERE task_id=? AND fencing_token=? AND (
      (entity_id=? AND event_type IN ('execution.progress','execution.network_retry_scheduled','execution.network_retry_sent'))
      OR event_type IN ('task.dispatched','task.rework_requested','execution.handed_on')
      OR (event_type='decision.applied' AND json_extract(payload_json,'$.action')='relayed'))
      ORDER BY seq DESC LIMIT 1`).get(execution.taskId, execution.executionToken, execution.executionId);
    return Number(row?.ts ?? execution.startedAt);
  }

  private pendingDecision(taskId: string, token: number): boolean {
    return Boolean(this.ledger.db.prepare(`SELECT 1 FROM decision_cards c JOIN events opened
      ON opened.entity_type='decision' AND opened.entity_id=c.id AND opened.event_type='decision.opened'
      WHERE c.task_id=? AND opened.fencing_token=? AND c.kind IN ('worker_question','worker_escalation') AND
      (status='open' OR (status='answered' AND NOT EXISTS (SELECT 1 FROM events WHERE entity_type='decision'
        AND entity_id=c.id AND event_type='decision.applied'))) LIMIT 1`).get(taskId, token));
  }

  private async checkProgress(execution: ExecutionRow, worker: OrcaRecord): Promise<void> {
    const { taskId, executionId, executionToken, provider, runId } = execution;
    const dispatchId = execution.dispatchId!;
    const task = this.task(taskId);
    if (task.status !== 'running' || task.fencingToken !== executionToken || task.leaseOwner !== this.ownerId) return;
    if (this.pendingDecision(taskId, executionToken)) {
      this.state.observeWorker(taskId, executionId, dispatchId, null, this.credentials(task));
      return;
    }
    if (worker.liveness === 'exited' || worker.stage === 'settled' || worker.terminalState === 'released'
      || ['succeeded', 'failed', 'stopped', 'cancelled', 'missing', 'lost'].includes(String(worker.state))) return;
    const orca = this.client(execution.executionEnvironment);
    const sample = await this.sampleProgress(orca, dispatchId, worker);
    const since = this.lastWorkerProgressAt(execution);
    const idle = this.state.observeWorker(taskId, executionId, dispatchId, sample.fingerprint, this.credentials(task), sample.evidence, since);
    if (Math.min(idle, this.clock() - since) < this.workerStallMs() && !sample.rateLimited) return;

    // Recheck identity, output, mail and the lease immediately before stopping a live writer.
    const latest = await this.followAuthor(execution);
    if (!latest || execution.dispatchId !== dispatchId || latest.liveness === 'exited'
      || latest.stage === 'settled' || this.pendingDecision(taskId, executionToken)) return;
    const check = await this.sampleProgress(orca, dispatchId, latest);
    const ids = this.authorDispatches(execution);
    if (runId) {
      let messages: OrcaWorkerEvent[];
      try {
        messages = await orca.peekRunMessages(runId, { strict: true });
      } catch (error) {
        this.options.onError?.(error);
        return;
      }
      if (messages.some((e) => ids.includes(e.dispatchId) && !this.processed(e.id, taskId))) return;
    }
    this.state.observeWorker(taskId, executionId, dispatchId, check.fingerprint, this.credentials(task), check.evidence);
    if (check.fingerprint !== sample.fingerprint || this.pendingDecision(taskId, executionToken)) return;
    const stopped = record(await orca.stopWorker(dispatchId));
    if (stopped?.dispatchId && stopped.dispatchId !== dispatchId) return;
    if (stopped?.state !== 'stopped' && stopped?.processAction !== 'closed_agent_terminal') {
      const confirmed = await this.followAuthor(execution);
      if (execution.dispatchId !== dispatchId || confirmed?.liveness !== 'exited') return;
    }
    await orca.releaseWorker(dispatchId).catch((error: unknown) => this.options.onError?.(error));
    const credentials = this.credentials(task);
    const failure = classifyFailure(sample.rateLimited ? { provider, httpStatus: 429 } : { provider, watchdog: 'stalled' });
    await this.recordCodingTelemetry(
      task,
      execution,
      sample.rateLimited ? 'rate_limited' : 'timed_out',
      { workerRow: latest, dedupeSuffix: sample.rateLimited ? 'rate_limited' : 'stalled', meta: { failureClass: failure.category, idleMs: idle } },
    );
    await this.applyFailure(task, this.executionInput(execution, { status: 'failed', failureClass: failure.category,
      finishedAt: credentials.nowMs! }), provider, failure, credentials, null,
      sample.rateLimited ? 'Worker reported HTTP 429' : `No worker progress for ${idle} ms`);
  }

  private async sampleProgress(orca: AutopilotOrca, dispatchId: string, worker: OrcaRecord) {
    try { return await sampleWorker(orca, dispatchId, worker); }
    catch (error) {
      this.options.onError?.(error);
      return sampleWorker({}, dispatchId, worker);
    }
  }

  private receive(task: TaskRow, event: OrcaWorkerEvent): number {
    const reportPath = event.payload.reportPath ?? event.payload.report_path;
    return this.ledger.appendEvent({ ts: this.clock(), entityType: 'orca_message', entityId: event.id, taskId: task.taskId,
      fencingToken: task.fencingToken, eventType: 'autopilot.message_received', payload: { type: event.type, dispatchId: event.dispatchId,
        ...(typeof reportPath === 'string' ? { reportPath: reportPath.slice(0, 2048) } : {}),
        subject: event.subject?.slice(0, 500) ?? null, body: event.body?.slice(0, 4000) ?? null,
        outcome: typeof event.payload.outcome === 'string' ? event.payload.outcome : null, stopReason: event.stopReason ?? null } }).ts;
  }

  private ownsWorker(execution: ExecutionRow): boolean {
    return Boolean(this.ledger.db.prepare(`SELECT 1 FROM executions e JOIN tasks t ON t.id=e.task_id
      WHERE e.id=? AND e.task_id=? AND e.dispatch_id=? AND e.fencing_token=? AND e.status='running' AND e.finished_at IS NULL
      AND t.fencing_token=e.fencing_token AND t.status='running' AND t.lease_owner=? AND t.lease_expires_at>?`)
      .get(execution.executionId, execution.taskId, execution.dispatchId, execution.executionToken, this.ownerId, this.clock()));
  }

  private scheduleNetworkRetry(execution: ExecutionRow, messageId: string, attempt: number): void {
    const ts = this.clock();
    this.ledger.appendEvent({ ts, entityType: 'execution', entityId: execution.executionId, taskId: execution.taskId,
      fencingToken: execution.executionToken, eventType: 'execution.network_retry_scheduled',
      payload: { dispatchId: execution.dispatchId, messageId, attempt, maxAttempts: this.retryDelays.length,
        nextRetryAt: ts + this.retryDelays[attempt - 1]! } });
  }

  private async retryNetwork(execution: ExecutionRow, worker?: OrcaRecord): Promise<void> {
    const retry = networkRetry(this.ledger, execution);
    if (!retry || retry.nextRetryAt === null || retry.nextRetryAt > this.clock()) return;
    const { taskId, executionToken, executionId } = execution;
    const dispatchId = execution.dispatchId!;
    const { attempt, messageId } = retry;
    if (!this.ownsWorker(execution) || this.pendingDecision(taskId, executionToken)) return;
    if (this.workerClosed(worker)) return this.openNetworkDecision(execution, messageId, '网络瞬断后工位已关闭');
    try {
      await this.client(execution.executionEnvironment).sendToDispatch(dispatchId, '网络瞬断后继续任务',
        '检测到刚才发生上游网络瞬断，请直接从当前断点继续完成剩余任务并汇报结果。', 'handoff');
    } catch {
      if (!this.ownsWorker(execution) || networkRetry(this.ledger, execution)?.messageId !== messageId) return;
      if (attempt < this.retryDelays.length) return this.scheduleNetworkRetry(execution, messageId, attempt + 1);
      return this.openNetworkDecision(execution, messageId, '网络瞬断后多次发送续跑消息失败');
    }
    this.ledger.appendEvent({ ts: this.clock(), entityType: 'execution', entityId: executionId, taskId,
      fencingToken: executionToken, eventType: 'execution.network_retry_sent',
      payload: { dispatchId, messageId, attempt, maxAttempts: this.retryDelays.length, nextRetryAt: null } });
  }

  private workerClosed(worker?: OrcaRecord): boolean {
    return worker?.stage === 'settled' || worker?.terminalState === 'released'
      || ['succeeded', 'failed', 'stopped', 'cancelled', 'missing', 'lost', 'stop_unknown', 'closed'].includes(String(worker?.state));
  }

  private openNetworkDecision(execution: ExecutionRow, messageId: string, reason: string): void {
    const task = this.task(execution.taskId);
    this.state.openTaskQuestion(task.taskId, { id: `ask-${messageId}`, kind: 'worker_escalation',
      title: `[${task.projectName}] worker 请求处理：${task.title}`.slice(0, 300),
      contextMd: `任务 ${task.taskId} 的工位 ${execution.dispatchId}：${reason}。`,
      question: '请确认后续处理方式。', options: [], recommendedOption: null,
      details: { messageId, dispatchId: execution.dispatchId } }, this.credentials(task));
  }

  private async handleMessage(task: TaskRow, execution: ExecutionRow, event: OrcaWorkerEvent, workerRow?: OrcaRecord): Promise<void> {
    const credentials = this.credentials(task);
    const text = [event.subject, event.body].filter(Boolean).join('\n');
    if (event.dispatchId === execution.dispatchId && isTransientNetworkEscalation(event) && !this.workerClosed(workerRow)
      && !this.pendingDecision(task.taskId, execution.executionToken)) {
      const previous = networkRetry(this.ledger, execution);
      const attempt = (previous?.attempt ?? 0) + 1;
      if (previous?.nextRetryAt != null || attempt <= this.retryDelays.length) {
        // Baseline the stopped worker before scheduling. Its first observation isn't recovery.
        if (workerRow && previous?.nextRetryAt == null) {
          const sample = await this.sampleProgress(this.client(execution.executionEnvironment), event.dispatchId, workerRow);
          this.state.observeWorker(task.taskId, execution.executionId, event.dispatchId, sample.fingerprint, this.credentials(task), sample.evidence);
        }
        writeTransaction(this.ledger.db, () => {
          if (!this.ownsWorker(execution)) return;
          this.receive(task, event);
          if (previous?.nextRetryAt == null) this.scheduleNetworkRetry(execution, event.id, attempt);
        });
        return;
      }
    }
    if (event.type === 'question' || (event.type === 'escalation' && /worker stopped on an error without reporting|dispatch (?:is |remains )?(?:still )?open|closed as failed/i.test(text))
      || (event.type === 'escalation' && !event.stopReason
      && classifyFailure({ provider: execution.provider, message: text, nowMs: credentials.nowMs! }).category === 'unknown')) {
      const options = Array.isArray(event.payload.options) ? event.payload.options.filter((item): item is string => typeof item === 'string') : [];
      const kind = event.type === 'question' ? 'worker_question' : 'worker_escalation';
      writeTransaction(this.ledger.db, () => {
        this.receive(task, event);
        this.state.openTaskQuestion(task.taskId, { id: `ask-${event.id}`, kind, title: `[${task.projectName}] worker 提问：${task.title}`.slice(0, 300),
          contextMd: `任务 ${task.taskId} 的 worker（${execution.provider}，dispatch ${event.dispatchId}）${event.type === 'question' ? '提问' : '请求处理'}。\n\n${event.subject ?? ''}`.slice(0, 16_000),
          question: (event.body ?? event.subject ?? '').slice(0, 8000) || '(空)', options, recommendedOption: null,
          details: { messageId: event.id, dispatchId: event.dispatchId } }, credentials);
      });
      return;
    }
    if (event.type === 'worker_done' && event.payload.outcome !== 'failed') {
      await this.recordCodingTelemetry(task, execution, 'succeeded', {
        event,
        ...(workerRow ? { workerRow } : {}),
        meta: { messageId: event.id },
      });
      if (this.isDirectScratch(task.projectId, parseTaskSpec(JSON.parse(task.specJson) as JsonValue, task.title))) {
        writeTransaction(this.ledger.db, () => {
          const completionLease = this.credentials(task);
          this.state.recordExecution(task.taskId, this.executionInput(execution, {
            status: 'completed', finishedAt: this.clock(),
          }), completionLease);
          this.receive(task, event);
          this.state.completeDirectTask(task.taskId, { ...completionLease, summary: {
            mode: 'v0_direct', merged: false, dispatchId: event.dispatchId,
            worktreePath: execution.worktreePath, report: event.body?.slice(0, 4000) ?? null,
          } });
        });
        await this.client(execution.executionEnvironment).releaseWorker(event.dispatchId);
        return;
      }
      writeTransaction(this.ledger.db, () => {
        this.receive(task, event);
        this.state.transitionTask(task.taskId, 'verifying', credentials);
      });
      this.track(task.taskId, () => this.verify(task.taskId));
      return;
    }
    const classification = classifyFailure({ provider: execution.provider, message: [text, event.stopReason].filter(Boolean).join('\n'),
      event: event.payload, nowMs: credentials.nowMs! });
    const effective = event.type === 'worker_done' && classification.category === 'unknown'
      ? { category: 'model_failure', action: 'fail_or_rework' } as const : classification;
    const pending = this.ledger.db.prepare(`SELECT question FROM decision_cards WHERE task_id = ? AND status = 'open'
      AND kind IN ('worker_question', 'worker_escalation') ORDER BY created_at`).all(task.taskId) as { question: string }[];
    await this.recordCodingTelemetry(task, execution, mapFailureToOutcome(effective.category, text), {
      event,
      ...(workerRow ? { workerRow } : {}),
      meta: { messageId: event.id, failureClass: effective.category, stopReason: event.stopReason ?? null },
    });
    // The receipt closes this attempt. The lease snapshot can precede it by a clock tick.
    if (effective.category === 'model_failure' && pending.length) {
      // The worker gave up on something it already asked the owner about; another attempt would hit the same question.
      writeTransaction(this.ledger.db, () => {
        const finishedAt = this.receive(task, event);
        this.state.escalateTask(task.taskId, this.card(task, 'verification_failed', `worker 无法完成，等待你的决定：${task.title}`,
          [`worker（${execution.provider}，dispatch ${event.dispatchId}）提出问题后报告无法完成。`, '', '它的问题：',
            ...pending.map(({ question }) => `> ${question.slice(0, 4000)}`), '', '它的完成报告：', text.slice(0, 4000)].join('\n'),
          '修改任务或契约后再派一轮返工，还是结案为失败？'), credentials,
        this.executionInput(execution, { status: 'failed', failureClass: effective.category, finishedAt }));
      });
      if (execution.dispatchId) {
        await this.client(execution.executionEnvironment).stopWorker(execution.dispatchId).catch(() => undefined);
        await this.client(execution.executionEnvironment).releaseWorker(execution.dispatchId).catch(() => undefined);
      }
      return;
    }
    await this.applyFailure(task, this.executionInput(execution, { status: 'failed', failureClass: effective.category }),
      execution.provider, effective, credentials, execution.dispatchId, text,
      event.stopReason === 'start-blocked' || event.stopReason === 'agent-interactive-prompt', event);
  }

  private reviewerCandidates(task: TaskRow, author: string): ReviewerCandidate[] {
    const council = this.options.modelSettingsPath
      ? projectModels(readModelSettings(this.options.modelSettingsPath), task.projectId).council : [];
    const exclude = this.options.reviewerExclude ?? DEFAULT_REVIEWER_EXCLUDE;
    const crossModel: ReviewerCandidate[] = selectReviewerCandidates({ council, fallback: this.options.reviewerProviders ?? REVIEWER_POOL,
      exclude, author,
      available: (provider) => this.availability(provider).allowed })
      .filter(({ provider }) => REVIEWER_POOL.includes(providerName(provider) as (typeof REVIEWER_POOL)[number]))
      .map((route) => ({ ...route, sameProviderFallback: false }));
    if (!this.options.allowSameProviderReviewFallback) return crossModel;
    const authorCanonical = providerName(author);
    const excluded = new Set(exclude.map(providerName));
    if (!REVIEWER_POOL.includes(authorCanonical as (typeof REVIEWER_POOL)[number])
      || excluded.has(authorCanonical)
      || !this.availability(authorCanonical).allowed) {
      return crossModel;
    }
    const councilAuthor = council.find((route) => providerName(route.provider) === authorCanonical);
    return [...crossModel, councilAuthor
      ? { ...councilAuthor, provider: authorCanonical, sameProviderFallback: true }
      : { provider: authorCanonical, sameProviderFallback: true }];
  }

  private reviewerUnavailableBackoffMs(provider: string, now: number): { durationMs: number; consecutive: number } {
    const canonical = providerName(provider);
    const aliases = providerAliases(provider);
    const steps = this.options.cooldownMs?.reviewerUnavailableBackoff?.length
      ? this.options.cooldownMs.reviewerUnavailableBackoff
      : DEFAULT_REVIEWER_UNAVAILABLE_BACKOFF_MS;
    const windowMs = this.options.cooldownMs?.reviewerBackoffWindowMs ?? DEFAULT_REVIEWER_BACKOFF_WINDOW_MS;
    const windowStart = Math.max(0, now - windowMs);
    const placeholders = aliases.map(() => '?').join(',');
    const providerResetSeq = Number(this.ledger.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS seq FROM events
      WHERE entity_type = 'provider' AND entity_id = ? AND ts <= ?
        AND event_type IN ('routing.cooldown_cleared', 'verify.reviewer_succeeded')`)
      .get(canonical, now)?.seq ?? 0);
    const reviewResetSeq = Number(this.ledger.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS seq FROM events
      WHERE event_type = 'task.verdict_recorded' AND ts <= ?
        AND json_extract(payload_json, '$.evidence.review.status') IN ('approved', 'rejected')
        AND lower(json_extract(payload_json, '$.evidence.review.reviewerProvider')) IN (${placeholders})`)
      .get(now, ...aliases)?.seq ?? 0);
    const execResetSeq = Number(this.ledger.db.prepare(`SELECT COALESCE(MAX(e.seq), 0) AS seq FROM events e
      WHERE e.event_type = 'execution.recorded' AND e.ts <= ?
        AND json_extract(e.payload_json, '$.status') = 'completed'
        AND EXISTS (SELECT 1 FROM executions ex WHERE ex.id = e.entity_id AND lower(ex.provider) IN (${placeholders}))`)
      .get(now, ...aliases)?.seq ?? 0);
    const cutoffSeq = Math.max(providerResetSeq, reviewResetSeq, execResetSeq);
    const prior = Number(this.ledger.db.prepare(`SELECT COUNT(*) AS total FROM events
      WHERE entity_type = 'provider' AND entity_id = ? AND event_type = 'routing.cooldown_set'
        AND ts >= ? AND ts <= ? AND seq > ?
        AND json_extract(payload_json, '$.reason') IN ('provider_unavailable', 'start_blocked')`)
      .get(canonical, windowStart, now, cutoffSeq)?.total ?? 0);
    const durationMs = steps[Math.min(prior, steps.length - 1)]!;
    return { durationMs, consecutive: prior + 1 };
  }

  private recordReviewerUnavailableCooldown(provider: string, summary: string | undefined, taskId: string): { category: string; until: number; consecutive?: number } | undefined {
    if (!summary) return undefined;
    const now = this.clock();
    const classification = classifyFailure({ provider, message: summary, nowMs: now });
    const cooldown = { quota: 3_600_000, rateLimit: 300_000, circuit: 3_600_000, ...this.options.cooldownMs };
    let category: string | undefined;
    let until: number | undefined;
    let backoff: { durationMs: number; consecutive: number } | undefined;
    if (classification.category === 'quota_exhausted') {
      const parsedReset = classification.resetAt ? Date.parse(classification.resetAt) : NaN;
      category = 'quota_exhausted';
      until = Number.isFinite(parsedReset) ? Math.max(parsedReset, now + 60_000) : now + cooldown.quota;
    } else if (classification.category === 'rate_limited') {
      category = 'rate_limited';
      until = now + cooldown.rateLimit;
    } else if (classification.category === 'auth_invalid') {
      category = 'auth_invalid';
      until = now + cooldown.circuit;
    } else if (REVIEWER_UPSTREAM_UNAVAILABLE_RE.test(summary)) {
      category = 'provider_unavailable';
      backoff = this.reviewerUnavailableBackoffMs(provider, now);
      until = now + backoff.durationMs;
    } else if (REVIEWER_START_BLOCKED_RE.test(summary)) {
      category = 'start_blocked';
      backoff = this.reviewerUnavailableBackoffMs(provider, now);
      until = now + backoff.durationMs;
    }
    if (!category || until === undefined) return undefined;
    const canonical = providerName(provider);
    writeTransaction(this.ledger.db, () => {
      recordProviderCooldown(this.ledger, canonical, until, now, {
        reason: category, role: 'reviewer',
        ...(backoff ? { consecutiveFailures: backoff.consecutive, backoffMs: backoff.durationMs } : {}),
      });
      if (category === 'auth_invalid') {
        this.ledger.appendEvent({ ts: now, entityType: 'provider', entityId: canonical, taskId,
          eventType: 'circuit.tripped', payload: { category: 'auth_invalid', action: 'trip_circuit', provider, role: 'reviewer',
            detail: summary.slice(0, 2000) } });
      }
    });
    return { category, until, ...(backoff ? { consecutive: backoff.consecutive } : {}) };
  }

  /** Tries reviewer candidates in order; one stuck at an interactive prompt is stopped, cooled down and skipped. */
  private reviewerChain(task: TaskRow, candidates: readonly ReviewerCandidate[], base: Omit<ReviewContext, 'onDispatched'>, headCommit: string,
    used: { provider: string }, environment: string, reviewPolicy: KernelPolicy['reviewPolicy']): CrossModelReviewer {
    const orca = this.client(environment);
    const make = this.options.reviewerFactory ?? ((ctx: ReviewContext) => createOrcaReviewer(orca, ctx));
    return async (request) => {
      const blocked: string[] = [];
      let lastUnavailable: CrossModelReviewResult | undefined;
      for (let index = 0; index < candidates.length; index += 1) {
        const { provider: candidate, model, effort, sameProviderFallback = false } = candidates[index]!;
        if (sameProviderFallback && request.evidence.reviewDepth === 'full') continue;
        const reviewStartedAt = this.clock();
        let dispatchedWorker: OrcaWorkerHandle | undefined;
        let settledInfo: ReviewSettlementInfo | undefined;
        let effectiveEffort = effort ?? null;
        const reviewer = make({ ...base, ...(model ? { model } : {}), ...(effort ? { effort } : {}),
          ...(sameProviderFallback ? { sameProviderFallback: true } : {}),
          onEffortFallback: (fallback, rejection) => {
            this.state.recordLeasedTaskEvent(task.taskId, 'task.effort_downgraded', {
              stage: 'review', provider: candidate, model: model ?? null,
              from: effectiveEffort, to: fallback, reason: message(rejection),
            }, this.credentials(task));
            effectiveEffort = fallback;
          },
          onDispatched: (worker) => {
            dispatchedWorker = worker;
            this.ledger.appendEvent({ ts: this.clock(), entityType: 'task',
              entityId: task.taskId, taskId: task.taskId, fencingToken: task.fencingToken, eventType: 'verify.review_dispatched',
              payload: { ...reviewTelemetry(request.evidence), reviewer: candidate, environment, model: model ?? null, effort: effectiveEffort, dispatchId: worker.dispatchId, runId: worker.runId ?? null, headCommit, sameProviderFallback } });
          },
          onSettled: (info) => { settledInfo = info; } });
        try {
          const raw = await reviewer({ ...request, reviewerProvider: candidate });
          const result = sameProviderFallback ? applySameProviderNotice(raw, candidate) : raw;
          let cooldown: { category: string; until: number; consecutive?: number } | undefined;
          if (result.decision === 'unavailable') {
            cooldown = this.recordReviewerUnavailableCooldown(candidate, result.summary, task.taskId);
          }
          const { stats } = adjudicateReview(result, reviewPolicy);
          const telemetry = { ...reviewTelemetry(request.evidence), ...stats };
          const reviewOutcome: StepOutcome = stats.effectiveVerdict === 'approve'
            ? 'succeeded'
            : stats.effectiveVerdict === 'reject'
              ? 'rejected'
              : settledInfo?.timedOut
                ? 'timed_out'
                : mapFailureToOutcome(cooldown?.category, result.summary);
          const reviewEndedAt = this.clock();
          await collectAndRecordStepUsage(
            this.ledger,
            {
              taskId: task.taskId,
              projectId: task.projectId,
              runId: settledInfo?.runId ?? dispatchedWorker?.runId ?? null,
              dispatchId: settledInfo?.dispatchId ?? dispatchedWorker?.dispatchId ?? null,
              stage: 'review',
              role: 'reviewer',
              attempt: index + 1,
              provider: candidate,
              model: model ?? null,
              effort: effectiveEffort,
              workflowMode: base.spec.workflowMode ?? null,
              outcome: reviewOutcome,
              exitCode: result.decision === 'approve' || result.decision === 'reject' ? 0 : null,
              startedAt: reviewStartedAt,
              endedAt: reviewEndedAt,
              durationMs: Math.max(0, reviewEndedAt - reviewStartedAt),
              dedupeKey: `review:${task.taskId}:${task.fencingToken}:${headCommit}:${candidate}:${index + 1}`,
              meta: {
                headCommit,
                worktreePath: base.worktreeSelector,
                sameProviderFallback,
                decision: result.decision, ...telemetry,
                ...(index > 0 ? { failoverFrom: candidates[index - 1]?.provider ?? null } : {}),
              },
            },
            { ...(settledInfo?.event ? { event: settledInfo.event } : {}) },
            {
              orca,
              local: this.isLocalEnvironment(environment),
              ...(this.options.ccSwitchDbPath ? { ccSwitchDbPath: this.options.ccSwitchDbPath } : {}),
              ...(this.options.onError ? { onError: this.options.onError } : {}),
            },
          );
          if (result.decision === 'unavailable') {
            if (index < candidates.length - 1) {
              // Later candidates may be blocked at startup or ineligible for a full review.
              lastUnavailable = result;
              used.provider = candidate;
              this.ledger.appendEvent({ ts: this.clock(), entityType: 'task', entityId: task.taskId, taskId: task.taskId,
                fencingToken: task.fencingToken, eventType: 'verify.reviewer_unavailable',
                payload: { ...telemetry, reviewer: candidate, environment, headCommit, sameProviderFallback,
                  ...(cooldown ? { category: cooldown.category, cooldownUntil: cooldown.until,
                    ...(cooldown.consecutive === undefined ? {} : { consecutiveFailures: cooldown.consecutive }) } : {}) } });
              continue;
            }
          } else {
            this.ledger.appendEvent({ ts: this.clock(), entityType: 'provider', entityId: providerName(candidate), taskId: task.taskId,
              fencingToken: task.fencingToken, eventType: 'verify.reviewer_succeeded',
              payload: { decision: result.decision, headCommit, environment, sameProviderFallback, ...telemetry } });
          }
          used.provider = candidate;
          return result;
        } catch (error) {
          if (!(error instanceof OrcaWorkerBlockedError)) throw error;
          const blockedEndedAt = this.clock();
          await collectAndRecordStepUsage(
            this.ledger,
            {
              taskId: task.taskId,
              projectId: task.projectId,
              runId: settledInfo?.runId ?? dispatchedWorker?.runId ?? null,
              dispatchId: error.dispatchId ?? dispatchedWorker?.dispatchId ?? null,
              stage: 'review',
              role: 'reviewer',
              attempt: index + 1,
              provider: candidate,
              model: model ?? null,
              effort: effectiveEffort,
              workflowMode: base.spec.workflowMode ?? null,
              outcome: 'failed',
              exitCode: null,
              startedAt: reviewStartedAt,
              endedAt: blockedEndedAt,
              durationMs: Math.max(0, blockedEndedAt - reviewStartedAt),
              dedupeKey: `review:${task.taskId}:${task.fencingToken}:${headCommit}:${candidate}:${index + 1}`,
              meta: { ...reviewTelemetry(request.evidence), effectiveVerdict: 'unavailable', headCommit, worktreePath: base.worktreeSelector, sameProviderFallback, blockedReason: error.blockedReason },
            },
            {},
            {
              orca,
              local: this.isLocalEnvironment(environment),
              ...(this.options.ccSwitchDbPath ? { ccSwitchDbPath: this.options.ccSwitchDbPath } : {}),
              ...(this.options.onError ? { onError: this.options.onError } : {}),
              readTranscript: false,
            },
          );
          blocked.push(`${candidate}: ${error.blockedReason}`);
          if (error.dispatchId) {
            await orca.stopWorker(error.dispatchId).catch(() => undefined);
            await orca.releaseWorker(error.dispatchId).catch(() => undefined);
          }
          const now = this.clock();
          const isStartBlocked = error.blockedReason === 'start-blocked';
          const backoff = isStartBlocked ? this.reviewerUnavailableBackoffMs(candidate, now) : undefined;
          const cooldownUntil = backoff ? now + backoff.durationMs : now + (this.options.cooldownMs?.circuit ?? 3_600_000);
          writeTransaction(this.ledger.db, () => {
            recordProviderCooldown(this.ledger, candidate, cooldownUntil, now, {
              reason: isStartBlocked ? 'start_blocked' : 'auth_invalid',
              role: 'reviewer',
              ...(backoff ? { consecutiveFailures: backoff.consecutive, backoffMs: backoff.durationMs } : {}),
            });
            this.ledger.appendEvent({ ts: now, entityType: 'provider', entityId: providerName(candidate), taskId: task.taskId,
              eventType: 'circuit.tripped', payload: { category: isStartBlocked ? 'start_blocked' : 'auth_invalid', action: 'trip_circuit', provider: candidate, role: 'reviewer',
                detail: `Reviewer start blocked (${error.blockedReason})`, screen: error.screen?.slice(-1500) ?? null,
                ...(backoff ? { consecutiveFailures: backoff.consecutive, backoffMs: backoff.durationMs } : {}) } });
          });
        }
      }
      return lastUnavailable ?? { decision: 'unavailable', summary: `Every reviewer candidate was blocked at start: ${blocked.join('; ')}` };
    };
  }

  /** Runs the full acceptance gate on the task branch and acts on the verdict. */
  private async verify(taskId: string): Promise<void> {
    const task = this.task(taskId);
    const execution = this.execution(taskId, task.fencingToken);
    if (task.status !== 'verifying' || task.leaseOwner !== this.ownerId || !execution?.worktreePath || !execution.baseCommit) return;
    if (!this.diskReady(this.options.tempRoot ?? tmpdir(), task.projectId)
      || (this.isLocalEnvironment(execution.executionEnvironment) && !this.diskReady(execution.worktreePath, task.projectId))) return;
    const summary = JSON.parse(execution.summaryJson ?? '{}') as Partial<ExecutionSummary>;
    const branch = summary.branch ?? '';
    const saved = this.recordedVerdict(taskId, task.fencingToken);
    if (saved?.evidence.branch === branch && saved.evidence.baseCommit === execution.baseCommit) {
      if (saved.verdict === 'verified') {
        await this.finishDelivery(task, execution, saved.evidence);
        return;
      }
      const approval = this.pendingDeliveryApproval(taskId, task.fencingToken);
      if (approval && saved.verdict === 'unverified' && canDeliverPendingExternalTests(saved.evidence)) {
        await this.finishDelivery(task, execution, saved.evidence, approval);
        return;
      }
    }
    const contract: AcceptanceContract = projectContract(this.ledger, task.projectId) ?? { commands: [] };
    const spec = this.authorizedSpec(task);
    const readOnly = allowsReadOnlyDelivery(spec);
    const verifyProfile = spec.verifyProfile;
    const worktreePath = execution.worktreePath;
    const baseCommit = execution.baseCommit;
    const host = this.options.targets?.get(execution.executionEnvironment)?.host;
    const origin = this.options.projectOrigins?.get(task.projectId);
    if (!this.isLocalEnvironment(execution.executionEnvironment) && (!host || !origin)) throw new Error('Host runner unavailable');
    const readHead = () => host && origin ? importHostBranch(task.repoPath, origin, branch, this.options.tempRoot) : withKernelGit(this.options.tempRoot, (git) => git.commitOid(worktreePath, `refs/heads/${branch}`));
    const headCommit = branch ? await readHead().catch(() => null) : null;
    this.ledger.appendEvent({ ts: this.clock(), entityType: 'task', entityId: taskId, taskId, fencingToken: task.fencingToken,
      eventType: 'task.verification_started', payload: { branch, headCommit, baseCommit, dispatchId: execution.dispatchId, verifyProfile } });
    let candidates: ReviewerCandidate[] = [];
    let reviewerError: string | undefined;
    try { candidates = this.reviewerCandidates(task, execution.provider); }
    catch (error) { reviewerError = message(error); }
    const used = { provider: candidates[0]?.provider ?? '' };
    const reviewerProvider = used.provider;
    const allowSameProviderReview = candidates.some((candidate) => candidate.sameProviderFallback);
    const activePolicy = this.policyStore.get();
    let result: VerificationResult;
    if (summary.expectedCommit && headCommit !== summary.expectedCommit) {
      result = { verdict: 'unverified', evidence: { baseCommit: execution.baseCommit, headCommit: summary.expectedCommit,
        protectedFingerprints: {}, commands: [], checks: [{ id: 'new_commit', status: 'unverified',
          detail: `The recorded commit ${summary.expectedCommit} is no longer the branch tip (${headCommit ?? 'unreadable'})` }],
        review: { status: 'not_run', authorProvider: execution.provider, reviewerProvider }, verifyProfile } };
    } else if (!headCommit) {
      result = { verdict: 'unverified', evidence: { baseCommit, headCommit: '', protectedFingerprints: {}, commands: [],
        checks: [{ id: 'new_commit', status: 'unverified', detail: `The task branch ${branch || '(unknown)'} could not be read` }],
        review: { status: 'not_run', authorProvider: execution.provider, reviewerProvider }, verifyProfile } };
    } else {
      const context = { taskId, fencingToken: task.fencingToken, title: task.title, spec, branch,
        ...(this.options.tempRoot ? { tempRoot: this.options.tempRoot } : {}),
        ...(host?.reviewExchange ? { windows: host.reviewExchange } : this.options.reviewReader ? { reader: this.options.reviewReader } : {}),
        worktreeSelector: summary.worktreeSelector ?? `path:${worktreePath}`, timeoutMs: this.options.reviewTimeoutMs ?? 20 * 60_000 };
      const reviewer = !candidates.length
        ? undefined : this.reviewerChain(task, candidates, context, headCommit, used, execution.executionEnvironment, activePolicy.reviewPolicy);
      const previousReview = this.previousReview(taskId);
      const cleanReadOnlySubmission = readOnly && headCommit === baseCommit && await (host
        ? host.inspect(worktreePath).then(info => info.head === headCommit && info.clean)
        : withKernelGit(this.options.tempRoot, async git =>
          await git.commitOid(worktreePath, 'HEAD') === headCommit && await git.isClean(worktreePath))).catch(() => false);
      const latest = this.task(taskId);
      if (latest.status !== 'verifying' || latest.fencingToken !== task.fencingToken || latest.leaseOwner !== this.ownerId) return;
      const abortController = new AbortController();
      const unregister = this.processRegistry.register({ taskId, kind: 'verify', abortController });
      try {
        result = await verifyCommit({ signal: abortController.signal, repoPath: host ? task.repoPath : worktreePath, baseCommit, headCommit, contract,
          ...(spec.allowedProtectedFiles?.length ? { allowedProtectedFiles: spec.allowedProtectedFiles } : {}),
          trustedDependencyRepo: task.repoPath,
          projectId: task.projectId, policy: activePolicy, processRegistry: this.processRegistry, taskId,
          express: latest.lane === 'express',
          priority: latest.priority,
          isExpressPriority: () => this.scheduler.express.maxGlobal > 0 && this.scheduler.express.maxPerProject > 0
            && this.task(taskId)?.lane === 'express',
          ledger: this.ledger, executionId: execution.executionId,
          attempt: Math.max(1, (summary.attempt ?? 1) + task.reworkCount),
          ...(this.options.onError ? { onTelemetryError: this.options.onError } : {}),
          ...(readOnly && headCommit !== baseCommit ? { workflowMode: 'v2_guarded' as const } : {
            ...(spec.workflowMode ? { workflowMode: spec.workflowMode } : {}),
            ...(spec.waveRole ? { waveRole: spec.waveRole } : {}),
          }),
          cleanReadOnlySubmission,
          ...(host ? { executeClean: async (commit, commands, tests, dependencySnapshotBase) => {
            try { return await host.accept(worktreePath, commit, commands, tests, dependencySnapshotBase, abortController.signal); }
            catch (error) {
              const first = commands[0]!;
              return [{ file: first.file, args: [...(first.args ?? [])], cwd: first.cwd ?? '.', timedOut: false,
                exitCode: null, error: message(error), stdoutTail: '', stderrTail: '' }];
            }
          } } : {}),
          authorProvider: execution.provider, reviewerProvider, verifyProfile,
          forceFullVerify: spec.forceFullVerify === true,
          ...(previousReview ? { previousReview } : {}),
          ...(allowSameProviderReview ? { allowSameProviderReview: true } : {}),
          ...(reviewer ? { reviewer } : {}),
          ...(this.options.tempRoot ? { tempRoot: this.options.tempRoot } : {}) });
      } finally {
        unregister();
      }
      if (abortController.signal.aborted) return;
      result.evidence.review.reviewerProvider = result.evidence.review.status === 'not_run' ? '' : used.provider;
      if (reviewerError && result.evidence.review.status !== 'not_run') result.evidence.review.summary = `Model settings could not be read: ${reviewerError}`;
    }
    const latestTask = this.task(taskId);
    if (latestTask.status !== 'verifying' || latestTask.fencingToken !== task.fencingToken || latestTask.leaseOwner !== this.ownerId) {
      return;
    }
    if (result.evidence.escalatedByRiskPaths?.length) {
      this.ledger.appendEvent({
        ts: this.clock(),
        entityType: 'task',
        entityId: taskId,
        taskId,
        fencingToken: task.fencingToken,
        eventType: 'verify.risk_paths_escalated',
        payload: {
          projectId: task.projectId,
          escalatedByRiskPaths: result.evidence.escalatedByRiskPaths,
          legacyProtectedPaths: [...(contract.protectedPaths ?? [])],
          ...reviewTelemetry(result.evidence), requestedVerifyProfile: verifyProfile,
          reviewMode: result.evidence.reviewMode ?? 'strict_v2',
        },
      });
    }
    const after = headCommit ? await readHead().catch(() => null) : null;
    if (after !== headCommit && (result.verdict === 'verified' || canDeliverPendingExternalTests(result.evidence))) {
      result = { verdict: 'unverified', evidence: { ...result.evidence, checks: result.evidence.checks.map((check) => check.id === 'cross_model_review'
        ? { ...check, status: 'unverified', detail: `The task branch moved to ${after ?? 'an unreadable ref'} during review` } : check) } };
    }
    const evidence = { ...result.evidence, branch, dispatchId: execution.dispatchId };
    const current = this.task(taskId);
    const credentials = this.credentials(task);
    if (result.verdict === 'unverified' && canDeliverPendingExternalTests(evidence)) {
      const pendingExternalTests = evidence.pendingExternalTests!;
      const details = { branch, headCommit, pendingExternalTests };
      writeTransaction(this.ledger.db, () => {
        this.state.recordVerdict(taskId, 'unverified', evidence as unknown as JsonValue, credentials);
        this.state.escalateTask(taskId, this.card(current, pendingExternalCard, `测试待 Windows 补验：${task.title}`,
          [`提交 ${headCommit} 的 WSL 检查和源码审查已通过。以下新增测试待项目经理在 Windows 执行：`,
            ...pendingExternalTests.map((file) => `- \`${file}\``)].join('\n'),
          '交付这个提交并标注待补验，或结案为失败？', details, [OPTION_DELIVER_PENDING, OPTION_FAIL]), credentials,
        this.executionInput(execution, { status: 'failed', failureClass: pendingExternalCard, finishedAt: credentials.nowMs!, wipCommit: headCommit }, evidence),
        { type: 'task.verification_external_pending', payload: details });
      });
      if (execution.dispatchId) await this.client(execution.executionEnvironment).releaseWorker(execution.dispatchId).catch(() => undefined);
      return;
    }
    const failedCommand = result.evidence.commands.find((command) => !passedCommand(command));
    if (result.verdict === 'unverified' && failedCommand && (failedCommand.exitCode === null || failedCommand.timedOut)) {
      const details = { branch, headCommit, reworkCount: current.reworkCount, file: failedCommand.file, cwd: failedCommand.cwd,
        error: failedCommand.error ?? null, timedOut: failedCommand.timedOut };
      writeTransaction(this.ledger.db, () => {
        this.state.recordVerdict(taskId, result.verdict, evidence as unknown as JsonValue, credentials);
        this.state.escalateTask(taskId, this.card(current, environmentCard, `验收环境失败：${task.title}`,
          [`分支 \`${branch}\`，提交 ${headCommit}，返工次数保持 ${current.reworkCount}。`, ...verdictReasons(result.evidence)].join('\n'),
          '修复验收环境后重跑同一提交的验收与审查，或结案为失败？', details, [OPTION_REREVIEW, OPTION_FAIL]), credentials,
        this.executionInput(execution, { status: 'failed', failureClass: environmentCard, finishedAt: credentials.nowMs!, wipCommit: headCommit }, evidence),
        { type: 'task.verification_environment_failed', payload: details });
      });
      if (execution.dispatchId) {
        await this.client(execution.executionEnvironment).stopWorker(execution.dispatchId).catch(() => undefined);
        await this.client(execution.executionEnvironment).releaseWorker(execution.dispatchId).catch(() => undefined);
      }
      return;
    }
    const oscillation = evidence.review.oscillationDetected === true;
    writeTransaction(this.ledger.db, () => {
      this.state.recordVerdict(taskId, result.verdict, evidence as unknown as JsonValue, credentials);
      if (oscillation) this.state.recordLeasedTaskEvent(taskId, 'review_oscillation_detected',
        { ...reviewTelemetry(evidence), headCommit, repeats: evidence.review.repeats ?? 0, action: 'needs_decision' }, credentials);
    });
    const sensitive = result.evidence.checks.some((check) => check.id === 'sensitive_paths' && check.status === 'failed');
    // Without a reviewer the worker cannot fix anything, so the owner decides instead of spending rework rounds.
    const noReviewer = result.verdict === 'unverified'
      && result.evidence.checks.some((check) => check.id === 'cross_model_review' && check.status === 'unverified');
    const decision = result.verdict !== 'verified' && (oscillation || sensitive || noReviewer || summary.verificationOnly)
      ? 'escalate_needs_decision' : decideRework(result.verdict, current.reworkCount, current.maxRework);
    const checks = result.evidence.checks.map(({ id, status }) => ({ id, status }));
    if (decision === 'accepted') {
      await this.finishDelivery(current, execution, evidence);
      return;
    }
    const reasons = verdictReasons(result.evidence);
    const canResumeAuthor = decision === 'rework' && execution.dispatchId && this.availability(execution.provider).allowed
      && this.scheduler.reserveRework(taskId, current.fencingToken, execution.provider, this.clock());
    let deliveryUnknown = false;
    if (canResumeAuthor && execution.dispatchId) {
      const attempt = current.reworkCount + 1;
      let delivery: 'preparing' | 'sending' | 'sent' = 'preparing';
      try {
        await this.followAuthor(execution);
        const reworkStartedAt = this.clock();
        delivery = 'sending';
        await this.client(execution.executionEnvironment).sendToDispatch(execution.dispatchId!, `Rework ${attempt}/${current.maxRework}: acceptance ${result.verdict}`,
          buildReworkMessage({ attempt, maxRework: current.maxRework, verdict: result.verdict, reasons, branch,
            context: { taskId, baseCommit: execution.baseCommit, headCommit, spec: this.authorizedSpec(current),
              contract: projectContract(this.ledger, current.projectId) ?? { commands: [] } } }));
        delivery = 'sent';
        this.state.requestRework(taskId, { verdict: result.verdict, reasons, headCommit, attempt }, this.credentials(current));
        this.turnStartedAt.set(execution.executionId, reworkStartedAt);
        // A successful send can start a successor. Transient show errors are retried by collect.
        await this.followAuthor(execution).catch((error: unknown) => this.options.onError?.(error));
        return;
      } catch (error) {
        // Once sent, a successor may already be working. Never dispatch a second author.
        if (delivery === 'sent') throw error;
        deliveryUnknown = delivery === 'sending' && error instanceof OrcaCommandError
          && (error.failure.timedOut === true || error.failure.response?.ok === true
            || ['transport_timeout', 'outcome_unknown', 'invalid_response'].includes(error.code)
            || (error.code === 'command_failed' && !error.failure.response));
        reasons.push(deliveryUnknown ? `返工投递结果不明，请先核对原工位是否已续跑。错误信息为 ${message(error)}`
          : `The rework request could not be delivered to the worker: ${message(error)}`);
      } finally {
        this.scheduler.releaseReworkReservation(taskId, current.fencingToken);
      }
    }
    if (decision === 'rework' && !deliveryUnknown) {
      const reason = canResumeAuthor ? 'rework_delivery_failed'
        : execution.dispatchId ? 'rework_capacity' : `acceptance_${result.verdict}`;
      this.state.releaseForRetry(taskId, { reason,
        countRework: true, details: { reasons, headCommit },
        execution: this.executionInput(execution, { status: 'failed', failureClass: 'model_failure', finishedAt: this.clock(), wipCommit: headCommit }, evidence) },
      this.credentials(current));
      if (execution.dispatchId) {
        await this.client(execution.executionEnvironment).stopWorker(execution.dispatchId).catch(() => undefined);
        await this.client(execution.executionEnvironment).releaseWorker(execution.dispatchId).catch(() => undefined);
      }
      return;
    }
    this.state.escalateTask(taskId, this.card(current, 'verification_failed',
      deliveryUnknown ? `返工投递结果不明，已停止自动重派：${task.title}`
        : oscillation ? `连续复审出现相同 P1 阻断项，已停止自动返工：${task.title}`
        : sensitive ? `提交改了敏感配置，已拒收：${task.title}` : noReviewer ? `未验证，跨模型审查没有结果：${task.title}`
        : summary.verificationOnly ? `复验未通过：${task.title}` : `验收${result.verdict === 'falsified' ? '被推翻' : '未验证'}，返工已达上限：${task.title}`,
      [`分支 \`${branch}\`，提交 ${headCommit}，已返工 ${current.reworkCount} 轮（上限 ${current.maxRework}）。`, '', ...reasons.map((line) => `- ${line}`)].join('\n'),
      '对同一提交重跑审查（不计返工），再派一轮返工（新 worker 接着这个分支做），还是结案为失败？',
      { verdict: result.verdict, headCommit, branch, checks }, [OPTION_REREVIEW, OPTION_REWORK, OPTION_FAIL]),
    this.credentials(current), this.executionInput(execution, { status: 'failed', failureClass: 'model_failure', finishedAt: this.clock(),
      wipCommit: summary.expectedCommit ?? headCommit }, evidence));
    if (execution.dispatchId) {
      await this.client(execution.executionEnvironment).stopWorker(execution.dispatchId).catch(() => undefined);
      await this.client(execution.executionEnvironment).releaseWorker(execution.dispatchId).catch(() => undefined);
    }
  }

  /** Relays answers to worker questions and applies answers to escalation cards. */
  private async applyDecisions(): Promise<string[]> {
    const cards = this.ledger.db.prepare(`SELECT c.id, c.kind, c.task_id AS taskId, c.answer_text AS answer, c.options_json AS options,
        t.project_id AS projectId FROM decision_cards c JOIN tasks t ON t.id = c.task_id
      WHERE c.status = 'answered' AND c.kind IN (${kinds.map(() => '?').join(',')})
        AND NOT EXISTS (SELECT 1 FROM events e WHERE e.entity_type='decision' AND e.entity_id=c.id AND e.event_type='decision.applied')
      ORDER BY c.answered_at, c.id`).all(...kinds) as { id: string; kind: string; taskId: string; answer: string; options: string; projectId: string }[];
    const applied: string[] = [];
    for (const card of cards) {
      if (!this.enabled(card.projectId)) continue;
      const task = this.task(card.taskId);
      const now = this.clock();
      const record = (payload: JsonValue) => this.ledger.appendEvent({ ts: now, entityType: 'decision', entityId: card.id, taskId: card.taskId,
        fencingToken: task.fencingToken, eventType: 'decision.applied', payload });
      const skip = (reason: string, explanation: string, messageId?: string | null) => writeTransaction(this.ledger.db, () => {
        record({ action: 'skipped', reason, ...(messageId === undefined ? {} : { messageId }) });
        this.state.replaceSkippedDecision(task.taskId, {
          ...this.card(task, 'verification_failed', '上次决策未生效', explanation,
            explanation + ' 请重新派活或结案为失败。', { previousDecisionId: card.id, reason }),
          id: randomUUID(),
        }, now);
      });
      if (choiceDecisionKinds.includes(card.kind)) {
        if (task.status !== 'needs_decision') { record({ action: 'skipped', reason: `task_${task.status}` }); continue; }
        const selection = parseDecisionOption(JSON.parse(card.options) as string[], card.answer);
        if (!selection) {
          writeTransaction(this.ledger.db, () => recordUnparsedDecision(this.ledger, card.id, card.taskId, card.answer, now));
          continue;
        }
        const { option, guidance } = selection;
        if (option === OPTION_REDELIVER || option === OPTION_DELIVER_PENDING || option === OPTION_REREVIEW) {
          const action = option === OPTION_REDELIVER ? 'redeliver' : option === OPTION_DELIVER_PENDING ? 'deliver_external_pending' : 'rereview';
          if (this.rereview(card.taskId, card.id, now, action, card.kind === environmentCard)) applied.push(card.id);
          else skip('recorded_submission_unavailable', '找不到原提交或验收证据与提交不符，无法复验或重投。');
          continue;
        }
        if (option !== OPTION_REWORK && option !== OPTION_FAIL) {
          writeTransaction(this.ledger.db, () => recordUnparsedDecision(this.ledger, card.id, card.taskId, card.answer, now));
          continue;
        }
        const fail = option === OPTION_FAIL;
        writeTransaction(this.ledger.db, () => {
          if (fail) this.state.closeTask(card.taskId, 'failed', option, now);
          else this.state.transitionTask(card.taskId, 'rework_queued', { nowMs: now });
          record(fail ? { action: 'failed' } : { action: 'rework', guidance: guidance?.slice(0, 4000) ?? null });
        });
        applied.push(card.id);
        continue;
      }
      const opened = this.ledger.db.prepare(`SELECT json_extract(payload_json,'$.details.messageId') AS messageId,
        json_extract(payload_json,'$.details.dispatchId') AS dispatchId FROM events WHERE entity_type='decision' AND entity_id=?
        AND event_type='decision.opened' LIMIT 1`).get(card.id) as { messageId: string | null; dispatchId: string | null } | undefined;
      const execution = this.execution(card.taskId, task.fencingToken);
      if (!opened?.messageId || task.status === 'done' || task.status === 'failed' || task.status === 'cancelled'
        || !execution || !opened.dispatchId || !this.authorDispatches(execution).includes(opened.dispatchId)) {
        skip('worker_no_longer_active', '原执行者已离线，无法转交答复。', opened?.messageId ?? null);
        continue;
      }
      await this.client(execution.executionEnvironment).replyToMessage(opened.messageId, card.answer);
      record({ action: 'relayed', messageId: opened.messageId, dispatchId: opened.dispatchId });
      applied.push(card.id);
    }
    return applied;
  }
}
