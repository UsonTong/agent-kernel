import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Ledger } from '../ledger/ledger.js';
import { TaskNotFoundError } from '../state/errors.js';
import { listTaskArtifacts, recordTaskArtifact, type TaskArtifact } from './dag.js';
import { listProjectRules } from './workflow-md.js';

const execFileAsync = promisify(execFile);

export interface HandoffCheckpointInput {
  taskId: string;
  outputDir: string;
  reason: string;
  fromProvider?: string;
  toProvider?: string;
  worktreePath?: string;
  baseCommit?: string;
  lastFailureTail?: string;
  nowMs?: number;
}

export interface HandoffCheckpointResult {
  path: string;
  markdown: string;
  artifact: TaskArtifact;
  steerCount: number;
  artifactCount: number;
  diffStat: string;
}

async function readGitDiffStat(worktreePath: string | undefined, baseCommit: string | null): Promise<string> {
  if (!worktreePath || !existsSync(worktreePath)) return '(no worktree directory)';
  const dotGit = join(worktreePath, '.git');
  if (!existsSync(dotGit)) return '(non-Git scratch workspace)';
  try {
    const args = baseCommit
      ? ['-C', worktreePath, 'diff', '--stat', baseCommit]
      : ['-C', worktreePath, 'status', '--short'];
    const { stdout } = await execFileAsync('git', args, { windowsHide: true, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 });
    const text = String(stdout).trim();
    if (text) return text;
    const status = await execFileAsync('git', ['-C', worktreePath, 'status', '--short'], { windowsHide: true, timeout: 10_000 });
    return String(status.stdout).trim() || '(working tree clean)';
  } catch (error) {
    return `(git diff unavailable: ${error instanceof Error ? error.message : String(error)})`;
  }
}

/**
 * Deterministically builds and persists `handoff-checkpoint.md` for lossless cross-provider
 * relay or clean session restart (0 LLM compaction). Captures task goal, Base SHA, git diff --stat,
 * completed artifacts, latest failure tail, learned project rules, and ALL historical operator
 * `steer`/`follow_up` signals from SQLite, then records it in `task_artifacts`.
 */
