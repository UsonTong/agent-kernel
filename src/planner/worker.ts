import { randomUUID } from 'node:crypto';
import type { AutopilotOptions, AutopilotOrca } from '../autopilot/autopilot.js';
import { projectModels, readModelSettings } from '../autopilot/model-settings.js';
import { prepareTaskBase, syncProjectBaseline } from '../autopilot/origin.js';
import { resolveProjectList } from '../autopilot/projects.js';
import { parseTaskSpec } from '../autopilot/spec.js';
import { withKernelGit } from '../handoff/git.js';
import type { Ledger } from '../ledger/ledger.js';
import { writeTransaction } from '../ledger/transaction.js';
import type { OrcaWorkerEvent } from '../orca/adapter.js';
import { observeDispatch, sampleWorker, waitingForHuman } from '../orca/observation.js';
import { OrcaStartOutcomeUnknownError, OrcaWorkerBlockedError, type OrcaRecord } from '../orca/runner.js';
import { recordProviderCooldown } from '../routing/budget.js';
import { classifyFailure } from '../routing/failures.js';
import { chooseRoute, type ProviderAvailability, type RouteChoice } from '../routing/router.js';
import { collectAndRecordStepUsage, mapFailureToOutcome, type StepOutcome } from '../telemetry/step-usage.js';
import { flushMemory, readMemory } from './memory.js';
import { parsePlan, plannerBrief } from './protocol.js';
import { fenced, plannerCircuitReason, plannerRetryCount, requestEvent, requestSubmissionContext, settleRequest, type RequestLease } from './requests.js';
import { migratePlanner } from './schema.js';

type Project = { id: string; repo: string; branch: string; target: string; selector: string | null };
const fields = `id,project_id AS projectId,fencing_token AS token,lease_owner AS owner,round,max_rounds AS maxRounds,
  mode,prompt,provider,model,active_environment AS environment,active_dispatch_id AS dispatch,run_id AS run,
  workspace,base_commit AS base,updated_at AS updatedAt`;

function canonicalProvider(name: string): string {
  const normalized = name.trim().toLowerCase();
  if (normalized === 'agy') return 'antigravity';
  if (normalized === 'claude-code') return 'claude';
  if (normalized === 'codex-app') return 'codex';
  return normalized;
}

function route(options: AutopilotOptions, projectId: string, available: ProviderAvailability) {
  const allowed = (name: string) => ['codex','claude','antigravity'].includes(name);
  const fallbackProviders = (options.router?.fallbackProviders ?? ['codex','claude','antigravity']).filter(allowed);
  const models = options.modelSettingsPath ? projectModels(readModelSettings(options.modelSettingsPath, fallbackProviders[0] ?? 'codex'), projectId) : undefined;
  const preferred = models?.planner ?? models?.frontend ?? { provider: fallbackProviders[0] ?? 'codex' };
  const decision = chooseRoute(parseTaskSpec({ kind: 'research' }, 'Planner'), null, {
    defaultRoutes: { research: preferred }, fallbackProviders,
    availability: provider => allowed(provider) ? available(provider) : { allowed: false, reason: 'excluded' },
  });
  const chosen = decision.route;
  if (models && chosen?.fallbackFrom) {
    const mapped = [models.backend, models.frontend, ...models.council]
      .find(m => canonicalProvider(m.provider) === canonicalProvider(chosen.provider));
    if (mapped) Object.assign(chosen, mapped);
  }
  return decision;
}

class Unavailable extends Error {}
const pathOf = (workspace: string) => workspace.slice(workspace.indexOf('::') + 2);

export class Planner {
  private readonly owner = randomUUID();
  private readonly samples = new Map<string, { fingerprint: string; since: number }>();
  private readonly runMeta = new Map<string, { startedAt: number; model: string | null; effort: string | null; fallbackFrom: string | null }>();
  private readonly leaseMs: number;
  constructor(private ledger: Ledger, private options: AutopilotOptions, private now: () => number,
    private client: (environment: string) => AutopilotOrca, private available: ProviderAvailability,
    private remember: (environment: string) => Promise<void>) {
    migratePlanner(ledger);
    this.leaseMs = options.leaseDurationMs ?? 900_000;
  }

  private runKey(r: Pick<RequestLease, 'id' | 'token'>): string {
    return `${r.id}:${r.token}`;
  }

