import { randomUUID } from 'node:crypto';
import type { JsonValue } from '../ledger/events.js';
import type { Ledger } from '../ledger/ledger.js';
import { writeTransaction } from '../ledger/transaction.js';
import { Scheduler, TaskNotDeferrableError } from '../scheduler/scheduler.js';
import { InvalidStateTransitionError, LeaseExpiredError, StaleFencingTokenError, TaskNotFoundError } from '../state/errors.js';
import { TASK_STATUSES } from '../state/status.js';

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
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
  if (error instanceof TaskNotFoundError) return new ApiError(404, 'Task not found');
  if (error instanceof InvalidStateTransitionError || error instanceof TaskNotDeferrableError || error instanceof StaleFencingTokenError
    || error instanceof LeaseExpiredError) return new ApiError(409, error.message);
  return new ApiError(500, 'Internal server error');
}

function jsonColumn(value: unknown): JsonValue {
  return typeof value === 'string' ? JSON.parse(value) as JsonValue : null;
}

const projectFields = 'id,name,repo_path AS repoPath,default_branch AS defaultBranch,verify_command AS verifyCommand,max_concurrency AS maxConcurrency,status,created_at AS createdAt,updated_at AS updatedAt';
const taskFields = 'id,project_id AS projectId,title,spec_json AS spec,status,priority,queue_order AS queueOrder,defer_count AS deferCount,rework_count AS reworkCount,max_rework AS maxRework,verdict,verdict_evidence_json AS verdictEvidence,created_at AS createdAt,updated_at AS updatedAt';
const cardFields = 'id,project_id AS projectId,task_id AS taskId,kind,title,context_md AS contextMd,question,options_json AS options,recommended_option AS recommendedOption,status,answer_text AS answerText,answered_at AS answeredAt,created_at AS createdAt';

export class KernelApiService {
  constructor(private readonly ledger: Ledger, private readonly scheduler = new Scheduler(ledger),
    private readonly notify: () => void = () => {}) {}

  health() {
    const counts = this.ledger.db.prepare(`SELECT
      (SELECT COUNT(*) FROM tasks WHERE status IN ('claimed','running','verifying','merging')) AS activeTasks,
      (SELECT COUNT(*) FROM decision_cards WHERE status='open') AS pendingDecisions`).get();
    return { status: 'ok', now: new Date().toISOString(), ...counts };
  }

  listProjects() {
    return this.ledger.db.prepare(`SELECT ${projectFields} FROM projects ORDER BY created_at,id`).all();
  }

  registerProject(data: Record<string, unknown>) {
    const id = data.id === undefined ? randomUUID() : stringField(data, 'id', 200);
    const name = stringField(data, 'name', 500);
    const repoPath = stringField(data, 'repoPath');
    const defaultBranch = data.defaultBranch === undefined ? 'main' : stringField(data, 'defaultBranch', 500);
    const verifyCommand = stringField(data, 'verifyCommand');
    const maxConcurrency = integer(data.maxConcurrency ?? 1, 'maxConcurrency', 1);
    const now = Date.now();
    const result = writeTransaction(this.ledger.db, () => {
      if (this.ledger.db.prepare('SELECT 1 FROM projects WHERE id=?').get(id)) throw new ApiError(409, 'Project already exists');
      const project = this.ledger.db.prepare(`INSERT INTO projects
        (id,name,repo_path,default_branch,verify_command,max_concurrency,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?) RETURNING ${projectFields}`).get(id, name, repoPath, defaultBranch, verifyCommand, maxConcurrency, now, now);
      this.ledger.appendEvent({ ts: now, entityType: 'project', entityId: id, eventType: 'project.registered', payload: { name } });
      return project;
    });
    this.notify();
    return result;
  }

  listTasks(filter: Record<string, unknown>) {
    const status = filter.status === undefined ? null : stringField(filter, 'status');
    if (status !== null && !TASK_STATUSES.some((value) => value === status)) throw new ApiError(400, 'Invalid task status');
    const projectId = filter.projectId === undefined ? null : stringField(filter, 'projectId', 200);
    return this.ledger.db.prepare(`SELECT ${taskFields} FROM tasks WHERE (? IS NULL OR status=?) AND (? IS NULL OR project_id=?)
      ORDER BY priority DESC,queue_order,created_at,id`).all(status, status, projectId, projectId)
      .map((task) => ({ ...task, spec: jsonColumn(task.spec), verdictEvidence: jsonColumn(task.verdictEvidence) }));
  }

  enqueueTask(data: Record<string, unknown>) {
    const id = data.id === undefined ? randomUUID() : stringField(data, 'id', 200);
    const projectId = stringField(data, 'projectId', 200);
    const title = stringField(data, 'title', 500);
    const spec = JSON.stringify(data.spec ?? {});
    const priority = integer(data.priority ?? 0, 'priority', -Number.MAX_SAFE_INTEGER);
    const maxRework = integer(data.maxRework ?? 2, 'maxRework', 0);
    const now = Date.now();
    const result = writeTransaction(this.ledger.db, () => {
      if (!this.ledger.db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) throw new ApiError(404, 'Project not found');
      if (this.ledger.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(id)) throw new ApiError(409, 'Task already exists');
      const task = this.ledger.db.prepare(`INSERT INTO tasks
        (id,project_id,title,spec_json,priority,queue_order,max_rework,created_at,updated_at)
        VALUES (?,?,?,?,?,(SELECT COALESCE(MAX(queue_order),0)+1 FROM tasks),?,?,?) RETURNING ${taskFields}`)
        .get(id, projectId, title, spec, priority, maxRework, now, now);
      this.ledger.appendEvent({ ts: now, entityType: 'task', entityId: id, taskId: id, fencingToken: 0,
        eventType: 'task.enqueued', payload: { projectId, title, priority } });
      return { ...task, spec: jsonColumn(task?.spec), verdictEvidence: null };
    });
    this.notify();
    return result;
  }

  taskAction(id: string, action: 'defer' | 'pause' | 'resume', data: Record<string, unknown> = {}) {
    const nowMs = Date.now();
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
      const updated = this.ledger.db.prepare(`UPDATE decision_cards SET status='answered',answer_text=?,answered_at=?
        WHERE id=? AND status='open' RETURNING ${cardFields}`).get(answer, now, id);
      this.ledger.appendEvent({ ts: now, entityType: 'decision', entityId: id, taskId: typeof card.taskId === 'string' ? card.taskId : null,
        eventType: 'decision.answered', payload: { answer, projectId: String(card.projectId) } });
      return { ...updated, options: jsonColumn(updated?.options) };
    });
    this.notify();
    return result;
  }

  pollEvents(data: Record<string, unknown>) {
    return this.ledger.queryEvents({ afterSeq: integer(data.afterSeq ?? 0, 'afterSeq', 0), limit: integer(data.limit ?? 100, 'limit', 1, 1000) });
  }
}
