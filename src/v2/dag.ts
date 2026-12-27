import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { JsonValue } from '../ledger/events.js';
import type { Ledger } from '../ledger/ledger.js';
import { writeTransaction } from '../ledger/transaction.js';
import { TaskNotFoundError } from '../state/errors.js';

export const EDGE_KINDS = ['depends_on', 'soft_depends', 'loop_back'] as const;
export type EdgeKind = (typeof EDGE_KINDS)[number];

export const JOIN_POLICIES = ['all', 'any'] as const;
export type JoinPolicy = (typeof JOIN_POLICIES)[number];

export const ARTIFACT_KINDS = [
  'plan',
  'diff',
  'test_report',
  'review_verdict',
  'handoff_checkpoint',
  'preview_url',
  'report',
  'log',
] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export interface TaskEdge {
  id: string;
  fromTaskId: string;
  toTaskId: string;
  kind: EdgeKind;
  joinPolicy: JoinPolicy;
  createdAt: number;
}

export interface TaskArtifact {
  id: string;
  taskId: string;
  kind: ArtifactKind;
  summary: string;
  uri: string;
  sizeBytes: number;
  createdAt: number;
}

export interface DagDependencyStatus {
  satisfied: boolean;
  blockedBy: string[];
  failedUpstreams: string[];
  joinPolicy: JoinPolicy;
  impossible: boolean;
}

export class CycleDetectedError extends Error {
  constructor(readonly cycle: readonly string[]) {
    super(`Task dependency cycle detected: ${cycle.join(' -> ')}`);
    this.name = 'CycleDetectedError';
  }
}

export interface ProposedEdge {
  fromTaskId: string;
  toTaskId: string;
  kind: EdgeKind;
  joinPolicy: JoinPolicy;
}

const edgeFields = `id, from_task_id AS fromTaskId, to_task_id AS toTaskId, kind, join_policy AS joinPolicy, created_at AS createdAt`;
const artifactFields = `id, task_id AS taskId, kind, summary, uri, size_bytes AS sizeBytes, created_at AS createdAt`;

/**
 * Runs 3-color DFS cycle detection over existing DAG edges (`depends_on`, `soft_depends`)
 * combined with proposed new edges. Rejects self-loops and any directed cycle.
 */
export function assertNoDagCycle(db: DatabaseSync, proposed: readonly ProposedEdge[]): void {
  const dagProposed = proposed.filter((edge) => edge.kind !== 'loop_back');
  for (const edge of proposed) {
    if (edge.fromTaskId === edge.toTaskId) {
      throw new CycleDetectedError([edge.fromTaskId, edge.toTaskId]);
    }
  }
  if (!dagProposed.length) return;

  const adjacency = new Map<string, Set<string>>();
  const add = (from: string, to: string): void => {
    let targets = adjacency.get(from);
    if (!targets) {
      targets = new Set<string>();
      adjacency.set(from, targets);
    }
    targets.add(to);
  };

  const existing = db.prepare(`SELECT from_task_id AS fromTaskId, to_task_id AS toTaskId FROM task_edges
    WHERE kind IN ('depends_on', 'soft_depends')`).all() as { fromTaskId: string; toTaskId: string }[];
  for (const edge of existing) add(edge.fromTaskId, edge.toTaskId);
  for (const edge of dagProposed) add(edge.fromTaskId, edge.toTaskId);

  // 0 = unvisited, 1 = visiting (on stack), 2 = visited
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const visit = (node: string): void => {
    color.set(node, 1);
    stack.push(node);
    for (const next of adjacency.get(node) ?? []) {
      const state = color.get(next) ?? 0;
      if (state === 1) {
        const startIdx = stack.indexOf(next);
        throw new CycleDetectedError([...stack.slice(startIdx), next]);
      }
      if (state === 0) visit(next);
    }
    stack.pop();
    color.set(node, 2);
  };

  for (const node of adjacency.keys()) {
    if ((color.get(node) ?? 0) === 0) visit(node);
  }
}

