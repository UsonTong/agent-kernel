import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const localAppData = process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local');
const defaultDb = join(localAppData, 'agent-kernel', 'ledger.sqlite');
const stages = ['coding', 'rework', 'verify', 'review'];
const recentTasks = `
  SELECT id, status, rework_count, updated_at
  FROM tasks
  WHERE status IN ('done', 'failed', 'cancelled')
  ORDER BY updated_at DESC, id DESC
  LIMIT ?
`;
const divide = (total, count) => count ? total / count : null;

function readBaseline(path, limit) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA query_only = ON; BEGIN');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all().map(({ name }) => name));
    const start = tables.has('executions')
      ? '(SELECT MIN(started_at) FROM executions WHERE task_id = recent.id)'
      : 'NULL';
    const tasks = tables.has('tasks')
      ? db.prepare(`SELECT *, ${start} AS started_at FROM (${recentTasks}) AS recent`).all(limit)
      : [];
    const usage = tasks.length && tables.has('step_token_usage') ? db.prepare(`
      WITH recent AS (${recentTasks}),
      steps AS (
        SELECT stage, usage_source,
          CASE WHEN usage_source != 'unavailable' THEN total_tokens END AS measured_tokens
        FROM step_token_usage JOIN recent ON task_id = recent.id
        WHERE stage IN ('coding', 'rework', 'verify', 'review')
      )
      SELECT stage, COUNT(measured_tokens) AS available,
        COUNT(*) FILTER (WHERE usage_source = 'unavailable') AS unavailable,
        COUNT(*) FILTER (WHERE usage_source != 'unavailable' AND measured_tokens IS NULL) AS missingTotal,
        SUM(measured_tokens) AS totalTokens
      FROM steps GROUP BY stage
    `).all(limit) : [];
    db.exec('COMMIT');

    const taskCount = tasks.length;
    const firstPassCount = tasks.filter(task => task.status === 'done' && task.rework_count === 0).length;
    const failedCount = tasks.filter(task => task.status === 'failed').length;
    const cancelledCount = tasks.filter(task => task.status === 'cancelled').length;
    const durations = tasks.filter(task => Number.isSafeInteger(task.started_at)
      && Number.isSafeInteger(task.updated_at) && task.updated_at >= task.started_at)
      .map(task => task.updated_at - task.started_at);
    const totalTokens = usage.reduce((total, step) => total + (step.totalTokens ?? 0), 0);

    return {
      limit, taskCount, firstPassCount, failedCount, cancelledCount,
      firstPassRate: divide(firstPassCount, taskCount),
      averageReworkCount: divide(tasks.reduce((total, task) => total + task.rework_count, 0), taskCount),
      failureRate: divide(failedCount, taskCount),
      duration: {
        averageMs: divide(durations.reduce((total, duration) => total + duration, 0), durations.length),
        available: durations.length,
        missing: taskCount - durations.length,
      },
      tokens: stages.map(stage => {
        const { available = 0, unavailable = 0, missingTotal = 0, totalTokens: stageTotal = null }
          = usage.find(row => row.stage === stage) ?? {};
        return {
          stage, available, unavailable, missingTotal, totalTokens: stageTotal,
          averageTokens: divide(stageTotal, available),
          tokenShare: stageTotal === null ? null : divide(stageTotal, totalTokens),
        };
      }),
    };
  } finally {
    db.close();
  }
}

function printBaseline(report) {
  const format = (value, digits = 2) => value === null ? '无可用数据' : value.toFixed(digits);
  const percent = value => value === null ? '无可用数据' : `${format(value * 100, 1)}%`;
  const { duration } = report;
  const seconds = duration.averageMs === null ? null : duration.averageMs / 1000;
  console.log(`最近 ${report.taskCount}/${report.limit} 个已结束任务（失败 ${report.failedCount}，取消 ${report.cancelledCount}）`);
  console.log(`1. 一次通过率 ${percent(report.firstPassRate)}（${report.firstPassCount}/${report.taskCount}）`);
  console.log(`2. 平均返工 ${format(report.averageReworkCount)} 次，失败率 ${percent(report.failureRate)}`);
  console.log(`3. 单任务平均耗时 ${format(seconds)}${seconds === null ? '' : ' 秒'}（可用 ${duration.available}，缺失 ${duration.missing}）`);
  console.log('4. 真实分步 Token（每条可用记录均耗，占四环节已知总量）');
  for (const step of report.tokens) {
    console.log(`   ${step.stage}  均耗 ${format(step.averageTokens)}  占比 ${percent(step.tokenShare)}`
      + `  可用 ${step.available}  unavailable ${step.unavailable}  总量字段缺失 ${step.missingTotal}`);
  }
}

try {
  const { values } = parseArgs({
    options: {
      db: { type: 'string', default: defaultDb },
      limit: { type: 'string', default: '10' },
      json: { type: 'boolean' },
    },
  });
  const limit = Number(values.limit);
  if (!/^\d+$/.test(values.limit) || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('--limit 须为正整数');
  }
  const report = readBaseline(values.db, limit);
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else printBaseline(report);
} catch (error) {
  console.error(`读取基线失败：${error.message}`);
  process.exitCode = 1;
}
