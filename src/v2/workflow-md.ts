import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { ProcessRegistry } from '../control/process-registry.js';
import type { Ledger } from '../ledger/ledger.js';
import { writeTransaction } from '../ledger/transaction.js';
import {
  DEFAULT_POLICY, evaluateCommandPolicy, type CommandPolicyContext, type HardDenyRuleId, type KernelPolicy,
} from '../policy/policy.js';
import { killProcessGroup } from '../reconcile/watchdog.js';
import { WORKFLOW_MODES, WORKSPACE_KINDS, type WorkflowMode, type WorkspaceKind } from './workflow-modes.js';

export const WORKFLOW_HOOK_NAMES = [
  'after_create',
  'before_run',
  'after_run',
  'before_remove',
  'verify',
  'preview_deploy',
] as const;
export type WorkflowHookName = (typeof WORKFLOW_HOOK_NAMES)[number];

export const WorkflowHooksSchema = z.object({
  after_create: z.string().min(1).max(4000).optional(),
  before_run: z.string().min(1).max(4000).optional(),
  after_run: z.string().min(1).max(4000).optional(),
  before_remove: z.string().min(1).max(4000).optional(),
  verify: z.string().min(1).max(4000).optional(),
  preview_deploy: z.string().min(1).max(4000).optional(),
}).strict();

export const WorkflowMdFrontmatterSchema = z.object({
  concurrency: z.number().int().min(1).max(24).optional(),
  defaultMode: z.enum(WORKFLOW_MODES).optional(),
  workspaceKind: z.enum(WORKSPACE_KINDS).optional(),
  riskPaths: z.array(z.string().min(1).max(500)).max(100).optional(),
  hooks: WorkflowHooksSchema.optional(),
  rules: z.array(z.string().min(1).max(2000)).max(100).optional(),
}).strict();

export type WorkflowMdConfig = z.infer<typeof WorkflowMdFrontmatterSchema>;

export interface LoadedWorkflowMd {
  found: boolean;
  path: string | null;
  config: WorkflowMdConfig;
  promptBody: string;
}

export interface ProjectRule {
  id: string;
  projectId: string;
  ruleText: string;
  sourceTaskId: string | null;
  enabled: boolean;
  createdAt: number;
}

function stripYamlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function parseYamlScalar(raw: string): unknown {
  const value = raw.trim();
  if (!value) return '';
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    if (value.startsWith('"')) {
      try { return JSON.parse(value); } catch { return value.slice(1, -1); }
    }
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+$/.test(value)) return Number(value);
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    const items: unknown[] = [];
    let current = '';
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i]!;
      if (ch === "'" && !inDouble) { inSingle = !inSingle; current += ch; }
      else if (ch === '"' && !inSingle && inner[i - 1] !== '\\') { inDouble = !inDouble; current += ch; }
      else if (ch === ',' && !inSingle && !inDouble) {
        items.push(parseYamlScalar(current));
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim()) items.push(parseYamlScalar(current));
    return items;
  }
  return value;
}

/**
 * Lightweight, zero-bloat YAML frontmatter parser supporting top-level scalars,
 * inline and block string lists, and one-level nested maps (such as `hooks:`).
 */
export function parseSimpleYaml(yamlText: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const lines = yamlText.split(/\r?\n/);
  let currentKey: string | null = null;
  let currentKind: 'unknown' | 'list' | 'map' = 'unknown';

  for (const rawLine of lines) {
    const line = stripYamlComment(rawLine);
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (indent === 0) {
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx === -1) throw new Error(`Invalid YAML frontmatter line: ${trimmed}`);
      const key = trimmed.slice(0, colonIdx).trim();
      const rest = trimmed.slice(colonIdx + 1).trim();
      if (!key) throw new Error(`Empty YAML key in line: ${trimmed}`);
      if (rest) {
        result[key] = parseYamlScalar(rest);
        currentKey = null;
        currentKind = 'unknown';
      } else {
        currentKey = key;
        currentKind = 'unknown';
      }
      continue;
    }

    if (!currentKey) {
      throw new Error(`Unexpected indented YAML line: ${trimmed}`);
    }
    if (trimmed.startsWith('- ')) {
      if (currentKind === 'map') throw new Error(`Cannot mix list and map under YAML key ${currentKey}`);
      if (currentKind === 'unknown') {
        result[currentKey] = [];
        currentKind = 'list';
      }
      (result[currentKey] as unknown[]).push(parseYamlScalar(trimmed.slice(2)));
      continue;
    }

    const colonIdx = trimmed.indexOf(':');
    if (colonIdx === -1) throw new Error(`Invalid nested YAML entry under ${currentKey}: ${trimmed}`);
    if (currentKind === 'list') throw new Error(`Cannot mix map and list under YAML key ${currentKey}`);
    if (currentKind === 'unknown') {
      result[currentKey] = {};
      currentKind = 'map';
    }
    const subKey = trimmed.slice(0, colonIdx).trim();
    const subRest = trimmed.slice(colonIdx + 1).trim();
    (result[currentKey] as Record<string, unknown>)[subKey] = parseYamlScalar(subRest);
  }
  return result;
}