  private async recordPlanningUsage(
    r: RequestLease,
    outcome: StepOutcome,
    extras: { event?: OrcaWorkerEvent | null; workerRow?: OrcaRecord | null; meta?: Record<string, unknown> } = {},
  ): Promise<void> {
    const key = this.runKey(r);
    const meta = this.runMeta.get(key);
    const endedAt = this.now();
    const startedAt = meta?.startedAt ?? r.updatedAt;
    const orca = (() => {
      try { return this.client(r.environment); } catch { return undefined; }
    })();
    await collectAndRecordStepUsage(
      this.ledger,
      {
        taskId: `planner:${r.id}`,
        projectId: r.projectId,
        runId: r.run,
        dispatchId: r.dispatch,
        stage: 'planning',
        role: 'planner',
        attempt: r.round,
        provider: r.provider,
        model: meta?.model ?? r.model ?? null,
        effort: meta?.effort ?? null,
        workflowMode: null,
        outcome,
        exitCode: outcome === 'succeeded' ? 0 : null,
        startedAt,
        endedAt,
        durationMs: Math.max(0, endedAt - startedAt),
        dedupeKey: `planning:${r.id}:${r.token}:${r.dispatch ?? 'nodisp'}`,
        meta: {
          planRequestId: r.id,
          worktreePath: r.workspace,
          round: r.round,
          mode: r.mode,
          ...(meta?.fallbackFrom ? { fallbackFrom: meta.fallbackFrom } : {}),
          ...(extras.meta ?? {}),
        },
      },
      {
        ...(extras.event ? { event: extras.event } : {}),
        ...(extras.workerRow ? { workerRow: extras.workerRow } : {}),
      },
      {
        local: r.environment === (this.options.localEnvironment ?? 'wsl-local'),
        ...(orca ? { orca } : {}),
        ...(this.options.ccSwitchDbPath ? { ccSwitchDbPath: this.options.ccSwitchDbPath } : {}),
        ...(this.options.onError ? { onError: this.options.onError } : {}),
      },
    );
  }

  tick(track: (key: string, operation: () => Promise<void>) => void) {
    const projects = this.ledger.db.prepare(`SELECT id,repo_path AS repo,default_branch AS branch,execution_environment AS target,
      orca_repo AS selector FROM projects p WHERE EXISTS (SELECT 1 FROM plan_requests r WHERE r.project_id=p.id
      AND (r.active_dispatch_id IS NOT NULL OR r.status='planning' OR (p.status='active' AND r.status='queued')))`).all() as Project[];
    const enabled = new Set(resolveProjectList(this.options.projectIds));
    for (const project of projects) {
      if (enabled.has(project.id)) track('planner:' + project.id, () => this.advance(project));
    }
  }

  private async advance(project: Project) {
    const { db } = this.ledger;
    const now = this.now();
    const current = db.prepare(`SELECT ${fields},status,lease_expires_at AS expires FROM plan_requests WHERE project_id=?
      AND (status='planning' OR active_dispatch_id IS NOT NULL) ORDER BY status='planning' LIMIT 1`).get(project.id) as
        (RequestLease & { status: string; expires: number }) | undefined;
    if (current) {
      if (current.status !== 'planning') return this.cleanup(current);
      if (current.expires <= now) {
        writeTransaction(db, () => {
          const count = plannerRetryCount(this.ledger, current.id) + 1;
          const tripped = count >= (this.options.plannerMaxStallRetries ?? 3);
          const reason = tripped ? plannerCircuitReason(count) : null;
          if (db.prepare(`UPDATE plan_requests SET status=?,error=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=?
            WHERE id=? AND status='planning' AND fencing_token=? AND lease_expires_at<=?`)
            .run(tripped ? 'failed' : 'queued', reason, now, current.id, current.token, now).changes) {
            requestEvent(this.ledger, current.id, now, tripped ? 'request.failed' : 'request.lease_expired',
              { reason, round: current.round, consecutiveFailures: count, circuitTripped: tripped });
          }
        });
        return;
      }
      if (current.owner !== this.owner || !current.dispatch) return;
      if (!fenced(this.ledger, current, now, () => db.prepare('UPDATE plan_requests SET lease_expires_at=? WHERE id=?')
        .run(now + this.leaseMs, current.id))) return;
      return this.collect(current);
    }
    flushMemory(this.ledger, project.id);
    const claim = writeTransaction(db, () => {
      const row = db.prepare(`SELECT id FROM plan_requests WHERE project_id=? AND status='queued'
        AND NOT EXISTS (SELECT 1 FROM plan_requests WHERE project_id=? AND (status='planning' OR active_dispatch_id IS NOT NULL))
        ORDER BY created_at,rowid LIMIT 1`).get(project.id, project.id);
      if (!row) return;
      const count = plannerRetryCount(this.ledger, String(row.id));
      if (count >= (this.options.plannerMaxStallRetries ?? 3)) {
        const reason = plannerCircuitReason(count);
        db.prepare("UPDATE plan_requests SET status='failed',error=?,updated_at=? WHERE id=?").run(reason, now, row.id!);
        requestEvent(this.ledger, String(row.id), now, 'request.failed',
          { reason, consecutiveFailures: count, circuitTripped: true });
        return;
      }
      const { route: choice, blocked } = route(this.options, project.id, this.available);
      if (!choice) return;
      const r = db.prepare(`UPDATE plan_requests SET status='planning',fencing_token=fencing_token+1,lease_owner=?,
        lease_expires_at=?,provider=?,model=?,active_environment=?,updated_at=? WHERE id=? RETURNING ${fields}`)
        .get(this.owner, now + this.leaseMs, choice.provider, choice.model ?? null, project.target, now, row.id!) as RequestLease;
      if (choice.fallbackFrom) requestEvent(this.ledger, r.id, now, 'routing.provider_switched',
        { from: choice.fallbackFrom, to: choice.provider, reason: blocked[0]!.reason, blocked, role: 'planner' });
      requestEvent(this.ledger, r.id, now, 'request.planning_started',
        { provider: choice.provider, model: choice.model ?? null, environment: project.target, round: r.round });
      return { r, choice };
    });
    if (claim) await this.start(project, claim.r, claim.choice);
  }

