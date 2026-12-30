import type { JsonValue } from '../ledger/events.js';
import { isTaskBaseRef } from '../handoff/base-ref.js';
import { isWorkflowMode, isWorkspaceKind, type WorkflowMode, type WorkspaceKind } from '../v2/workflow-modes.js';
import type { VerifyProfile } from '../verify/contract.js';

export const TASK_KINDS = ['backend', 'frontend', 'test', 'research'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export const MAX_ATTACHMENTS = 32;
export const MAX_ATTACHMENT_LENGTH = 1000;
export const MAX_OWNER_VERBATIM_LENGTH = 8000;

/** The task spec fields the autopilot reads. Unknown fields are kept in the ledger and ignored here. */
export interface TaskSpec {
  kind: TaskKind;
  goal: string;
  acceptance: string[];
  constraints: string[];
  allowedProtectedFiles?: string[];
  attachments?: string[];
  ownerVerbatim?: string;
  provider?: string;
  model?: string;
  effort?: string;
  verifyProfile: VerifyProfile;
  executionProfile?: 'standard' | 'readonly_fast';
  forceFullVerify?: boolean;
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
    (spec.executionProfile === 'readonly_fast' || spec.kind === 'research'
      || (spec.workflowMode === 'v0_direct' && spec.allowNoRepoChanges === true));
}

const routeToken = /^[A-Za-z0-9][\w.:/@+-]{0,99}$/;
const MEDIA_EXT = '(?:png|jpe?g|webp|gif|bmp|svg|avif|heic|mp4|mov|webm|mkv|avi|m4v)';
const QUOTED_MEDIA_PATH_RE = new RegExp(`["']((?:[A-Za-z]:[\\\\/]|\\/(?!\\/))[^"'\\r\\n\\0]+?\\.${MEDIA_EXT})["']`, 'gi');
const UNQUOTED_MEDIA_PATH_RE = new RegExp(
  `(?:^|[\\s([（【,:：=])((?:[A-Za-z]:[\\\\/]|\\/(?!\\/))[^\\s"'\`<>|)\\]}），。；;,\\r\\n\\0]+?\\.${MEDIA_EXT})(?=$|[\\s)\\]}），。；;,"'\`])`,
  'gi',
);

export function normalizeAttachments(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.includes('\0')) continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const bounded = trimmed.slice(0, MAX_ATTACHMENT_LENGTH);
    if (seen.has(bounded)) continue;
    seen.add(bounded);
    out.push(bounded);
    if (out.length >= MAX_ATTACHMENTS) break;
  }
  return out;
}

export function normalizeOwnerVerbatim(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.includes('\0')) return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, MAX_OWNER_VERBATIM_LENGTH) : undefined;
}

/** Extracts explicit local image/video absolute file paths mentioned in a prompt as a safe fallback. */
export function extractPromptMediaAttachments(prompt: string): string[] {
  if (!prompt || typeof prompt !== 'string') return [];
  const seen = new Set<string>();
  const found: string[] = [];
  const push = (candidate: string) => {
    const trimmed = candidate.trim();
    if (!trimmed || trimmed.includes('\0') || trimmed.length > MAX_ATTACHMENT_LENGTH) return;
    if (/^https?:\/\//i.test(trimmed)) return;
    if (seen.has(trimmed)) return;
    seen.add(trimmed);
    found.push(trimmed);
  };
  for (const match of prompt.matchAll(QUOTED_MEDIA_PATH_RE)) {
    if (match[1]) push(match[1]);
    if (found.length >= MAX_ATTACHMENTS) return found;
  }
  for (const match of prompt.matchAll(UNQUOTED_MEDIA_PATH_RE)) {
    if (match[1]) push(match[1]);
    if (found.length >= MAX_ATTACHMENTS) return found;
  }
  return found;
}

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
  const attachments = normalizeAttachments(data.attachments);
  const ownerVerbatim = normalizeOwnerVerbatim(data.ownerVerbatim);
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
    ...(Array.isArray(data.allowedProtectedFiles) && data.allowedProtectedFiles.every(path => typeof path === 'string')
      ? { allowedProtectedFiles: data.allowedProtectedFiles } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(ownerVerbatim ? { ownerVerbatim } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    verifyProfile,
    ...(data.executionProfile === 'readonly_fast' || data.executionProfile === 'standard'
      ? { executionProfile: data.executionProfile } : {}),
    ...(typeof data.forceFullVerify === 'boolean' ? { forceFullVerify: data.forceFullVerify } : {}),
    ...(waveRole ? { waveRole } : {}),
    ...(data.readOnly === true && data.allowNoRepoChanges === true ? { allowNoRepoChanges: true } : {}),
    ...(workflowMode ? { workflowMode } : {}),
    ...(workspaceKind ? { workspaceKind } : {}),
    ...(cwd ? { cwd } : {}),
    ...(baseRef !== undefined ? { baseRef } : {}),
    dispatchable: data.kind !== 'read_only_probe',
  };
}
