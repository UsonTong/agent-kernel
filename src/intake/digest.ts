import type { Ledger } from '../ledger/ledger.js';
import { integer, stringField } from '../api/service.js';
import { TASK_STATUSES } from '../state/status.js';

const taskFields = 'id,project_id AS projectId,title,status,priority,created_at AS createdAt,updated_at AS updatedAt';
const terminal = "('done','failed','cancelled')";

export function digest(ledger: Ledger, query: Record<string, unknown> = {}) {
  const recent = Math.min(30, integer(query.recent ?? 8, 'recent', 0));
  const project = query.project ?? query.projectId;
  const params = project === undefined ? [] : [stringField({ project }, 'project', 200)];
  const filter = params.length ? ' AND project_id=?' : '';
  const { db } = ledger;
  const counts = Object.fromEntries(TASK_STATUSES.map(status => [status, 0]));
  for (const row of db.prepare(`SELECT status,count(*) AS total FROM tasks WHERE 1=1${filter} GROUP BY status`).all(...params)) {
    counts[String(row.status)] = Number(row.total);
  }
  const now = Date.now();
  const activeTasks = db.prepare(`SELECT ${taskFields} FROM tasks WHERE status NOT IN ${terminal}${filter}
    ORDER BY priority DESC,updated_at DESC,id`).all(...params);
  const recentFinished = db.prepare(`SELECT ${taskFields},verdict FROM tasks WHERE status IN ${terminal}${filter}
    ORDER BY updated_at DESC,id LIMIT ?`).all(...params, recent);
  const openDecisions = db.prepare(`SELECT id,project_id AS projectId,task_id AS taskId,kind,title,question,created_at AS createdAt
    FROM decision_cards WHERE status='open'${filter} ORDER BY created_at,id`).all(...params);
  const activeIntakeThreads = db.prepare(`SELECT id,project_id AS projectId,title,lane,status,linked_task_id AS linkedTaskId,
    updated_at AS updatedAt FROM intake_threads WHERE status IN ('received','triaging','running')${filter}
    ORDER BY updated_at DESC`).all(...params);
  return { online: true, status: 'ok', now: new Date(now).toISOString(), outbox: ledger.outbox.summary(now),
    counts, activeTasks, openDecisions, recentFinished, activeIntakeThreads };
}

export function progressReply(snapshot: ReturnType<typeof digest>): string {
  const { activeTasks, openDecisions, recentFinished } = snapshot;
  const labels: Record<string, string> = { queued: '排队', running: '执行中', claimed: '已认领', verifying: '验收中',
    needs_decision: '待决策', rework_queued: '等待返工', ready_to_merge: '等待合并', merging: '合并中',
    paused: '暂停', done: '已完成', failed: '失败', cancelled: '已取消' };
  const lines = [`当前有 ${activeTasks.length} 项未结任务，${openDecisions.length} 张待决卡。`];
  for (const task of activeTasks.slice(0, 8)) lines.push(`- ${task.title}（${labels[String(task.status)]}）`);
  for (const card of openDecisions.slice(0, 5)) lines.push(`- 待决策「${card.title}」${card.question}`);
  for (const task of recentFinished.slice(0, 3)) lines.push(`- 最近结案「${task.title}」${labels[String(task.status)]}`);
  return lines.join('\n');
}
