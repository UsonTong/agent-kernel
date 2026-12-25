import { resolveProjectList, type AutopilotProjectList } from '../autopilot/projects.js';
import { expressLimits, expressTasks } from './express.js';
import type { JsonValue } from '../ledger/events.js';
import type { Ledger } from '../ledger/ledger.js';
import { writeTransaction } from '../ledger/transaction.js';
import { InvalidStateTransitionError, TaskNotClaimableError, TaskNotFoundError } from '../state/errors.js';
import { TaskStateMachine, type TaskLeaseState, type TransitionOptions } from '../state/state-machine.js';
import type { TaskStatus } from '../state/status.js';
import { evaluateTaskDependencies, settleImpossibleDagTasks } from '../v2/dag.js';

export interface SchedulingCandidate {
  taskId: string;
  projectId: string;
  spec: JsonValue;
}

export interface SchedulerOptions {
  ownerId?: string;
  leaseDurationMs?: number;
  maxGlobalCoding?: number;
  express?: ReturnType<typeof expressLimits>;
  maxPendingReview?: number;
  maxPerProvider?: number | Readonly<Record<string, number>>;
  routeProvider?: (candidate: SchedulingCandidate) => string | undefined;
  /** Only these projects are eligible when set. A function is re-evaluated on every tick. */
  projectIds?: AutopilotProjectList;
  /** Replaces project routes, spec.provider and routeProvider. Undefined skips the candidate. */
  resolveRoute?: (candidate: SchedulingCandidate & { title: string; routes: JsonValue | null }) =>
    { provider: string; model?: string; effort?: string } | undefined;
}

export type SchedulingBlock = 'scheduler_paused' | 'pending_review_backpressure';
export type CandidateSkip = 'global_concurrency' | 'project_concurrency' | 'provider_concurrency'
  | 'no_provider' | 'task_no_longer_claimable' | 'dependency_blocked' | 'resource_conflict' | 'express_freeze' | 'express_capacity';

export interface DispatchPlan extends SchedulingCandidate {
  provider: string;
  model?: string;
  effort?: string;
  task: TaskLeaseState;
}

export interface TickResult {
  dispatches: DispatchPlan[];
  skipped: { taskId: string; reason: CandidateSkip }[];
  reclaimed: TaskLeaseState[];
  blockedReason: SchedulingBlock | null;
}

export interface SchedulerLimitsSnapshot {
  activeCoding: number;
  maxGlobalCoding: number;
  maxPerProvider: number;
  pendingReviewCount: number;
  maxPendingReview: number;
  backpressurePaused: boolean;
}

export class TaskNotDeferrableError extends Error {
  constructor(readonly taskId: string, readonly status: TaskStatus) {
    super(`Task ${taskId} cannot be deferred in status ${status}`);
    this.name = 'TaskNotDeferrableError';
  }
}

interface CandidateRow {
  taskId: string;
  title: string;
  projectId: string;
  specJson: string;
  maxConcurrency: number;
  routesJson: string | null;
  express: number;
}

interface ProjectRoute { provider: string; model?: string; effort?: string }

function configuredRoute(routesJson: string | null, spec: JsonValue): ProjectRoute | undefined {
  if (!routesJson) return undefined;
  const routes = JSON.parse(routesJson) as Record<'backend' | 'frontend' | 'test', ProjectRoute>;
  const category = spec && typeof spec === 'object' && !Array.isArray(spec) ? spec.category : undefined;
  return routes[category === 'frontend' || category === 'test' ? category : 'backend'];
}

interface ProviderReservation {
  provider: string;
  fencingToken: number;
}

function taskResources(projectId: string, spec: JsonValue) {
  const data = spec && typeof spec === 'object' && !Array.isArray(spec) ? spec : {};
  const locks = new Set<string>();
  if (typeof data.resourceLock === 'string' && data.resourceLock.trim()) {
    locks.add(data.resourceLock.trim().toLowerCase());
  }
  if (Array.isArray(data.resourceLocks)) {
    for (const item of data.resourceLocks) {
      if (typeof item === 'string' && item.trim()) locks.add(item.trim().toLowerCase());
    }
  }
  const paths = Array.isArray(data.ownedPaths) ? data.ownedPaths.flatMap((path) =>
    typeof path === 'string' ? [path.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()] : []) : [];
  return { projectId, locks: [...locks], paths };
}

