import { createHash, randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ZodError } from 'zod';
import { checkTaskBaseRef, type ProjectOrigin } from '../autopilot/origin.js';
import {
  extractPromptMediaAttachments, MAX_ATTACHMENT_LENGTH, MAX_ATTACHMENTS, MAX_OWNER_VERBATIM_LENGTH,
} from '../autopilot/spec.js';
import { ProcessRegistry } from '../control/process-registry.js';
import { isTaskBaseRef } from '../handoff/base-ref.js';
import { KernelGit } from '../handoff/git.js';
import type { JsonValue } from '../ledger/events.js';
import type { Ledger } from '../ledger/ledger.js';
import { writeTransaction } from '../ledger/transaction.js';
import { outboxStatuses } from '../outbox/store.js';
import { flushMemory, readMemory } from '../planner/memory.js';
import { requestEvent, requestFields, requestRow, resumeRequest, statuses } from '../planner/requests.js';
import { migratePlanner } from '../planner/schema.js';
import { PolicyStore, type KernelPolicy } from '../policy/policy.js';
import {
  exportStepUsageCsv, getTaskUsageReport, getUsageAnalytics, isStepRole, isStepStage, listStepUsage,
  type StepRole, type StepStage, type UsageAnalyticsFilter,
} from '../telemetry/step-usage.js';
import { detectRuntimeMode, type KernelRuntimeMode } from '../runtime/windows-native.js';
import { Scheduler, TaskNotDeferrableError, type SchedulerLimitsSnapshot } from '../scheduler/scheduler.js';
import { choiceDecisionKinds, OPTION_FAIL, OPTION_PAUSE, OPTION_RETRY_LOST, parseDecisionOption,
  reconcileLostCard, recordUnparsedDecision } from '../state/decision-options.js';
import { InvalidStateTransitionError, LeaseExpiredError, StaleFencingTokenError, TaskNotFoundError } from '../state/errors.js';
import { TaskStateMachine } from '../state/state-machine.js';
import { readExecutionHealth } from '../state/execution-health.js';
import { TASK_STATUSES } from '../state/status.js';
import {
  addTaskEdges, ARTIFACT_KINDS, CycleDetectedError, evaluateTaskDependencies, evaluateTaskDependenciesBatch,
  JOIN_POLICIES, listTaskArtifacts, listTaskEdges, recordTaskArtifact,
  type ArtifactKind, type DagDependencyStatus, type JoinPolicy, type ProposedEdge,
} from '../v2/dag.js';
import {
  ADHOC_PROJECT_ID, ensureAdhocProject, isWorkflowMode, isWorkspaceKind, workflowModeToVerifyProfile,
  type WorkflowMode, type WorkspaceKind,
} from '../v2/workflow-modes.js';
import { detectWorktreeFileCollisions } from '../v2/watchdog.js';
import { appendProjectRule, deleteProjectRule, listProjectRules, loadWorkflowMd } from '../v2/workflow-md.js';
import type { AcceptanceContract, NewTestRunner, TestIdentity, VerifyProfile } from '../verify/contract.js';
import { isPinnedDependencyLink, isRepoPath } from '../verify/git.js';
import { validateNewTestRunner } from '../verify/new-test-runners.js';
import { normalizeAllowedProtectedFiles } from '../verify/protected-tests.js';
import { projectContract } from '../verify/project-contract.js';
import { verifyLimits } from '../verify/slots.js';
import { expressTasks, type TaskLane } from '../scheduler/express.js';
import { testKey, vitestReporterArg } from '../verify/vitest-baseline.js';

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly details?: Record<string, unknown>) { super(message); }
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(400, 'Expected a JSON object');
  return value as Record<string, unknown>;
}

export function stringField(data: Record<string, unknown>, field: string, max = 4000): string {
  const value = data[field];
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new ApiError(400, `Invalid ${field}`);
  }
  return value;
}

export function integer(value: unknown, field: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const parsed = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new ApiError(400, `Invalid ${field}`);
  return parsed;
}

export function apiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof CycleDetectedError) return new ApiError(400, error.message);
  if (error instanceof ZodError) {
    const detail = error.issues.map((issue) => `${issue.path.join('.') || 'policy'}: ${issue.message}`).join('; ');
    return new ApiError(400, `Invalid policy: ${detail}`);
  }
  if (error instanceof RangeError) return new ApiError(400, error.message);
  if (error instanceof TaskNotFoundError) return new ApiError(404, 'Task not found');
  if (error instanceof InvalidStateTransitionError || error instanceof TaskNotDeferrableError || error instanceof StaleFencingTokenError
    || error instanceof LeaseExpiredError) return new ApiError(409, error.message);
  return new ApiError(500, 'Internal server error');
}

function replayTargetOption(data: Record<string, unknown>): boolean | undefined {
  const { useCurrentTarget } = data;
  if (useCurrentTarget !== undefined && typeof useCurrentTarget !== 'boolean') throw new ApiError(400, 'Invalid useCurrentTarget');
  return useCurrentTarget;
}

function jsonColumn(value: unknown): JsonValue {
  return typeof value === 'string' ? JSON.parse(value) as JsonValue : null;
}

function projectListVerdictEvidence(evidence: JsonValue): JsonValue;
function projectListVerdictEvidence(evidence: unknown): unknown {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return evidence;
  const { protectedFingerprints, ...projection } = evidence as Record<string, unknown>;
  if (Array.isArray(projection.commands)) {
    projection.commands = projection.commands.map((command: unknown) => {
      if (!command || typeof command !== 'object' || Array.isArray(command)) return command;
      const { stdoutTail, stderrTail, passedTestFiles, incompleteTestFiles, ...summary } = command as Record<string, unknown>;
      const { testRun } = summary;
      if (testRun && typeof testRun === 'object' && !Array.isArray(testRun)) {
        summary.testRun = Object.fromEntries(Object.entries(testRun).filter(([, value]) =>
          value === null || ['boolean', 'number', 'string'].includes(typeof value)));
      }
      return summary;
    });
  }
  return projection;
}

function taskDagFields(status: unknown, dependency?: DagDependencyStatus): {
  blockedBy: string[];
  dagStatus?: 'blocked' | 'waiting';
} {
  const blockedBy = dependency?.blockedBy ?? [];
  return {
    blockedBy,
    ...(status === 'paused' && dependency?.impossible ? { dagStatus: 'blocked' }
      : blockedBy.length ? { dagStatus: 'waiting' } : {}),
  };
}

export function validateAttachmentsInput(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_ATTACHMENTS) {
    throw new ApiError(400, 'Invalid attachments');
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || item.length > MAX_ATTACHMENT_LENGTH || item.includes('\0')) {
      throw new ApiError(400, 'Invalid attachments');
    }
    const trimmed = item.trim();
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function fullVerifyFlag(...values: unknown[]): { forceFullVerify?: boolean } {
  if (values.some(value => value !== undefined && typeof value !== 'boolean')) throw new ApiError(400, 'Invalid forceFullVerify');
  if (values.every(value => value === undefined)) return {};
  return { forceFullVerify: values.includes(true) };
}

function validateOwnerVerbatimInput(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_OWNER_VERBATIM_LENGTH || value.includes('\0')) {
    throw new ApiError(400, 'Invalid ownerVerbatim');
  }
  return value.trim();
}

function booleanFlag(value: unknown, field: string): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  throw new ApiError(400, `Invalid ${field}`);
}

function parseOptionalTimestamp(value: unknown, field: string): number | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || Math.abs(value) > 8.64e15) throw new ApiError(400, `Invalid ${field}`);
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^-?\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed) || Math.abs(parsed) > 8.64e15) throw new ApiError(400, `Invalid ${field}`);
      return parsed;
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed)) throw new ApiError(400, `Invalid ${field}`);
    return Math.trunc(parsed);
  }
  throw new ApiError(400, `Invalid ${field}`);
}

function summarizeVerdictEvidence(evidence: JsonValue): JsonValue {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return null;
  const record = evidence as Record<string, unknown>;
  const checks = Array.isArray(record.checks) ? record.checks : [];
  const commands = Array.isArray(record.commands) ? record.commands : [];
  const review = record.review && typeof record.review === 'object' && !Array.isArray(record.review)
    ? record.review as Record<string, unknown> : undefined;
  const failedChecks = checks
    .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && (c as Record<string, unknown>).status !== 'passed'))
    .map((c) => `${String(c.id ?? 'unknown')}:${String(c.status ?? 'unknown')}`);
  const skippedCommandCount = commands.filter((c) => Boolean(c && typeof c === 'object' && (c as Record<string, unknown>).skipped === true)).length;
  const failedCommandCount = commands.filter((c) => {
    if (!c || typeof c !== 'object') return false;
    const item = c as Record<string, unknown>;
    if (item.skipped === true) return false;
    const testRun = item.testRun && typeof item.testRun === 'object' ? item.testRun as Record<string, unknown> : undefined;
    if (testRun && typeof testRun.passed === 'boolean') return !testRun.passed;
    return item.exitCode !== 0 || item.timedOut === true || Boolean(item.error);
  }).length;
  return {
    ...(typeof record.baseCommit === 'string' ? { baseCommit: record.baseCommit } : {}),
    ...(typeof record.headCommit === 'string' ? { headCommit: record.headCommit } : {}),
    ...(typeof record.verifyProfile === 'string' ? { verifyProfile: record.verifyProfile } : {}),
    ...Object.fromEntries(['tier', 'effectiveVerifyProfile', 'reviewDepth', 'reasons', 'rawVerdict', 'effectiveVerdict',
      'blockingCount', 'advisoryCount', 'ceilingDowngradedCount', 'reviewBypassReason']
      .filter(key => Object.hasOwn(record, key)).map(key => [key, record[key]])),
    ...(typeof record.reviewMode === 'string' ? { reviewMode: record.reviewMode } : {}),
    ...(Array.isArray(record.escalatedByRiskPaths) && record.escalatedByRiskPaths.length
      ? { escalatedByRiskPaths: record.escalatedByRiskPaths } : {}),
    ...(typeof record.fastPath === 'string' ? { fastPath: record.fastPath } : {}),
    ...(typeof review?.status === 'string' ? { reviewStatus: review.status } : {}),
    commandCount: commands.length,
    skippedCommandCount,
    failedCommandCount,
    failedChecks,
  };
}

const projectFields = 'id,name,repo_path AS repoPath,default_branch AS defaultBranch,verify_command AS verifyCommand,max_concurrency AS maxConcurrency,status,created_at AS createdAt,updated_at AS updatedAt,contract_json AS contract,routes_json AS routes,pilot_since AS pilotSince,execution_environment,orca_repo,autopilot_enabled AS autopilotPersisted';
const taskMetadataFields = 'id,project_id AS projectId,title,spec_json AS spec,status,priority,queue_order AS queueOrder,defer_count AS deferCount,rework_count AS reworkCount,max_rework AS maxRework,verdict';
const taskHistoryFields = 'created_at AS createdAt,updated_at AS updatedAt,fanout_parent_id AS fanoutParentId,fanout_depth AS fanoutDepth';
const taskFields = `${taskMetadataFields},verdict_evidence_json AS verdictEvidence,${taskHistoryFields}`;
const cardFields = 'id,project_id AS projectId,task_id AS taskId,kind,title,context_md AS contextMd,question,options_json AS options,recommended_option AS recommendedOption,status,answer_text AS answerText,answered_at AS answeredAt,created_at AS createdAt';

const terminalListCacheLimit = 1000;
const taskListSnapshotLimit = 16;
type ListTaskDetails = {
  spec: JsonValue;
  verdictEvidence: JsonValue;
  verdictSummary?: JsonValue;
  executionHealth: ReturnType<typeof readExecutionHealth>;
};
type ListedTask = ListTaskDetails & ReturnType<typeof taskDagFields> & { id: string; status: string };
type TaskListWatermark = { totalChanges: number; dataVersion: number };
type TaskListSnapshot = TaskListWatermark & { result: ListedTask[] };

function knownFailures(input: unknown): TestIdentity[] {
  if (!Array.isArray(input) || input.length > 100) throw new ApiError(400, 'Invalid failure list');
  const failures = input.map((failure) => {
    const entry = object(failure);
    const file = stringField(entry, 'file');
    const title = stringField(entry, 'title');
    if (!isRepoPath(file) || title !== title.trim()) throw new ApiError(400, 'Invalid known failure identity');
    return { file, title };
  });
  if (new Set(failures.map(testKey)).size !== failures.length) throw new ApiError(400, 'Duplicate known failure identity');
  return failures;
}

