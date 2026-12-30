import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { ApiError, integer, stringField, validateAttachmentsInput, type KernelApiService } from '../api/service.js';
import type { LedgerEvent } from '../ledger/events.js';
import type { Ledger } from '../ledger/ledger.js';
import { afterCommit, writeTransaction } from '../ledger/transaction.js';
import { microEnabled } from '../policy/policy.js';
import { ADHOC_PROJECT_ID } from '../v2/workflow-modes.js';
import { classify, identifyProject, requiresGuardedWorkflow, type IntakeClassifier, type IntakeLane, type IntakeMessage } from './classifier.js';
import { digest, progressReply } from './digest.js';

export interface IntakeOptions {
  classifier?: IntakeClassifier;
  maxConcurrentTriage?: number;
  onError?: (error: unknown) => void;
}

const statuses = ['received','triaging','running','done','failed'];
type Thread = {
  id: string; title: string; projectId: string | null; lane: IntakeLane; status: string; rawText: string;
  attachments: string[]; linkedTaskId: string | null; taskStatus: string | null; summaryMd: string | null;
  errorText: string | null; source: string; createdAt: number; updatedAt: number; finishedAt: number | null; elapsedMs: number;
};
const selectThread = `SELECT i.id,i.title,i.project_id AS projectId,i.lane,i.status,i.raw_text AS rawText,
  i.attachments_json AS attachments,i.linked_task_id AS linkedTaskId,t.status AS taskStatus,
  i.summary_md AS summaryMd,i.error_text AS errorText,i.source,i.created_at AS createdAt,i.updated_at AS updatedAt,
  i.finished_at AS finishedAt,max(0,coalesce(i.finished_at,?)-i.created_at) AS elapsedMs
  FROM intake_threads i LEFT JOIN tasks t ON t.id=i.linked_task_id`;
const decode = <T>(row: Record<string, unknown>) => ({ ...row, attachments: JSON.parse(String(row.attachments)) }) as T;

export class IntakeGateway {
  private readonly streams = new Set<ServerResponse>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly ready = new Set<string>();
  private readonly busy = new Set<string>();
  private readonly capacity: number;
  private readonly unsubscribe: () => void;
  private closed = false;
  private get db() { return this.ledger.db; }

  constructor(private readonly ledger: Ledger, private readonly service: KernelApiService, private readonly options: IntakeOptions = {}) {
    this.capacity = integer(options.maxConcurrentTriage ?? 8, 'maxConcurrentTriage', 1);
    this.unsubscribe = ledger.onCommittedEvent(event => {
      if (!event.taskId) return;
      try { this.reflect(event.taskId, event); } catch (error) { options.onError?.(error); }
    });
    for (const row of this.db.prepare(`SELECT id,linked_task_id AS task FROM intake_threads
      WHERE status IN ('received','triaging','running')`).all()) {
      if (row.task) this.reflect(String(row.task));
      else this.schedule(String(row.id), 0);
    }
  }

  close() {
    this.closed = true;
    this.unsubscribe();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.ready.clear();
    for (const stream of this.streams) stream.end();
    this.streams.clear();
  }

  stream(response: ServerResponse) {
    response.req?.setTimeout?.(0);
    response.setTimeout?.(0);
    response.socket?.setKeepAlive?.(true);
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no' });
    response.flushHeaders?.();
    response.write(': connected\n\n');
    this.streams.add(response);
    const timer = setInterval(() => { if (!response.write(': heartbeat\n\n')) response.end(); }, 15_000);
    timer.unref();
    response.once('close', () => { clearInterval(timer); this.streams.delete(response); });
  }

  private publish(thread: Thread, event = 'updated', message?: IntakeMessage) {
    if (!this.streams.size) return;
    const data = `event: intake.${event}\ndata: ${JSON.stringify({ thread, message })}\n\n`;
    afterCommit(this.db, () => {
      for (const stream of this.streams) {
        if (stream.writableLength > 1024 * 1024) stream.end();
        else if (!stream.writableEnded) stream.write(data);
      }
    });
  }

  digest(query: Record<string, unknown>) { return digest(this.ledger, query); }

  list(query: Record<string, unknown>) {
    const limit = Math.min(200, integer(query.limit ?? 30, 'limit', 1));
    const params = query.status === undefined ? [] : [stringField(query, 'status')];
    if (params.length && !statuses.includes(params[0]!)) throw new ApiError(400, 'Invalid status');
    const rows = this.db.prepare(`${selectThread} ${params.length ? 'WHERE i.status=?' : ''}
      ORDER BY i.updated_at DESC,i.rowid DESC LIMIT ?`).all(Date.now(), ...params, limit);
    return { threads: rows.map(decode<Thread>) };
  }