export function parseWorkflowMd(raw: string): { config: WorkflowMdConfig; promptBody: string } {
  const normalized = raw.replace(/^\uFEFF/, '');
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(normalized);
  if (!match) {
    return { config: {}, promptBody: normalized.trim() };
  }
  const yamlObj = parseSimpleYaml(match[1] ?? '');
  const config = WorkflowMdFrontmatterSchema.parse(yamlObj);
  const promptBody = (match[2] ?? '').trim();
  return { config, promptBody };
}

/**
 * Loads optional `WORKFLOW.md` from a repository root.
 * When absent, gracefully returns zero-config defaults without throwing.
 */
export function loadWorkflowMd(repoPath: string): LoadedWorkflowMd {
  if (!repoPath?.trim()) {
    return { found: false, path: null, config: {}, promptBody: '' };
  }
  const filePath = join(resolve(repoPath), 'WORKFLOW.md');
  if (!existsSync(filePath)) {
    return { found: false, path: null, config: {}, promptBody: '' };
  }
  const raw = readFileSync(filePath, 'utf8');
  const { config, promptBody } = parseWorkflowMd(raw);
  return { found: true, path: filePath, config, promptBody };
}

export interface WorkflowHookContext extends CommandPolicyContext {
  cwd: string;
  policy?: KernelPolicy;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  processRegistry?: ProcessRegistry;
  /** Explicit shell override (e.g., 'bash' on Windows when Git Bash is available). */
  shell?: 'auto' | 'bash' | 'cmd';
}

export interface WorkflowHookResult {
  hookName: WorkflowHookName;
  ok: boolean;
  blocked: boolean;
  ruleId?: HardDenyRuleId;
  reason?: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdoutTail: string;
  stderrTail: string;
}

function tailOutput(text: string): string {
  return text.trimEnd().split(/\r?\n/).slice(-40).join('\n').slice(-8192);
}

/**
 * Executes a `WORKFLOW.md` lifecycle hook under deterministic policy guard:
 * - Always runs `evaluateCommandPolicy` BEFORE spawning.
 * - Linux / bash automatically enables `set -o pipefail` to prevent masked pipe failures.
 * - Windows enforces strict exit code propagation (`cmd.exe /d /c` or `bash -o pipefail -c`).
 */
export async function runWorkflowHook(
  hookName: WorkflowHookName,
  cmd: string,
  ctx: WorkflowHookContext,
): Promise<WorkflowHookResult> {
  const started = performance.now();
  const policy = ctx.policy ?? DEFAULT_POLICY;
  const decision = evaluateCommandPolicy(cmd, {
    ...ctx,
    workspacePath: ctx.workspacePath ?? ctx.cwd,
  }, policy);
  if (!decision.allowed) {
    return {
      hookName,
      ok: false,
      blocked: true,
      ...(decision.ruleId ? { ruleId: decision.ruleId } : {}),
      ...(decision.reason ? { reason: decision.reason } : {}),
      exitCode: null,
      timedOut: false,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      stdoutTail: '',
      stderrTail: '',
    };
  }

  const cwd = resolve(ctx.cwd);
  const timeoutMs = ctx.timeoutMs ?? 60_000;
  const useBash = ctx.shell === 'bash' || (ctx.shell !== 'cmd' && process.platform !== 'win32');
  const spawnFile = useBash ? 'bash' : (process.env.ComSpec || 'cmd.exe');
  const spawnArgs = useBash ? ['-o', 'pipefail', '-c', cmd] : ['/d', '/c', cmd];

  return new Promise<WorkflowHookResult>((resolveResult) => {
    const child = spawn(spawnFile, spawnArgs, {
      cwd,
      env: ctx.env ?? process.env,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBuf: Buffer = Buffer.alloc(0);
    let stderrBuf: Buffer = Buffer.alloc(0);
    let timedOut = false;
    let settled = false;
    let killPromise: Promise<void> | undefined;

    const unregister = ctx.processRegistry && ctx.taskId
      ? ctx.processRegistry.register({
          taskId: ctx.taskId,
          kind: hookName === 'verify' ? 'verify' : 'execution',
          ...(child.pid === undefined ? {} : { pid: child.pid }),
          child,
          worktreePath: cwd,
        })
      : undefined;

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid && !killPromise) {
        killPromise = killProcessGroup(child.pid, 500).catch(() => undefined);
      }
    }, timeoutMs);
    timer.unref();

    const finish = (exitCode: number | null, errText?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unregister?.();
      const stderrTail = errText
        ? tailOutput([stderrBuf.toString('utf8'), errText].filter(Boolean).join('\n'))
        : tailOutput(stderrBuf.toString('utf8'));
      resolveResult({
        hookName,
        ok: !timedOut && exitCode === 0,
        blocked: false,
        exitCode: timedOut ? null : exitCode,
        timedOut,
        durationMs: Math.max(0, Math.round(performance.now() - started)),
        stdoutTail: tailOutput(stdoutBuf.toString('utf8')),
        stderrTail,
      });
    };

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf = Buffer.concat([stdoutBuf, chunk]).subarray(-65_536);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuf = Buffer.concat([stderrBuf, chunk]).subarray(-65_536);
    });
    child.once('error', (error: Error) => finish(null, error.message));
    child.once('close', (code) => {
      if (killPromise) void killPromise.finally(() => finish(code));
      else finish(code);
    });
  });
}