function pathPrefixList(input: unknown, label: string): string[] {
  if (!Array.isArray(input) || !input.length || input.length > 50) throw new ApiError(400, `Invalid ${label}`);
  return input.map((item) => {
    if (typeof item !== 'string' || !item.trim() || item.length > 1000) throw new ApiError(400, `Invalid ${label}`);
    const normalized = item.replace(/\/+$/, '');
    if (!isRepoPath(normalized)) throw new ApiError(400, `Invalid ${label}`);
    return item;
  });
}

export function acceptanceContract(input: unknown): AcceptanceContract {
  const data = object(input);
  if (!Array.isArray(data.commands) || !data.commands.length || data.commands.length > 30) throw new ApiError(400, 'Invalid acceptance commands');
  const commands = data.commands.map((item) => {
    const command = object(item);
    const file = stringField(command, 'file');
    const { args = [], fastArgs, cwd = '.', timeoutMs = 120_000, continueAfterFailure = false } = command;
    const validArgs = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 100
      && value.every((arg) => typeof arg === 'string' && !arg.includes('\0') && arg.length <= 4000);
    if (!validArgs(args) || (fastArgs !== undefined && !validArgs(fastArgs))) {
      throw new ApiError(400, 'Invalid acceptance command arguments');
    }
    if (typeof cwd !== 'string' || (cwd !== '.' && !isRepoPath(cwd))) throw new ApiError(400, 'Invalid acceptance command cwd');
    if (typeof continueAfterFailure !== 'boolean') throw new ApiError(400, 'Invalid continueAfterFailure');
    const whenPaths = command.whenPaths === undefined ? undefined : pathPrefixList(command.whenPaths, 'whenPaths');
    if (command.guardedOnly !== undefined && typeof command.guardedOnly !== 'boolean') {
      throw new ApiError(400, 'Invalid guardedOnly setting');
    }
    let parallelGroup: string | undefined;
    if (command.parallelGroup !== undefined) {
      if (typeof command.parallelGroup !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(command.parallelGroup)) {
        throw new ApiError(400, 'Invalid parallelGroup');
      }
      parallelGroup = command.parallelGroup;
    }
    const base = {
      file, args, cwd, timeoutMs: integer(timeoutMs, 'timeoutMs', 1, 2_147_483_647), continueAfterFailure,
      ...(fastArgs === undefined ? {} : { fastArgs }),
      ...(whenPaths === undefined ? {} : { whenPaths }),
      ...(command.guardedOnly === undefined ? {} : { guardedOnly: command.guardedOnly }),
      ...(parallelGroup === undefined ? {} : { parallelGroup }),
    };
    const reporters = args.filter((arg) => arg === vitestReporterArg).length;
    if (fastArgs && fastArgs.filter((arg) => arg === vitestReporterArg).length !== reporters) {
      throw new ApiError(400, 'Acceptance command variants must use the same Vitest reporter configuration');
    }
    if (command.vitestTmpfs !== undefined && (typeof command.vitestTmpfs !== 'boolean' || !reporters)) {
      throw new ApiError(400, 'Invalid Vitest temporary directory setting');
    }
    if (command.junitTestReport !== undefined) {
      if (reporters || command.knownVitestFailures !== undefined || command.nodeTestBaseline !== undefined) {
        throw new ApiError(400, 'JUnit reports cannot be combined with another test reporter');
      }
      const report = object(command.junitTestReport);
      const directory = typeof report.directory === 'string' ? report.directory.replaceAll('\\', '/') : report.directory;
      const sourceDirectories = Array.isArray(report.sourceDirectories)
        ? report.sourceDirectories.map(path => typeof path === 'string' ? path.replaceAll('\\', '/') : path)
        : report.sourceDirectories;
      if (typeof directory !== 'string' || !isRepoPath(directory) || !Array.isArray(sourceDirectories)
        || !sourceDirectories.length || sourceDirectories.length > 10
        || sourceDirectories.some((path) => typeof path !== 'string' || !isRepoPath(path))) {
        throw new ApiError(400, 'Invalid JUnit report paths');
      }
      return { ...base, junitTestReport: { directory, sourceDirectories: sourceDirectories as string[] } };
    }
    if (command.knownVitestFailures !== undefined) {
      if (reporters !== 1 || command.nodeTestBaseline !== undefined) throw new ApiError(400, 'Invalid Vitest baseline');
      return { ...base, knownVitestFailures: knownFailures(command.knownVitestFailures),
        ...(command.vitestTmpfs ? { vitestTmpfs: true } : {}) };
    }
    if (reporters) throw new ApiError(400, 'Missing Vitest baseline');
    if (command.nodeTestBaseline === undefined) return base;
    const node = object(command.nodeTestBaseline);
    const directory = stringField(node, 'directory');
    if (!isRepoPath(directory)) throw new ApiError(400, 'Invalid Node test directory');
    return { ...base, nodeTestBaseline: { directory, failures: knownFailures(node.failures) } };
  });
  const { protectedPaths = [], allowNewTestsWithSourceChanges = false } = data;
  if (!Array.isArray(protectedPaths) || protectedPaths.some((path) => typeof path !== 'string' || !isRepoPath(path))
    || typeof allowNewTestsWithSourceChanges !== 'boolean') throw new ApiError(400, 'Invalid protected file rules');
  const { externalVerification } = data;
  if (externalVerification !== undefined && (!Array.isArray(externalVerification) || externalVerification.length > 20
    || externalVerification.some((item) => typeof item !== 'string' || !item.trim() || item.length > 1000))) {
    throw new ApiError(400, 'Invalid external verification checklist');
  }
  const { externalTestDirectories } = data;
  if (externalTestDirectories !== undefined && (!Array.isArray(externalTestDirectories) || externalTestDirectories.length > 20
    || !Array.isArray(externalVerification) || !externalVerification.length
    || externalTestDirectories.some((path) => typeof path !== 'string' || !isRepoPath(path)))) {
    throw new ApiError(400, 'Invalid external test source directories');
  }
  const links = data.pinnedDependencyLinks === undefined ? undefined : object(data.pinnedDependencyLinks);
  if (links && Object.entries(links).some(([path, target]) => !isPinnedDependencyLink(path, target))) {
    throw new ApiError(400, 'Invalid pinned dependency link');
  }
  const pinnedGitlinks = data.pinnedGitlinks === undefined ? undefined : object(data.pinnedGitlinks);
  if (pinnedGitlinks && Object.entries(pinnedGitlinks).some(([path, oid]) =>
    !isRepoPath(path) || path === '.gitmodules' || typeof oid !== 'string' || !/^[0-9a-f]{40}$/.test(oid))) {
    throw new ApiError(400, 'Invalid pinned gitlink');
  }
  const alwaysFullPaths = data.alwaysFullPaths === undefined ? undefined : pathPrefixList(data.alwaysFullPaths, 'alwaysFullPaths');
  let riskPaths: string[] | undefined;
  if (data.riskPaths !== undefined) {
    if (!Array.isArray(data.riskPaths) || data.riskPaths.length > 100
      || data.riskPaths.some((item) => typeof item !== 'string' || !item.trim() || item.length > 500 || item.includes('\0'))) {
      throw new ApiError(400, 'Invalid riskPaths');
    }
    riskPaths = data.riskPaths as string[];
  }
  let appendOnlyPaths: string[] | undefined;
  if (data.appendOnlyPaths !== undefined) {
    if (!Array.isArray(data.appendOnlyPaths) || data.appendOnlyPaths.length > 50
      || data.appendOnlyPaths.some((path) => typeof path !== 'string' || path.endsWith('/') || !isRepoPath(path))
      || new Set(data.appendOnlyPaths).size !== data.appendOnlyPaths.length) {
      throw new ApiError(400, 'Invalid appendOnlyPaths: expected unique repository-relative file paths');
    }
    appendOnlyPaths = data.appendOnlyPaths as string[];
  }
  let newTestRunners: NewTestRunner[] | undefined;
  if (data.newTestRunners !== undefined) {
    if (!Array.isArray(data.newTestRunners) || data.newTestRunners.length > 20) throw new ApiError(400, 'Invalid newTestRunners');
    newTestRunners = data.newTestRunners.map((item) => {
      const runner = typeof item === 'object' && item !== null && !Array.isArray(item)
        ? validateNewTestRunner(item as Record<string, unknown>) : undefined;
      if (!runner) {
        throw new ApiError(400, 'Invalid newTestRunners entry: pattern, file, cwd, timeoutMs or args (args must include a standalone "{files}")');
      }
      return runner;
    });
  }
  return { commands, protectedPaths: protectedPaths as string[], allowNewTestsWithSourceChanges,
    ...(appendOnlyPaths === undefined ? {} : { appendOnlyPaths }),
    ...(newTestRunners === undefined ? {} : { newTestRunners }),
    ...(riskPaths === undefined ? {} : { riskPaths }),
    ...(pinnedGitlinks === undefined ? {} : { pinnedGitlinks: pinnedGitlinks as Record<string, string> }),
    ...(links === undefined ? {} : { pinnedDependencyLinks: links as Record<string, string> }),
    ...(externalVerification === undefined ? {} : { externalVerification: externalVerification as string[] }),
    ...(externalTestDirectories === undefined ? {} : { externalTestDirectories: externalTestDirectories as string[] }),
    ...(alwaysFullPaths === undefined ? {} : { alwaysFullPaths }) };
}

function projectRoutes(input: unknown) {
  const data = object(input);
  return Object.fromEntries(['backend', 'test', 'frontend', 'research'].flatMap((category) => {
    if (category === 'research' && data.research === undefined) return [];
    const route = object(data[category]);
    return [[category, { provider: stringField(route, 'provider', 100),
      ...(route.model === undefined ? {} : { model: stringField(route, 'model', 100) }),
      ...(route.effort === undefined ? {} : { effort: stringField(route, 'effort', 100) }) }] as const];
  }));
}

function target(data: Record<string, unknown>) {
  const environment = stringField(data, 'execution_environment', 100);
  const repo = data.orca_repo == null ? null : stringField(data, 'orca_repo', 500);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(environment)
    || (repo && !/^(id|name):[^\r\n\0]+$/.test(repo)) || (environment !== 'wsl-local' && !repo)) {
    throw new ApiError(400, 'A remote target requires an environment and an id: or name: Orca repository selector');
  }
  return { environment, repo };
}

function projectRow(row: Record<string, unknown>) {
  return { ...row, contract: jsonColumn(row.contract), routes: jsonColumn(row.routes), autopilotPersisted: row.autopilotPersisted === 1 };
}

export interface SteerDispatchRequest {
  taskId: string;
  signalId: string;
  message: string;
  mode: 'follow_up' | 'steer';
  dispatchId: string;
  executionEnvironment: string;
}

export interface CancelDispatchRequest {
  taskId: string;
  dispatchId: string;
  executionEnvironment: string;
}

export interface KernelApiHooks {
  scratchRoot?: string;
  /** Called after a task is enqueued, for example to wake the autopilot immediately. */
  taskEnqueued?: () => void;
  decisionAnswered?: () => void;
  concurrencyUpdated?: () => void;
  /** Called after the persistent autopilot switch of a project changed, so the autopilot can pick it up at once. */
  autopilotUpdated?: () => void;
  /** Called by POST /api/autopilot/trigger to immediately wake the autopilot dispatch loop. */
  triggerAutopilot?: () => void;
  /** Optional provider of live scheduler occupancy and backpressure limits (e.g. from Autopilot's scheduler). */
  getSchedulerLimits?: () => SchedulerLimitsSnapshot;
  policyUpdated?: (policy: KernelPolicy) => void;
  deliverSteer?: (request: SteerDispatchRequest) => Promise<{ delivered: boolean; detail?: string }>;
  cancelDispatch?: (request: CancelDispatchRequest) => Promise<void>;
  projectOrigins?: ReadonlyMap<string, ProjectOrigin>;
}

export class KernelApiService {
  private readonly state: TaskStateMachine;
  private readonly autopilotProjects: ReadonlySet<string>;
  private readonly cancellingTasks = new Set<string>();
  private readonly terminalListCache = new Map<string, ListTaskDetails>();
  private readonly taskListSnapshots = new Map<string, TaskListSnapshot>();
  private taskListWatermark: TaskListWatermark | undefined;
  readonly policyStore: PolicyStore;
  readonly processRegistry: ProcessRegistry;
  private readonly runtimeMode: KernelRuntimeMode;

