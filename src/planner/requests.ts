import { randomUUID } from 'node:crypto';
import { MAX_ATTACHMENTS, normalizeAttachments, normalizeOwnerVerbatim } from '../autopilot/spec.js';
import type { JsonValue } from '../ledger/events.js';
import type { Ledger } from '../ledger/ledger.js';
import { writeTransaction } from '../ledger/transaction.js';
import { TaskStateMachine } from '../state/state-machine.js';
import { addTaskEdges, type ProposedEdge } from '../v2/dag.js';
import { workflowModeToVerifyProfile } from '../v2/workflow-modes.js';
import { isWaveStructuredPlan, type ParsedPlan, type PlannedTask, type PlanWave } from './protocol.js';

export const statuses = ['queued', 'planning', 'needs_clarification', 'planned', 'answered', 'failed', 'cancelled'];
export const requestFields = `id,project_id AS projectId,prompt,mode,status,round,max_rounds AS maxRounds,
  active_dispatch_id AS activeDispatchId,active_environment AS activeEnvironment,provider,model,
  decision_card_id AS decisionCardId,enqueued_task_ids_json AS enqueuedTaskIds,summary,error,
  created_at AS createdAt,updated_at AS updatedAt`;

export interface RequestSubmissionContext {
  baseRef?: string;
  forceFullVerify?: boolean;
  attachments: string[];
  ownerVerbatim?: string;
}

export function requestSubmissionContext(ledger: Ledger, requestId: string): RequestSubmissionContext {
  const row = ledger.db.prepare(`SELECT payload_json AS payload FROM events
    WHERE entity_type='request' AND entity_id=? AND event_type='request.submitted' ORDER BY seq LIMIT 1`).get(requestId) as
    { payload?: string } | undefined;
  let baseRef: string | undefined;
  let forceFullVerify: boolean | undefined;
  let attachments: string[] = [];
  let ownerVerbatim: string | undefined;
  if (typeof row?.payload === 'string') {
    try {
      const parsed = JSON.parse(row.payload) as Record<string, unknown>;
      if (typeof parsed.baseRef === 'string') baseRef = parsed.baseRef;
      if (typeof parsed.forceFullVerify === 'boolean') forceFullVerify = parsed.forceFullVerify;
      attachments = normalizeAttachments(parsed.attachments);
      ownerVerbatim = normalizeOwnerVerbatim(parsed.ownerVerbatim);
    } catch {
      // Ignore malformed historical event payloads.
    }
  }
  if (!ownerVerbatim) {
    const req = ledger.db.prepare('SELECT prompt FROM plan_requests WHERE id=?').get(requestId) as { prompt?: string } | undefined;
    ownerVerbatim = normalizeOwnerVerbatim(req?.prompt);
  }
  return {
    ...(baseRef !== undefined ? { baseRef } : {}),
    attachments,
    ...(forceFullVerify !== undefined ? { forceFullVerify } : {}),
    ...(ownerVerbatim !== undefined ? { ownerVerbatim } : {}),
  };
}

export function requestBaseRef(ledger: Ledger, requestId: string): string | undefined {
  return requestSubmissionContext(ledger, requestId).baseRef;
}

export function requestRow(row: Record<string, unknown>) {
  return { ...row, id: String(row.id), status: String(row.status), round: Number(row.round),
    decisionCardId: row.decisionCardId as string | null, enqueuedTaskIds: JSON.parse(String(row.enqueuedTaskIds)) as string[] };
}

export function requestEvent(ledger: Ledger, id: string, now: number, eventType: string, payload: JsonValue, note?: string) {
  const row = ledger.db.prepare('SELECT project_id, fencing_token FROM plan_requests WHERE id=?').get(id)!;
  const event = ledger.appendEvent({ ts: now, entityType: 'request', entityId: id, fencingToken: Number(row.fencing_token),
    eventType, payload });
  if (note) ledger.db.prepare('INSERT INTO project_notes VALUES (?,?,?)').run(event.seq, row.project_id!, note);
}

