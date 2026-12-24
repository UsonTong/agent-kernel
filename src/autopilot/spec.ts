import type { JsonValue } from '../ledger/events.js';
import { isTaskBaseRef } from '../handoff/base-ref.js';
import { isWorkflowMode, isWorkspaceKind, type WorkflowMode, type WorkspaceKind } from '../v2/workflow-modes.js';
import type { VerifyProfile } from '../verify/contract.js';

export const TASK_KINDS = ['backend', 'frontend', 'test', 'research'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

/** The task spec fields the autopilot reads. Unknown fields are kept in the ledger and ignored here. */
export interface TaskSpec {
  kind: TaskKind;
  goal: string;
  acceptance: string[];
  constraints: string[];
  provider?: string;
  model?: string;
  effort?: string;
  verifyProfile: VerifyProfile;
  waveRole?: 'intermediate' | 'join';
  allowNoRepoChanges?: true;
  workflowMode?: WorkflowMode;
  workspaceKind?: WorkspaceKind;
  cwd?: string;
  baseRef?: string;
  /** False for specs the autopilot must never dispatch, such as read-only pilot probes. */
  dispatchable: boolean;
}

export function allowsReadOnlyDelivery(spec: TaskSpec): boolean {
  return spec.waveRole !== 'join' &&
    (spec.kind === 'research' || (spec.workflowMode === 'v0_direct' && spec.allowNoRepoChanges === true));
}

const routeToken = /^[A-Za-z0-9][\w.:/@+-]{0,99}$/;

function record(value: JsonValue): Record<string, JsonValue> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function text(value: JsonValue | undefined, max = 8000): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;
}

function list(value: JsonValue | undefined): string[] {
  const items = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return items.flatMap((item) => {
    const line = text(item, 2000);
    return line ? [line] : [];
  }).slice(0, 50);
}

function token(value: JsonValue | undefined): string | undefined {
  const candidate = text(value, 100);
  return candidate && routeToken.test(candidate) ? candidate : undefined;
}

function kind(value: JsonValue | undefined): TaskKind | undefined {
  return TASK_KINDS.find((item) => item === value);
}

export function parseTaskSpec(spec: JsonValue, title: string): TaskSpec {
  const data = record(spec);
  const provider = token(data.provider);
  const model = token(data.model);
  const effort = token(data.effort);
  const workflowMode = isWorkflowMode(data.workflowMode) ? data.workflowMode : undefined;
  const workspaceKind = isWorkspaceKind(data.workspaceKind) ? data.workspaceKind : undefined;
  const cwd = text(data.cwd, 2000);
  const baseRef = data.baseRef;
  if (baseRef !== undefined && !isTaskBaseRef(baseRef)) throw new Error('Invalid baseRef');
  const waveRole = data.waveRole === 'intermediate' || data.waveRole === 'join' ? data.waveRole : undefined;
  const verifyProfile: VerifyProfile = workflowMode && !waveRole
    ? (workflowMode === 'v0_direct' ? 'fast' : 'standard')
    : (data.verifyProfile === 'fast' ? 'fast' : 'standard');
  const constraints = list(data.constraints);
  const ownedPaths = list(data.ownedPaths);
  if (ownedPaths.length) constraints.push(`Write only within these owned paths: ${ownedPaths.join(', ')}.`);
  return {
    kind: kind(data.kind) ?? kind(data.category) ?? 'backend',
    goal: text(data.goal) ?? text(data.description) ?? title,
    acceptance: list(data.acceptance),
    constraints,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    verifyProfile,
    ...(waveRole ? { waveRole } : {}),
    ...(data.readOnly === true && data.allowNoRepoChanges === true ? { allowNoRepoChanges: true } : {}),
    ...(workflowMode ? { workflowMode } : {}),
    ...(workspaceKind ? { workspaceKind } : {}),
    ...(cwd ? { cwd } : {}),
    ...(baseRef !== undefined ? { baseRef } : {}),
    dispatchable: data.kind !== 'read_only_probe',
  };
}