  constructor(private readonly ledger: Ledger, private readonly scheduler = new Scheduler(ledger),
    private readonly notify: () => void = () => {}, private readonly hooks: KernelApiHooks = {},
    autopilotProjects: readonly string[] = [], policyStore = new PolicyStore(), processRegistry = new ProcessRegistry(),
    runtimeMode: KernelRuntimeMode = detectRuntimeMode()) {
    migratePlanner(ledger);
    this.state = new TaskStateMachine(ledger);
    this.autopilotProjects = new Set(autopilotProjects);
    this.policyStore = policyStore;
    this.processRegistry = processRegistry;
    this.runtimeMode = runtimeMode;
  }

  /** Effective switch: the environment list united with the persistent database switch (autopilotPersisted / autopilot_enabled). */
  private autopilotEnabled(project: { id?: unknown; status?: unknown; autopilotPersisted?: unknown; autopilot_enabled?: unknown }): boolean {
    return typeof project.id === 'string' && project.status === 'active'
      && (this.autopilotProjects.has(project.id) || project.autopilotPersisted === 1 || project.autopilot_enabled === 1);
  }

  health() {
    const counts = this.ledger.db.prepare(`SELECT
      (SELECT COUNT(*) FROM tasks WHERE status IN ('claimed','running','verifying','merging')) AS activeTasks,
      (SELECT COUNT(*) FROM decision_cards WHERE status='open') AS pendingDecisions`).get();
    const activeProjects = this.ledger.db.prepare("SELECT id, status, execution_environment, orca_repo, autopilot_enabled FROM projects WHERE status = 'active' ORDER BY created_at,id").all();
    const autopilotProjects = activeProjects.filter((project) => this.autopilotEnabled(project)).map((project) => project.id);
    const planRequests = Object.fromEntries(statuses.map(status => [status, 0]));
    for (const { status, count } of this.ledger.db.prepare('SELECT status,count(*) AS count FROM plan_requests GROUP BY status').all()) {
      planRequests[String(status)] = Number(count);
    }
    const schedulerLimits = this.hooks.getSchedulerLimits?.() ?? this.scheduler.limits();
    const express = expressTasks(this.ledger.db, Date.now());
    const activeByProject: Record<string, number> = Object.create(null);
    for (const task of express) {
      if (task.active) activeByProject[task.projectId] = (activeByProject[task.projectId] ?? 0) + 1;
    }
    return { status: 'ok', runtimeMode: this.runtimeMode, platform: process.platform, planRequests, now: new Date().toISOString(),
      ...counts, autopilotProjects, projects: activeProjects, schedulerLimits, verifyLimits: verifyLimits(),
      outbox: this.ledger.outbox.summary(),
      expressLimits: { ...this.scheduler.express, reserved: express.length,
        active: express.filter(task => task.active).length, activeByProject } };
  }

  listOutbox(query: Record<string, string>) {
    const filter = query.status?.split(',').map(value => value.trim()) ?? outboxStatuses;
    if (filter.some(status => !outboxStatuses.includes(status))) throw new ApiError(400, 'Invalid status');
    const limit = Math.min(200, integer(query.limit ?? 50, 'limit', 1));
    return { summary: this.ledger.outbox.summary(), items: this.ledger.outbox.list(filter, limit) };
  }

  replayOutbox(id: number, data: Record<string, unknown> = {}) {
    return writeTransaction(this.ledger.db, () => {
      const row = this.ledger.db.prepare('SELECT status FROM notification_outbox WHERE id=?').get(id);
      if (!row) throw new ApiError(404, 'Notification not found');
      if (row.status !== 'dead') throw new ApiError(409, 'Only dead notifications can be replayed');
      return this.ledger.outbox.replay([id], 1, replayTargetOption(data));
    });
  }

  replayDead(data: Record<string, unknown>) {
    if (data.ids !== undefined && (!Array.isArray(data.ids)
      || data.ids.some(id => !Number.isSafeInteger(id) || id < 1))) throw new ApiError(400, 'Invalid ids');
    const limit = data.limit === undefined ? undefined : integer(data.limit, 'limit', 1);
    return this.ledger.outbox.replay(data.ids, limit, replayTargetOption(data));
  }

  triggerAutopilot(data: Record<string, unknown> = {}) {
    const reason = data.reason === undefined ? undefined : stringField(data, 'reason', 500).trim();
    const triggered = Boolean(this.hooks.triggerAutopilot);
    this.hooks.triggerAutopilot?.();
    return { ok: true, triggered, ...(reason ? { reason } : {}), now: new Date().toISOString() };
  }

  getProjectMemory(projectId: string) {
    if (!this.ledger.db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) throw new ApiError(404, 'Project not found');
    try { return readMemory(this.ledger.docsDir, projectId); }
    catch { throw new ApiError(404, 'Project memory unavailable'); }
  }