export function resumeRequest(ledger: Ledger, cardId: string, answer: string, now: number) {
  const row = ledger.db.prepare(`UPDATE plan_requests SET status='queued',round=round+1,decision_card_id=NULL,updated_at=?
    WHERE decision_card_id=? AND status='needs_clarification' AND round<max_rounds RETURNING id,round`).get(now, cardId);
  if (!row) throw new Error('Inactive clarification');
  const card = ledger.db.prepare('SELECT question,options_json,recommended_option FROM decision_cards WHERE id=?').get(cardId)!;
  const options = JSON.parse(String(card.options_json)) as string[];
  const choice = answer.trim();
  const selected = /^(推荐|推荐选项|recommended)$/i.test(choice) ? String(card.recommended_option)
    : /^[1-3]$/.test(choice) ? options[Number(choice) - 1] ?? answer : answer;
  requestEvent(ledger, String(row.id), now, 'request.clarification_answered',
    { decisionCardId: cardId, question: String(card.question), answer: selected, round: Number(row.round) - 1 },
    row.id + ' · ' + card.question + ' ' + selected);
}

export type RequestLease = { id: string; projectId: string; token: number; owner: string; round: number; maxRounds: number;
  mode: string; prompt: string; provider: string; model?: string | null; environment: string; dispatch: string | null; run: string | null;
  workspace: string | null; base: string | null; updatedAt: number };

export function plannerRetryCount(ledger: Ledger, requestId: string): number {
  // A clarification answer advances the round. This also counts retries recorded by older kernels.
  return Number(ledger.db.prepare(`SELECT count(*) AS total FROM events
    WHERE entity_type='request' AND entity_id=? AND event_type IN ('request.retry','request.lease_expired')
    AND seq>COALESCE((SELECT MAX(seq) FROM events WHERE entity_type='request' AND entity_id=?
      AND event_type='request.clarification_answered'),0)`).get(requestId, requestId)!.total);
}

export function plannerCircuitReason(count: number): string {
  return `连续 ${count} 次规划超时/卡顿或执行失败，已熔断止损。`;
}

export function fenced<T>(ledger: Ledger, request: RequestLease, now: number, operation: () => T) {
  return writeTransaction(ledger.db, () => {
    if (!ledger.db.prepare(`SELECT 1 FROM plan_requests WHERE id=? AND status='planning'
      AND fencing_token=? AND lease_owner=? AND lease_expires_at>?`).get(request.id, request.token, request.owner, now)) return;
    return operation();
  });
}

function serializePlannedTaskSpec(
  task: PlannedTask,
  context: RequestSubmissionContext,
  waveRole?: 'intermediate' | 'join',
): string {
  const spec: Record<string, unknown> = {
    kind: task.kind,
    goal: task.goal,
    acceptance: task.acceptance,
    constraints: task.constraints,
  };
  const mergedAttachments = [...new Set([...context.attachments, ...(task.attachments ?? [])])].slice(0, MAX_ATTACHMENTS);
  if (mergedAttachments.length) spec.attachments = mergedAttachments;
  const ownerVerbatim = context.ownerVerbatim ?? task.ownerVerbatim;
  if (ownerVerbatim) spec.ownerVerbatim = ownerVerbatim;
  if (task.ownedPaths !== undefined) spec.ownedPaths = task.ownedPaths;
  if (context.forceFullVerify !== undefined) spec.forceFullVerify = context.forceFullVerify;
  if (context.baseRef !== undefined) spec.baseRef = context.baseRef;
  const workflowMode = task.workflowMode ?? (waveRole === 'join' ? 'v2_guarded' : undefined);
  if (workflowMode) spec.workflowMode = workflowMode;
  const verifyProfile = task.verifyProfile ?? (waveRole === 'intermediate' ? 'fast'
    : waveRole === 'join' ? 'standard' : workflowMode && workflowModeToVerifyProfile(workflowMode));
  if (verifyProfile) spec.verifyProfile = verifyProfile;
  if (waveRole) spec.waveRole = waveRole;
  if (task.readOnly) spec.readOnly = true;
  if (task.allowNoRepoChanges) spec.allowNoRepoChanges = true;
  if (task.resourceLocks !== undefined) spec.resourceLocks = task.resourceLocks;
  if (task.wave !== undefined) spec.wave = task.wave;
  if (task.id !== undefined) spec.planTaskId = task.id;
  return JSON.stringify(spec);
}

interface PlannedNode {
  taskId: string;
  wave: PlanWave;
  task: PlannedTask;
  isJoinTask: boolean;
}

export interface SettledPlanMeta {
  taskIds: string[];
  wavePlan: boolean;
  fanoutParentId: string | null;
  joinTaskId: string | null;
  edgeCount: number;
}