  private thread(id: string) {
    const row = this.db.prepare(selectThread + ' WHERE i.id=?').get(Date.now(), id);
    if (!row) throw new ApiError(404, 'Intake thread not found');
    return decode<Thread>(row);
  }

  detail(id: string) {
    const thread = this.thread(id);
    const messages = this.db.prepare(`SELECT id,thread_id AS threadId,role,content,attachments_json AS attachments,
      source,created_at AS createdAt FROM intake_messages WHERE thread_id=? ORDER BY id`).all(id).map(decode<IntakeMessage>);
    return { thread, messages };
  }

  private message(threadId: string, role: IntakeMessage['role'], content: string, source: string,
    createdAt: number, attachments: string[] = []): IntakeMessage {
    const result = this.db.prepare(`INSERT INTO intake_messages(thread_id,role,content,source,created_at,attachments_json)
      VALUES(?,?,?,?,?,?)`).run(threadId, role, content, source, createdAt, JSON.stringify(attachments));
    return { id: Number(result.lastInsertRowid), threadId, role, content, source, createdAt, attachments };
  }

  receive(data: Record<string, unknown>, appendId?: string) {
    const text = stringField(data, 'text', 16_000);
    const attachments = validateAttachmentsInput(data.attachments) ?? [];
    const source = data.source === undefined ? 'workbench' : stringField(data, 'source', 200);
    const project = data.projectId === undefined ? null : stringField(data, 'projectId', 200);
    const explicit = appendId ?? (data.threadId === undefined ? undefined : stringField(data, 'threadId', 200));
    const window = integer(data.coalesceWindowMs ?? 0, 'coalesceWindowMs', 0, 2_147_483_647);
    return writeTransaction(this.db, () => {
      const now = Date.now();
      const match = !explicit && window > 0 && this.db.prepare(`SELECT id FROM intake_threads WHERE status='received'
        AND linked_task_id IS NULL AND source=? AND project_id IS ? AND updated_at>=? ORDER BY updated_at DESC,rowid DESC LIMIT 1`)
        .get(source, project, now - window);
      const id = explicit ?? (match ? String(match.id) : randomUUID());
      const previous = explicit || match ? this.thread(id) : null;
      if (!previous) {
        this.db.prepare(`INSERT INTO intake_threads(id,title,project_id,lane,status,raw_text,attachments_json,source,created_at,updated_at)
          VALUES(?,?,?,'guarded','received',?,?,?,?,?)`)
          .run(id, text.trim().slice(0, 100), project, text, JSON.stringify(attachments), source, now, now);
      } else {
        const reopen = previous.status === 'done' || previous.status === 'failed';
        const all = validateAttachmentsInput([...new Set([...previous.attachments, ...attachments])]);
        this.db.prepare(`UPDATE intake_threads SET project_id=coalesce(project_id,?),updated_at=?,attachments_json=?,status=?,linked_task_id=?,
          finished_at=NULL,error_text=NULL,summary_md=? WHERE id=?`)
          .run(project, now, JSON.stringify(all), reopen ? 'triaging' : previous.status, reopen ? null : previous.linkedTaskId,
            reopen ? null : previous.summaryMd, id);
      }
      const message = this.message(id, 'user', text, source, now, attachments);
      const thread = this.thread(id);
      this.publish(thread, previous ? 'updated' : 'created', message);
      const task = thread.linkedTaskId;
      if (task && (thread.taskStatus === 'queued' || thread.taskStatus === 'rework_queued')) {
        this.appendQueued(task, message);
      } else if (task) {
        const content = [text, ...attachments].join('\n');
        if (content.length > 16_000) throw new ApiError(400, 'Steer message too long');
        afterCommit(this.db, () => {
          if (!this.closed) void this.steer(id, task, content).catch(error => this.options.onError?.(error));
        });
      } else {
        afterCommit(this.db, () => this.schedule(id, thread.status === 'received' ? window : 0));
      }
      return { thread, message, coalesced: Boolean(match) };
    });
  }