export async function generateHandoffCheckpoint(
  ledger: Ledger,
  input: HandoffCheckpointInput,
): Promise<HandoffCheckpointResult> {
  const nowMs = input.nowMs ?? Date.now();
  const taskRow = ledger.db.prepare(`
    SELECT id, project_id AS projectId, title, spec_json AS specJson, status, rework_count AS reworkCount
    FROM tasks WHERE id = ?
  `).get(input.taskId) as
    | { id: string; projectId: string; title: string; specJson: string; status: string; reworkCount: number }
    | undefined;
  if (!taskRow) throw new TaskNotFoundError(input.taskId);

  const spec = JSON.parse(taskRow.specJson) as Record<string, unknown>;
  const goal = typeof spec.goal === 'string' && spec.goal.trim() ? spec.goal.trim() : taskRow.title;

  const latestExec = ledger.db.prepare(`
    SELECT provider, base_commit AS baseCommit, worktree_path AS worktreePath,
      failure_class AS failureClass, summary_json AS summaryJson
    FROM executions WHERE task_id = ? ORDER BY fencing_token DESC, started_at DESC LIMIT 1
  `).get(input.taskId) as
    | { provider: string; baseCommit: string | null; worktreePath: string | null; failureClass: string | null; summaryJson: string | null }
    | undefined;

  const baseCommit = input.baseCommit ?? latestExec?.baseCommit ?? null;
  const worktreePath = input.worktreePath ?? latestExec?.worktreePath ?? undefined;
  const diffStat = await readGitDiffStat(worktreePath, baseCommit);

  const priorArtifacts = listTaskArtifacts(ledger.db, input.taskId)
    .filter((a) => a.kind !== 'handoff_checkpoint');

  const steerSignals = ledger.db.prepare(`
    SELECT id, kind, status, created_at AS createdAt,
      json_extract(payload_json, '$.message') AS message
    FROM signals
    WHERE task_id = ? AND kind IN ('steer', 'follow_up')
    ORDER BY created_at ASC, rowid ASC
  `).all(input.taskId) as { id: string; kind: string; status: string; createdAt: number; message: string | null }[];

  const rules = listProjectRules(ledger.db, taskRow.projectId);

  let failureTail = input.lastFailureTail?.trim() ?? '';
  if (!failureTail && latestExec?.failureClass) {
    failureTail = `failureClass=${latestExec.failureClass}` + (latestExec.summaryJson ? `\n${latestExec.summaryJson.slice(-1500)}` : '');
  }

  const lines: string[] = [
    `# Handoff Checkpoint: ${taskRow.title}`,
    '',
    `- **Task ID**: \`${taskRow.id}\``,
    `- **Project ID**: \`${taskRow.projectId}\``,
    `- **Status**: \`${taskRow.status}\` (reworkCount: ${taskRow.reworkCount})`,
    `- **Handoff Reason**: ${input.reason}`,
    ...(input.fromProvider || latestExec?.provider ? [`- **From Provider**: \`${input.fromProvider ?? latestExec?.provider}\``] : []),
    ...(input.toProvider ? [`- **To Provider**: \`${input.toProvider}\``] : []),
    `- **Base SHA**: \`${baseCommit ?? 'none'}\``,
    `- **Worktree**: \`${worktreePath ?? 'none'}\``,
    `- **Generated At**: ${new Date(nowMs).toISOString()}`,
    '',
    '## Task Goal',
    goal,
    '',
    '## Worktree Diff Stat',
    '```text',
    diffStat,
    '```',
    '',
    '## Historical Operator Steer / Follow-up Signals',
    ...(steerSignals.length
      ? steerSignals.map((s, idx) => `${idx + 1}. **[${s.kind} | ${s.status}]** (${new Date(s.createdAt).toISOString()}): ${s.message ?? ''}`)
      : ['- (none)']),
    '',
    '## Completed Artifacts',
    ...(priorArtifacts.length
      ? priorArtifacts.map((a) => `- **${a.kind}**: ${a.summary} (\`${a.uri}\`, ${a.sizeBytes} bytes)`)
      : ['- (none)']),
    '',
    '## Latest Failure Tail',
    '```text',
    failureTail || '(no recorded failure)',
    '```',
  ];

  if (rules.length) {
    lines.push('', '## Project Learned Rules', ...rules.map((r) => `- ${r.ruleText}`));
  }

  const markdown = `${lines.join('\n')}\n`;
  const outDir = resolve(input.outputDir);
  mkdirSync(outDir, { recursive: true });
  const checkpointPath = join(outDir, 'handoff-checkpoint.md');
  writeFileSync(checkpointPath, markdown, 'utf8');

  const summary = `Handoff checkpoint (${input.reason}): ${steerSignals.length} steer signal(s), ${priorArtifacts.length} artifact(s), base=${baseCommit ?? 'none'}`.slice(0, 2048);
  const artifact = recordTaskArtifact(ledger, input.taskId, {
    kind: 'handoff_checkpoint',
    summary,
    uri: checkpointPath,
    nowMs,
  });

  ledger.appendEvent({
    ts: nowMs,
    entityType: 'task',
    entityId: input.taskId,
    taskId: input.taskId,
    eventType: 'handoff.checkpoint_written',
    payload: {
      artifactId: artifact.id,
      path: checkpointPath,
      reason: input.reason,
      fromProvider: input.fromProvider ?? latestExec?.provider ?? null,
      toProvider: input.toProvider ?? null,
      steerCount: steerSignals.length,
      artifactCount: priorArtifacts.length,
    },
  });

  return {
    path: checkpointPath,
    markdown,
    artifact,
    steerCount: steerSignals.length,
    artifactCount: priorArtifacts.length,
    diffStat,
  };
}