function enqueuePlannedTasks(
  ledger: Ledger,
  requestId: string,
  projectId: string,
  now: number,
  result: Extract<ParsedPlan, { action: 'enqueue' }>,
): SettledPlanMeta {
  const state = new TaskStateMachine(ledger);
  const wavePlan = isWaveStructuredPlan(result);
  const context = requestSubmissionContext(ledger, requestId);

  // Single task with no joinTask: direct standalone enqueue, zero join overhead.
  if (result.tasks.length === 1 && !result.joinTask) {
    const [single] = result.tasks;
    const taskId = randomUUID();
    state.enqueue({
      id: taskId,
      projectId,
      title: single!.title,
      spec: serializePlannedTaskSpec(single!, context),
      priority: 0,
      maxRework: 2,
    }, now);
    return { taskIds: [taskId], wavePlan: false, fanoutParentId: null, joinTaskId: null, edgeCount: 0 };
  }

  // Legacy flat multi-task plan (no wave/join/dependsOn/ownedPaths/workflowMode/resourceLocks).
  if (!wavePlan) {
    const taskIds: string[] = [];
    for (const task of result.tasks) {
      const taskId = randomUUID();
      state.enqueue({
        id: taskId,
        projectId,
        title: task.title,
        spec: serializePlannedTaskSpec(task, context),
        priority: 0,
        maxRework: 2,
      }, now);
      taskIds.push(taskId);
    }
    return { taskIds, wavePlan: false, fanoutParentId: null, joinTaskId: null, edgeCount: 0 };
  }

  // Wave / fanout structured plan: atomically persist tasks, lineage (fanout_parent_id/fanout_depth) and DAG edges.
  const nodes: PlannedNode[] = result.tasks.map(task => ({
    taskId: randomUUID(),
    wave: task.wave ?? 1,
    task,
    isJoinTask: false,
  }));
  if (result.joinTask) {
    nodes.push({
      taskId: randomUUID(),
      wave: 2,
      task: result.joinTask,
      isJoinTask: true,
    });
  }

  const wave0 = nodes.filter(node => node.wave === 0);
  const wave1 = nodes.filter(node => node.wave === 1);
  const wave2 = nodes.filter(node => node.wave === 2);
  const orderedNodes = [...wave0, ...wave1, ...wave2];

  // Choose the depth-0 root anchor for fanout_parent_id (satisfying FK tasks(id) and depth CHECK 0/1):
  // - Wave 0 present (1 task): Wave 0 is the depth-0 root; Wave 1 & Wave 2 are depth-1 children.
  // - No Wave 0, single Wave 2 joinTask: joinTask is the depth-0 root; Wave 1 parallel subtasks are depth-1 children.
  let anchor: PlannedNode | undefined;
  if (wave0.length === 1 && (wave1.length > 0 || wave2.length > 0)) {
    anchor = wave0[0];
  } else if (wave2.length === 1 && (wave1.length > 0 || wave0.length > 1)) {
    anchor = wave2[0];
  }

  // Insert anchor first so fanout_parent_id foreign key always resolves inside the transaction.
  const insertOrder = anchor
    ? [anchor, ...orderedNodes.filter(node => node !== anchor)]
    : orderedNodes;

  for (const node of insertOrder) {
    const fanoutParentId = anchor && node !== anchor ? anchor.taskId : undefined;
    state.enqueue({
      id: node.taskId,
      projectId,
      title: node.task.title,
      spec: serializePlannedTaskSpec(node.task, context, wave2.length ? (node.wave === 2 ? 'join' : 'intermediate') : undefined),
      priority: 0,
      maxRework: 2,
      ...(fanoutParentId ? { fanoutParentId } : {}),
    }, now);
  }

  const planIdToTaskId = new Map<string, string>();
  for (const node of orderedNodes) {
    if (node.task.id) planIdToTaskId.set(node.task.id, node.taskId);
  }

  const seenEdges = new Set<string>();
  const proposedEdges: ProposedEdge[] = [];
  const pushEdge = (fromTaskId: string, toTaskId: string) => {
    const key = `${fromTaskId}->${toTaskId}`;
    if (seenEdges.has(key)) return;
    seenEdges.add(key);
    proposedEdges.push({ fromTaskId, toTaskId, kind: 'depends_on', joinPolicy: 'all' });
  };

  // Explicit dependsOn edges declared in the plan.
  for (const node of orderedNodes) {
    for (const depId of node.task.dependsOn ?? []) {
      const fromTaskId = planIdToTaskId.get(depId);
      if (!fromTaskId) throw new Error(`Invalid Planner dependsOn: unknown task id "${depId}"`);
      pushEdge(fromTaskId, node.taskId);
    }
  }

  // Implicit wave barrier: Wave 0 -> Wave 1.
  for (const w0 of wave0) {
    for (const w1 of wave1) pushEdge(w0.taskId, w1.taskId);
  }

  // Implicit wave barrier: Wave 1 (or Wave 0 if no Wave 1) -> Wave 2 join node(s).
  const upstreamForJoin = wave1.length > 0 ? wave1 : wave0;
  for (const w2 of wave2) {
    for (const up of upstreamForJoin) pushEdge(up.taskId, w2.taskId);
  }

  const edges = addTaskEdges(ledger.db, proposedEdges, now);
  const taskIds = orderedNodes.map(node => node.taskId);
  const joinTaskId = wave2[0]?.taskId ?? null;
  const fanoutParentId = anchor?.taskId ?? null;

  if (anchor || edges.length > 0) {
    ledger.appendEvent({
      ts: now,
      entityType: 'workflow',
      entityId: `plan-${requestId}`,
      eventType: 'workflow.fanout_created',
      payload: {
        batchId: `plan-${requestId}`,
        requestId,
        projectId,
        taskIds,
        joinTaskId,
        edgeCount: edges.length,
        waves: {
          wave0: wave0.map(node => node.taskId),
          wave1: wave1.map(node => node.taskId),
          wave2: wave2.map(node => node.taskId),
        },
        ...(fanoutParentId ? { fanoutParentId, fanoutDepth: 1 } : {}),
      },
    });
  }

  return { taskIds, wavePlan: true, fanoutParentId, joinTaskId, edgeCount: edges.length };
}

