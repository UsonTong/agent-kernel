import { DeliveryError, sendNotification, type Notification } from './send.js';
import type { Claim, OutboxStore } from './store.js';

const subjects = {
  'decision.opened': '任务待拍板',
  'task.completed': '任务已完成',
  'task.failed': '任务失败',
  'task.circuit_broken': '任务触发熔断',
};

function currentMessage(store: OutboxStore, row: Claim): Notification | undefined {
  const task = store.db.prepare(`SELECT t.status, t.title, p.name, t.verdict,
    d.status AS decisionStatus, d.question, d.options_json AS options
    FROM tasks t JOIN projects p ON t.project_id=p.id
    LEFT JOIN decision_cards d ON d.id=? AND d.task_id=t.id WHERE t.id=?`).get(row.decisionId, row.taskId);
  if (!task || ['cancelled', 'canceled', 'superseded'].includes(String(task.status))) return;
  const subject = subjects[row.eventType];
  const lines = [subject, `项目：${task.name}`, `任务：${row.taskId} · ${task.title}`, `事件ID: ${row.eventId}`];
  if (row.eventType === 'decision.opened') {
    if (task.status === 'done' || task.decisionStatus !== 'open') return;
    const options = JSON.parse(String(task.options)) as string[];
    lines.push(`决策：${row.decisionId}`, `问题：${task.question}`,
      ...options.map((option, index) => `${index + 1}. ${option}`));
  } else {
    const event = store.db.prepare(`SELECT
      coalesce(json_extract(payload_json,'$.commit'),json_extract(payload_json,'$.headCommit'),
        json_extract(payload_json,'$.delivery.commit')) AS head,
      json_extract(payload_json,'$.verdict') AS verdict, json_extract(payload_json,'$.reportPath') AS report,
      coalesce(json_extract(payload_json,'$.category'),json_extract(payload_json,'$.reason')) AS reason
      FROM events WHERE event_id=?`).get(row.eventId);
    const report = event?.report ?? store.db.prepare(`SELECT uri FROM task_artifacts
      WHERE task_id=? AND kind IN ('report','test_report') ORDER BY created_at DESC LIMIT 1`).get(row.taskId)?.uri
      ?? store.db.prepare(`SELECT json_extract(payload_json,'$.reportPath') AS path FROM events
      WHERE task_id=? AND event_type='autopilot.message_received' AND json_extract(payload_json,'$.type')='worker_done'
      ORDER BY seq DESC LIMIT 1`).get(row.taskId)?.path;
    if (event?.reason) lines.push(`原因：${String(event.reason).slice(0, 300)}`);
    lines.push(`提交：${event?.head ?? '无'}`, `验收：${event?.verdict ?? task.verdict ?? '暂无结论'}`, `报告：${report ?? '无'}`);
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
      if (message) await this.send(message);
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
    this.store.finish(row, message ? 'sent' : 'superseded', this.clock());
  }
}
