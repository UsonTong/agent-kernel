import { DeliveryError, sendNotification, type Notification } from './send.js';
import type { Claim, OutboxStore } from './store.js';

const subjects = {
  'decision.opened': '待拍板',
  'task.completed': '任务已完成',
  'task.failed': '任务失败',
  'task.circuit_broken': '任务触发熔断',
  'request.failed': '规划失败',
  'request.answered': '规划已答复',
  'batch.settled': '批次收官',
  'dag.interrupted': '流水线中断',
  'autopilot.dispatch_blocked': '派活受阻',
};

const blockedReasons: Record<string, string> = {
  project_contract_missing: '请补齐项目验收合约和命令',
  model_settings_provider_unmapped: '请检查模型配置中的提供方映射',
  model_settings_unavailable: '请检查模型配置文件是否可读且格式正确',
  provider_concurrency: '提供方并发已满，请检查运行任务和并发限制',
  resource_conflict: '任务资源冲突，请检查资源锁与占用任务',
  no_available_provider: '请检查提供方路由、额度与冷却状态',
};

function currentMessage(store: OutboxStore, row: Claim): Notification | string {
  const { db } = store;
  const event = db.prepare(`SELECT e.entity_id AS id, e.event_type AS type, e.payload_json AS payload, p.name
    FROM events e JOIN projects p ON p.id=? WHERE e.event_id=?`).get(row.projectId, row.eventId);
  if (!event) return '项目或事件不存在';
  const payload = JSON.parse(String(event.payload)) ?? {};
  const subject = subjects[row.eventType];
  const lines = [subject, `项目：${event.name}`, `事件ID: ${row.eventId}`];
  const task = row.taskId ? db.prepare('SELECT status,title,verdict FROM tasks WHERE id=?').get(row.taskId) : undefined;
  if (row.taskId) {
    if (!task) return '任务不存在';
    if (row.eventType !== 'dag.interrupted' && ['cancelled', 'canceled', 'superseded'].includes(String(task.status))) {
      return '任务已取消或被替代';
    }
    lines.push(`任务：${row.taskId} · ${task.title}`);
  }
  if (row.eventType === 'request.failed' || row.eventType === 'request.answered') {
    const request = db.prepare(`SELECT status, summary, error, json_array_length(enqueued_task_ids_json) AS count
      FROM plan_requests WHERE id=?`).get(event.id!);
    if (!request) return '请求不存在';
    if (request.status === 'cancelled') return '请求已取消';
    if (request.status !== (row.eventType === 'request.failed' ? 'failed' : 'answered')) return '请求状态已改变';
    if (row.eventType === 'request.answered' && request.count !== 0) return '请求已生成任务';
    lines.push(`请求：${event.id}`, row.eventType === 'request.failed'
      ? `原因：${String(request.error ?? payload.reason ?? '规划失败').slice(0, 500)}`
      : `答复：${String(request.summary ?? payload.summary).slice(0, 2000)}`);
  } else if (row.eventType === 'decision.opened') {
    const card = db.prepare(`SELECT status, question, title, context_md, options_json FROM decision_cards
      WHERE id=? AND task_id IS ? AND project_id=?`).get(row.decisionId, row.taskId, row.projectId);
    if (!card || card.status !== 'open') return '决策卡不存在或已答复、关闭';
    if (task?.status === 'done' || task?.status === 'failed') return '任务已结束';
    if (payload.requestId) lines.push(`请求：${payload.requestId}`);
    if (payload.volume) lines.push(String(card.title), String(card.context_md));
    if (event.type === 'decision.unparsed') lines.push('上次答复无法匹配唯一选项，请按编号重新选择。');
    const options = JSON.parse(String(card.options_json)) as string[];
    lines.push(`决策：${row.decisionId}`, `问题：${card.question}`,
      ...options.map((option, index) => `${index + 1}. ${option}`));
  } else if (row.eventType === 'batch.settled' || row.eventType === 'dag.interrupted') {
    const branches = payload.branches as { id: string; title: string; status: string }[];
    const count = (status: string) => branches.filter(b => b.status === status).length;
    lines.push(row.eventType === 'batch.settled'
      ? `批次：${event.id} · 通过 ${count('done')}，失败 ${count('failed')}，取消 ${count('cancelled')}`
      : `受影响下游 ${branches.length} 项，暂停 ${count('paused')}，取消 ${count('cancelled')}`,
      ...branches.map(b => `${b.id} · ${b.title} [${b.status}]`));
  } else if (row.eventType === 'autopilot.dispatch_blocked') {
    if (task?.status !== 'queued' && task?.status !== 'rework_queued') return '任务已离开派活队列';
    lines.push(`原因：${payload.reason} · ${blockedReasons[payload.reason] ?? '请检查派活配置'}`);
  } else {
    if (row.eventType === 'task.circuit_broken' && task?.status === 'done') return '任务已恢复并完成';
    const head = payload.commit ?? payload.headCommit ?? payload.delivery?.commit;
    const reason = payload.category ?? payload.reason;
    const report = payload.reportPath ?? store.db.prepare(`SELECT uri FROM task_artifacts
      WHERE task_id=? AND kind IN ('report','test_report') ORDER BY created_at DESC LIMIT 1`).get(row.taskId)?.uri
      ?? store.db.prepare(`SELECT json_extract(payload_json,'$.reportPath') AS path FROM events
      WHERE task_id=? AND event_type='autopilot.message_received' AND json_extract(payload_json,'$.type')='worker_done'
      ORDER BY seq DESC LIMIT 1`).get(row.taskId)?.path;
    if (reason) lines.push(`原因：${String(reason).slice(0, 300)}`);
    lines.push(`提交：${head ?? '无'}`, `验收：${payload.verdict ?? task?.verdict ?? '暂无结论'}`, `报告：${report ?? '无'}`);
  }
  return { target: row.target, subject, body: lines.join('\n') };
}