  submitRequest(data: Record<string, unknown>) {
    const projectId = stringField(data, 'projectId', 200);
    const prompt = stringField(data, 'prompt', 16000);
    const mode = data.mode === undefined ? 'auto' : data.mode;
    if (mode !== 'auto' && mode !== 'grill') throw new ApiError(400, 'Invalid mode');
    const maxRounds = integer(data.maxRounds ?? 5, 'maxRounds', mode === 'grill' ? 2 : 1, 20);
    const baseRef = this.validateBaseRef(projectId, data.baseRef);
    const explicitAttachments = validateAttachmentsInput(data.attachments);
    const attachments = explicitAttachments ?? extractPromptMediaAttachments(prompt);
    const ownerVerbatim = validateOwnerVerbatimInput(data.ownerVerbatim) ?? prompt.trim().slice(0, MAX_OWNER_VERBATIM_LENGTH);
    const id = randomUUID();
    const now = Date.now();
    const result = writeTransaction(this.ledger.db, () => {
      if (!this.ledger.db.prepare("SELECT 1 FROM projects WHERE id=? AND status='active'").get(projectId)) {
        throw new ApiError(404, 'Active project not found');
      }
      this.ledger.db.prepare(`INSERT INTO plan_requests(id,project_id,prompt,mode,max_rounds,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?)`).run(id, projectId, prompt, mode, maxRounds, now, now);
      requestEvent(this.ledger, id, now, 'request.submitted', {
        projectId,
        mode,
        maxRounds,
        ...fullVerifyFlag(data.forceFullVerify),
        ...(baseRef ? { baseRef } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(ownerVerbatim ? { ownerVerbatim } : {}),
      });
      return this.getRequest(id);
    });
    this.notify();
    this.hooks.taskEnqueued?.();
    return result;
  }

  getRequest(id: string) {
    const row = this.ledger.db.prepare(`SELECT ${requestFields} FROM plan_requests WHERE id=?`).get(id);
    if (!row) throw new ApiError(404, 'Request not found');
    return requestRow(row);
  }

  listRequests(data: Record<string, unknown>) {
    const project = data.projectId === undefined ? null : stringField(data, 'projectId', 200);
    const status = data.status === undefined ? null : stringField(data, 'status');
    if (status && !statuses.includes(status)) throw new ApiError(400, 'Invalid request status');
    return this.ledger.db.prepare(`SELECT ${requestFields} FROM plan_requests WHERE (? IS NULL OR project_id=?)
      AND (? IS NULL OR status=?) ORDER BY created_at DESC,rowid DESC LIMIT ?`)
      .all(project, project, status, status, integer(data.limit ?? 100, 'limit', 1, 1000)).map(requestRow);
  }

  cancelRequest(id: string) {
    const now = Date.now();
    const result = writeTransaction(this.ledger.db, () => {
      const request = this.getRequest(id);
      const row = this.ledger.db.prepare(`UPDATE plan_requests SET status='cancelled',lease_owner=NULL,lease_expires_at=NULL,
        updated_at=? WHERE id=? AND status IN ('queued','planning','needs_clarification') RETURNING decision_card_id`).get(now, id);
      if (!row) {
        if (request.status === 'cancelled') return request;
        throw new ApiError(409, 'Request already settled');
      }
      if (row.decision_card_id) {
        this.ledger.db.prepare("UPDATE decision_cards SET status='superseded' WHERE id=? AND status='open'").run(row.decision_card_id);
        this.ledger.appendEvent({ ts: now, entityType: 'decision', entityId: String(row.decision_card_id),
          eventType: 'decision.superseded', payload: { requestId: id, reason: 'request_cancelled' } });
      }
      requestEvent(this.ledger, id, now, 'request.cancelled', {});
      return this.getRequest(id);
    });
    this.notify();
    this.hooks.taskEnqueued?.();
    return result;
  }

  listProjects() {
    return this.ledger.db.prepare(`SELECT ${projectFields} FROM projects ORDER BY created_at,id`).all()
      .map((project) => ({ ...projectRow(project), autopilotEnabled: this.autopilotEnabled(project) }));
  }

  registerProject(data: Record<string, unknown>) {
    const id = data.id === undefined ? randomUUID() : stringField(data, 'id', 200);
    const repoPath = stringField(data, 'repoPath');
    const workflow = (() => {
      try { return loadWorkflowMd(repoPath); } catch { return { found: false, path: null, config: {}, promptBody: '' }; }
    })();
    const fallbackName = data.id !== undefined ? id : (basename(repoPath.replace(/[\\/]+$/, '')) || id);
    const name = data.name === undefined ? fallbackName : stringField(data, 'name', 500);
    const defaultBranch = data.defaultBranch === undefined ? 'main' : stringField(data, 'defaultBranch', 500);
    const verifyCommand = data.verifyCommand === undefined
      ? (workflow.config.hooks?.verify ?? 'none')
      : stringField(data, 'verifyCommand');
    const derivedContract = data.contract !== undefined
      ? acceptanceContract(data.contract)
      : (workflow.found && workflow.config.riskPaths?.length
          ? { commands: [], riskPaths: workflow.config.riskPaths }
          : null);
    const contract = derivedContract === null ? null : JSON.stringify(derivedContract);
    const routes = data.routes === undefined ? null : JSON.stringify(projectRoutes(data.routes));
    const pilotSince = data.pilotSince === undefined ? null : stringField(data, 'pilotSince', 10);
    if (pilotSince !== null && (!/^\d{4}-\d{2}-\d{2}$/.test(pilotSince) || !Number.isFinite(Date.parse(pilotSince))
      || new Date(pilotSince).toISOString().slice(0, 10) !== pilotSince)) throw new ApiError(400, 'Invalid pilotSince date');
    const defaultEnv = this.runtimeMode === 'windows-native' && data.execution_environment === undefined && data.orca_repo === undefined
      ? 'wsl-local'
      : 'wsl-local';
    const { environment, repo } = target({ execution_environment: defaultEnv, ...data });
    const defaultConcurrency = workflow.config.concurrency ?? this.policyStore.get().defaultProjectConcurrency;
    const maxConcurrency = integer(data.maxConcurrency ?? defaultConcurrency, 'maxConcurrency', 1, 24);
    const now = Date.now();
    const result = writeTransaction(this.ledger.db, () => {
      if (this.ledger.db.prepare('SELECT 1 FROM projects WHERE id=?').get(id)) throw new ApiError(409, 'Project already exists');
      const project = this.ledger.db.prepare(`INSERT INTO projects
        (id,name,repo_path,default_branch,verify_command,max_concurrency,created_at,updated_at,contract_json,routes_json,pilot_since,execution_environment,orca_repo)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING ${projectFields}`).get(id, name, repoPath, defaultBranch, verifyCommand, maxConcurrency,
          now, now, contract, routes, pilotSince, environment, repo)!;
      this.ledger.appendEvent({ ts: now, entityType: 'project', entityId: id, eventType: 'project.registered',
        payload: { name, execution_environment: environment, orca_repo: repo, workflowMdFound: workflow.found } });
      return projectRow(project);
    });
    if (workflow.config.rules?.length) {
      for (const rule of workflow.config.rules) {
        appendProjectRule(this.ledger, id, { rule, nowMs: now });
      }
    }
    this.notify();
    return result;
  }

  listProjectRules(projectId: string) {
    if (!this.ledger.db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) throw new ApiError(404, 'Project not found');
    return listProjectRules(this.ledger.db, projectId);
  }

  appendProjectRule(projectId: string, data: Record<string, unknown>) {
    if (!this.ledger.db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) throw new ApiError(404, 'Project not found');
    const rule = stringField(data, 'rule', 2000);
    const sourceTaskId = data.sourceTaskId === undefined || data.sourceTaskId === null
      ? null : stringField(data, 'sourceTaskId', 200);
    if (sourceTaskId && !this.ledger.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(sourceTaskId)) {
      throw new ApiError(404, 'Source task not found');
    }
    const result = appendProjectRule(this.ledger, projectId, { rule, sourceTaskId, nowMs: Date.now() });
    this.notify();
    return result;
  }

  deleteProjectRule(projectId: string, ruleId: string) {
    if (!this.ledger.db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) throw new ApiError(404, 'Project not found');
    const result = deleteProjectRule(this.ledger, projectId, ruleId, Date.now());
    if (!result.deleted) throw new ApiError(404, 'Rule not found');
    this.notify();
    return result;
  }

  async listFileCollisions(filter: Record<string, unknown> = {}) {
    const projectId = filter.projectId === undefined ? undefined : stringField(filter, 'projectId', 200);
    if (projectId && !this.ledger.db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) {
      throw new ApiError(404, 'Project not found');
    }
    return detectWorktreeFileCollisions(this.ledger, { ...(projectId ? { projectId } : {}) });
  }

  setProjectConcurrency(id: string, data: Record<string, unknown>, wake = true) {
    if (typeof data.maxConcurrency !== 'number') throw new ApiError(400, 'Invalid maxConcurrency');
    const maxConcurrency = integer(data.maxConcurrency, 'maxConcurrency', 1, 24);
    const result = writeTransaction(this.ledger.db, () => {
      const previous = this.ledger.db.prepare('SELECT max_concurrency FROM projects WHERE id=?').get(id);
      if (!previous) throw new ApiError(404, 'Project not found');
      const now = Date.now();
      this.ledger.db.prepare('UPDATE projects SET max_concurrency=?, updated_at=? WHERE id=?').run(maxConcurrency, now, id);
      const payload = { previousMaxConcurrency: Number(previous.max_concurrency), maxConcurrency };
      this.ledger.appendEvent({ ts: now, entityType: 'project', entityId: id, eventType: 'project.concurrency_updated', payload });
      return { projectId: id, ...payload };
    });
    if (wake) {
      this.notify();
      this.hooks.concurrencyUpdated?.();
    }
    return result;
  }

  patchProject(id: string, data: Record<string, unknown>) {
    const keys = Object.keys(data);
    if (!keys.length || keys.some((key) => key !== 'maxConcurrency' && key !== 'autopilotEnabled')) {
      throw new ApiError(400, 'Expected maxConcurrency or autopilotEnabled');
    }
    const result = writeTransaction(this.ledger.db, () => {
      if ('maxConcurrency' in data) this.setProjectConcurrency(id, data, false);
      if ('autopilotEnabled' in data) this.setProjectAutopilot(id, { enabled: data.autopilotEnabled }, false);
      const project = this.ledger.db.prepare(`SELECT ${projectFields} FROM projects WHERE id=?`).get(id)!;
      return { ...projectRow(project), autopilotEnabled: this.autopilotEnabled(project) };
    });
    this.notify();
    if ('maxConcurrency' in data) this.hooks.concurrencyUpdated?.();
    if ('autopilotEnabled' in data) this.hooks.autopilotUpdated?.();
    return result;
  }

  /** Persistently switches the autopilot for one project. The scheduler reads it on every pass, so no restart is needed. */
  setProjectAutopilot(id: string, data: Record<string, unknown>, wake = true) {
    if (typeof data.enabled !== 'boolean') throw new ApiError(400, 'Invalid enabled');
    const enabled = data.enabled;
    const result = writeTransaction(this.ledger.db, () => {
      const previous = this.ledger.db.prepare('SELECT autopilot_enabled, status FROM projects WHERE id=?').get(id);
      if (!previous) throw new ApiError(404, 'Project not found');
      const now = Date.now();
      this.ledger.db.prepare('UPDATE projects SET autopilot_enabled=?, updated_at=? WHERE id=?').run(enabled ? 1 : 0, now, id);
      const payload = { previousEnabled: previous.autopilot_enabled === 1, enabled };
      this.ledger.appendEvent({ ts: now, entityType: 'project', entityId: id, eventType: 'project.autopilot_updated', payload });
      const effective = this.autopilotEnabled({ id, status: previous.status, autopilotPersisted: enabled ? 1 : 0 });
      return { projectId: id, ...payload, autopilotEnabled: effective, fromEnvironment: this.autopilotProjects.has(id) };
    });
    if (wake) {
      this.notify();
      this.hooks.autopilotUpdated?.();
    }
    return result;
  }

  /** Removes a project that never had any work. Projects with tasks, requests, decisions or allocations are kept for audit. */
  deleteProject(id: string) {
    const result = writeTransaction(this.ledger.db, () => {
      if (!this.ledger.db.prepare('SELECT 1 FROM projects WHERE id=?').get(id)) throw new ApiError(404, 'Project not found');
      for (const table of ['tasks', 'plan_requests', 'decision_cards', 'resource_allocations']) {
        if (this.ledger.db.prepare(`SELECT 1 FROM ${table} WHERE project_id=?`).get(id)) {
          throw new ApiError(409, 'Project has recorded work and cannot be deleted');
        }
      }
      const rules = this.ledger.db.prepare('DELETE FROM project_rules WHERE project_id=?').run(id).changes;
      this.ledger.db.prepare('DELETE FROM projects WHERE id=?').run(id);
      const payload = { removedRules: Number(rules) };
      this.ledger.appendEvent({ ts: Date.now(), entityType: 'project', entityId: id, eventType: 'project.deleted', payload });
      return { projectId: id, deleted: true, ...payload };
    });
    this.notify();
    this.hooks.autopilotUpdated?.();
    return result;
  }

  updateProjectTarget(id: string, data: Record<string, unknown>) {
    const { environment, repo } = target(data);
    const result = writeTransaction(this.ledger.db, () => {
      const now = Date.now();
      const row = this.ledger.db.prepare(`UPDATE projects SET execution_environment=?,orca_repo=?,updated_at=? WHERE id=?
        RETURNING ${projectFields}`).get(environment, repo, now, id);
      if (!row) throw new ApiError(404, 'Project not found');
      this.ledger.appendEvent({ ts: now, entityType: 'project', entityId: id, eventType: 'project.target_updated',
        payload: { execution_environment: environment, orca_repo: repo } });
      return projectRow(row);
    });
    this.notify();
    return result;
  }

  updateProjectContract(id: string, data: Record<string, unknown>) {
    const contract = acceptanceContract(data.contract);
    const verifyCommand = stringField(data, 'verifyCommand');
    const reason = data.reason === undefined ? undefined : stringField(data, 'reason', 4000).trim();
    let approval: { by: string; reason: string } | undefined;
    if (data.approval !== undefined) {
      const input = object(data.approval);
      approval = { by: stringField(input, 'by', 200).trim(), reason: stringField(input, 'reason', 4000).trim() };
    }
    const now = Date.now();
    const result = writeTransaction(this.ledger.db, () => {
      const previous = this.ledger.db.prepare('SELECT contract_json,verify_command FROM projects WHERE id=?').get(id);
      if (!previous) throw new ApiError(404, 'Project not found');
      const oldJson = typeof previous.contract_json === 'string' ? previous.contract_json : undefined;
      const old = oldJson === undefined ? undefined : JSON.parse(oldJson) as AcceptanceContract;
      const hasKnownFailurePolicy = (value: AcceptanceContract | undefined) =>
        value?.commands.some((command) => command.knownVitestFailures !== undefined || command.nodeTestBaseline !== undefined);
      const baselineChanged = Boolean(hasKnownFailurePolicy(old) || hasKnownFailurePolicy(contract))
        && (previous.verify_command !== verifyCommand || !isDeepStrictEqual(old?.commands, contract.commands));
      if (baselineChanged && !approval) {
        throw new ApiError(409,
          'Project contract revisions with a test baseline require a separate approval: resubmit with approval: { by, reason }');
      }
      const row = this.ledger.db.prepare(`UPDATE projects SET contract_json=?,verify_command=?,updated_at=? WHERE id=?
        RETURNING ${projectFields}`).get(JSON.stringify(contract), verifyCommand, now, id)!;
      this.ledger.appendEvent({ ts: now, entityType: 'project', entityId: id, eventType: 'project.contract_updated',
        payload: { verifyCommand, ...(reason ? { reason } : {}), ...(approval ? { approval } : {}) } });
      if (approval) {
        const fields = (value: AcceptanceContract | undefined) => (value ?? {}) as unknown as Record<string, unknown>;
        const before = fields(old);
        const after = fields(contract);
        const changedFields = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
          .filter((field) => !isDeepStrictEqual(before[field], after[field]));
        if (previous.verify_command !== verifyCommand) changedFields.push('verifyCommand');
        this.ledger.appendEvent({ ts: now, entityType: 'project', entityId: id, eventType: 'project.contract_approved',
          payload: { approvedBy: approval.by, reason: approval.reason, baselineChanged, changedFields,
            previousContractSha256: oldJson === undefined ? null : createHash('sha256').update(oldJson).digest('hex'),
            contractSha256: createHash('sha256').update(JSON.stringify(contract)).digest('hex') } });
      }
      return projectRow(row);
    });
    this.notify();
    return result;
  }

  private enrichTaskDag(task: Record<string, unknown>) {
    return taskDagFields(task.status, evaluateTaskDependencies(this.ledger.db, String(task.id)));
  }

  getTask(id: string) {
    const task = this.ledger.db.prepare(`SELECT ${taskFields} FROM tasks WHERE id=?`).get(id);
    if (!task) throw new ApiError(404, 'Task not found');
    const edges = listTaskEdges(this.ledger.db, id);
    return {
      ...task,
      spec: jsonColumn(task.spec),
      verdictEvidence: jsonColumn(task.verdictEvidence),
      executionHealth: readExecutionHealth(this.ledger, id),
      ...this.enrichTaskDag(task),
      ...(edges.incoming.length || edges.outgoing.length ? { edges } : {}),
    };
  }

  private readTaskListWatermark(): TaskListWatermark | undefined {
    const db = this.ledger.db;
    // A rollback does not rewind total_changes(), so never cache transaction-local reads.
    if (db.isTransaction) return undefined;
    if (db.isTransaction === undefined) {
      // Node 22.13–22.15 do not expose DatabaseSync.isTransaction.
      try {
        db.exec('BEGIN');
      } catch (error) {
        if (error instanceof Error && error.message.includes('cannot start a transaction within a transaction')) return undefined;
        throw error;
      }
      db.exec('ROLLBACK');
    }
    return {
      totalChanges: Number(db.prepare('SELECT total_changes() AS tc').get()!.tc),
      dataVersion: Number(db.prepare('PRAGMA data_version').get()!.data_version),
    };
  }

  listTasks(filter: Record<string, unknown>): ListedTask[] {
    const status = filter.status === undefined ? null : stringField(filter, 'status');
    if (status !== null && !TASK_STATUSES.some((value) => value === status)) throw new ApiError(400, 'Invalid task status');
    const projectId = filter.projectId === undefined ? null : stringField(filter, 'projectId', 200);
    const limit = filter.limit === undefined ? null : integer(filter.limit, 'limit', 1, 500);
    const compact = filter.compact === undefined ? false : booleanFlag(filter.compact, 'compact');
    const filterKey = JSON.stringify([status, projectId, limit, compact]);
    const watermark = this.readTaskListWatermark();
    if (watermark) {
      const previous = this.taskListWatermark;
      if (previous?.totalChanges !== watermark.totalChanges || previous.dataVersion !== watermark.dataVersion) {
        this.terminalListCache.clear();
        this.taskListSnapshots.clear();
        this.taskListWatermark = watermark;
      }
      const cached = this.taskListSnapshots.get(filterKey);
      if (cached?.totalChanges === watermark.totalChanges && cached.dataVersion === watermark.dataVersion) {
        return structuredClone(cached.result);
      }
    }
    // Reconciliation can still update the health of an unsettled terminal execution.
    const sql = `SELECT ${taskMetadataFields},${taskHistoryFields},fencing_token AS fencingToken,lease_owner AS leaseOwner,
      CASE WHEN status IN ('done','failed','cancelled') AND lease_owner IS NULL THEN NOT EXISTS (
        SELECT 1 FROM executions e WHERE e.task_id=tasks.id AND e.fencing_token=tasks.fencing_token-1
          AND e.status IN ('starting','running')
      ) ELSE 0 END AS cacheable
      FROM tasks WHERE (? IS NULL OR status=?) AND (? IS NULL OR project_id=?)
      ORDER BY priority DESC,queue_order,created_at,id${limit === null ? '' : ' LIMIT ?'}`;
    const rows = limit === null
      ? this.ledger.db.prepare(sql).all(status, status, projectId, projectId)
      : this.ledger.db.prepare(sql).all(status, status, projectId, projectId, limit);
    const pendingIds: string[] = [];
    const tasks = rows.map(({ fencingToken, cacheable, leaseOwner, ...task }) => {
      const id = String(task.id);
      const cacheKey = watermark && cacheable
        ? `${id}:${task.status}:${fencingToken}:${task.updatedAt}:${compact ? 'c' : 'f'}` : null;
      const cached = cacheKey === null ? undefined : this.terminalListCache.get(cacheKey);
      if (!cached) pendingIds.push(id);
      return { task, id, cacheKey, cached };
    });
    const evidenceByTask = new Map<string, unknown>();
    for (let offset = 0; offset < pendingIds.length; offset += 500) {
      const ids = pendingIds.slice(offset, offset + 500);
      const evidenceRows = this.ledger.db.prepare(`SELECT id, verdict_evidence_json FROM tasks
        WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
      for (const row of evidenceRows) evidenceByTask.set(String(row.id), row.verdict_evidence_json);
    }
    const dependencies = tasks.length ? evaluateTaskDependenciesBatch(this.ledger.db, tasks.map(({ id }) => id)) : null;
    const result = tasks.map(({ task, id, cacheKey, cached }) => {
      let details = cached;
      if (!details) {
        const evidence = jsonColumn(evidenceByTask.get(id));
        details = {
          spec: jsonColumn(task.spec),
          verdictEvidence: compact ? null : projectListVerdictEvidence(evidence),
          ...(compact ? { verdictSummary: summarizeVerdictEvidence(evidence) } : {}),
          executionHealth: readExecutionHealth(this.ledger, id),
        };
        if (cacheKey !== null) {
          if (this.terminalListCache.size >= terminalListCacheLimit) {
            this.terminalListCache.delete(this.terminalListCache.keys().next().value!);
          }
          this.terminalListCache.set(cacheKey, details);
        }
      }
      // Service callers may mutate returned data without affecting the cache.
      return { ...task, id, status: String(task.status), ...(cacheKey === null ? details : structuredClone(details)),
        ...taskDagFields(task.status, dependencies?.get(id)) };
    });
    if (watermark && rows.every((row) => row.status !== 'running' && row.leaseOwner === null)) {
      if (this.taskListSnapshots.size >= taskListSnapshotLimit) {
        this.taskListSnapshots.delete(this.taskListSnapshots.keys().next().value!);
      }
      this.taskListSnapshots.set(filterKey, { ...watermark, result: structuredClone(result) });
    }
    return result;
  }

  private validateBaseRef(projectId: string, value: unknown, workspaceKind?: WorkspaceKind): string | undefined {
    if (value === undefined) return undefined;
    if (!isTaskBaseRef(value)) throw new ApiError(400, 'Invalid baseRef');
    if (workspaceKind === 'scratch') throw new ApiError(400, 'baseRef requires a Git worktree');
    const project = this.ledger.db.prepare('SELECT repo_path FROM projects WHERE id=?').get(projectId);
    if (!project) throw new ApiError(404, 'Project not found');
    const repo = String(project.repo_path);
    try {
      checkTaskBaseRef(new KernelGit(repo), repo, value, this.hooks.projectOrigins?.get(projectId));
    } catch {
      throw new ApiError(400, `Could not resolve baseRef ${value} to a commit`);
    }
    return value;
  }

  private normalizeTaskSpecInput(data: Record<string, unknown>, projectId: string, waveRole?: 'intermediate' | 'join',
    defaultBaseRef?: string, defaults?: { attachments?: readonly string[]; ownerVerbatim?: string; forceFullVerify?: boolean }): {
    specJson: string;
    dependsOn: string[];
    joinPolicy: JoinPolicy;
  } {
    const rawSpec = data.spec !== null && typeof data.spec === 'object' && !Array.isArray(data.spec)
      ? { ...(data.spec as Record<string, unknown>) }
      : data.spec === undefined ? {} : data.spec;
    if (data.allowedProtectedFiles !== undefined || (rawSpec && typeof rawSpec === 'object' && 'allowedProtectedFiles' in rawSpec)) {
      throw new ApiError(400, 'Use allow_protected_files with a reason after enqueue');
    }
    // Lane admission uses the top-level API fields and is never inherited by fanout.
    if (rawSpec && typeof rawSpec === 'object' && !Array.isArray(rawSpec)) {
      delete (rawSpec as Record<string, unknown>).lane;
    }

    let workflowMode: WorkflowMode | undefined;
    const rawWorkflowMode = data.workflowMode ?? (rawSpec && typeof rawSpec === 'object' && !Array.isArray(rawSpec)
      ? (rawSpec as Record<string, unknown>).workflowMode : undefined);
    if (rawWorkflowMode !== undefined) {
      if (!isWorkflowMode(rawWorkflowMode)) throw new ApiError(400, 'Invalid workflowMode');
      workflowMode = rawWorkflowMode;
    }

    let workspaceKind: WorkspaceKind | undefined;
    const rawWorkspaceKind = data.workspaceKind ?? (rawSpec && typeof rawSpec === 'object' && !Array.isArray(rawSpec)
      ? (rawSpec as Record<string, unknown>).workspaceKind : undefined);
    if (rawWorkspaceKind !== undefined) {
      if (!isWorkspaceKind(rawWorkspaceKind)) throw new ApiError(400, 'Invalid workspaceKind');
      workspaceKind = rawWorkspaceKind;
    } else if (projectId === ADHOC_PROJECT_ID) {
      workspaceKind = 'scratch';
    }
    const specBaseRef = rawSpec !== null && typeof rawSpec === 'object' && !Array.isArray(rawSpec)
      ? (rawSpec as Record<string, unknown>).baseRef : undefined;
    const baseRef = this.validateBaseRef(projectId, data.baseRef !== undefined ? data.baseRef
      : specBaseRef !== undefined ? specBaseRef : defaultBaseRef, workspaceKind);
    if (baseRef && (rawSpec === null || typeof rawSpec !== 'object' || Array.isArray(rawSpec))) {
      throw new ApiError(400, 'baseRef requires an object spec');
    }

    const rawCwd = data.cwd ?? (rawSpec && typeof rawSpec === 'object' && !Array.isArray(rawSpec)
      ? (rawSpec as Record<string, unknown>).cwd : undefined);
    let cwd: string | undefined;
    if (rawCwd !== undefined) {
      if (typeof rawCwd !== 'string' || !rawCwd.trim() || rawCwd.length > 2000 || rawCwd.includes('\0')) {
        throw new ApiError(400, 'Invalid cwd');
      }
      cwd = rawCwd.trim();
    }

    const rawOnUpstreamFailure = data.onUpstreamFailure ?? (rawSpec && typeof rawSpec === 'object' && !Array.isArray(rawSpec)
      ? (rawSpec as Record<string, unknown>).onUpstreamFailure : undefined);
    let onUpstreamFailure: 'cancel' | 'block' | undefined;
    if (rawOnUpstreamFailure !== undefined) {
      if (rawOnUpstreamFailure !== 'cancel' && rawOnUpstreamFailure !== 'block') {
        throw new ApiError(400, 'Invalid onUpstreamFailure');
      }
      onUpstreamFailure = rawOnUpstreamFailure;
    }

    let normalizedSpec: unknown = rawSpec;
    const hasTopLevelStructured = data.forceFullVerify !== undefined || defaults?.forceFullVerify !== undefined
      || data.attachments !== undefined || data.ownerVerbatim !== undefined
      || Boolean(defaults?.attachments?.length) || Boolean(defaults?.ownerVerbatim);
    if ((data.ownedPaths !== undefined || data.resourceLock !== undefined || data.resourceLocks !== undefined || hasTopLevelStructured)
      && (rawSpec === null || typeof rawSpec !== 'object' || Array.isArray(rawSpec))) {
      throw new ApiError(400, 'Task resource declarations require an object spec');
    }
    if (rawSpec !== null && typeof rawSpec === 'object' && !Array.isArray(rawSpec)) {
      const specRecord = { ...(rawSpec as Record<string, unknown>) };
      const profile = data.executionProfile ?? specRecord.executionProfile;
      if (profile !== undefined) {
        if (profile !== 'standard' && profile !== 'readonly_fast') throw new ApiError(400, 'Invalid executionProfile');
        specRecord.executionProfile = profile;
      }
      Object.assign(specRecord, fullVerifyFlag(defaults?.forceFullVerify, data.forceFullVerify, specRecord.forceFullVerify));
      const topAttachments = validateAttachmentsInput(data.attachments);
      const specAttachments = validateAttachmentsInput(specRecord.attachments);
      const mergedAttachments = [...new Set([
        ...(defaults?.attachments ?? []),
        ...(specAttachments ?? []),
        ...(topAttachments ?? []),
      ])];
      if (mergedAttachments.length > MAX_ATTACHMENTS) {
        throw new ApiError(400, 'Invalid attachments');
      }
      if (mergedAttachments.length) specRecord.attachments = mergedAttachments;
      else if (data.attachments !== undefined || specRecord.attachments !== undefined) delete specRecord.attachments;
      const topOwnerVerbatim = validateOwnerVerbatimInput(data.ownerVerbatim);
      const specOwnerVerbatim = validateOwnerVerbatimInput(specRecord.ownerVerbatim);
      const resolvedOwnerVerbatim = topOwnerVerbatim ?? specOwnerVerbatim ?? defaults?.ownerVerbatim;
      if (resolvedOwnerVerbatim !== undefined) specRecord.ownerVerbatim = resolvedOwnerVerbatim;
      if (baseRef) specRecord.baseRef = baseRef;
      if (waveRole) specRecord.waveRole = waveRole;
      else delete specRecord.waveRole;
      if (waveRole === 'join') workflowMode ??= 'v2_guarded';
      if (projectId === ADHOC_PROJECT_ID && workflowMode === undefined) {
        workflowMode = 'v0_direct';
      }
      if (workflowMode !== undefined) {
        specRecord.workflowMode = workflowMode;
        specRecord.verifyProfile = workflowModeToVerifyProfile(workflowMode);
      }
      const rawProfile = data.verifyProfile ?? (rawSpec as Record<string, unknown>).verifyProfile;
      if (waveRole || (!workflowMode && rawProfile !== undefined)) {
        const candidate = rawProfile ?? (waveRole === 'intermediate' ? 'fast' : 'standard');
        const verifyProfile: VerifyProfile = candidate === 'fast' ? 'fast' : 'standard';
        specRecord.verifyProfile = verifyProfile;
      }
      if (workspaceKind !== undefined) specRecord.workspaceKind = workspaceKind;
      if (cwd !== undefined) specRecord.cwd = cwd;
      if (onUpstreamFailure !== undefined) specRecord.onUpstreamFailure = onUpstreamFailure;
      const paths = data.ownedPaths ?? specRecord.ownedPaths;
      if (paths !== undefined) {
        if (!Array.isArray(paths) || paths.length > 100) throw new ApiError(400, 'Invalid ownedPaths');
        specRecord.ownedPaths = [...new Set(paths.map((path: unknown) => {
          if (typeof path !== 'string' || path.length > 1000) throw new ApiError(400, 'Invalid ownedPaths');
          const clean = path.trim().replaceAll('\\', '/').replace(/\/+$/, '');
          if (!clean || clean.split('/').some((part) => !part || part === '.' || part === '..') || /[:*?\x00-\x1f]/.test(clean)) {
            throw new ApiError(400, 'ownedPaths must contain relative file or directory paths');
          }
          return clean;
        }))];
      }
      const resourceLock = data.resourceLock ?? specRecord.resourceLock;
      if (resourceLock !== undefined) {
        if (typeof resourceLock !== 'string' || !/^[\w.-]+:[\w./-]+$/.test(resourceLock) || resourceLock.length > 200) {
          throw new ApiError(400, 'Invalid resourceLock (expected namespace:name)');
        }
        specRecord.resourceLock = resourceLock.toLowerCase();
      }
      const resourceLocks = data.resourceLocks ?? specRecord.resourceLocks;
      if (resourceLocks !== undefined) {
        if (!Array.isArray(resourceLocks) || resourceLocks.length > 20) {
          throw new ApiError(400, 'Invalid resourceLocks');
        }
        specRecord.resourceLocks = [...new Set(resourceLocks.map((lock: unknown) => {
          if (typeof lock !== 'string' || !/^[\w.-]+:[\w./-]+$/.test(lock.trim()) || lock.trim().length > 200) {
            throw new ApiError(400, 'Invalid resourceLocks (expected namespace:name)');
          }
          return lock.trim().toLowerCase();
        }))];
      }
      normalizedSpec = specRecord;
    }

    let dependsOn: string[] = [];
    if (data.dependsOn !== undefined) {
      if (!Array.isArray(data.dependsOn) || data.dependsOn.length > 50
        || data.dependsOn.some((dep) => typeof dep !== 'string' || !dep.trim() || dep.length > 200 || dep.includes('\0'))) {
        throw new ApiError(400, 'Invalid dependsOn');
      }
      dependsOn = [...new Set(data.dependsOn.map((dep) => dep.trim()))];
    }

    const rawJoinPolicy = data.joinPolicy ?? 'all';
    if (typeof rawJoinPolicy !== 'string' || !(JOIN_POLICIES as readonly string[]).includes(rawJoinPolicy)) {
      throw new ApiError(400, 'Invalid joinPolicy');
    }

    return {
      specJson: JSON.stringify(normalizedSpec ?? {}),
      dependsOn,
      joinPolicy: rawJoinPolicy as JoinPolicy,
    };
  }

  private admitTaskLane(id: string, projectId: string, data: Record<string, unknown>, priority: number | undefined,
    now: number, current: TaskLane = 'normal', excluded: readonly string[] = []) {
    const explicit = data.lane;
    if (explicit !== undefined && explicit !== 'normal' && explicit !== 'express') throw new ApiError(400, 'Invalid lane');
    const demote = data.demoteActiveExpress === undefined ? false : booleanFlag(data.demoteActiveExpress, 'demoteActiveExpress');
    const { maxGlobal, maxPerProject, autoPriority } = this.scheduler.express;
    const automatic = explicit === undefined && autoPriority > 0 && priority !== undefined && priority >= autoPriority;
    const lane: TaskLane = explicit ?? (automatic ? 'express' : current);
    const demotedExpressTaskIds: string[] = [];
    if (lane === 'normal' || (current === 'express' && explicit === undefined)) {
      return { lane, demotedExpressTaskIds };
    }

    const existing = expressTasks(this.ledger.db, now).filter(task => task.id !== id);
    const sameProject = existing.filter(task => task.projectId === projectId);
    const required = Math.max(0, existing.length + 1 - maxGlobal, sameProject.length + 1 - maxPerProject);
    const replaceable = sameProject.filter(task => !excluded.includes(task.id));
    if (maxGlobal && maxPerProject && (required === 0 || (demote && replaceable.length >= required))) {
      for (const task of replaceable.slice(0, required)) {
        this.state.setTaskLane(task.id, 'normal', now, id);
        demotedExpressTaskIds.push(task.id);
      }
      return { lane, demotedExpressTaskIds };
    }
    if (automatic) return { lane: current, laneWarning: 'express_slot_busy', demotedExpressTaskIds };
    throw new ApiError(409, 'express_slot_busy', {
      code: 'express_slot_busy',
      activeExpressTasks: (existing.length >= maxGlobal ? existing : sameProject)
        .map(({ id, projectId, title, status }) => ({ id, projectId, title, status })),
    });
  }

  enqueueTask(data: Record<string, unknown>) {
    const id = data.id === undefined ? randomUUID() : stringField(data, 'id', 200);
    const rawSupersedes = data.supersedesTaskIds;
    if (rawSupersedes !== undefined && (!Array.isArray(rawSupersedes) || rawSupersedes.some((value) => typeof value !== 'string'))) {
      throw new ApiError(400, 'Invalid supersedesTaskIds');
    }
    const supersedes = [...new Set<string>(rawSupersedes ?? [])].filter((oldId) => oldId.trim() && oldId !== id);
    const reason = `superseded_by:${id}`;
    const superseded = new Set<string>();
    const active: string[] = [];
    const projectId = data.projectId === undefined ? ADHOC_PROJECT_ID : stringField(data, 'projectId', 200);
    const title = stringField(data, 'title', 500);
    const { specJson: spec, dependsOn, joinPolicy } = this.normalizeTaskSpecInput(data, projectId);
    const priority = integer(data.priority ?? 0, 'priority', -Number.MAX_SAFE_INTEGER);
    const maxRework = integer(data.maxRework ?? 2, 'maxRework', 0);
    const now = Date.now();
    const result = writeTransaction(this.ledger.db, () => {
      if (projectId === ADHOC_PROJECT_ID) {
        this.ensureAdhoc(now);
      }
      if (!this.ledger.db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) throw new ApiError(404, 'Project not found');
      if (this.ledger.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(id)) throw new ApiError(409, 'Task already exists');
      const admission = this.admitTaskLane(id, projectId, data, priority, now, 'normal', supersedes);
      const parsedSpec = jsonColumn(spec);
      if (admission.lane === 'express' && (!parsedSpec || typeof parsedSpec !== 'object' || Array.isArray(parsedSpec))) {
        throw new ApiError(400, 'Express lane requires an object spec');
      }
      const storedSpec = parsedSpec && typeof parsedSpec === 'object' && !Array.isArray(parsedSpec)
        ? JSON.stringify({ ...parsedSpec, lane: admission.lane }) : spec;
      this.state.enqueue({ id, projectId, title, spec: storedSpec, priority, maxRework }, now);
      if (dependsOn.length) {
        const edges: ProposedEdge[] = dependsOn.map((fromTaskId) => ({
          fromTaskId,
          toTaskId: id,
          kind: 'depends_on',
          joinPolicy,
        }));
        addTaskEdges(this.ledger.db, edges, now);
      }
      for (const oldId of supersedes) {
        const status = this.ledger.db.prepare('SELECT status FROM tasks WHERE id=?').get(oldId)?.status;
        if (status === 'queued' || status === 'rework_queued' || status === 'paused') {
          // A paused or requeued task may still have a dispatch to stop.
          if (this.processRegistry.getByTask(oldId).length || this.taskExecutionContext(oldId).activeDispatch) {
            active.push(oldId);
          } else {
            this.state.forceCancelTask(oldId, { reason, nowMs: now,
              receipt: { terminatedPids: [], indexLockCleaned: false, worktreePreserved: true, elapsedMs: 0 } });
            superseded.add(oldId);
          }
        } else if (status === 'claimed' || status === 'running' || status === 'verifying' || status === 'needs_decision') {
          active.push(oldId);
        }
      }
      const task = this.ledger.db.prepare(`SELECT ${taskFields} FROM tasks WHERE id=?`).get(id)!;
      return { ...task, ...admission, spec: jsonColumn(task.spec), verdictEvidence: null, ...this.enrichTaskDag(task) };
    });
    const finish = (failed: string[] = []) => {
      this.notify();
      this.hooks.taskEnqueued?.();
      return { ...result, ...(rawSupersedes !== undefined ? { supersededTaskIds: supersedes.filter((oldId) => superseded.has(oldId)) } : {}),
        ...(failed.length ? { supersedeFailedTaskIds: failed } : {}) };
    };
    if (!active.length) return finish();
    return Promise.all(active.map(async (oldId) => {
      try {
        await this.withTaskCancellation(oldId, () => this.cancelOneTask(oldId, reason));
        superseded.add(oldId);
      } catch (error) {
        // A task can finish while its process is being stopped.
        if (error instanceof InvalidStateTransitionError) return null;
        return oldId;
      }
      return null;
    })).then((failed) => finish(failed.filter((oldId) => oldId !== null)));
  }

  spawnSubtasks(parentId: string, data: Record<string, unknown>) {
    if (!Array.isArray(data.tasks) || data.tasks.length < 1 || data.tasks.length > 24) {
      throw new ApiError(400, 'Expected 1..24 subtasks');
    }
    const result = writeTransaction(this.ledger.db, () => {
      const parent = this.ledger.db.prepare(`SELECT project_id AS projectId, spec_json AS spec, status, fanout_depth AS depth, lease_expires_at AS leaseExpiresAt
        FROM tasks WHERE id=?`).get(parentId);
      if (!parent) throw new ApiError(404, 'Task not found');
      if (parent.depth !== 0) throw new ApiError(400, 'Maximum fanout depth is 1. Subtasks and join tasks cannot spawn subtasks.');
      if (this.cancellingTasks.has(parentId)) throw new ApiError(409, 'Parent task is being cancelled');
      if (parent.status !== 'running' || Number(parent.leaseExpiresAt) <= Date.now()) {
        throw new ApiError(409, 'Parent task must be running with a current lease');
      }
      if (this.ledger.db.prepare('SELECT 1 FROM tasks WHERE fanout_parent_id=?').get(parentId)) {
        throw new ApiError(409, 'Parent already spawned a batch');
      }
      if (data.projectId !== undefined && data.projectId !== parent.projectId) throw new ApiError(400, 'Subtasks must use the parent project');
      const spec = jsonColumn(parent.spec);
      const inherited = spec && typeof spec === 'object' && !Array.isArray(spec) ? spec : {};
      const normalize = (raw: unknown, isJoin = false) => {
        const item = object(raw);
        if (item.projectId !== undefined && item.projectId !== parent.projectId) throw new ApiError(400, 'Subtasks must use the parent project');
        const childSpec = item.spec === undefined ? {} : object(item.spec);
        return {
          workflowMode: childSpec.workflowMode ?? (isJoin ? undefined : inherited.workflowMode),
          workspaceKind: inherited.workspaceKind,
          ...item, spec: childSpec,
        };
      };
      return this.createFanout({
        ...data, projectId: parent.projectId,
        ...fullVerifyFlag(data.forceFullVerify, inherited.forceFullVerify),
        ...(data.attachments === undefined && Array.isArray(inherited.attachments) ? { attachments: inherited.attachments } : {}),
        ...(data.ownerVerbatim === undefined && typeof inherited.ownerVerbatim === 'string' ? { ownerVerbatim: inherited.ownerVerbatim } : {}),
        tasks: (data.tasks as unknown[]).map(item => normalize(item)),
        joinTask: data.joinTask == null ? undefined : { ...normalize(data.joinTask, true), joinPolicy: 'all' },
      }, parentId);
    });
    this.notify();
    this.hooks.taskEnqueued?.();
    return result;
  }

  fanoutTasks(data: Record<string, unknown>) {
    const result = this.createFanout(data);
    this.notify();
    this.hooks.taskEnqueued?.();
    return result;
  }

  private ensureAdhoc(nowMs: number): void {
    ensureAdhocProject(this.ledger, { nowMs, maxConcurrency: this.policyStore.get().defaultProjectConcurrency,
      ...(this.hooks.scratchRoot ? { scratchDir: this.hooks.scratchRoot } : {}) });
  }

  private createFanout(data: Record<string, unknown>, fanoutParentId?: string) {
    const projectId = data.projectId === undefined ? ADHOC_PROJECT_ID : stringField(data, 'projectId', 200);
    if (!Array.isArray(data.tasks) || data.tasks.length < 1 || data.tasks.length > 24) {
      throw new ApiError(400, 'Expected non-empty tasks array (1..24)');
    }
    const batchId = data.batchId === undefined ? `batch-${randomUUID()}` : stringField(data, 'batchId', 200);
    const now = Date.now();
    const baseRef = data.baseRef;
    if (baseRef !== undefined && !isTaskBaseRef(baseRef)) throw new ApiError(400, 'Invalid baseRef');
    const batchAttachments = validateAttachmentsInput(data.attachments);
    const batchOwnerVerbatim = validateOwnerVerbatimInput(data.ownerVerbatim);
    const batchDefaults = {
      ...fullVerifyFlag(data.forceFullVerify),
      ...(batchAttachments?.length ? { attachments: batchAttachments } : {}),
      ...(batchOwnerVerbatim ? { ownerVerbatim: batchOwnerVerbatim } : {}),
    };

    const result = writeTransaction(this.ledger.db, () => {
      if (projectId === ADHOC_PROJECT_ID) {
        this.ensureAdhoc(now);
      }
      if (!this.ledger.db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) {
        throw new ApiError(404, 'Project not found');
      }

      const taskIds: string[] = [];
      const proposedEdges: ProposedEdge[] = [];

      for (const rawItem of data.tasks as unknown[]) {
        const item = object(rawItem);
        const id = item.id === undefined ? randomUUID() : stringField(item, 'id', 200);
        const title = stringField(item, 'title', 500);
        const itemProjectId = item.projectId === undefined ? projectId : stringField(item, 'projectId', 200);
        if (itemProjectId === ADHOC_PROJECT_ID) this.ensureAdhoc(now);
        if (!this.ledger.db.prepare('SELECT 1 FROM projects WHERE id=?').get(itemProjectId)) {
          throw new ApiError(404, 'Project not found');
        }
        if (this.ledger.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(id)) {
          throw new ApiError(409, `Task ${id} already exists`);
        }
        const { specJson, dependsOn, joinPolicy } = this.normalizeTaskSpecInput(item, itemProjectId,
          data.joinTask == null ? undefined : 'intermediate', baseRef, batchDefaults);
        const priority = integer(item.priority ?? 0, 'priority', -Number.MAX_SAFE_INTEGER);
        const maxRework = integer(item.maxRework ?? 2, 'maxRework', 0);
        this.state.enqueue({ id, projectId: itemProjectId, title, spec: specJson, priority, maxRework,
          ...(fanoutParentId ? { fanoutParentId } : {}) }, now);
        taskIds.push(id);
        if (fanoutParentId) proposedEdges.push({ fromTaskId: fanoutParentId, toTaskId: id, kind: 'soft_depends', joinPolicy: 'all' });
        for (const fromTaskId of dependsOn) {
          proposedEdges.push({ fromTaskId, toTaskId: id, kind: 'depends_on', joinPolicy });
        }
      }

      let joinTaskId: string | null = null;
      if (data.joinTask !== undefined && data.joinTask !== null) {
        const joinObj = object(data.joinTask);
        joinTaskId = joinObj.id === undefined ? randomUUID() : stringField(joinObj, 'id', 200);
        const joinTitle = stringField(joinObj, 'title', 500);
        const joinProjectId = joinObj.projectId === undefined ? projectId : stringField(joinObj, 'projectId', 200);
        if (joinProjectId === ADHOC_PROJECT_ID) this.ensureAdhoc(now);
        if (!this.ledger.db.prepare('SELECT 1 FROM projects WHERE id=?').get(joinProjectId)) {
          throw new ApiError(404, 'Project not found');
        }
        if (this.ledger.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(joinTaskId)) {
          throw new ApiError(409, `Task ${joinTaskId} already exists`);
        }
        const { specJson, dependsOn, joinPolicy } = this.normalizeTaskSpecInput(joinObj, joinProjectId, 'join', baseRef, batchDefaults);
        const priority = integer(joinObj.priority ?? 0, 'priority', -Number.MAX_SAFE_INTEGER);
        const maxRework = integer(joinObj.maxRework ?? 2, 'maxRework', 0);
        this.state.enqueue({ id: joinTaskId, projectId: joinProjectId, title: joinTitle, spec: specJson, priority, maxRework,
          ...(fanoutParentId ? { fanoutParentId } : {}) }, now);
        for (const childId of taskIds) {
          proposedEdges.push({ fromTaskId: childId, toTaskId: joinTaskId, kind: 'depends_on', joinPolicy });
        }
        for (const extraDep of dependsOn) {
          proposedEdges.push({ fromTaskId: extraDep, toTaskId: joinTaskId, kind: 'depends_on', joinPolicy });
        }
      }

      const edges = addTaskEdges(this.ledger.db, proposedEdges, now);
      this.ledger.appendEvent({
        ts: now,
        entityType: 'workflow',
        entityId: batchId,
        eventType: 'workflow.fanout_created',
        payload: { batchId, projectId, taskIds, joinTaskId, edgeCount: edges.length,
          ...(fanoutParentId ? { fanoutParentId, fanoutDepth: 1 } : {}) },
      });
      return { batchId, projectId, taskIds, joinTaskId, edges, ...(fanoutParentId ? { fanoutParentId, fanoutDepth: 1 } : {}) };
    });

    return result;
  }

  listTaskArtifacts(id: string) {
    return listTaskArtifacts(this.ledger.db, id);
  }

  createTaskArtifact(id: string, data: Record<string, unknown>) {
    const rawKind = stringField(data, 'kind', 64);
    if (!(ARTIFACT_KINDS as readonly string[]).includes(rawKind)) {
      throw new ApiError(400, 'Invalid artifact kind');
    }
    const summary = stringField(data, 'summary', 2048);
    const uri = stringField(data, 'uri', 2000);
    const sizeBytes = data.sizeBytes === undefined ? undefined : integer(data.sizeBytes, 'sizeBytes', 0);
    const artifact = recordTaskArtifact(this.ledger, id, {
      kind: rawKind as ArtifactKind,
      summary,
      uri,
      ...(sizeBytes === undefined ? {} : { sizeBytes }),
      nowMs: Date.now(),
    });
    this.notify();
    return artifact;
  }

  addTaskEdge(data: Record<string, unknown>) {
    const fromTaskId = stringField(data, 'fromTaskId', 200);
    const toTaskId = stringField(data, 'toTaskId', 200);
    const kind = data.kind === undefined ? 'depends_on' : stringField(data, 'kind', 32);
    if (kind !== 'depends_on' && kind !== 'soft_depends' && kind !== 'loop_back') {
      throw new ApiError(400, 'Invalid edge kind');
    }
    const joinPolicy = data.joinPolicy === undefined ? 'all' : stringField(data, 'joinPolicy', 16);
    if (joinPolicy !== 'all' && joinPolicy !== 'any') {
      throw new ApiError(400, 'Invalid joinPolicy');
    }
    const created = writeTransaction(this.ledger.db, () => addTaskEdges(this.ledger.db, [{
      fromTaskId,
      toTaskId,
      kind,
      joinPolicy,
    }], Date.now()));
    this.notify();
    return created[0]!;
  }

  getPolicy(): KernelPolicy {
    return this.policyStore.get();
  }

  updatePolicy(data: Record<string, unknown>): KernelPolicy {
    const reason = data.reason === undefined ? undefined : stringField(data, 'reason', 4000).trim();
    const rawPolicy = data.policy !== undefined ? object(data.policy) : Object.fromEntries(
      Object.entries(data).filter(([key]) => key !== 'reason'),
    );
    const { previous, next } = this.policyStore.update(rawPolicy);
    this.ledger.appendEvent({
      ts: Date.now(),
      entityType: 'policy',
      entityId: 'global',
      eventType: 'policy.updated',
      payload: {
        previous: previous as unknown as JsonValue,
        next: next as unknown as JsonValue,
        ...(reason ? { reason } : {}),
      },
    });
    this.notify();
    this.hooks.policyUpdated?.(next);
    return next;
  }

  private parseUsageFilter(query: Record<string, unknown>): UsageAnalyticsFilter {
    const since = parseOptionalTimestamp(query.since, 'since');
    const until = parseOptionalTimestamp(query.until, 'until');
    if (since !== null && until !== null && since >= until) {
      throw new ApiError(400, 'since must be earlier than until');
    }
    const projectId = query.projectId === undefined || query.projectId === ''
      ? null : stringField(query, 'projectId', 200).trim();
    let stage: StepStage | null = null;
    if (query.stage !== undefined && query.stage !== '') {
      const rawStage = stringField(query, 'stage', 64).trim();
      if (!isStepStage(rawStage)) throw new ApiError(400, 'Invalid stage');
      stage = rawStage;
    }
    let role: StepRole | null = null;
    if (query.role !== undefined && query.role !== '') {
      const rawRole = stringField(query, 'role', 64).trim();
      if (!isStepRole(rawRole)) throw new ApiError(400, 'Invalid role');
      role = rawRole;
    }
    const model = query.model === undefined || query.model === ''
      ? null : stringField(query, 'model', 200).trim();
    return { since, until, projectId, stage, role, model };
  }

  getTaskUsage(taskId: string) {
    const hasTask = Boolean(this.ledger.db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(taskId));
    const hasUsage = Boolean(this.ledger.db.prepare('SELECT 1 FROM step_token_usage WHERE task_id = ? LIMIT 1').get(taskId));
    if (!hasTask && !hasUsage) throw new ApiError(404, 'Task not found');
    return getTaskUsageReport(this.ledger, taskId);
  }

  getUsageAnalytics(query: Record<string, unknown> = {}) {
    const filter = this.parseUsageFilter(query);
    const topLimit = query.topLimit === undefined || query.topLimit === ''
      ? 10 : integer(query.topLimit, 'topLimit', 1, 100);
    return getUsageAnalytics(this.ledger, filter, { topLimit });
  }

  exportUsage(query: Record<string, unknown> = {}) {
    const rawFormat = query.format === undefined || query.format === ''
      ? 'json' : stringField(query, 'format', 16).trim().toLowerCase();
    if (rawFormat !== 'csv' && rawFormat !== 'json') {
      throw new ApiError(400, 'Invalid format: expected csv or json');
    }
    const filter = this.parseUsageFilter(query);
    const { totalTokens, rows } = listStepUsage(this.ledger, filter);
    if (rawFormat === 'csv') {
      return {
        format: 'csv' as const,
        contentType: 'text/csv; charset=utf-8',
        filename: 'step-token-usage.csv',
        body: exportStepUsageCsv(rows),
      };
    }
    return {
      format: 'json' as const,
      contentType: 'application/json; charset=utf-8',
      filename: 'step-token-usage.json',
      body: {
        exportedAt: new Date().toISOString(),
        count: rows.length,
        totalTokens,
        rows,
      },
    };
  }

  listTaskSignals(id: string) {
    return this.state.listSignals(id);
  }

  private taskExecutionContext(taskId: string): {
    worktreePaths: string[];
    activeDispatch: { dispatchId: string; executionEnvironment: string } | null;
  } {
    const rows = this.ledger.db.prepare(`
      SELECT worktree_path AS worktreePath, dispatch_id AS dispatchId, execution_environment AS executionEnvironment, status
      FROM executions
      WHERE task_id = ?
      ORDER BY fencing_token DESC, started_at DESC
    `).all(taskId) as { worktreePath: string | null; dispatchId: string | null; executionEnvironment: string; status: string }[];
    const worktreePaths = [...new Set(rows.map((r) => r.worktreePath).filter((p): p is string => Boolean(p?.trim())))];
    const live = rows.find((r) => Boolean(r.dispatchId) && ['starting', 'running', 'reverifying'].includes(r.status));
    return {
      worktreePaths,
      activeDispatch: live?.dispatchId ? { dispatchId: live.dispatchId, executionEnvironment: live.executionEnvironment } : null,
    };
  }

  async cancelTask(id: string, data: Record<string, unknown> = {}) {
    const reason = data.reason === undefined ? 'Cancelled by operator' : stringField(data, 'reason').trim();
    if (!reason || reason.length > 4000 || reason.includes('\0')) throw new ApiError(400, 'Invalid reason');
    return this.withTaskCancellation(id, () => this.cancelTaskGroup(id, reason));
  }

  private async withTaskCancellation<T>(id: string, cancel: () => Promise<T>): Promise<T> {
    if (this.cancellingTasks.has(id)) throw new ApiError(409, 'Task cancellation is already in progress');
    this.cancellingTasks.add(id);
    try {
      return await cancel();
    } finally {
      this.cancellingTasks.delete(id);
    }
  }

  private async cancelTaskGroup(id: string, reason: string) {
    const children = this.ledger.db.prepare('SELECT id FROM tasks WHERE fanout_parent_id=? ORDER BY queue_order DESC').all(id);
    if (!children.length) return this.cancelOneTask(id, reason);
    const group = [...children.map((child) => String(child.id)), id];
    // Fence unclaimed work synchronously so no child or join can start during process cleanup.
    writeTransaction(this.ledger.db, () => {
      for (const taskId of group) {
        const { status } = this.state.getTask(taskId);
        if (status === 'queued' || status === 'rework_queued' || status === 'paused') {
          this.state.forceCancelTask(taskId, {
            reason, receipt: { terminatedPids: [], indexLockCleaned: false, worktreePreserved: true, elapsedMs: 0 },
          });
        }
      }
    });
    const results = await Promise.allSettled(group.map(async (taskId) => {
      const task = this.state.getTask(taskId);
      if (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled') return task;
      try {
        return await this.cancelOneTask(taskId, reason);
      } catch (error) {
        const current = this.state.getTask(taskId);
        if (current.status === 'done' || current.status === 'failed' || current.status === 'cancelled') return current;
        throw error;
      }
    }));
    this.notify();
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
    return { ...this.state.getTask(id), fanoutTasks: group.slice(0, -1).map((taskId) => this.state.getTask(taskId)) };
  }

  private async cancelOneTask(id: string, reason: string) {
    const existing = this.state.getTask(id);
    if (existing.status === 'done' || existing.status === 'failed') {
      throw new InvalidStateTransitionError(id, existing.status, 'cancelled');
    }
    if (existing.status === 'cancelled') {
      return this.state.forceCancelTask(id, {
        reason,
        receipt: { terminatedPids: [], indexLockCleaned: false, worktreePreserved: true, elapsedMs: 0 },
        nowMs: Date.now(),
      });
    }

    const { worktreePaths, activeDispatch } = this.taskExecutionContext(id);
    const termination = await this.processRegistry.terminateTask(id, {
      worktreePaths,
      ...(activeDispatch && this.hooks.cancelDispatch ? {
        onProtocolCancel: () => this.hooks.cancelDispatch!({
          taskId: id,
          dispatchId: activeDispatch.dispatchId,
          executionEnvironment: activeDispatch.executionEnvironment,
        }),
      } : {}),
    });

    const result = this.state.forceCancelTask(id, {
      reason,
      receipt: {
        terminatedPids: termination.terminatedPids,
        indexLockCleaned: termination.indexLockCleaned,
        worktreePreserved: termination.worktreePreserved,
        elapsedMs: termination.elapsedMs,
      },
      nowMs: Date.now(),
    });
    this.notify();
    return result;
  }

  async steerTask(id: string, data: Record<string, unknown> = {}) {
    const message = stringField(data, 'message', 16_000).trim();
    const rawMode = data.mode === undefined ? 'follow_up' : data.mode;
    if (rawMode !== 'follow_up' && rawMode !== 'steer') throw new ApiError(400, 'Invalid mode');
    const mode: 'follow_up' | 'steer' = rawMode;
    const interruptVerify = data.interruptVerify === undefined ? false : booleanFlag(data.interruptVerify, 'interruptVerify');
    const nowMs = Date.now();

    const { task, signal } = this.state.recordSteerSignal(id, { message, mode, interruptVerify, nowMs });

    if (task.status === 'verifying' && mode === 'steer' && interruptVerify) {
      const { worktreePaths } = this.taskExecutionContext(id);
      const termination = await this.processRegistry.terminateTask(id, {
        kinds: ['verify', 'review'],
        worktreePaths,
      });
      const interrupted = this.state.interruptVerifyForSteer(id, {
        signalId: signal.id,
        message,
        termination: {
          terminatedPids: termination.terminatedPids,
          indexLockCleaned: termination.indexLockCleaned,
          worktreePreserved: termination.worktreePreserved,
          elapsedMs: termination.elapsedMs,
        },
        nowMs: Date.now(),
      });
      const updatedSignal = this.state.listSignals(id).find((item) => item.id === signal.id) ?? signal;
      this.notify();
      this.hooks.taskEnqueued?.();
      return {
        signal: updatedSignal,
        task: interrupted.task,
        taskStatus: interrupted.task.status,
        action: 'interrupted_verify_and_requeued',
        position: interrupted.position,
        priority: interrupted.priority,
        queueOrder: interrupted.queueOrder,
        termination: {
          terminatedPids: termination.terminatedPids,
          indexLockCleaned: termination.indexLockCleaned,
          worktreePreserved: termination.worktreePreserved,
          elapsedMs: termination.elapsedMs,
        },
      };
    }

    if (task.status === 'running') {
      const { activeDispatch } = this.taskExecutionContext(id);
      if (activeDispatch && this.hooks.deliverSteer) {
        try {
          const delivered = await this.hooks.deliverSteer({
            taskId: id,
            signalId: signal.id,
            message,
            mode,
            dispatchId: activeDispatch.dispatchId,
            executionEnvironment: activeDispatch.executionEnvironment,
          });
          if (delivered.delivered) {
            const updatedSignal = this.state.updateSignalStatus(signal.id, 'delivered', {
              dispatchId: activeDispatch.dispatchId,
              deliveryMode: mode,
              ...(delivered.detail ? { detail: delivered.detail } : {}),
            }, Date.now());
            this.notify();
            return {
              signal: updatedSignal,
              taskStatus: task.status,
              action: mode === 'steer' ? 'steered_live_dispatch' : 'delivered_follow_up',
              dispatchId: activeDispatch.dispatchId,
            };
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          const failedSignal = this.state.updateSignalStatus(signal.id, 'failed', {
            dispatchId: activeDispatch.dispatchId,
            deliveryMode: mode,
            error: detail.slice(0, 1000),
          }, null);
          this.notify();
          return {
            signal: failedSignal,
            taskStatus: task.status,
            action: 'delivery_failed',
            dispatchId: activeDispatch.dispatchId,
          };
        }
      }
      this.notify();
      return {
        signal,
        taskStatus: task.status,
        action: 'queued_for_delivery',
        dispatchId: activeDispatch?.dispatchId ?? null,
      };
    }

    if (task.status === 'verifying') {
      const updatedSignal = this.state.updateSignalStatus(signal.id, 'pending', {
        deferredForNextRework: true,
        mode,
      }, null);
      this.notify();
      return {
        signal: updatedSignal,
        taskStatus: task.status,
        action: 'persisted_for_next_rework',
      };
    }

    this.notify();
    return {
      signal,
      taskStatus: task.status,
      action: 'persisted_for_next_attempt',
    };
  }

  allowProtectedFiles(id: string, data: Record<string, unknown>) {
    const reason = stringField(data, 'reason').trim();
    const row = this.ledger.db.prepare(`SELECT t.project_id AS projectId, p.repo_path AS repo, p.default_branch AS branch,
      json_extract(t.spec_json, '$.baseRef') AS baseRef, json_extract(t.spec_json, '$.workspaceKind') AS workspaceKind,
      (SELECT base_commit FROM executions WHERE task_id=t.id AND base_commit IS NOT NULL
        ORDER BY fencing_token DESC, started_at DESC LIMIT 1) AS baseCommit
      FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?`).get(id);
    if (!row) throw new ApiError(404, 'Task not found');
    const projectId = String(row.projectId);
    const allowedProtectedFiles = normalizeAllowedProtectedFiles(data.allowedProtectedFiles,
      projectContract(this.ledger, projectId) ?? { commands: [] });
    if (allowedProtectedFiles.length) {
      const origin = !row.baseCommit && this.hooks.projectOrigins?.get(projectId);
      const repo = origin ? origin.gitDir : String(row.repo);
      const ref = row.baseCommit ?? row.baseRef ?? `refs/heads/${row.branch}`;
      if (row.workspaceKind === 'scratch' || !isTaskBaseRef(ref)) throw new ApiError(400, 'Expected a Git baseline');
      try {
        const entries = new KernelGit(repo).runLocalSync(repo, [
          ...(origin ? ['--git-dir=.', '-c', 'core.bare=true'] : []),
          '--literal-pathspecs', 'ls-tree', '-z', ref, '--', ...allowedProtectedFiles,
        ]).split('\0');
        const regular = new Set(entries.filter(line => /^100(?:644|755) blob /.test(line)).map(line => line.split('\t')[1]));
        if (allowedProtectedFiles.some(path => !regular.has(path))) throw new Error();
      } catch {
        throw new ApiError(400, 'Expected existing regular files in the task baseline');
      }
    }
    this.state.setAllowedProtectedFiles(id, allowedProtectedFiles, reason, Date.now());
    this.notify();
    return { taskId: id, allowedProtectedFiles };
  }

  reprioritizeTask(id: string, data: Record<string, unknown> = {}) {
    const priority = data.priority === undefined ? undefined : integer(data.priority, 'priority', -Number.MAX_SAFE_INTEGER);
    const pinToTop = data.pinToTop === undefined ? undefined : booleanFlag(data.pinToTop, 'pinToTop');
    if (priority === undefined && pinToTop === undefined && data.lane === undefined) {
      throw new ApiError(400, 'Expected priority, pinToTop or lane');
    }
    const result = writeTransaction(this.ledger.db, () => {
      const nowMs = Date.now();
      const updated = this.state.reprioritizeTask(id, {
        ...(priority === undefined ? {} : { priority }),
        ...(pinToTop === undefined ? {} : { pinToTop }),
        nowMs,
      });
      const current = this.ledger.db.prepare("SELECT json_extract(spec_json, '$.lane') AS lane FROM tasks WHERE id=?")
        .get(id)?.lane === 'express' ? 'express' : 'normal';
      const admission = this.admitTaskLane(id, updated.projectId, data, priority, nowMs, current);
      if (admission.lane !== current) this.state.setTaskLane(id, admission.lane, nowMs);
      return { ...updated, ...admission };
    });
    this.notify();
    this.hooks.taskEnqueued?.();
    return result;
  }

  taskAction(id: string, action: 'defer' | 'pause' | 'resume' | 'cancel' | 'fail', data: Record<string, unknown> = {}) {
    const nowMs = Date.now();
    if (action === 'cancel') {
      return this.cancelTask(id, data);
    }
    if (action === 'fail') {
      const result = this.state.closeTask(id, 'failed', stringField(data, 'reason').trim(), nowMs);
      this.notify();
      return result;
    }
    const opts = { nowMs,
      ...(data.ownerId === undefined ? {} : { ownerId: stringField(data, 'ownerId', 200) }),
      ...(data.fencingToken === undefined ? {} : { fencingToken: integer(data.fencingToken, 'fencingToken', 0) }) };
    const result = action === 'defer' ? this.scheduler.deferTask(id, nowMs) : action === 'pause'
      ? this.scheduler.pauseTask(id, opts) : this.scheduler.resumeTask(id, opts);
    this.notify();
    return result;
  }

  listDecisions(data: Record<string, unknown>) {
    const limit = integer(data.limit ?? 100, 'limit', 1, 1000);
    const project = data.projectId === undefined ? null : stringField(data, 'projectId', 200);
    return this.ledger.db.prepare(`SELECT ${cardFields} FROM decision_cards WHERE status='open' AND (? IS NULL OR project_id=?)
      ORDER BY created_at,id LIMIT ?`).all(project, project, limit).map((card) => ({ ...card, options: jsonColumn(card.options) }));
  }

  answerDecision(id: string, data: Record<string, unknown>) {
    const answer = stringField(data, 'answer', 16_000);
    const now = Date.now();
    const result = writeTransaction(this.ledger.db, () => {
      const card = this.ledger.db.prepare(`SELECT ${cardFields} FROM decision_cards WHERE id=?`).get(id);
      if (!card) throw new ApiError(404, 'Decision not found');
      if (card.status === 'answered' && card.answerText === answer) return { ...card, options: jsonColumn(card.options) };
      if (card.status !== 'open') throw new ApiError(409, 'Decision is no longer open');
      const options = jsonColumn(card.options);
      const choice = choiceDecisionKinds.includes(String(card.kind)) ? parseDecisionOption(options as string[], answer) : undefined;
      if (choiceDecisionKinds.includes(String(card.kind)) && !choice) {
        recordUnparsedDecision(this.ledger, id, typeof card.taskId === 'string' ? card.taskId : null, answer, now);
        const open = this.ledger.db.prepare(`SELECT ${cardFields} FROM decision_cards WHERE id=?`).get(id);
        return { ...open, options };
      }
      const updated = this.ledger.db.prepare(`UPDATE decision_cards SET status='answered',answer_text=?,answered_at=?
        WHERE id=? AND status='open' RETURNING ${cardFields}`).get(answer, now, id);
      this.ledger.appendEvent({ ts: now, entityType: 'decision', entityId: id, taskId: typeof card.taskId === 'string' ? card.taskId : null,
        eventType: 'decision.answered', payload: { answer, projectId: String(card.projectId) } });
      if (card.kind === 'plan_clarification') resumeRequest(this.ledger, id, answer, now);
      if (card.kind === reconcileLostCard && typeof card.taskId === 'string' && choice) {
        const task = this.state.getTask(card.taskId);
        if (task.status !== 'needs_decision') throw new ApiError(409, 'Task is no longer awaiting a decision');
        const { option, guidance } = choice;
        let action: string;
        if (option === OPTION_RETRY_LOST) {
          this.state.retryAfterReconcileLost(task.id, now);
          action = 'rework';
        } else if (option === OPTION_PAUSE) {
          this.state.transitionTask(task.id, 'paused', { nowMs: now });
          action = 'paused';
        } else if (option === OPTION_FAIL) {
          this.state.closeTask(task.id, 'failed', option, now);
          action = 'failed';
        } else throw new ApiError(409, 'Invalid reconciliation decision option');
        this.ledger.appendEvent({ ts: now, entityType: 'decision', entityId: id, taskId: task.id,
          fencingToken: task.fencingToken, eventType: 'decision.applied', payload: { action, guidance: guidance?.slice(0, 4000) ?? null } });
      }
      return { ...updated, options: jsonColumn(updated?.options) };
    });
    this.notify();
    if ('kind' in result && result.kind === 'plan_clarification' && 'projectId' in result) {
      flushMemory(this.ledger, String(result.projectId));
    }
    this.hooks.decisionAnswered?.();
    return result;
  }

  pollEvents(data: Record<string, unknown>) {
    return this.ledger.queryEvents({ afterSeq: integer(data.afterSeq ?? 0, 'afterSeq', 0), limit: integer(data.limit ?? 100, 'limit', 1, 1000) });
  }
}