  private async start(project: Project, r: RequestLease, choice: RouteChoice) {
    const { db, docsDir } = this.ledger;
    const origin = this.options.projectOrigins?.get(project.id);
    let starting = false;
    const name = 'plan-' + r.id + '-' + r.token;
    let repo: string | undefined;
    try {
      const orca = this.client(r.environment);
      const localEnv = this.options.localEnvironment ?? 'wsl-local';
      const remote = r.environment !== localEnv;
      if (remote && (!origin || !project.selector)) throw new Error('Missing host origin');
      const source = remote ? origin!.repoPath : project.repo;
      repo = await orca.findRepoId(source, project.selector ?? undefined);
      if (!repo) throw new Error('Planner repository mismatch');
      const submission = requestSubmissionContext(this.ledger, r.id);
      const baseRef = submission.baseRef;
      const base = baseRef ? await prepareTaskBase(project.repo, baseRef, origin, this.options.tempRoot)
        : origin ? (await syncProjectBaseline(project.repo, project.branch, origin, this.options.tempRoot)).commit
        : await withKernelGit(this.options.tempRoot, git => git.commitOid(project.repo, 'refs/heads/' + project.branch));
      const history = db.prepare(`SELECT payload_json FROM events WHERE entity_type='request' AND entity_id=?
        AND event_type='request.clarification_answered' ORDER BY seq`).all(r.id).map(row => JSON.parse(String(row.payload_json)));
      const spec = plannerBrief(
        {
          ...r,
          ...(submission.attachments.length ? { attachments: submission.attachments } : {}),
          ...(submission.ownerVerbatim ? { ownerVerbatim: submission.ownerVerbatim } : {}),
        },
        readMemory(docsDir, project.id),
        history,
      );
      if (!fenced(this.ledger, r, this.now(), () => true)) return;
      const runMeta = {
        startedAt: this.now(),
        model: choice.model ?? null,
        effort: choice.effort ?? null,
        fallbackFrom: choice.fallbackFrom ?? null,
      };
      this.runMeta.set(this.runKey(r), runMeta);
      starting = true;
      const worker = await orca.startWorker({
        taskId: 'planner:' + r.id, fencingToken: r.token, agent: choice.provider,
        ...(choice.model ? { model: choice.model } : {}), ...(choice.effort ? { effort: choice.effort } : {}),
        worktree: 'new-top-level', repo: 'id:' + repo, baseBranch: base, name,
        taskTitle: 'Planner ' + r.id, spec, setup: 'skip', startTimeoutMs: 90_000, keepOpen: true,
        onEffortFallback: (effort, rejection) => {
          const now = this.now();
          const recorded = fenced(this.ledger, r, now, () => {
            requestEvent(this.ledger, r.id, now, 'request.effort_downgraded', {
              provider: choice.provider, model: runMeta.model, from: runMeta.effort, to: effort, reason: rejection.message.slice(0, 2000),
            });
            return true;
          });
          if (!recorded) throw new Unavailable('Planner lease expired before effort fallback');
          runMeta.effort = effort;
        },
      });
      starting = false;
      r.dispatch = worker.dispatchId;
      const workspace = worker.worktree;
      if (!workspace?.startsWith(repo + '::')
        || pathOf(workspace).replaceAll('\\','/').toLowerCase() === source.replaceAll('\\','/').toLowerCase()
        || !/^(\/|[A-Za-z]:[\\/])/.test(pathOf(workspace))) throw new Error('Unsafe Planner workspace');
      r.workspace = workspace;
      if (!worker.runId) throw new Error('Missing Planner run');
      const now = this.now();
      const saved = fenced(this.ledger, r, now, () => {
        db.prepare(`UPDATE plan_requests SET active_dispatch_id=?,workspace=?,base_commit=?,run_id=?,updated_at=?
          WHERE id=?`).run(worker.dispatchId, workspace, base, worker.runId!, now, r.id);
        requestEvent(this.ledger, r.id, now, 'request.dispatched',
          { dispatchId: worker.dispatchId, runId: worker.runId!, workspace, base });
        return true;
      });
      if (!saved) await this.cleanup(r);
      else await this.remember(r.environment).catch(error => this.options.onError?.(error));
    } catch (error) {
      if (error instanceof OrcaWorkerBlockedError || error instanceof OrcaStartOutcomeUnknownError) {
        r.dispatch = error.dispatchId ?? null;
        // A blocked startup can already own a checkout. Recover its exact
        // identity before releasing the dispatch, never guess a removal path.
        if (r.dispatch && repo) {
          const row = await this.client(r.environment).showWorker?.(r.dispatch).catch(() => undefined);
          if (typeof row?.workspace === 'string' && row.workspace.startsWith(repo + '::')
            && row.workspace.replaceAll('\\','/').endsWith('/' + name)) r.workspace = row.workspace;
        }
      }
      this.fail(r, error, starting);
      const errMsg = error instanceof Error ? error.message : String(error);
      const errClass = classifyFailure({ provider: r.provider, message: errMsg }).category;
      await this.recordPlanningUsage(r, mapFailureToOutcome(errClass, errMsg), { meta: { phase: 'start', error: errMsg.slice(0, 500) } });
      if (r.dispatch) await this.cleanup(r);
    }
  }