function resourcesConflict(a: ReturnType<typeof taskResources>, b: ReturnType<typeof taskResources>): boolean {
  return a.locks.some((lock) => b.locks.includes(lock)) || (a.projectId === b.projectId && a.paths.some((left) =>
    b.paths.some((right) => left === right || left.startsWith(right + '/') || right.startsWith(left + '/'))));
}

const codingStatuses = "'claimed', 'running'";
const queuedStatuses = "'queued', 'rework_queued'";

function nonnegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative safe integer`);
  return value;
}

function readProvider(spec: JsonValue): string | undefined {
  if (spec && typeof spec === 'object' && !Array.isArray(spec)
    && typeof spec.provider === 'string' && spec.provider.trim()) return spec.provider.trim();
  return undefined;
}

/** One Scheduler instance owns the dispatch loop for a kernel. */
export class Scheduler {
  readonly express: ReturnType<typeof expressLimits>;
  private paused = false;
  private readonly state: TaskStateMachine;
  private readonly reservations = new Map<string, ProviderReservation>();
  private readonly reworkReservations = new Map<string, ProviderReservation>();
  private readonly ownerId: string;
  private readonly leaseDurationMs: number;
  private readonly maxGlobalCoding: number;
  private readonly maxPendingReview: number;
  private readonly defaultProviderLimit: number;
  private readonly providerLimits: ReadonlyMap<string, number>;
  private readonly routeProvider: NonNullable<SchedulerOptions['routeProvider']>;
  private readonly projectIds: AutopilotProjectList | undefined;
  private readonly resolveRoute: SchedulerOptions['resolveRoute'];

  constructor(private readonly ledger: Ledger, options: SchedulerOptions = {}) {
    this.express = options.express ?? expressLimits();
    this.state = new TaskStateMachine(ledger);
    this.ownerId = options.ownerId ?? 'kernel-scheduler';
    if (!this.ownerId.trim()) throw new TypeError('Scheduler ownerId must be non-empty');
    this.leaseDurationMs = nonnegativeInteger(options.leaseDurationMs ?? 30_000, 'leaseDurationMs');
    if (this.leaseDurationMs === 0) throw new RangeError('leaseDurationMs must be positive');
    this.maxGlobalCoding = nonnegativeInteger(options.maxGlobalCoding ?? 3, 'maxGlobalCoding');
    this.maxPendingReview = nonnegativeInteger(options.maxPendingReview ?? 2, 'maxPendingReview');
    this.defaultProviderLimit = nonnegativeInteger(
      typeof options.maxPerProvider === 'number' ? options.maxPerProvider : 2, 'maxPerProvider',
    );
    this.providerLimits = new Map(Object.entries(typeof options.maxPerProvider === 'object' ? options.maxPerProvider : {})
      .map(([provider, limit]) => [provider, nonnegativeInteger(limit, `maxPerProvider.${provider}`)]));
    this.routeProvider = options.routeProvider ?? (() => 'codex');
    this.projectIds = typeof options.projectIds === 'function' ? options.projectIds
      : options.projectIds ? [...options.projectIds] : undefined;
    this.resolveRoute = options.resolveRoute;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  pauseProject(projectId: string, nowMs: number): void {
    this.setProjectStatus(projectId, 'paused', nowMs);
  }

  resumeProject(projectId: string, nowMs: number): void {
    this.setProjectStatus(projectId, 'active', nowMs);
  }

  pauseTask(taskId: string, opts?: TransitionOptions): TaskLeaseState {
    return this.state.transitionTask(taskId, 'paused', opts);
  }

  resumeTask(taskId: string, opts?: TransitionOptions): TaskLeaseState {
    const task = this.state.getTask(taskId);
    if (task.status !== 'paused') throw new InvalidStateTransitionError(taskId, task.status, 'queued');
    return this.state.transitionTask(taskId, 'queued', opts);
  }

  deferTask(taskId: string, nowMs: number): { queueOrder: number; deferCount: number } {
    nonnegativeInteger(nowMs, 'nowMs');
    return writeTransaction(this.ledger.db, () => {
      const task = this.state.getTask(taskId);
      if (task.status !== 'queued' && task.status !== 'rework_queued') {
        throw new TaskNotDeferrableError(taskId, task.status);
      }
      const deferred = this.ledger.db.prepare(`
        UPDATE tasks
        SET queue_order = (SELECT COALESCE(MAX(queue_order), 0) + 1 FROM tasks),
          defer_count = defer_count + 1, updated_at = ?
        WHERE id = ? RETURNING queue_order AS queueOrder, defer_count AS deferCount
      `).get(nowMs, taskId) as { queueOrder: number; deferCount: number };
      this.ledger.appendEvent({
        ts: nowMs, entityType: 'task', entityId: taskId, taskId,
        fencingToken: task.fencingToken, eventType: 'task.deferred', payload: { ...deferred },
      });
      return { ...deferred };
    });
  }

  tick(nowMs: number, onlyTaskId?: string): TickResult {
    return writeTransaction(this.ledger.db, () => this.claimReadyTasks(nowMs, onlyTaskId));
  }

  private claimReadyTasks(nowMs: number, onlyTaskId?: string): TickResult {
    const outcome: TickResult = {
      reclaimed: this.state.reclaimExpiredLeases(nowMs), dispatches: [], skipped: [], blockedReason: null,
    };
    settleImpossibleDagTasks(this.ledger, nowMs);
    if (this.paused) return { ...outcome, blockedReason: 'scheduler_paused' };
    if (this.pendingReviewCount() >= this.maxPendingReview) {
      return { ...outcome, blockedReason: 'pending_review_backpressure' };
    }

    const { coding, projectCounts, providerCounts } = this.capacity(nowMs);
    const expressEnabled = this.express.maxGlobal > 0 && this.express.maxPerProject > 0;
    const activeExpressByProject = new Map<string, number>();
    let activeExpress = 0;
    if (expressEnabled) {
      for (const task of expressTasks(this.ledger.db, nowMs)) {
        if (!task.active) continue;
        activeExpress++;
        activeExpressByProject.set(task.projectId, (activeExpressByProject.get(task.projectId) ?? 0) + 1);
      }
    }
    const heldResources = (this.ledger.db.prepare(`
      SELECT id, project_id AS projectId, spec_json AS specJson FROM tasks t
      WHERE (status IN ('claimed','running','verifying','merging') AND lease_expires_at > ?)
        OR EXISTS (SELECT 1 FROM executions e WHERE e.task_id = t.id
          AND e.status IN ('starting','running') AND e.dispatch_id IS NOT NULL
          AND e.fencing_token < t.fencing_token AND json_extract(e.summary_json, '$.worktreeSelector') IS NOT NULL)
    `).all(nowMs) as { id: string; projectId: string; specJson: string }[]).map(({ id, projectId, specJson }) =>
      ({ id, ...taskResources(projectId, JSON.parse(specJson) as JsonValue) }));
    const candidates = this.ledger.db.prepare(`
      SELECT t.id AS taskId, t.title, t.project_id AS projectId, t.spec_json AS specJson, p.max_concurrency AS maxConcurrency,
        p.routes_json AS routesJson,
        COALESCE(? AND json_extract(t.spec_json, '$.lane') = 'express', 0) AS express,
        CASE WHEN t.created_at <= ? THEN t.created_at END AS agedAt
      FROM tasks t JOIN projects p ON p.id = t.project_id
      WHERE p.status = 'active' AND t.status IN (${queuedStatuses}) AND (? IS NULL OR t.id = ?)
      ORDER BY express DESC, (agedAt IS NOT NULL AND NOT express) DESC,
        CASE WHEN NOT express THEN agedAt END ASC, t.priority DESC, t.queue_order ASC, t.created_at ASC, t.id ASC
    `).all(Number(expressEnabled), Math.max(-1, nowMs - this.express.agingBoostMinutes * 60_000),
      onlyTaskId ?? null, onlyTaskId ?? null) as unknown as CandidateRow[];

    let codingTotal = coding;
    const eligible = this.projectIds ? new Set(resolveProjectList(this.projectIds)) : undefined;
    for (const { taskId, title, projectId, maxConcurrency, specJson, routesJson, express } of candidates) {
      if (eligible && !eligible.has(projectId)) continue;
      const projectExpress = activeExpressByProject.get(projectId) ?? 0;
      if (!express && projectExpress > 0) {
        outcome.skipped.push({ taskId, reason: 'express_freeze' });
        continue;
      }
      if (express && (activeExpress >= this.express.maxGlobal || projectExpress >= this.express.maxPerProject)) {
        outcome.skipped.push({ taskId, reason: 'express_capacity' });
        continue;
      }
      const dependency = evaluateTaskDependencies(this.ledger.db, taskId);
      if (!dependency.satisfied) {
        outcome.skipped.push({ taskId, reason: 'dependency_blocked' });
        continue;
      }
      const projectCount = projectCounts.get(projectId) ?? 0;
      const globalFull = codingTotal >= this.maxGlobalCoding + express;
      if (globalFull || projectCount >= maxConcurrency + express) {
        outcome.skipped.push({ taskId, reason: globalFull ? 'global_concurrency' : 'project_concurrency' });
        continue;
      }
      const candidate = { taskId, projectId, spec: JSON.parse(specJson) as JsonValue };
      const resources = taskResources(projectId, candidate.spec);
      if (heldResources.some((held) => held.id === taskId || resourcesConflict(resources, held))) {
        outcome.skipped.push({ taskId, reason: 'resource_conflict' });
        continue;
      }
      const route = this.resolveRoute
        ? this.resolveRoute({ ...candidate, title, routes: routesJson ? JSON.parse(routesJson) as JsonValue : null })
        : configuredRoute(routesJson, candidate.spec);
      const provider = this.resolveRoute ? route?.provider.trim()
        : route?.provider ?? readProvider(candidate.spec) ?? this.routeProvider(candidate)?.trim();
      if (!provider) {
        outcome.skipped.push({ taskId, reason: 'no_provider' });
        continue;
      }
      const providerCount = providerCounts.get(provider) ?? 0;
      if (providerCount >= this.providerLimit(provider) + express) {
        outcome.skipped.push({ taskId, reason: 'provider_concurrency' });
        continue;
      }

      try {
        const task = this.state.claimTask(taskId, this.ownerId, this.leaseDurationMs, nowMs);
        this.reservations.set(taskId, { provider, fencingToken: task.fencingToken });
        outcome.dispatches.push({ ...candidate, ...route, provider, task });
        heldResources.push({ id: taskId, ...resources });
        codingTotal += 1;
        projectCounts.set(projectId, projectCount + 1);
        providerCounts.set(provider, providerCount + 1);
        if (express) {
          activeExpress++;
          activeExpressByProject.set(projectId, projectExpress + 1);
        }
      } catch (error) {
        if (!(error instanceof TaskNotClaimableError || error instanceof TaskNotFoundError)) throw error;
        outcome.skipped.push({ taskId, reason: 'task_no_longer_claimable' });
      }
    }
    return outcome;
  }

  /** Reserves author capacity while a verifying attempt is asked to resume writing. */
  reserveRework(taskId: string, fencingToken: number, provider: string, nowMs: number): boolean {
    const task = this.state.getTask(taskId);
    if (task.status !== 'verifying' || task.fencingToken !== fencingToken || (task.leaseExpiresAt ?? 0) <= nowMs) return false;
    const { coding, providerCounts } = this.capacity(nowMs);
    if (coding >= this.maxGlobalCoding || (providerCounts.get(provider) ?? 0) >= this.providerLimit(provider)) return false;
    this.reworkReservations.set(taskId, { provider, fencingToken });
    return true;
  }

  releaseReworkReservation(taskId: string, fencingToken: number): void {
    if (this.reworkReservations.get(taskId)?.fencingToken === fencingToken) this.reworkReservations.delete(taskId);
  }

  /** Point-in-time snapshot of global coding occupancy and pending-review backpressure limits. */
  limits(nowMs = Date.now()): SchedulerLimitsSnapshot {
    const { coding } = this.capacity(nowMs);
    const pendingReviewCount = this.pendingReviewCount();
    return {
      activeCoding: coding,
      maxGlobalCoding: this.maxGlobalCoding,
      maxPerProvider: this.defaultProviderLimit,
      pendingReviewCount,
      maxPendingReview: this.maxPendingReview,
      backpressurePaused: pendingReviewCount >= this.maxPendingReview,
    };
  }

  private capacity(nowMs: number) {
    const active = this.ledger.db.prepare(`
      SELECT id, project_id AS projectId, fencing_token AS fencingToken, status FROM tasks
      WHERE status IN (${codingStatuses}, 'verifying') AND lease_expires_at > ?
    `).all(nowMs) as { id: string; projectId: string; fencingToken: number; status: TaskStatus }[];
    const projectCounts = new Map<string, number>();
    const authors = new Map<string, number>();
    const verifying = new Map<string, number>();
    for (const { id, projectId, fencingToken, status } of active) {
      projectCounts.set(projectId, (projectCounts.get(projectId) ?? 0) + 1);
      (status === 'verifying' ? verifying : authors).set(id, fencingToken);
    }
    const providerCounts = this.providerCounts(authors, nowMs);
    for (const [taskId, { provider, fencingToken }] of this.reworkReservations) {
      if (verifying.get(taskId) !== fencingToken) {
        this.reworkReservations.delete(taskId);
      } else {
        providerCounts.set(provider, (providerCounts.get(provider) ?? 0) + 1);
      }
    }
    return { coding: authors.size + this.reworkReservations.size, projectCounts, providerCounts };
  }

  private providerLimit(provider: string): number {
    return this.providerLimits.get(provider) ?? this.defaultProviderLimit;
  }

  private pendingReviewCount(): number {
    const result = this.ledger.db.prepare(`
      SELECT COUNT(*) AS total FROM (
        SELECT id FROM tasks WHERE status = 'needs_decision'
        UNION SELECT task_id FROM decision_cards WHERE status = 'open' AND task_id IS NOT NULL
        UNION ALL SELECT NULL FROM decision_cards WHERE status = 'open' AND task_id IS NULL AND kind != 'low_disk_space'
      )
    `).get() as { total: number };
    return result.total;
  }

  private providerCounts(codingTokens: ReadonlyMap<string, number>, nowMs: number): Map<string, number> {
    const active = this.ledger.db.prepare(`
      SELECT e.provider, COUNT(*) AS total FROM executions e JOIN tasks t ON t.id = e.task_id
      WHERE e.status IN ('starting', 'running') AND t.status IN (${codingStatuses})
        AND e.fencing_token = t.fencing_token AND t.lease_expires_at > ?
      GROUP BY e.provider
    `).all(nowMs) as { provider: string; total: number }[];
    const counts = new Map(active.map(({ provider, total }) => [provider, total]));
    const hasExecution = this.ledger.db.prepare('SELECT 1 FROM executions WHERE task_id = ? AND fencing_token = ? LIMIT 1');
    for (const [taskId, { provider, fencingToken }] of this.reservations) {
      if (codingTokens.get(taskId) !== fencingToken || hasExecution.get(taskId, fencingToken)) {
        this.reservations.delete(taskId);
      } else {
        counts.set(provider, (counts.get(provider) ?? 0) + 1);
      }
    }
    return counts;
  }

  private setProjectStatus(projectId: string, status: 'active' | 'paused', nowMs: number): void {
    nonnegativeInteger(nowMs, 'nowMs');
    writeTransaction(this.ledger.db, () => {
      const project = this.ledger.db.prepare('SELECT status FROM projects WHERE id = ?').get(projectId);
      if (!project) throw new Error(`Project ${projectId} does not exist`);
      if (project.status === status) return;
      if (project.status !== 'active' && project.status !== 'paused') {
        throw new Error(`Project ${projectId} cannot change scheduling status from ${String(project.status)}`);
      }
      this.ledger.db.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ?').run(status, nowMs, projectId);
      this.ledger.appendEvent({
        ts: nowMs, entityType: 'project', entityId: projectId,
        eventType: status === 'paused' ? 'project.paused' : 'project.resumed', payload: { status },
      });
    });
  }
}
