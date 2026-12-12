import type { Ledger } from '../ledger/ledger.js';

export interface WeeklyReportWindow { fromMs?: number; toMs?: number }

export interface BlockedCompletion {
  taskId: string;
  title: string;
  atMs: number;
  reason: string;
}

export interface ProviderUsageSummary {
  provider: string;
  units: number;
  executionCount: number;
  failures: Record<string, number>;
}

export interface WeeklyReportSummary {
  fromMs: number;
  toMs: number;
  completedCount: number;
  blockedFakeCompletions: number;
  blockedReasons: Record<string, number>;
  blockedDetails: BlockedCompletion[];
  handoffCount: number;
  pendingReviewBacklog: number;
  providerUsage: ProviderUsageSummary[];
  pilots: PilotDay[];
}

interface PilotDay {
  projectId: string;
  date: string;
  dispatched: number;
  returned: number;
  lost: number;
  erroneousDeletions: number;
  blockedCompletions: number;
}

export interface WeeklyReport { summary: WeeklyReportSummary; markdown: string }

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function reasonOf(evidence: unknown): string {
  const data = record(evidence);
  const explicit = typeof data?.reason === 'string' ? data.reason.trim().slice(0, 120) : '';
  if (explicit) return explicit;
  if (Array.isArray(data?.checks)) {
    const failed = data.checks.map(record).find((check) => check?.status === 'failed');
    if (typeof failed?.id === 'string' && failed.id.trim()) return failed.id.trim().slice(0, 120);
  }
  return '未记录原因';
}