export function settleRequest(ledger: Ledger, request: RequestLease, now: number, result: ParsedPlan): SettledPlanMeta | undefined {
  const { id, projectId, round } = request;
  return fenced(ledger, request, now, () => {
    if (result.action === 'clarify' && round >= request.maxRounds) throw new Error('Clarification round limit reached');
    if (request.mode === 'grill' && round === 1 && result.action !== 'clarify') throw new Error('Missing grill clarification');
    const { db } = ledger;
    const status = result.action === 'enqueue' ? 'planned' : result.action === 'answer' ? 'answered' : 'needs_clarification';
    let settledMeta: SettledPlanMeta = { taskIds: [], wavePlan: false, fanoutParentId: null, joinTaskId: null, edgeCount: 0 };
    let cardId = null;
    if (result.action === 'clarify') {
      cardId = randomUUID();
      db.prepare(`INSERT INTO decision_cards (id,project_id,kind,title,context_md,question,options_json,recommended_option,created_at)
        VALUES (?,?,'plan_clarification',?,?,?,?,?,?)`).run(cardId, projectId, '规划澄清 · ' + id, result.context, result.question,
          JSON.stringify(result.options), result.options[result.recommended - 1]!, now);
      ledger.appendEvent({ ts: now, entityType: 'decision', entityId: cardId, eventType: 'decision.opened',
        payload: { kind: 'plan_clarification', requestId: id, projectId, round } });
      requestEvent(ledger, id, now, 'request.clarification_requested', { decisionCardId: cardId, round, ...result });
    } else if (result.action === 'enqueue') {
      settledMeta = enqueuePlannedTasks(ledger, id, projectId, now, result);
      requestEvent(ledger, id, now, 'request.planned', {
        round,
        summary: result.summary,
        stateNote: result.stateNote,
        enqueuedTaskIds: settledMeta.taskIds,
        ...(settledMeta.wavePlan ? {
          wavePlan: true,
          fanoutParentId: settledMeta.fanoutParentId,
          joinTaskId: settledMeta.joinTaskId,
          edgeCount: settledMeta.edgeCount,
        } : {}),
      }, id + ' · ' + result.stateNote + ' · 已入队 ' + settledMeta.taskIds.join(', '));
    }
    db.prepare(`UPDATE plan_requests SET status=?,summary=?,decision_card_id=?,enqueued_task_ids_json=?,lease_owner=NULL,
      lease_expires_at=NULL,updated_at=? WHERE id=?`).run(status, result.action === 'clarify' ? null : result.summary, cardId,
        JSON.stringify(settledMeta.taskIds), now, id);
    if (result.action === 'answer') requestEvent(ledger, id, now, 'request.answered', { round, summary: result.summary });
    return settledMeta;
  });
}
