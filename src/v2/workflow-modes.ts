import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Ledger } from '../ledger/ledger.js';
import { writeTransaction } from '../ledger/transaction.js';
import type { TrustMode } from '../policy/policy.js';
import type { ReviewMode, VerifyProfile } from '../verify/contract.js';

export const WORKFLOW_MODES = ['v0_direct', 'v1_standard', 'v2_guarded'] as const;
export type WorkflowMode = (typeof WORKFLOW_MODES)[number];

export const WORKSPACE_KINDS = ['git-worktree', 'scratch', 'host', 'wsl-sandbox'] as const;
export type WorkspaceKind = (typeof WORKSPACE_KINDS)[number];

export const ADHOC_PROJECT_ID = 'adhoc';

export const DEFAULT_DIRECT_FILE_THRESHOLD = 3;
export const DEFAULT_DIRECT_LINE_THRESHOLD = 150;

export function isWorkflowMode(value: unknown): value is WorkflowMode {
  return typeof value === 'string' && (WORKFLOW_MODES as readonly string[]).includes(value);
}

export function isWorkspaceKind(value: unknown): value is WorkspaceKind {
  return typeof value === 'string' && (WORKSPACE_KINDS as readonly string[]).includes(value);
}

export function resolveWorkflowMode(input: {
  workflowMode?: WorkflowMode;
  verifyProfile?: VerifyProfile;
  workspaceKind?: WorkspaceKind;
  projectId?: string;
  trustMode?: TrustMode;
}): WorkflowMode {
  if (input.workflowMode) return input.workflowMode;
  if (input.projectId === ADHOC_PROJECT_ID || input.workspaceKind === 'scratch') return 'v0_direct';
  if (input.verifyProfile === 'fast') return 'v0_direct';
  if (input.verifyProfile === 'standard') return 'v1_standard';
  if (input.trustMode === 'strict-unattended') return 'v2_guarded';
  if (input.trustMode === 'trusted-fast') return 'v0_direct';
  return 'v1_standard';
}

export function workflowModeToVerifyProfile(mode: WorkflowMode): VerifyProfile {
  return mode === 'v0_direct' ? 'fast' : 'standard';
}

export interface WorkflowEscalationInput {
  requestedMode: WorkflowMode;
  changedPaths: readonly string[];
  changedLines?: number;
  isCodeRepo?: boolean;
  escalatedByRiskPaths: readonly string[];
  trustMode: TrustMode;
  fileThreshold?: number;
  lineThreshold?: number;
}

export interface WorkflowEscalationDecision {
  requestedMode: WorkflowMode;
  effectiveMode: WorkflowMode;
  escalated: boolean;
  reviewMode: ReviewMode;
  requiresCrossModelReview: boolean;
  forceFullCommands: boolean;
  allowZeroCommands: boolean;
  scaleThresholdExceeded: boolean;
  reasons: string[];
}

/**
 * Evaluates three-tier workflow mode routing and automatic escalation rules:
 * - `v0_direct`: 0 mandatory cross-model review; escalates if riskPaths match or code diff exceeds threshold (per trustMode)
 * - `v1_standard`: incremental verification + lightweight single-round review; escalates to `v2_guarded` on riskPaths
 * - `v2_guarded`: full verification + independent cross-model blind review
 */
export function evaluateWorkflowEscalation(input: WorkflowEscalationInput): WorkflowEscalationDecision {
  const fileThreshold = input.fileThreshold ?? DEFAULT_DIRECT_FILE_THRESHOLD;
  const lineThreshold = input.lineThreshold ?? DEFAULT_DIRECT_LINE_THRESHOLD;
  const isCodeRepo = input.isCodeRepo ?? true;
  const changedLines = input.changedLines ?? 0;
  const scaleThresholdExceeded = isCodeRepo
    && (input.changedPaths.length > fileThreshold || changedLines > lineThreshold);
  const reasons: string[] = [];

  let effectiveMode: WorkflowMode = input.requestedMode;

  if (input.escalatedByRiskPaths.length > 0) {
    reasons.push(`risk_paths_matched:${input.escalatedByRiskPaths.join(',')}`);
    effectiveMode = 'v2_guarded';
  } else if (input.requestedMode === 'v0_direct' && scaleThresholdExceeded) {
    reasons.push(`scale_threshold_exceeded:files=${input.changedPaths.length},lines=${changedLines}`);
    if (input.trustMode === 'strict-unattended') {
      effectiveMode = 'v2_guarded';
    } else if (input.trustMode === 'balanced') {
      effectiveMode = 'v1_standard';
    }
    // trusted-fast records audit reason without blocking/escalating v0_direct
  }

  const escalated = effectiveMode !== input.requestedMode;
  const reviewMode: ReviewMode = effectiveMode === 'v2_guarded'
    ? 'strict_v2'
    : effectiveMode === 'v1_standard'
      ? 'standard'
      : 'fast';

  return {
    requestedMode: input.requestedMode,
    effectiveMode,
    escalated,
    reviewMode,
    requiresCrossModelReview: effectiveMode !== 'v0_direct',
    forceFullCommands: effectiveMode === 'v2_guarded',
    allowZeroCommands: effectiveMode === 'v0_direct',
    scaleThresholdExceeded,
    reasons,
  };
}

export function defaultScratchBaseDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.KERNEL_SCRATCH_DIR?.trim()) return env.KERNEL_SCRATCH_DIR.trim();
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local');
    return join(localAppData, 'agent-kernel', 'scratch');
  }
  return join(homedir(), '.local', 'share', 'agent-kernel', 'scratch');
}

/**
 * Idempotently provisions the built-in zero-config `adhoc` project for non-Git tasks
 * (`workspaceKind = 'scratch'`, `workflowMode = 'v0_direct'`).
 */
export function ensureAdhocProject(
  ledger: Ledger,
  options: { scratchDir?: string; maxConcurrency?: number; executionEnvironment?: string; nowMs?: number } = {},
): boolean {
  const existing = ledger.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(ADHOC_PROJECT_ID);
  if (existing) return false;
  const now = options.nowMs ?? Date.now();
  const scratchDir = options.scratchDir ?? defaultScratchBaseDir();
  const maxConcurrency = options.maxConcurrency ?? 4;
  const executionEnvironment = options.executionEnvironment
    ?? (process.platform === 'win32' ? 'win-native' : 'wsl-local');

  return writeTransaction(ledger.db, () => {
    const result = ledger.db.prepare(`
      INSERT OR IGNORE INTO projects
        (id, name, repo_path, default_branch, verify_command, max_concurrency, status, created_at, updated_at, contract_json, execution_environment)
      VALUES (?, ?, ?, 'none', 'none', ?, 'active', ?, ?, ?, ?)
    `).run(
      ADHOC_PROJECT_ID,
      'Ad-hoc Tasks (No Git Required)',
      scratchDir,
      maxConcurrency,
      now,
      now,
      JSON.stringify({ commands: [] }),
      executionEnvironment,
    );
    if (result.changes > 0) {
      ledger.appendEvent({
        ts: now,
        entityType: 'project',
        entityId: ADHOC_PROJECT_ID,
        eventType: 'project.registered',
        payload: {
          name: 'Ad-hoc Tasks (No Git Required)',
          builtin: true,
          workspaceKind: 'scratch',
          defaultWorkflowMode: 'v0_direct',
          execution_environment: executionEnvironment,
        },
      });
      return true;
    }
    return false;
  });
}