  // The outer intake transaction holds the SQLite writer lock until both updates commit.
  private appendQueued(taskId: string, message: IntakeMessage) {
    const row = this.db.prepare(`SELECT spec_json FROM tasks WHERE id=? AND json_type(spec_json)='object'
      AND status IN ('queued','rework_queued')`).get(taskId);
    if (!row) throw new ApiError(409, 'Queued task cannot be updated');
    const spec = JSON.parse(String(row.spec_json)) as Record<string, unknown>;
    const previous = validateAttachmentsInput(spec.attachments) ?? [];
    const attachments = validateAttachmentsInput([...new Set([...previous, ...message.attachments])]);
    if (attachments?.length) spec.attachments = attachments;
    spec.goal = [spec.goal, `[user] ${message.content}`].filter(Boolean).join('\n');
    if (spec.workflowMode === 'v1_standard' && requiresGuardedWorkflow(message.content)) spec.workflowMode = 'v2_guarded';
    this.db.prepare('UPDATE tasks SET spec_json=?,updated_at=? WHERE id=?')
      .run(JSON.stringify(spec), message.createdAt, taskId);
  }

  private async steer(threadId: string, taskId: string, content: string) {
    try {
      const result = await this.service.steerTask(taskId, { message: content, mode: 'steer' });
      if (result.action !== 'delivery_failed') return;
    } catch (error) {
      this.options.onError?.(error);
    }
    if (this.closed) return;
    writeTransaction(this.db, () => {
      const now = Date.now();
      const warning = this.message(threadId, 'system', '补充内容已保存，但未能送达工位。请检查任务状态后重新发送。', 'kernel', now);
      this.db.prepare('UPDATE intake_threads SET updated_at=? WHERE id=?').run(now, threadId);
      this.publish(this.thread(threadId), 'updated', warning);
    });
  }

  private schedule(id: string, delay: number) {
    if (this.closed || this.busy.has(id)) return;
    clearTimeout(this.timers.get(id));
    this.ready.delete(id);
    const timer = setTimeout(() => {
      this.timers.delete(id);
      this.ready.add(id);
      this.pump();
    }, delay);
    this.timers.set(id, timer);
  }

  private pump() {
    for (const id of this.ready) {
      if (this.closed || this.busy.size >= this.capacity) return;
      this.ready.delete(id);
      this.busy.add(id);
      void this.triage(id).catch(error => {
        if (!this.closed) this.finish(id, 'failed', error instanceof ApiError ? error.message : '分诊失败，请补充信息后重试。');
      }).finally(() => {
        this.busy.delete(id);
        this.pump();
      }).catch(error => this.options.onError?.(error));
    }
  }

  private recentProject(thread: Thread, text: string): string | null {
    if (!/刚才|上面|上一个|顺便|继续|再改|那个|这个/.test(text)) return null;
    const row = this.db.prepare(`SELECT i.project_id FROM intake_threads i JOIN projects p ON p.id=i.project_id
      WHERE i.source=? AND i.id<>? AND i.project_id<>? AND p.status='active' AND i.updated_at>=?
      ORDER BY i.updated_at DESC,i.rowid DESC LIMIT 1`)
      .get(thread.source, thread.id, ADHOC_PROJECT_ID, Date.now() - 10 * 60_000);
    return row ? String(row.project_id) : null;
  }

  private async triage(id: string) {
    writeTransaction(this.db, () => {
      this.db.prepare("UPDATE intake_threads SET status='triaging',updated_at=? WHERE id=?").run(Date.now(), id);
      this.publish(this.thread(id));
    });
    while (!this.closed) {
      const { thread, messages: history } = this.detail(id);
      const last = history.at(-1)!;
      const text = history.slice(history.map(m => m.role).lastIndexOf('assistant') + 1).map(m => m.content).join('\n');
      const projects = this.db.prepare("SELECT id,name FROM projects WHERE status='active' AND id<>?")
        .all(ADHOC_PROJECT_ID) as { id: string; name: string }[];
      const projectId = thread.projectId ?? identifyProject(text, projects) ?? this.recentProject(thread, text);
      const snapshot = this.digest(projectId ? { project: projectId } : {});
      const recentMessages = this.db.prepare(`SELECT thread_id AS threadId,role,substr(content,1,240) AS content
        FROM intake_messages ORDER BY id DESC LIMIT 20`).all() as Pick<IntakeMessage,'threadId'|'role'|'content'>[];
      const micro = microEnabled(this.service.getPolicy(), projectId ?? undefined);
      const rule = classify(text, micro);
      let lane = rule;
      if (!lane && this.options.classifier) {
        lane = await this.options.classifier({ text, projectId, history, projects, recentMessages, digest: snapshot })
          .catch(() => undefined);
      }
      if (this.closed) return;
      // A follow-up may have arrived while classification was in flight.
      if (this.db.prepare('SELECT max(id) AS id FROM intake_messages WHERE thread_id=?').get(id)?.id !== last.id) continue;
      if (!rule && (!projectId || projectId === ADHOC_PROJECT_ID) && lane !== 'instant') lane = 'readonly_fast';
      if (!lane || (lane === 'micro_code' && !micro)) lane = 'guarded';
      this.dispatch(thread, history, projectId, lane, requiresGuardedWorkflow(text));
      return;
    }
  }