const ruleFields = `id, project_id AS projectId, rule_text AS ruleText, source_task_id AS sourceTaskId, enabled, created_at AS createdAt`;

function mapRuleRow(row: Record<string, unknown>): ProjectRule {
  return {
    id: String(row.id),
    projectId: String(row.projectId),
    ruleText: String(row.ruleText),
    sourceTaskId: row.sourceTaskId === null || row.sourceTaskId === undefined ? null : String(row.sourceTaskId),
    enabled: Number(row.enabled) === 1,
    createdAt: Number(row.createdAt),
  };
}

export function listProjectRules(
  db: DatabaseSync,
  projectId: string,
  options: { includeDisabled?: boolean } = {},
): ProjectRule[] {
  const rows = options.includeDisabled
    ? db.prepare(`SELECT ${ruleFields} FROM project_rules WHERE project_id = ? ORDER BY created_at ASC, id ASC`).all(projectId)
    : db.prepare(`SELECT ${ruleFields} FROM project_rules WHERE project_id = ? AND enabled = 1 ORDER BY created_at ASC, id ASC`).all(projectId);
  return rows.map(mapRuleRow);
}

/**
 * Idempotently appends a concise learned rule for a project (deduplicated by trimmed text)
 * and records a `project.rule_added` audit event.
 */
export function appendProjectRule(
  ledger: Ledger,
  projectId: string,
  input: { rule: string; sourceTaskId?: string | null; nowMs?: number },
): { rule: ProjectRule; created: boolean } {
  const ruleText = input.rule.trim();
  if (!ruleText || ruleText.length > 2000 || ruleText.includes('\0')) {
    throw new RangeError('Project rule must be 1..2000 characters');
  }
  const nowMs = input.nowMs ?? Date.now();
  return writeTransaction(ledger.db, () => {
    const existing = ledger.db.prepare(`
      SELECT ${ruleFields} FROM project_rules
      WHERE project_id = ? AND enabled = 1 AND trim(rule_text) = ?
      ORDER BY created_at ASC, id ASC LIMIT 1
    `).get(projectId, ruleText);
    if (existing) {
      return { rule: mapRuleRow(existing), created: false };
    }
    const id = randomUUID();
    const row = ledger.db.prepare(`
      INSERT INTO project_rules (id, project_id, rule_text, source_task_id, enabled, created_at)
      VALUES (?, ?, ?, ?, 1, ?)
      RETURNING ${ruleFields}
    `).get(id, projectId, ruleText, input.sourceTaskId ?? null, nowMs)!;
    const rule = mapRuleRow(row);
    ledger.appendEvent({
      ts: nowMs,
      entityType: 'project',
      entityId: projectId,
      taskId: input.sourceTaskId ?? null,
      eventType: 'project.rule_added',
      payload: {
        ruleId: rule.id,
        projectId,
        ruleText: rule.ruleText,
        sourceTaskId: rule.sourceTaskId,
      },
    });
    return { rule, created: true };
  });
}

export function deleteProjectRule(
  ledger: Ledger,
  projectId: string,
  ruleId: string,
  nowMs = Date.now(),
): { deleted: boolean; id: string; projectId: string } {
  return writeTransaction(ledger.db, () => {
    const existing = ledger.db.prepare(`SELECT ${ruleFields} FROM project_rules WHERE id = ? AND project_id = ?`).get(ruleId, projectId);
    if (!existing) return { deleted: false, id: ruleId, projectId };
    ledger.db.prepare('DELETE FROM project_rules WHERE id = ? AND project_id = ?').run(ruleId, projectId);
    ledger.appendEvent({
      ts: nowMs,
      entityType: 'project',
      entityId: projectId,
      eventType: 'project.rule_deleted',
      payload: { ruleId, projectId, ruleText: String(existing.ruleText) },
    });
    return { deleted: true, id: ruleId, projectId };
  });
}

export function resolveEffectiveProjectDefaults(workflow: LoadedWorkflowMd): {
  defaultMode?: WorkflowMode;
  workspaceKind?: WorkspaceKind;
  concurrency?: number;
  riskPaths: string[];
  rules: string[];
} {
  return {
    ...(workflow.config.defaultMode ? { defaultMode: workflow.config.defaultMode } : {}),
    ...(workflow.config.workspaceKind ? { workspaceKind: workflow.config.workspaceKind } : {}),
    ...(workflow.config.concurrency ? { concurrency: workflow.config.concurrency } : {}),
    riskPaths: workflow.config.riskPaths ?? [],
    rules: workflow.config.rules ?? [],
  };
}