export function addTaskEdges(
  db: DatabaseSync,
  edges: readonly ProposedEdge[],
  nowMs = Date.now(),
): TaskEdge[] {
  if (!edges.length) return [];
  const checkTask = db.prepare('SELECT 1 FROM tasks WHERE id = ?');
  for (const edge of edges) {
    if (!checkTask.get(edge.fromTaskId)) throw new TaskNotFoundError(edge.fromTaskId);
    if (!checkTask.get(edge.toTaskId)) throw new TaskNotFoundError(edge.toTaskId);
  }
  assertNoDagCycle(db, edges);

  const insert = db.prepare(`
    INSERT INTO task_edges (id, from_task_id, to_task_id, kind, join_policy, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(from_task_id, to_task_id, kind) DO UPDATE SET join_policy = excluded.join_policy
    RETURNING ${edgeFields}
  `);
  const created: TaskEdge[] = [];
  for (const edge of edges) {
    const row = insert.get(randomUUID(), edge.fromTaskId, edge.toTaskId, edge.kind, edge.joinPolicy, nowMs)!;
    created.push({
      id: String(row.id),
      fromTaskId: String(row.fromTaskId),
      toTaskId: String(row.toTaskId),
      kind: row.kind as EdgeKind,
      joinPolicy: row.joinPolicy as JoinPolicy,
      createdAt: Number(row.createdAt),
    });
  }
  return created;
}

export function listTaskEdges(db: DatabaseSync, taskId: string): { incoming: TaskEdge[]; outgoing: TaskEdge[] } {
  const parse = (row: Record<string, unknown>): TaskEdge => ({
    id: String(row.id),
    fromTaskId: String(row.fromTaskId),
    toTaskId: String(row.toTaskId),
    kind: row.kind as EdgeKind,
    joinPolicy: row.joinPolicy as JoinPolicy,
    createdAt: Number(row.createdAt),
  });
  const incoming = db.prepare(`SELECT ${edgeFields} FROM task_edges WHERE to_task_id = ? ORDER BY created_at, id`).all(taskId).map(parse);
  const outgoing = db.prepare(`SELECT ${edgeFields} FROM task_edges WHERE from_task_id = ? ORDER BY created_at, id`).all(taskId).map(parse);
  return { incoming, outgoing };
}

type DependencyRow = { fromTaskId: string; joinPolicy: JoinPolicy; fromStatus: string };
const dependencyFields = 'e.from_task_id AS fromTaskId, e.join_policy AS joinPolicy, t.status AS fromStatus';

export function evaluateTaskDependencies(db: DatabaseSync, taskId: string): DagDependencyStatus {
  const rows = db.prepare(`
    SELECT ${dependencyFields}
    FROM task_edges e
    JOIN tasks t ON t.id = e.from_task_id
    WHERE e.to_task_id = ? AND e.kind = 'depends_on'
    ORDER BY e.from_task_id ASC
  `).all(taskId) as DependencyRow[];
  return evaluateDependencyRows(rows);
}

export function evaluateTaskDependenciesBatch(db: DatabaseSync, taskIds: string[]): Map<string, DagDependencyStatus> {
  const rows = db.prepare(`
    SELECT e.to_task_id AS taskId, ${dependencyFields}
    FROM task_edges e
    JOIN tasks t ON t.id = e.from_task_id
    WHERE e.to_task_id IN (SELECT value FROM json_each(?)) AND e.kind = 'depends_on'
    ORDER BY e.to_task_id, e.from_task_id
  `).all(JSON.stringify(taskIds)) as (DependencyRow & { taskId: string })[];
  const byTask = new Map<string, DependencyRow[]>();
  for (const row of rows) {
    const incoming = byTask.get(row.taskId);
    if (incoming) incoming.push(row);
    else byTask.set(row.taskId, [row]);
  }
  return new Map([...byTask].map(([taskId, incoming]) => [taskId, evaluateDependencyRows(incoming)]));
}

