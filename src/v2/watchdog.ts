import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Ledger } from '../ledger/ledger.js';

const execFileAsync = promisify(execFile);

export interface StalledTaskReport {
  taskId: string;
  projectId: string;
  status: string;
  leaseOwner: string | null;
  lastActivityAt: number;
  silentMs: number;
}

export interface WorktreeFileCollision {
  projectId: string;
  file: string;
  taskIds: string[];
  worktreePaths: string[];
}

export interface Tier0WatchdogReport {
  checkedAt: number;
  stalledTasks: StalledTaskReport[];
  collisions: WorktreeFileCollision[];
}

const ACTIVE_COLLISION_STATUSES = [
  'claimed',
  'running',
  'verifying',
  'ready_to_merge',
  'merging',
  'rework_queued',
  'needs_decision',
] as const;

/**
 * Pure mechanical 0-Token stall detector: checks active leased tasks whose heartbeat/progress
 * timestamp has exceeded `stallThresholdMs` and emits `watchdog.stalled` audit events.
 */
export function detectStalledActiveTasks(
  ledger: Ledger,
  options: { stallThresholdMs?: number; nowMs?: number; emitEvents?: boolean } = {},
): StalledTaskReport[] {
  const nowMs = options.nowMs ?? Date.now();
  const thresholdMs = options.stallThresholdMs ?? 10 * 60_000;
  const emitEvents = options.emitEvents ?? true;

  const active = ledger.db.prepare(`
    SELECT id AS taskId, project_id AS projectId, status, lease_owner AS leaseOwner,
      fencing_token AS fencingToken, updated_at AS updatedAt
    FROM tasks
    WHERE status IN ('claimed', 'running', 'verifying', 'merging')
    ORDER BY updated_at ASC, id ASC
  `).all() as {
    taskId: string; projectId: string; status: string; leaseOwner: string | null;
    fencingToken: number; updatedAt: number;
  }[];

  const lastEventStmt = ledger.db.prepare(`
    SELECT MAX(ts) AS lastTs FROM events
    WHERE task_id = ? AND event_type IN ('lease.heartbeat', 'execution.progress', 'task.claimed', 'task.transitioned')
  `);

  const stalled: StalledTaskReport[] = [];
  for (const row of active) {
    const eventTs = Number(lastEventStmt.get(row.taskId)?.lastTs ?? 0);
    const lastActivityAt = Math.max(Number(row.updatedAt), eventTs);
    const silentMs = Math.max(0, nowMs - lastActivityAt);
    if (silentMs < thresholdMs) continue;

    const item: StalledTaskReport = {
      taskId: row.taskId,
      projectId: row.projectId,
      status: row.status,
      leaseOwner: row.leaseOwner,
      lastActivityAt,
      silentMs,
    };
    stalled.push(item);

    if (emitEvents) {
      ledger.appendEvent({
        ts: nowMs,
        entityType: 'task',
        entityId: row.taskId,
        taskId: row.taskId,
        fencingToken: row.fencingToken,
        eventType: 'watchdog.stalled',
        payload: {
          projectId: row.projectId,
          status: row.status,
          leaseOwner: row.leaseOwner,
          lastActivityAt,
          silentMs,
          thresholdMs,
        },
      });
    }
  }
  return stalled;
}

function parsePorcelainPaths(output: string): string[] {
  const paths = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    let body = rawLine.slice(3).trim();
    if (!body) continue;
    // Handle renames: "old -> new"
    const arrowIdx = body.lastIndexOf(' -> ');
    if (arrowIdx !== -1) body = body.slice(arrowIdx + 4).trim();
    if (body.startsWith('"') && body.endsWith('"')) {
      try { body = JSON.parse(body) as string; } catch { body = body.slice(1, -1); }
    }
    const normalized = body.replaceAll('\\', '/').replace(/^\.\//, '');
    if (normalized) paths.add(normalized);
  }
  return [...paths];
}