interface RelayOptions {
  clock?: () => number;
  send?: (message: Notification) => Promise<void>;
  log?: (entry: Record<string, unknown>) => void;
}

export class OutboxRelay {
  private timer?: NodeJS.Timeout;
  private scheduled = false;
  private readonly active = new Set<Promise<void>>();
  private readonly clock: () => number;
  private readonly send: (message: Notification) => Promise<void>;
  private readonly log: (entry: Record<string, unknown>) => void;
  private readonly leaseMs: number;

  constructor(private readonly store: OutboxStore, env: NodeJS.ProcessEnv, options: RelayOptions = {}) {
    const lease = Number(env.KERNEL_OUTBOX_LEASE_MS);
    this.leaseMs = Number.isSafeInteger(lease) && lease > 0 && lease <= 2_147_483_647 ? lease : 90_000;
    this.clock = options.clock ?? Date.now;
    this.send = options.send ?? (message => sendNotification(message, env, undefined, Math.min(30_000, this.leaseMs)));
    this.log = options.log ?? (entry => console.error(JSON.stringify(entry)));
  }

  start() {
    if (!this.store.enabled || this.timer) return;
    this.store.notify = this.notify;
    this.timer = setInterval(this.notify, 5000);
    this.timer.unref();
    this.notify();
  }

  async stop() {
    clearInterval(this.timer);
    delete this.timer;
    this.store.notify = () => {};
    await Promise.allSettled(this.active);
  }

  // One synchronous claim loop. A free slot can start another task without waiting for slower sends.
  readonly notify = () => {
    if (!this.timer || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      if (!this.timer) { this.scheduled = false; return; }
      try {
        const now = this.clock();
        for (const row of this.store.sweep(now, this.leaseMs)) this.error('LEASE_TIMEOUT', row);
        const capacity = 4 - this.active.size;
        if (!capacity) return;
        for (const row of this.store.claim(now, capacity)) {
          const job = this.deliver(row).catch(() => this.error('STORE_ERROR', { id: row.id })).finally(() => {
            this.active.delete(job);
            this.notify();
          });
          this.active.add(job);
        }
      } catch {
        this.error('STORE_ERROR', {});
      } finally { this.scheduled = false; }
    });
  };

  private error(code: string, detail: Record<string, unknown>) {
    this.log({ level: 'error', component: 'notification_outbox', code, ...detail });
  }

  private async deliver(row: Claim) {
    let message;
    try {
      message = currentMessage(this.store, row);
      if (typeof message !== 'string') await this.send(message);
    } catch (error) {
      const failure = error instanceof DeliveryError ? error : new DeliveryError('SEND_ERROR');
      const dead = row.attempts >= row.maxAttempts
        || ['INVALID_TARGET', 'CONFIG_ERROR', 'NO_ACTIVE_SENDER_TERMINAL'].includes(failure.code);
      const now = this.clock();
      const delay = [10_000, 30_000, 120_000][row.attempts - 1] ?? 300_000;
      const retryAt = dead ? null : now + Math.round(delay * (0.8 + 0.4 * Math.random()));
      const result = this.store.fail(row, failure.code, failure.message, now, retryAt);
      this.error(failure.code, { ...(result ?? { id: row.id, stale: true }), lastError: failure.message });
      return;
    }
    if (typeof message === 'string') this.store.finish(row, 'superseded', this.clock(), message);
    else this.store.finish(row, 'sent', this.clock());
  }
}