function evaluateDependencyRows(rows: DependencyRow[]): DagDependencyStatus {
  if (!rows.length) {
    return { satisfied: true, blockedBy: [], failedUpstreams: [], joinPolicy: 'all', impossible: false };
  }

  const joinPolicy: JoinPolicy = rows.some((r) => r.joinPolicy === 'any') ? 'any' : 'all';
  const failedUpstreams = rows
    .filter((r) => r.fromStatus === 'failed' || r.fromStatus === 'cancelled')
    .map((r) => r.fromTaskId);
  const incomplete = rows
    .filter((r) => r.fromStatus !== 'done')
    .map((r) => r.fromTaskId);

  if (joinPolicy === 'any') {
    const anyDone = rows.some((r) => r.fromStatus === 'done');
    return {
      satisfied: anyDone,
      blockedBy: anyDone ? [] : incomplete,
      failedUpstreams,
      joinPolicy: 'any',
      impossible: !anyDone && failedUpstreams.length === rows.length,
    };
  }

  return {
    satisfied: incomplete.length === 0,
    blockedBy: incomplete,
    failedUpstreams,
    joinPolicy: 'all',
    impossible: failedUpstreams.length > 0,
  };
}

export interface UpstreamFailureSettlement {
  taskId: string;
  action: 'cancelled' | 'blocked';
  failedUpstreams: string[];
  joinPolicy: JoinPolicy;
}

/**
 * Settles queued/rework_queued downstream tasks whose hard `depends_on` preconditions
 * can no longer be satisfied because upstream task(s) terminated as failed/cancelled.
 * Propagates transitively until fixpoint inside a single write transaction.
 */
export function settleImpossibleDagTasks(ledger: Ledger, nowMs = Date.now()): UpstreamFailureSettlement[] {
  return writeTransaction(ledger.db, () => {
    const settled: UpstreamFailureSettlement[] = [];
    const sources = new Map<string, Set<string>>();
    const affected = new Map<string, { id: string; title: string; status: string }[]>();
    for (;;) {
      const candidates = ledger.db.prepare(`
        SELECT DISTINCT t.id, t.title, t.status, t.fencing_token AS fencingToken, t.spec_json AS specJson
        FROM tasks t
        JOIN task_edges e ON e.to_task_id = t.id AND e.kind = 'depends_on'
        WHERE t.status IN ('queued', 'rework_queued')
        ORDER BY t.created_at ASC, t.id ASC
      `).all() as { id: string; title: string; status: string; fencingToken: number; specJson: string }[];

      let changed = false;
      for (const candidate of candidates) {
        const dep = evaluateTaskDependencies(ledger.db, candidate.id);
        if (!dep.impossible) continue;

        let onUpstreamFailure: 'cancel' | 'block' = 'cancel';
        try {
          const parsed = JSON.parse(candidate.specJson) as Record<string, unknown>;
          if (parsed?.onUpstreamFailure === 'block') onUpstreamFailure = 'block';
        } catch {
          // Default to cancel
        }

        const nextStatus = onUpstreamFailure === 'block' ? 'paused' : 'cancelled';
        const nextToken = candidate.fencingToken + 1;
        ledger.db.prepare(`
          UPDATE tasks SET status = ?, lease_owner = NULL, lease_expires_at = NULL,
            fencing_token = ?, updated_at = ? WHERE id = ?
        `).run(nextStatus, nextToken, nowMs, candidate.id);

        const payload = {
          fromStatus: candidate.status,
          toStatus: nextStatus,
          previousFencingToken: candidate.fencingToken,
          reason: `Upstream dependency failed/cancelled (${dep.failedUpstreams.join(', ')})`,
          failedUpstreams: dep.failedUpstreams,
          joinPolicy: dep.joinPolicy,
          dagStatus: onUpstreamFailure === 'block' ? 'blocked' : 'cancelled',
        };
        ledger.appendEvent({
          entityType: 'task',
          entityId: candidate.id,
          taskId: candidate.id,
          ts: nowMs,
          fencingToken: nextToken,
          eventType: 'task.transitioned',
          payload,
        });
        if (nextStatus === 'cancelled') {
          ledger.appendEvent({
            entityType: 'task',
            entityId: candidate.id,
            taskId: candidate.id,
            ts: nowMs,
            fencingToken: nextToken,
            eventType: 'task.cancelled',
            payload,
          });
        }
        ledger.appendEvent({
          entityType: 'task',
          entityId: candidate.id,
          taskId: candidate.id,
          ts: nowMs,
          fencingToken: nextToken,
          eventType: onUpstreamFailure === 'block' ? 'dag.downstream_blocked' : 'dag.downstream_cancelled',
          payload,
        });

        const roots = new Set(dep.failedUpstreams.flatMap(id => [...(sources.get(id) ?? [id])]));
        sources.set(candidate.id, roots);
        for (const root of roots) {
          const changes = affected.get(root) ?? [];
          changes.push({ id: candidate.id, title: candidate.title, status: nextStatus });
          affected.set(root, changes);
        }
        settled.push({
          taskId: candidate.id,
          action: onUpstreamFailure === 'block' ? 'blocked' : 'cancelled',
          failedUpstreams: dep.failedUpstreams,
          joinPolicy: dep.joinPolicy,
        });
        changed = true;
      }
      if (!changed) break;
    }
    for (const [taskId, branches] of affected) {
      ledger.appendEvent({ entityType: 'task', entityId: taskId, taskId, ts: nowMs,
        eventType: 'dag.interrupted', payload: { branches } });
    }
    return settled;
  });
}