  private async collect(r: RequestLease) {
    const orca = this.client(r.environment);
    const { db } = this.ledger;
    const stall = this.options.workerStallMs ?? 1_200_000;
    let finished = false;
    let settledReply: OrcaWorkerEvent | undefined;
    let settledRow: OrcaRecord | undefined;
    try {
      const chain = orca.showWorker ? await observeDispatch(orca, r.dispatch!, r.run) : undefined;
      settledRow = chain?.worker.row;
      if (chain && chain.ids.length > 1) {
        const dispatch = chain.worker.dispatchId;
        if (!fenced(this.ledger, r, this.now(), () => {
          requestEvent(this.ledger, r.id, this.now(), 'request.handed_on', { ids: chain.ids });
          return db.prepare('UPDATE plan_requests SET active_dispatch_id=? WHERE id=?').run(dispatch, r.id);
        })) return;
        r.dispatch = dispatch;
      }
      const reply = (await orca.peekRunMessages(r.run!)).find(event => event.dispatchId === r.dispatch);
      settledReply = reply;
      if (!reply) {
        const row = chain?.worker.row ?? {};
        if (waitingForHuman(row)) throw new Unavailable('start-blocked');
        const sample = await sampleWorker(orca, r.dispatch!, row);
        if (sample.httpStatus) throw new Unavailable('HTTP ' + sample.httpStatus);
        if (sample.rateLimited) throw new Unavailable('HTTP 429');
        const old = this.samples.get(r.id);
        const now = this.now();
        if (old?.fingerprint !== sample.fingerprint) this.samples.set(r.id, { fingerprint: sample.fingerprint, since: now });
        if ((old?.fingerprint === sample.fingerprint && now - old.since >= stall) || now - r.updatedAt >= 3 * stall) {
          throw new Unavailable('Planner stalled');
        }
        if (['failed','lost','stopped','blocked'].includes(String(row.state))) throw new Unavailable('Planner unavailable');
        return;
      }
      finished = true;
      await orca.stopWorker(r.dispatch!).catch(() => undefined);
      const path = pathOf(r.workspace!);
      const host = this.options.targets?.get(r.environment)?.host;
      const inspection = host ? await host.inspect(path) : await withKernelGit(this.options.tempRoot, async git => ({
        clean: await git.isClean(path), head: await git.commitOid(path, 'HEAD'),
      }));
      if (!inspection.clean || inspection.head !== r.base) throw new Error('Planner violated read-only workspace');
      if (!fenced(this.ledger, r, this.now(), () => {
        requestEvent(this.ledger, r.id, this.now(), 'request.workspace_checked',
          { dispatchId: r.dispatch, head: inspection.head, clean: true });
        return true;
      })) return;
      if (reply.type !== 'worker_done' || reply.payload.outcome === 'failed') {
        throw new Unavailable([reply.stopReason, reply.subject, reply.body].join(' '));
      }
      const plan = parsePlan(reply.body ?? '');
      const settled = settleRequest(this.ledger, r, this.now(), plan);
      await this.recordPlanningUsage(r, 'succeeded', {
        event: reply,
        ...(settledRow ? { workerRow: settledRow } : {}),
        meta: {
          action: plan.action,
          ...(settled && plan.action === 'enqueue' ? {
            enqueuedCount: settled.taskIds.length,
            wavePlan: settled.wavePlan,
            edgeCount: settled.edgeCount,
          } : {}),
        },
      });
    } catch (error) {
      if (!finished && !(error instanceof Unavailable) && this.now() - r.updatedAt < stall) throw error;
      this.fail(r, error, !finished || error instanceof Unavailable);
      const errMsg = error instanceof Error ? error.message : String(error);
      const errClass = classifyFailure({ provider: r.provider, message: errMsg }).category;
      await this.recordPlanningUsage(r, mapFailureToOutcome(errClass, errMsg), {
        ...(settledReply ? { event: settledReply } : {}),
        ...(settledRow ? { workerRow: settledRow } : {}),
        meta: { phase: 'collect', error: errMsg.slice(0, 500) },
      });
      finished = true;
    } finally {
      if (finished) await this.cleanup(r);
    }
    flushMemory(this.ledger, r.projectId);
  }