  private dispatch(thread: Thread, history: IntakeMessage[], projectId: string | null, lane: IntakeLane, highRisk: boolean) {
    const id = thread.id;
    writeTransaction(this.db, () => {
      this.db.prepare('UPDATE intake_threads SET lane=?,project_id=? WHERE id=?').run(lane, projectId, id);
      if (lane === 'instant') {
        this.finish(id, 'done', progressReply(this.digest(projectId ? { project: projectId } : {})));
        return;
      }
      const read = lane === 'readonly_fast';
      if (!read && (!projectId || projectId === ADHOC_PROJECT_ID)) {
        this.finish(id, 'failed', '请指定要修改的已注册项目。');
        return;
      }
      const taskId = randomUUID();
      const goal = history.map(m => `[${m.role}] ${m.content}`).join('\n').slice(-8000);
      const repo = read && projectId ? this.db.prepare('SELECT repo_path FROM projects WHERE id=?').get(projectId)?.repo_path : null;
      const result = this.service.enqueueTask({
        id: taskId, title: thread.title, projectId: read ? ADHOC_PROJECT_ID : projectId, attachments: thread.attachments,
        workflowMode: read ? 'v0_direct' : highRisk ? 'v2_guarded' : 'v1_standard',
        spec: { goal, ...(read ? { kind: 'research', executionProfile: 'readonly_fast', ...(repo ? { cwd: repo } : {}) } : {}) },
      });
      // No supersedes are requested, so enqueue and binding share this transaction.
      if (result instanceof Promise) throw new Error('Unexpected asynchronous admission');
      this.db.prepare("UPDATE intake_threads SET status='running',linked_task_id=?,updated_at=? WHERE id=?")
        .run(taskId, Date.now(), id);
      this.publish(this.thread(id));
    });
  }

  private finish(id: string, status: 'done' | 'failed' | 'running', summary: string) {
    writeTransaction(this.db, () => {
      const now = Date.now();
      const changed = this.db.prepare(`UPDATE intake_threads SET status=?,summary_md=?,error_text=?,updated_at=?,finished_at=?
        WHERE id=? AND status NOT IN ('done','failed')`)
        .run(status, summary, status === 'failed' ? summary : null, now, status === 'running' ? null : now, id);
      if (!changed.changes) return;
      const message = this.message(id, 'assistant', summary, 'kernel', now);
      this.publish(this.thread(id), status === 'done' ? 'completed' : status === 'failed' ? 'failed' : 'updated', message);
    });
  }

  private reflect(taskId: string, event?: LedgerEvent) {
    const linked = this.db.prepare("SELECT id FROM intake_threads WHERE linked_task_id=? AND status='running'").get(taskId);
    if (!linked) return;
    const id = String(linked.id);
    const { taskStatus } = this.thread(id);
    const type = event?.eventType;
    const payload = event?.payload && typeof event.payload === 'object' && !Array.isArray(event.payload) ? event.payload : {};
    if (type === 'decision.opened') {
      const question = this.db.prepare('SELECT question FROM decision_cards WHERE id=?').get(event!.entityId)?.question;
      this.finish(id, 'running', `待决策「${payload.title ?? '请确认'}」${question ?? payload.question ?? ''}`);
    } else if (taskStatus === 'done' || type === 'task.completed' || type === 'merge.completed') {
      const row = this.db.prepare(`SELECT json_extract(payload_json,'$.report') AS report,json_extract(payload_json,'$.summary') AS summary,
        json_extract(payload_json,'$.commit') AS oid FROM events WHERE task_id=? AND event_type='task.completed'
        ORDER BY seq DESC LIMIT 1`).get(taskId);
      this.finish(id, 'done', String(row?.report || row?.summary || payload.summary || (row?.oid ? `已完成，提交 ${row.oid}` : '任务已完成。')));
    } else if (taskStatus === 'failed' || taskStatus === 'cancelled' || type === 'task.failed' || type === 'task.cancelled') {
      this.finish(id, 'failed', String(payload.reason || payload.error || (taskStatus === 'cancelled' ? '任务已取消。' : '任务失败。')));
    } else if (event) {
      writeTransaction(this.db, () => {
        this.db.prepare('UPDATE intake_threads SET updated_at=? WHERE id=?').run(Date.now(), id);
        this.publish(this.thread(id));
      });
    }
  }
}