async function listWorktreeModifiedFiles(worktreePath: string, baseCommit: string | null): Promise<string[]> {
  if (!existsSync(worktreePath) || !existsSync(join(worktreePath, '.git'))) return [];
  const files = new Set<string>();

  try {
    const { stdout } = await execFileAsync('git', ['-C', worktreePath, 'status', '--porcelain'], {
      windowsHide: true,
      timeout: 8000,
      maxBuffer: 4 * 1024 * 1024,
    });
    for (const file of parsePorcelainPaths(String(stdout))) files.add(file);
  } catch {
    // Ignore unreadable worktree
  }

  if (baseCommit) {
    try {
      const { stdout } = await execFileAsync('git', ['-C', worktreePath, 'diff', '--name-only', `${baseCommit}...HEAD`], {
        windowsHide: true,
        timeout: 8000,
        maxBuffer: 4 * 1024 * 1024,
      });
      for (const line of String(stdout).split(/\r?\n/)) {
        const normalized = line.trim().replaceAll('\\', '/').replace(/^\.\//, '');
        if (normalized) files.add(normalized);
      }
    } catch {
      // Base commit may not be reachable in shallow/detached repo
    }
  }

  return [...files];
}

/**
 * Pure mechanical 0-Token cross-worktree file collision detector.
 * Scans active/in-flight task worktrees per project (`git status --porcelain` + branch diff)
 * and reports any repository file touched simultaneously by >= 2 tasks.
 */
export async function detectWorktreeFileCollisions(
  ledger: Ledger,
  options: { projectId?: string; statuses?: readonly string[] } = {},
): Promise<WorktreeFileCollision[]> {
  const statuses = options.statuses?.length ? options.statuses : ACTIVE_COLLISION_STATUSES;
  const placeholders = statuses.map(() => '?').join(', ');
  const rows = ledger.db.prepare(`
    SELECT t.project_id AS projectId, t.id AS taskId, e.worktree_path AS worktreePath, e.base_commit AS baseCommit
    FROM tasks t
    JOIN executions e ON e.id = (
      SELECT e2.id FROM executions e2
      WHERE e2.task_id = t.id AND e2.worktree_path IS NOT NULL
      ORDER BY e2.fencing_token DESC, e2.started_at DESC LIMIT 1
    )
    WHERE t.status IN (${placeholders})
      AND (? IS NULL OR t.project_id = ?)
    ORDER BY t.project_id ASC, t.id ASC
  `).all(...statuses, options.projectId ?? null, options.projectId ?? null) as {
    projectId: string; taskId: string; worktreePath: string; baseCommit: string | null;
  }[];

  const byProjectFile = new Map<string, { projectId: string; file: string; taskIds: Set<string>; worktreePaths: Set<string> }>();

  await Promise.all(rows.map(async (row) => {
    const modified = await listWorktreeModifiedFiles(row.worktreePath, row.baseCommit);
    for (const file of modified) {
      const key = `${row.projectId}\0${file}`;
      let entry = byProjectFile.get(key);
      if (!entry) {
        entry = { projectId: row.projectId, file, taskIds: new Set(), worktreePaths: new Set() };
        byProjectFile.set(key, entry);
      }
      entry.taskIds.add(row.taskId);
      entry.worktreePaths.add(row.worktreePath);
    }
  }));

  const collisions: WorktreeFileCollision[] = [];
  for (const entry of byProjectFile.values()) {
    if (entry.taskIds.size >= 2) {
      collisions.push({
        projectId: entry.projectId,
        file: entry.file,
        taskIds: [...entry.taskIds].sort(),
        worktreePaths: [...entry.worktreePaths].sort(),
      });
    }
  }
  return collisions.sort((a, b) => a.projectId.localeCompare(b.projectId) || a.file.localeCompare(b.file));
}

/** Runs one complete Tier 0 (0-Token) mechanical watchdog pass: stall detection + collision detection. */
export async function runTier0WatchdogPass(
  ledger: Ledger,
  options: { projectId?: string; stallThresholdMs?: number; nowMs?: number; emitEvents?: boolean } = {},
): Promise<Tier0WatchdogReport> {
  const checkedAt = options.nowMs ?? Date.now();
  const emitEvents = options.emitEvents ?? true;
  const stalledTasks = detectStalledActiveTasks(ledger, {
    ...(options.stallThresholdMs === undefined ? {} : { stallThresholdMs: options.stallThresholdMs }),
    nowMs: checkedAt,
    emitEvents,
  });
  const collisions = await detectWorktreeFileCollisions(ledger, {
    ...(options.projectId ? { projectId: options.projectId } : {}),
  });
  if (emitEvents && collisions.length > 0) {
    for (const collision of collisions) {
      ledger.appendEvent({
        ts: checkedAt,
        entityType: 'project',
        entityId: collision.projectId,
        eventType: 'watchdog.collision_detected',
        payload: {
          projectId: collision.projectId,
          file: collision.file,
          taskIds: collision.taskIds,
          worktreePaths: collision.worktreePaths,
        },
      });
    }
  }
  return { checkedAt, stalledTasks, collisions };
}