  private fail(r: RequestLease, error: unknown, retry: boolean) {
    const now = this.now();
    const { db } = this.ledger;
    fenced(this.ledger, r, now, () => {
      const message = error instanceof Error ? error.message : '';
      const status = /\b(?:HTTP|status|API Error:)\s+(401|403|429|50[0234])\b/i.exec(message)?.[1];
      const classification = classifyFailure({ provider: r.provider, message,
        ...(/\b429\b/.test(message) ? { httpStatus: 429 } : {}) }).category;
      const category = status === '403' ? 'auth_invalid' : classification === 'unknown' ? 'provider_unavailable' : classification;
      const count = retry ? plannerRetryCount(this.ledger, r.id) + 1 : 0;
      const tripped = count >= (this.options.plannerMaxStallRetries ?? 3);
      if (retry) {
        const times = this.options.cooldownMs;
        const delay = category === 'quota_exhausted' ? times?.quota : category === 'rate_limited' ? times?.rateLimit : times?.circuit;
        recordProviderCooldown(this.ledger, r.provider, now + (delay ?? 900_000), now, { reason: category, role: 'planner', httpStatus: status ? Number(status) : null });
      }
      const detail = tripped ? plannerCircuitReason(count) : retry ? category : /^(Invalid Planner|Planner violated|Clarification round|Missing grill)/.test(message)
        ? message : 'Planner setup or validation failed';
      const requeue = retry && !tripped;
      db.prepare(`UPDATE plan_requests SET status=?,lease_owner=NULL,lease_expires_at=NULL,error=?,updated_at=?,
        active_dispatch_id=?,workspace=?,active_environment=? WHERE id=?`)
        .run(requeue ? 'queued' : 'failed', requeue ? null : detail, now, r.dispatch, r.workspace, r.dispatch ? r.environment : null, r.id);
      requestEvent(this.ledger, r.id, now, requeue ? 'request.retry' : 'request.failed',
        { reason: detail, provider: r.provider, round: r.round, consecutiveFailures: count, circuitTripped: tripped });
    });
  }

  private async cleanup(r: RequestLease) {
    const orca = this.client(r.environment);
    this.samples.delete(r.id);
    this.runMeta.delete(this.runKey(r));
    if (r.dispatch) {
      await orca.stopWorker(r.dispatch).catch(() => undefined);
      await orca.releaseWorker(r.dispatch).catch(() => undefined);
    }
    if (r.workspace) await orca.removeWorktree?.('id:' + r.workspace, { force: true, deleteBranch: true });
    this.ledger.db.prepare(`UPDATE plan_requests SET active_dispatch_id=NULL,active_environment=NULL,workspace=NULL,
      base_commit=NULL,run_id=NULL WHERE id=? AND fencing_token=? AND status!='planning'`).run(r.id, r.token);
  }
}