function markdownText(value: string): string {
  return value.replace(/\s+/g, ' ').replace(/[\\|`*_\[\]<>#]/g, '\\$&');
}

function formatMarkdown(report: WeeklyReportSummary): string {
  const lines = [
    '# 内核每周简报', '',
    `统计窗口（UTC） ${new Date(report.fromMs).toISOString()} 至 ${new Date(report.toMs).toISOString()}`, '',
    `- 完成任务：${report.completedCount}`,
    `- 拦下的假完成：${report.blockedFakeCompletions}`,
    `- 换家次数：${report.handoffCount}`,
    `- 当前待审积压：${report.pendingReviewBacklog}`, '',
    '## 假完成拦截明细', '',
  ];
  for (const [reason, count] of Object.entries(report.blockedReasons)) {
    lines.push(`- ${markdownText(reason)}：${count}`);
  }
  if (report.blockedDetails.length === 0) lines.push('本窗口无拦截记录。');
  else {
    lines.push('', '| 任务 | 原因 | 时间（UTC） |', '| --- | --- | --- |');
    for (const row of report.blockedDetails) {
      lines.push(`| ${markdownText(row.title)}（${markdownText(row.taskId)}） | ${markdownText(row.reason)} | ${new Date(row.atMs).toISOString()} |`);
    }
  }
  lines.push('', '## Provider 用量与失败分类', '');
  if (report.providerUsage.length === 0) lines.push('本窗口无用量或执行记录。');
  else {
    lines.push('| Provider | 消耗单位 | 执行数 | 失败分类 |', '| --- | ---: | ---: | --- |');
    for (const usage of report.providerUsage) {
      const failures = Object.entries(usage.failures).map(([kind, count]) => `${markdownText(kind)} × ${count}`).join('、');
      lines.push(`| ${markdownText(usage.provider)} | ${usage.units} | ${usage.executionCount} | ${failures || '无'} |`);
    }
  }
  if (report.pilots.length) {
    lines.push('', '## 试点每日记录（北京时间）', '',
      '| 日期 | 项目 | 丢单 | 回传率 | 已报告误删 | 拦下的假完成 |', '| --- | --- | ---: | ---: | ---: | ---: |');
    for (const day of report.pilots) {
      const rate = day.dispatched ? `${(100 * day.returned / day.dispatched).toFixed(1)}%（${day.returned}/${day.dispatched}）` : '—（0 次派发）';
      lines.push(`| ${day.date} | ${markdownText(day.projectId)} | ${day.lost} | ${rate} | ${day.erroneousDeletions} | ${day.blockedCompletions} |`);
    }
  }
  return lines.join('\n') + '\n';
}

function pilotDays(db: Ledger['db'], from: number, to: number, blocked: BlockedCompletion[]): PilotDay[] {
  const offset = 8 * 60 * 60 * 1000;
  const dayMs = 24 * 60 * 60 * 1000;
  const byDate = new Map<string, PilotDay>();
  const dayOf = (at: number) => new Date(at + offset).toISOString().slice(0, 10);
  const get = (project: unknown, at: unknown) => byDate.get(`${String(project)}/${dayOf(Number(at))}`);
  for (const { id, pilot_since } of db.prepare('SELECT id, pilot_since FROM projects WHERE pilot_since IS NOT NULL ORDER BY id').all()) {
    const start = Math.max(Math.floor((from + offset) / dayMs) * dayMs - offset, Date.parse(String(pilot_since)) - offset);
    for (let at = start; at < to; at += dayMs) {
      const projectId = String(id);
      const date = dayOf(at);
      byDate.set(`${projectId}/${date}`, { projectId, date, dispatched: 0, returned: 0, lost: 0,
        erroneousDeletions: 0, blockedCompletions: 0 });
    }
  }
  if (!byDate.size) return [];
  for (const row of db.prepare(`
    SELECT p.id, x.started_at, EXISTS (
      SELECT 1 FROM events WHERE task_id=t.id AND fencing_token=x.fencing_token AND event_type='pilot.probe_returned' AND ts<?
    ) AS returned FROM executions x JOIN tasks t ON t.id=x.task_id JOIN projects p ON p.id=t.project_id
    WHERE p.pilot_since IS NOT NULL AND x.dispatch_id IS NOT NULL AND x.started_at>=? AND x.started_at<?
  `).iterate(to, from, to)) {
    const day = get(row.id, row.started_at);
    if (day) { day.dispatched++; day.returned += Number(row.returned); }
  }
  for (const row of db.prepare(`
    SELECT t.project_id, e.ts FROM events e JOIN tasks t ON t.id=e.task_id
    WHERE e.event_type='reconcile.execution_reconciled' AND json_extract(e.payload_json, '$.outcome')='reconciled_lost'
      AND e.ts>=? AND e.ts<?
  `).iterate(from, to)) {
    const day = get(row.project_id, row.ts);
    if (day) day.lost++;
  }
  for (const row of db.prepare(`
    SELECT entity_id, ts FROM events WHERE entity_type='project' AND event_type='pilot.erroneous_deletion' AND ts>=? AND ts<?
  `).iterate(from, to)) {
    const day = get(row.entity_id, row.ts);
    if (day) day.erroneousDeletions++;
  }
  const projectFor = db.prepare('SELECT project_id FROM tasks WHERE id=?');
  for (const item of blocked) {
    const day = get(projectFor.get(item.taskId)?.project_id, item.atMs);
    if (day) day.blockedCompletions++;
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date) || a.projectId.localeCompare(b.projectId));
}

/** Counts historical completions and audit events in [fromMs, toMs) and reads the current review backlog. */
export function generateWeeklyReport(ledger: Pick<Ledger, 'db'>, options: WeeklyReportWindow = {}): WeeklyReport {
  const toMs = options.toMs ?? Date.now();
  const fromMs = options.fromMs ?? toMs - 7 * 24 * 60 * 60 * 1000;
  if (![fromMs, toMs].every((value) => Number.isSafeInteger(value) && Math.abs(value) <= 8.64e15) || fromMs >= toMs) {
    throw new Error('The report window requires valid timestamps with fromMs < toMs');
  }
  const db = ledger.db;
  db.exec('SAVEPOINT weekly_report');
  try {
    const completed = db.prepare(`
      SELECT id FROM tasks WHERE status = 'done' AND updated_at >= ? AND updated_at < ?
      UNION
      SELECT coalesce(task_id, CASE WHEN entity_type = 'task' THEN entity_id END, event_id)
      FROM events WHERE event_type IN ('merge.completed', 'task.completed') AND ts >= ? AND ts < ?
    `).all(fromMs, toMs, fromMs, toMs);

    const blockedDetails: BlockedCompletion[] = [];
    const blockedReasons = new Map<string, number>();
    const blocked = db.prepare(`
      SELECT t.id, t.title, e.ts AS time, e.payload_json AS evidence, e.seq, 1 AS audited
      FROM events e JOIN tasks t ON t.id = coalesce(e.task_id, CASE WHEN e.entity_type = 'task' THEN e.entity_id END)
      WHERE e.event_type = 'task.verdict_recorded' AND json_extract(e.payload_json, '$.verdict') = 'falsified'
        AND e.ts >= ? AND e.ts < ?
      UNION ALL
      SELECT t.id, t.title, t.updated_at, t.verdict_evidence_json, 0, 0
      FROM tasks t WHERE t.verdict = 'falsified' AND t.updated_at >= ? AND t.updated_at < ?
        AND NOT EXISTS (
          SELECT 1 FROM events e WHERE e.event_type = 'task.verdict_recorded'
          AND (e.task_id = t.id OR (e.task_id IS NULL AND e.entity_type = 'task' AND e.entity_id = t.id))
          AND json_extract(e.payload_json, '$.verdict') = 'falsified'
        ) ORDER BY time, seq, id
    `).all(fromMs, toMs, fromMs, toMs);
    for (const row of blocked) {
      const payload: unknown = typeof row.evidence === 'string' ? JSON.parse(row.evidence) : undefined;
      const reason = reasonOf(row.audited ? record(payload)?.evidence ?? payload : payload);
      blockedDetails.push({ taskId: String(row.id), title: String(row.title), atMs: Number(row.time), reason });
      blockedReasons.set(reason, (blockedReasons.get(reason) ?? 0) + 1);
    }

    // Budget and preparation events can describe the same handoff at the same timestamp.
    const handoffs = db.prepare(`
      SELECT SUM(total) AS total FROM (
        SELECT MAX(receipts) AS total FROM (
          SELECT coalesce(task_id, entity_id) AS task, ts, event_type, count(*) AS receipts,
            json_extract(payload_json, '$.fromProvider') AS from_provider,
            json_extract(payload_json, '$.toProvider') AS to_provider
          FROM events WHERE ts >= ? AND ts < ?
            AND event_type IN ('routing.provider_handoff', 'routing.handoff_recorded', 'task.handoff_prepared')
          GROUP BY task, ts, event_type, from_provider, to_provider
        ) GROUP BY task, ts, from_provider, to_provider
      )
    `).get(fromMs, toMs);
    const backlog = db.prepare(`
      SELECT count(*) AS total FROM (
        SELECT id FROM tasks WHERE status = 'needs_decision'
        UNION
        SELECT task_id FROM decision_cards WHERE status = 'open' AND task_id IS NOT NULL
      )
    `).get();
    const independent = db.prepare(`SELECT count(*) AS total FROM decision_cards WHERE status = 'open' AND task_id IS NULL`).get();

    const data = new Map<string, { units: number; count: number; failures: Map<string, number> }>();
    const provider = (name: string) => {
      let value = data.get(name);
      if (!value) {
        value = { units: 0, count: 0, failures: new Map() };
        data.set(name, value);
      }
      return value;
    };
    for (const row of db.prepare(`
      SELECT entity_id, sum(json_extract(payload_json, '$.units')) AS units
      FROM events WHERE event_type = 'routing.usage_recorded' AND entity_type = 'provider'
        AND ts >= ? AND ts < ? AND json_type(payload_json, '$.units') IN ('integer', 'real') GROUP BY entity_id
    `).iterate(fromMs, toMs)) provider(String(row.entity_id)).units = Number(row.units);
    for (const row of db.prepare(`
      SELECT provider, failure_class, count(*) AS total FROM executions WHERE started_at >= ? AND started_at < ?
      GROUP BY provider, failure_class ORDER BY provider, failure_class
    `).iterate(fromMs, toMs)) {
      const usage = provider(String(row.provider));
      usage.count += Number(row.total);
      if (typeof row.failure_class === 'string') usage.failures.set(row.failure_class, Number(row.total));
    }
    const providerUsage = [...data.keys()].sort().map((name): ProviderUsageSummary => {
      const usage = data.get(name)!;
      return { provider: name, units: usage.units, executionCount: usage.count, failures: Object.fromEntries(usage.failures) };
    });
    const summary: WeeklyReportSummary = {
      fromMs, toMs, completedCount: completed.length, blockedFakeCompletions: blockedDetails.length,
      blockedReasons: Object.fromEntries(blockedReasons), blockedDetails,
      handoffCount: Number(handoffs?.total ?? 0), pendingReviewBacklog: Number(backlog?.total) + Number(independent?.total),
      providerUsage, pilots: pilotDays(db, fromMs, toMs, blockedDetails),
    };
    return { summary, markdown: formatMarkdown(summary) };
  } finally { db.exec('RELEASE weekly_report'); }
}