export function isDagBlockedTask(db: DatabaseSync, taskId: string, status: string): boolean {
  if (status !== 'paused') return false;
  const dep = evaluateTaskDependencies(db, taskId);
  return dep.impossible;
}

export function recordTaskArtifact(
  ledger: Ledger,
  taskId: string,
  input: { id?: string; kind: ArtifactKind; summary: string; uri: string; sizeBytes?: number; nowMs?: number },
): TaskArtifact {
  const summary = input.summary.trim();
  const uri = input.uri.trim();
  if (!summary || summary.length > 2048 || summary.includes('\0')) {
    throw new RangeError('Artifact summary must be 1..2048 characters');
  }
  if (!uri || uri.length > 2000 || uri.includes('\0')) {
    throw new RangeError('Artifact uri must be 1..2000 characters');
  }
  let sizeBytes = input.sizeBytes;
  if (sizeBytes === undefined) {
    if (!/^https?:\/\//i.test(uri) && existsSync(uri)) {
      try {
        sizeBytes = statSync(uri).size;
      } catch {
        sizeBytes = 0;
      }
    } else {
      sizeBytes = 0;
    }
  }
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    throw new RangeError('Artifact sizeBytes must be a non-negative safe integer');
  }
  const nowMs = input.nowMs ?? Date.now();

  return writeTransaction(ledger.db, () => {
    if (!ledger.db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(taskId)) {
      throw new TaskNotFoundError(taskId);
    }
    const id = input.id ?? randomUUID();
    const row = ledger.db.prepare(`
      INSERT INTO task_artifacts (id, task_id, kind, summary, uri, size_bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      RETURNING ${artifactFields}
    `).get(id, taskId, input.kind, summary, uri, sizeBytes, nowMs)!;

    const artifact: TaskArtifact = {
      id: String(row.id),
      taskId: String(row.taskId),
      kind: row.kind as ArtifactKind,
      summary: String(row.summary),
      uri: String(row.uri),
      sizeBytes: Number(row.sizeBytes),
      createdAt: Number(row.createdAt),
    };
    ledger.appendEvent({
      entityType: 'artifact',
      entityId: artifact.id,
      taskId,
      ts: nowMs,
      eventType: 'artifact.recorded',
      payload: artifact as unknown as JsonValue,
    });
    return artifact;
  });
}

export function listTaskArtifacts(db: DatabaseSync, taskId: string): TaskArtifact[] {
  if (!db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(taskId)) {
    throw new TaskNotFoundError(taskId);
  }
  const rows = db.prepare(`
    SELECT ${artifactFields} FROM task_artifacts WHERE task_id = ? ORDER BY created_at ASC, id ASC
  `).all(taskId);
  return rows.map((row) => ({
    id: String(row.id),
    taskId: String(row.taskId),
    kind: row.kind as ArtifactKind,
    summary: String(row.summary),
    uri: String(row.uri),
    sizeBytes: Number(row.sizeBytes),
    createdAt: Number(row.createdAt),
  }));
}
