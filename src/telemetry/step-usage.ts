import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Ledger } from '../ledger/ledger.js';
import { writeTransaction } from '../ledger/transaction.js';
import type { OrcaWorkerEvent, OrcaWorkerOutput } from '../orca/adapter.js';
import type { WorkerObserver } from '../orca/observation.js';
import type { OrcaRecord } from '../orca/runner.js';
import {
  containsLoggedSecond, findOrcaUsageBinding, readAntigravityTranscriptUsage, readCodexRolloutUsage,
  type OrcaUsageBinding, type UsageWindow,
} from './orca-usage.js';

export const STEP_STAGES = ['planning', 'coding', 'rework', 'review', 'verify', 'failover', 'other'] as const;
export type StepStage = (typeof STEP_STAGES)[number];

export const STEP_ROLES = [
  'planner', 'backend', 'frontend', 'reviewer', 'council_chair', 'council_coder', 'council_redteam', 'other',
] as const;
export type StepRole = (typeof STEP_ROLES)[number];

export const STEP_OUTCOMES = [
  'succeeded', 'failed', 'rejected', 'timed_out', 'canceled', 'rate_limited', 'insufficient_balance', 'unknown',
] as const;
export type StepOutcome = (typeof STEP_OUTCOMES)[number];

export const USAGE_SOURCES = ['native_usage', 'cc_switch_session', 'unavailable'] as const;
export type UsageSource = (typeof USAGE_SOURCES)[number];

export function isStepStage(value: unknown): value is StepStage {
  return typeof value === 'string' && (STEP_STAGES as readonly string[]).includes(value);
}

export function isStepRole(value: unknown): value is StepRole {
  return typeof value === 'string' && (STEP_ROLES as readonly string[]).includes(value);
}

export function isStepOutcome(value: unknown): value is StepOutcome {
  return typeof value === 'string' && (STEP_OUTCOMES as readonly string[]).includes(value);
}

export function isUsageSource(value: unknown): value is UsageSource {
  return typeof value === 'string' && (USAGE_SOURCES as readonly string[]).includes(value);
}

export interface ResolvedUsageMetrics {
  usageSource: UsageSource;
  sessionId: string | null;
  provider: string | null;
  model: string | null;
  effort: string | null;
  modelCalls: number | null;
  toolCalls: number | null;
  commandCalls: number | null;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  uncachedInputTokens: number | null;
  outputTokens: number | null;
  thinkingTokens: number | null;
  totalTokens: number | null;
  thinkingIncludedInOutput?: boolean;
}

export interface NativeUsageSources {
  usage?: unknown;
  event?: OrcaWorkerEvent | null | undefined;
  workerRow?: OrcaRecord | null | undefined;
  workerOutput?: Pick<OrcaWorkerOutput, 'text' | 'transcript'> & { raw?: OrcaRecord } | null | undefined;
}

export interface StepUsageInput {
  id?: string;
  taskId?: string | null;
  projectId?: string | null;
  runId?: string | null;
  dispatchId?: string | null;
  sessionId?: string | null;
  stage: StepStage;
  role: StepRole;
  attempt?: number;
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  workflowMode?: string | null;
  outcome: StepOutcome;
  exitCode?: number | null;
  durationMs?: number | null;
  modelCalls?: number | null;
  toolCalls?: number | null;
  commandCalls?: number | null;
  inputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  uncachedInputTokens?: number | null;
  outputTokens?: number | null;
  thinkingTokens?: number | null;
  totalTokens?: number | null;
  usageSource: UsageSource;
  dedupeKey: string;
  startedAt: number;
  endedAt?: number | null;
  createdAt?: number;
  meta?: Record<string, unknown> | null;
  thinkingIncludedInOutput?: boolean;
}

export interface StepUsageRow {
  id: string;
  taskId: string | null;
  projectId: string | null;
  runId: string | null;
  dispatchId: string | null;
  sessionId: string | null;
  stage: StepStage;
  role: StepRole;
  attempt: number;
  provider: string | null;
  model: string | null;
  effort: string | null;
  workflowMode: string | null;
  outcome: StepOutcome;
  exitCode: number | null;
  durationMs: number | null;
  modelCalls: number | null;
  toolCalls: number | null;
  commandCalls: number | null;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  uncachedInputTokens: number | null;
  outputTokens: number | null;
  thinkingTokens: number | null;
  totalTokens: number | null;
  usageSource: UsageSource;
  dedupeKey: string;
  startedAt: number;
  endedAt: number | null;
  createdAt: number;
  meta: Record<string, unknown> | null;
}

export interface StepUsageView extends StepUsageRow {
  cacheHitRate: number | null;
  /** Fraction in [0, 1] of total tokens across the owning task/export set; 0 when total is 0 or usage is unavailable. */
  tokenShare: number;
}

export interface RecordStepUsageResult {
  recorded: boolean;
  duplicate: boolean;
  id: string;
  dedupeKey: string;
  usageSource: UsageSource;
}

export interface UsageAnomaly {
  code:
    | 'high_rework_ratio'
    | 'high_uncached_input'
    | 'low_cache_hit_rate'
    | 'high_failure_rate'
    | 'frequent_failovers'
    | 'missing_usage_coverage';
  severity: 'info' | 'warning' | 'critical';
  message: string;
  details: Record<string, unknown>;
}

export interface TaskUsageTotals {
  runs: number;
  succeededRuns: number;
  failedRuns: number;
  rejectedRuns: number;
  durationMs: number;
  modelCalls: number;
  toolCalls: number;
  commandCalls: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  coverageRate: number;
  knownUsageSteps: number;
  unavailableSteps: number;
  cacheHitRate: number | null;
}

export interface TaskUsageReport {
  taskId: string;
  steps: StepUsageView[];
  byStage: StageUsageBreakdown[];
  totals: TaskUsageTotals;
  anomalies: UsageAnomaly[];
}

export interface UsageAnalyticsFilter {
  since?: number | null;
  until?: number | null;
  projectId?: string | null;
  stage?: StepStage | null;
  role?: StepRole | null;
  model?: string | null;
}

export interface StageUsageBreakdown {
  stage: StepStage;
  runs: number;
  succeededRuns: number;
  failedRuns: number;
  rejectedRuns: number;
  avgDurationMs: number;
  totalDurationMs: number;
  modelCalls: number;
  toolCalls: number;
  commandCalls: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  runShare: number;
  tokenShare: number;
}

export interface RoleUsageBreakdown {
  role: StepRole;
  runs: number;
  succeededRuns: number;
  failedRuns: number;
  rejectedRuns: number;
  avgDurationMs: number;
  totalDurationMs: number;
  totalTokens: number;
  runShare: number;
  tokenShare: number;
}

export interface ModelUsageBreakdown {
  model: string;
  provider: string;
  runs: number;
  modelCalls: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  runShare: number;
  tokenShare: number;
}

export interface ProjectUsageBreakdown {
  projectId: string;
  runs: number;
  taskCount: number;
  totalTokens: number;
  coverageRate: number;
  runShare: number;
  tokenShare: number;
}

export interface TopTaskUsage {
  taskId: string;
  projectId: string | null;
  runs: number;
  reworkRuns: number;
  failedRuns: number;
  durationMs: number;
  totalTokens: number;
  tokenShare: number;
}

export interface UsageAnalyticsSummary {
  totalRuns: number;
  taskCount: number;
  succeededRuns: number;
  failedRuns: number;
  rejectedRuns: number;
  durationMs: number;
  avgDurationMs: number;
  modelCalls: number;
  toolCalls: number;
  commandCalls: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  coverageRate: number;
  knownUsageRuns: number;
  unavailableRuns: number;
  cacheHitRate: number | null;
}

export interface UsageAnalyticsReport {
  window: { since: number | null; until: number | null };
  filters: { projectId: string | null; stage: StepStage | null; role: StepRole | null; model: string | null };
  summary: UsageAnalyticsSummary;
  byStage: StageUsageBreakdown[];
  byRole: RoleUsageBreakdown[];
  byModel: ModelUsageBreakdown[];
  byProject: ProjectUsageBreakdown[];
  topTasks: TopTaskUsage[];
  anomalies: UsageAnomaly[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function asNonNegInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.round(value);
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function asIntOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function computeShare(part: number, total: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0 || part <= 0) return 0;
  return round4(part / total);
}

function computeCacheHitRate(cacheReadTokens: number, uncachedInputTokens: number): number | null {
  const denom = cacheReadTokens + uncachedInputTokens;
  if (!Number.isFinite(denom) || denom <= 0) return null;
  return round4(Math.max(0, cacheReadTokens) / denom);
}

function pickFirstString(records: readonly (Record<string, unknown> | undefined)[], keys: readonly string[]): string | null {
  for (const rec of records) {
    if (!rec) continue;
    for (const key of keys) {
      const value = asNonEmptyString(rec[key]);
      if (value) return value;
    }
  }
  return null;
}

interface ParsedSingleUsage {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  thinkingIncludedInOutput: boolean;
  modelCalls?: number;
  toolCalls?: number;
  commandCalls?: number;
}

function parseUsageObject(raw: unknown): ParsedSingleUsage | null {
  const obj = asRecord(raw);
  if (!obj) return null;

  const inputDetails = asRecord(obj.input_tokens_details) ?? asRecord(obj.prompt_tokens_details);
  const outputDetails = asRecord(obj.output_tokens_details) ?? asRecord(obj.completion_tokens_details);

  const explicitUncached = asNonNegInt(obj.uncached_input_tokens ?? obj.uncachedInputTokens);
  const rawClaudeInput = asNonNegInt(obj.input_tokens ?? obj.inputTokens);
  const rawOpenAiPrompt = asNonNegInt(obj.prompt_tokens ?? obj.promptTokens);
  const rawGeminiPrompt = asNonNegInt(obj.promptTokenCount ?? obj.prompt_token_count);

  const cacheRead = asNonNegInt(
    obj.cache_read_input_tokens
    ?? obj.cacheReadInputTokens
    ?? obj.cache_read_tokens
    ?? obj.cacheReadTokens
    ?? obj.cached_input_tokens
    ?? obj.cachedInputTokens
    ?? obj.cachedContentTokenCount
    ?? obj.cached_content_token_count
    ?? inputDetails?.cached_tokens
    ?? inputDetails?.cachedTokens,
  );
  const cacheWrite = asNonNegInt(
    obj.cache_creation_input_tokens
    ?? obj.cacheCreationInputTokens
    ?? obj.cache_write_tokens
    ?? obj.cacheWriteTokens
    ?? obj.cache_creation_tokens
    ?? obj.cacheCreationTokens
    ?? obj.cache_write_input_tokens,
  );

  const rawOutput = asNonNegInt(
    obj.output_tokens
    ?? obj.outputTokens
    ?? obj.completion_tokens
    ?? obj.completionTokens
    ?? obj.candidatesTokenCount
    ?? obj.candidates_token_count,
  );

  const reasoningFromDetails = asNonNegInt(
    outputDetails?.reasoning_tokens
    ?? outputDetails?.reasoningTokens
    ?? obj.reasoning_tokens
    ?? obj.reasoningTokens
    ?? obj.reasoning_output_tokens,
  );
  const separateThinking = asNonNegInt(
    obj.thinking_tokens
    ?? obj.thinkingTokens
    ?? obj.thoughtsTokenCount
    ?? obj.thoughts_token_count,
  );
  const thinking = separateThinking ?? reasoningFromDetails;

  const explicitTotal = asNonNegInt(obj.total_tokens ?? obj.totalTokens ?? obj.totalTokenCount ?? obj.total_token_count);

  const hasAnyTokenField = [
    explicitUncached, rawClaudeInput, rawOpenAiPrompt, rawGeminiPrompt,
    cacheRead, cacheWrite, rawOutput, thinking, explicitTotal,
  ].some((value) => value !== null);

  if (!hasAnyTokenField) return null;

  const cacheReadTokens = cacheRead ?? 0;
  const cacheWriteTokens = cacheWrite ?? 0;
  const outputTokens = rawOutput ?? 0;
  const thinkingTokens = thinking ?? 0;

  // Distinguish providers whose raw input count already includes cache_read_tokens
  // (OpenAI/Codex prompt_tokens/input_tokens_details, Gemini promptTokenCount)
  // vs Anthropic/Claude where input_tokens is uncached input.
  const isAnthropicStyle = (
    obj.cache_read_input_tokens !== undefined
    || obj.cache_creation_input_tokens !== undefined
    || obj.cacheReadInputTokens !== undefined
    || obj.cacheCreationInputTokens !== undefined
  );
  const isOpenAiOrGeminiInclusive = (
    rawOpenAiPrompt !== null
    || rawGeminiPrompt !== null
    || inputDetails?.cached_tokens !== undefined
    || inputDetails?.cachedTokens !== undefined
    || obj.cached_input_tokens !== undefined
    || obj.cachedInputTokens !== undefined
  );

  const rawInput = rawClaudeInput ?? rawOpenAiPrompt ?? rawGeminiPrompt;
  let uncachedInputTokens: number;
  let inputTokens: number;

  if (explicitUncached !== null) {
    uncachedInputTokens = explicitUncached;
    inputTokens = rawInput !== null && rawInput >= uncachedInputTokens + cacheReadTokens + cacheWriteTokens
      ? rawInput
      : uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
  } else if (rawInput !== null) {
    if (isAnthropicStyle) {
      uncachedInputTokens = rawInput;
      inputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
    } else if (isOpenAiOrGeminiInclusive && rawInput >= cacheReadTokens) {
      uncachedInputTokens = Math.max(0, rawInput - cacheReadTokens);
      inputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
    } else if (cacheReadTokens > 0 && rawInput >= cacheReadTokens + cacheWriteTokens
      && explicitTotal !== null && rawInput + outputTokens === explicitTotal) {
      uncachedInputTokens = Math.max(0, rawInput - cacheReadTokens - cacheWriteTokens);
      inputTokens = rawInput;
    } else {
      uncachedInputTokens = rawInput;
      inputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
    }
  } else {
    uncachedInputTokens = 0;
    inputTokens = cacheReadTokens + cacheWriteTokens;
  }

  const thinkingIncludedInOutput = Boolean(
    thinkingTokens > 0 && (
      (reasoningFromDetails !== null && separateThinking === null && outputTokens >= thinkingTokens)
      || (explicitTotal !== null && inputTokens + outputTokens === explicitTotal && outputTokens >= thinkingTokens)
    ),
  );

  const computedTotal = inputTokens + outputTokens + (thinkingIncludedInOutput ? 0 : thinkingTokens);
  const totalTokens = explicitTotal !== null && explicitTotal >= computedTotal ? explicitTotal : computedTotal;

  const modelCalls = asNonNegInt(obj.model_calls ?? obj.modelCalls ?? obj.requests ?? obj.turns);
  const toolCalls = asNonNegInt(obj.tool_calls ?? obj.toolCalls);
  const commandCalls = asNonNegInt(obj.command_calls ?? obj.commandCalls);

  return {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    uncachedInputTokens,
    outputTokens,
    thinkingTokens,
    totalTokens,
    thinkingIncludedInOutput,
    ...(modelCalls === null ? {} : { modelCalls }),
    ...(toolCalls === null ? {} : { toolCalls }),
    ...(commandCalls === null ? {} : { commandCalls }),
  };
}

function isCommandToolName(name: string): boolean {
  return /^(?:bash|shell|exec|run_command|run_shell|terminal|command|powershell|cmd)$/i.test(name.trim());
}

function extractSessionId(sources: NativeUsageSources): string | null {
  const eventPayload = asRecord(sources.event?.payload);
  const workerRow = asRecord(sources.workerRow);
  const rawOutput = asRecord(sources.workerOutput?.raw);
  const transcriptRec = asRecord(sources.workerOutput?.transcript);
  const terminalRec = asRecord(workerRow?.terminal) ?? asRecord(rawOutput?.terminal);
  const agentRec = asRecord(workerRow?.agent) ?? asRecord(rawOutput?.agent);
  const metaRec = asRecord(eventPayload?.meta) ?? asRecord(eventPayload?.metadata) ?? asRecord(transcriptRec?.meta);

  return pickFirstString(
    [eventPayload, workerRow, rawOutput, transcriptRec, terminalRec, agentRec, metaRec],
    [
      'sessionId', 'session_id', 'agentSessionId', 'agent_session_id',
      'cliSessionId', 'cli_session_id', 'conversationId', 'conversation_id',
      'threadId', 'thread_id',
    ],
  );
}

function extractModelMetadata(sources: NativeUsageSources): {
  provider: string | null;
  model: string | null;
  effort: string | null;
} {
  const eventPayload = asRecord(sources.event?.payload);
  const workerRow = asRecord(sources.workerRow);
  const rawOutput = asRecord(sources.workerOutput?.raw);
  const transcriptRec = asRecord(sources.workerOutput?.transcript);
  const usageRec = asRecord(sources.usage) ?? asRecord(eventPayload?.usage) ?? asRecord(workerRow?.usage);

  return {
    provider: pickFirstString([usageRec, eventPayload, workerRow, rawOutput, transcriptRec], ['provider', 'agent']),
    model: pickFirstString([usageRec, eventPayload, workerRow, rawOutput, transcriptRec], ['model', 'modelId', 'model_id', 'requestModel', 'pricingModel']),
    effort: pickFirstString([usageRec, eventPayload, workerRow, rawOutput, transcriptRec], ['effort', 'reasoningEffort', 'reasoning_effort']),
  };
}

/**
 * Priority 1: Extracts real model token usage and call counts from structured native outputs
 * (event payload, worker metadata, Orca transcript). Never estimates tokens from text length.
 */
export function extractNativeUsage(sources: NativeUsageSources): ResolvedUsageMetrics | null {
  const eventPayload = asRecord(sources.event?.payload);
  const workerRow = asRecord(sources.workerRow);
  const rawOutput = asRecord(sources.workerOutput?.raw);
  const transcriptRec = asRecord(sources.workerOutput?.transcript);
  const sessionId = extractSessionId(sources);
  const meta = extractModelMetadata(sources);

  // Inspect direct structured usage objects first (highest fidelity, already aggregated by runtime).
  const directCandidates: unknown[] = [
    sources.usage,
    eventPayload?.usage,
    eventPayload?.tokenUsage,
    eventPayload?.token_usage,
    asRecord(eventPayload?.metrics)?.usage,
    eventPayload?.metrics,
    eventPayload?.tokens,
    asRecord(eventPayload?.result)?.usage,
    workerRow?.usage,
    workerRow?.tokenUsage,
    workerRow?.token_usage,
    asRecord(workerRow?.metrics)?.usage,
    workerRow?.metrics,
    workerRow?.stats,
    rawOutput?.usage,
    rawOutput?.tokenUsage,
    rawOutput?.token_usage,
    asRecord(rawOutput?.metrics)?.usage,
    transcriptRec?.usage,
    transcriptRec?.tokenUsage,
    transcriptRec?.token_usage,
  ];

  // Also extract call counts from transcript when available.
  const messages = Array.isArray(sources.workerOutput?.transcript)
    ? sources.workerOutput.transcript
    : Array.isArray(transcriptRec?.messages)
      ? transcriptRec.messages
      : Array.isArray(transcriptRec?.entries)
        ? transcriptRec.entries
        : Array.isArray(transcriptRec?.turns)
          ? transcriptRec.turns
          : [];

  let transcriptModelCalls = 0;
  let transcriptToolCalls = 0;
  let transcriptCommandCalls = 0;
  let transcriptModel: string | null = null;
  let transcriptInput = 0;
  let transcriptCacheRead = 0;
  let transcriptCacheWrite = 0;
  let transcriptUncached = 0;
  let transcriptOutput = 0;
  let transcriptThinking = 0;
  let transcriptTotal = 0;
  let transcriptHasUsage = false;
  let transcriptThinkingIncluded = false;
  const seenUsageIds = new Set<string>();

  for (let i = 0; i < messages.length; i += 1) {
    const item = asRecord(messages[i]);
    if (!item) continue;
    const role = asNonEmptyString(item.role)?.toLowerCase();
    const type = asNonEmptyString(item.type)?.toLowerCase();
    if (role === 'assistant' || type === 'assistant' || type === 'turn') {
      transcriptModelCalls += 1;
    }
    if (!transcriptModel) {
      transcriptModel = asNonEmptyString(item.model ?? asRecord(item.message)?.model);
    }

    const blocks = Array.isArray(item.blocks) ? item.blocks : Array.isArray(item.content) ? item.content : [];
    for (const rawBlock of blocks) {
      const block = asRecord(rawBlock);
      if (!block) continue;
      const bType = asNonEmptyString(block.type)?.toLowerCase();
      if (bType === 'tool_use' || bType === 'tool_call' || bType === 'function_call') {
        transcriptToolCalls += 1;
        const toolName = asNonEmptyString(block.name ?? block.toolName ?? block.tool);
        if (toolName && isCommandToolName(toolName)) transcriptCommandCalls += 1;
      }
    }
    if (Array.isArray(item.tool_calls)) {
      transcriptToolCalls += item.tool_calls.length;
      for (const tc of item.tool_calls) {
        const tcRec = asRecord(tc);
        const fnName = asNonEmptyString(tcRec?.name ?? asRecord(tcRec?.function)?.name);
        if (fnName && isCommandToolName(fnName)) transcriptCommandCalls += 1;
      }
    }

    const entryUsageRaw = item.usage
      ?? item.tokenUsage
      ?? item.token_usage
      ?? item.usageMetadata
      ?? asRecord(item.message)?.usage
      ?? (type === 'token_count' || type === 'usage' ? item : undefined);
    const parsed = parseUsageObject(entryUsageRaw);
    if (parsed) {
      const dedupeKey = asNonEmptyString(item.requestId ?? item.request_id ?? item.messageId ?? item.message_id ?? item.id ?? asRecord(item.message)?.id);
      if (dedupeKey) {
        if (seenUsageIds.has(dedupeKey)) continue;
        seenUsageIds.add(dedupeKey);
      }
      transcriptHasUsage = true;
      transcriptInput += parsed.inputTokens;
      transcriptCacheRead += parsed.cacheReadTokens;
      transcriptCacheWrite += parsed.cacheWriteTokens;
      transcriptUncached += parsed.uncachedInputTokens;
      transcriptOutput += parsed.outputTokens;
      transcriptThinking += parsed.thinkingTokens;
      transcriptTotal += parsed.totalTokens;
      if (parsed.thinkingIncludedInOutput) transcriptThinkingIncluded = true;
    }
  }

  for (const candidate of directCandidates) {
    const parsed = parseUsageObject(candidate);
    if (!parsed) continue;
    const directModelCalls = parsed.modelCalls
      ?? asNonNegInt(eventPayload?.modelCalls ?? eventPayload?.model_calls ?? workerRow?.modelCalls ?? workerRow?.model_calls)
      ?? (transcriptModelCalls > 0 ? transcriptModelCalls : null);
    const directToolCalls = parsed.toolCalls
      ?? asNonNegInt(eventPayload?.toolCalls ?? eventPayload?.tool_calls ?? workerRow?.toolCalls ?? workerRow?.tool_calls)
      ?? (transcriptToolCalls > 0 ? transcriptToolCalls : null);
    const directCommandCalls = parsed.commandCalls
      ?? asNonNegInt(eventPayload?.commandCalls ?? eventPayload?.command_calls ?? workerRow?.commandCalls ?? workerRow?.command_calls)
      ?? (transcriptCommandCalls > 0 ? transcriptCommandCalls : null);

    return {
      usageSource: 'native_usage',
      sessionId,
      provider: meta.provider,
      model: meta.model ?? transcriptModel,
      effort: meta.effort,
      modelCalls: directModelCalls,
      toolCalls: directToolCalls,
      commandCalls: directCommandCalls,
      inputTokens: parsed.inputTokens,
      cacheReadTokens: parsed.cacheReadTokens,
      cacheWriteTokens: parsed.cacheWriteTokens,
      uncachedInputTokens: parsed.uncachedInputTokens,
      outputTokens: parsed.outputTokens,
      thinkingTokens: parsed.thinkingTokens,
      totalTokens: parsed.totalTokens,
      thinkingIncludedInOutput: parsed.thinkingIncludedInOutput,
    };
  }

  if (transcriptHasUsage) {
    return {
      usageSource: 'native_usage',
      sessionId,
      provider: meta.provider,
      model: meta.model ?? transcriptModel,
      effort: meta.effort,
      modelCalls: transcriptModelCalls > 0 ? transcriptModelCalls : seenUsageIds.size || 1,
      toolCalls: transcriptToolCalls,
      commandCalls: transcriptCommandCalls,
      inputTokens: transcriptInput,
      cacheReadTokens: transcriptCacheRead,
      cacheWriteTokens: transcriptCacheWrite,
      uncachedInputTokens: transcriptUncached,
      outputTokens: transcriptOutput,
      thinkingTokens: transcriptThinking,
      totalTokens: transcriptTotal,
      thinkingIncludedInOutput: transcriptThinkingIncluded,
    };
  }

  return null;
}

export function defaultCcSwitchDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.KERNEL_CC_SWITCH_DB_PATH?.trim() || env.CC_SWITCH_DB_PATH?.trim();
  if (override) return resolve(override);
  return join(homedir(), '.cc-switch', 'cc-switch.db');
}

interface CcSwitchRawRow {
  request_id: string;
  model: string | null;
  request_model: string | null;
  pricing_model: string | null;
  provider_type: string | null;
  app_type: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  input_token_semantics: number;
  data_source: string | null;
  reasoning_effort: string | null;
  semantic_id: string | null;
  created_at: number;
}

/**
 * Priority 2: Read-only lookup against local CC Switch SQLite (`proxy_request_logs`)
 * by exact `session_id`, deduplicating by `request_id` and `semantic_id` (preferring `proxy`).
 * Silently returns null if the DB does not exist or has no matching rows.
 */
export function queryCcSwitchSessionUsage(
  sessionId: string | null | undefined,
  options: { dbPath?: string; env?: NodeJS.ProcessEnv; window?: UsageWindow; appType?: string } = {},
): ResolvedUsageMetrics | null {
  const cleanSessionId = sessionId?.trim();
  if (!cleanSessionId) return null;
  const dbPath = options.dbPath?.trim() ? resolve(options.dbPath.trim()) : defaultCcSwitchDbPath(options.env);
  if (!existsSync(dbPath)) return null;

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 0 });
    const hasLogsTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'proxy_request_logs'").get();
    if (!hasLogsTable) return null;

    const logColumns = new Set(
      db.prepare('PRAGMA table_info(proxy_request_logs)').all().map((col) => String(col.name)),
    );
    if (!logColumns.has('session_id') || !logColumns.has('request_id')) return null;
    if (options.window && !logColumns.has('created_at')) return null;
    if (options.appType && !logColumns.has('app_type')) return null;

    const hasDedupTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_usage_dedup'").get(),
    );

    const selectRequestModel = logColumns.has('request_model') ? 'l.request_model' : 'NULL AS request_model';
    const selectPricingModel = logColumns.has('pricing_model') ? 'l.pricing_model' : 'NULL AS pricing_model';
    const selectProviderType = logColumns.has('provider_type') ? 'l.provider_type' : 'NULL AS provider_type';
    const selectAppType = logColumns.has('app_type') ? 'l.app_type' : 'NULL AS app_type';
    const selectSemantics = logColumns.has('input_token_semantics') ? 'l.input_token_semantics' : '0 AS input_token_semantics';
    const selectDataSource = logColumns.has('data_source') ? 'l.data_source' : "'proxy' AS data_source";
    const selectEffort = logColumns.has('reasoning_effort') ? 'l.reasoning_effort' : 'NULL AS reasoning_effort';
    const selectCreatedAt = logColumns.has('created_at') ? 'l.created_at' : '0 AS created_at';
    const sourceOrder = logColumns.has('data_source') ? "CASE WHEN l.data_source = 'proxy' THEN 0 ELSE 1 END," : '';

    const sql = hasDedupTable && logColumns.has('data_source')
      ? `SELECT l.request_id, l.model, ${selectRequestModel}, ${selectPricingModel}, ${selectProviderType}, ${selectAppType},
          l.input_tokens, l.output_tokens, l.cache_read_tokens, l.cache_creation_tokens,
          ${selectSemantics}, ${selectDataSource}, ${selectEffort}, ${selectCreatedAt},
          d.semantic_id AS semantic_id
         FROM proxy_request_logs l
         LEFT JOIN session_usage_dedup d ON d.request_id = l.request_id AND d.data_source = l.data_source
         WHERE l.session_id = ?
         ORDER BY ${sourceOrder} ${selectCreatedAt} ASC, l.request_id ASC`
      : `SELECT l.request_id, l.model, ${selectRequestModel}, ${selectPricingModel}, ${selectProviderType}, ${selectAppType},
          l.input_tokens, l.output_tokens, l.cache_read_tokens, l.cache_creation_tokens,
          ${selectSemantics}, ${selectDataSource}, ${selectEffort}, ${selectCreatedAt},
          NULL AS semantic_id
         FROM proxy_request_logs l
         WHERE l.session_id = ?
         ORDER BY ${sourceOrder} ${selectCreatedAt} ASC, l.request_id ASC`;

    const rawRows = db.prepare(sql).all(cleanSessionId) as unknown as CcSwitchRawRow[];
    if (!rawRows.length) return null;

    const seenRequestIds = new Set<string>();
    const seenSemanticIds = new Set<string>();
    const uniqueRows: CcSwitchRawRow[] = [];

    for (const row of rawRows) {
      if (options.appType && row.app_type !== options.appType) continue;
      const reqId = String(row.request_id);
      if (seenRequestIds.has(reqId)) continue;
      if (row.semantic_id && seenSemanticIds.has(row.semantic_id)) continue;
      seenRequestIds.add(reqId);
      if (row.semantic_id) seenSemanticIds.add(row.semantic_id);
      // CC Switch stores epoch seconds. Use disjoint, half-open windows at that precision.
      if (options.window && !containsLoggedSecond(row.created_at, options.window)) continue;
      // A failed request with no reported usage can be stored as all zeroes.
      if (options.window && ![row.input_tokens, row.cache_read_tokens, row.cache_creation_tokens, row.output_tokens]
        .some((count) => count > 0)) continue;
      uniqueRows.push(row);
    }

    if (!uniqueRows.length) return null;

    let inputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let uncachedInputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    let model: string | null = null;
    let provider: string | null = null;
    let effort: string | null = null;

    for (const row of uniqueRows) {
      if ([row.input_tokens, row.cache_read_tokens, row.cache_creation_tokens, row.output_tokens]
        .some((count) => !Number.isSafeInteger(count) || count < 0)) return null;
      const semantics = Number(row.input_token_semantics ?? 0);
      const rawInput = Math.max(0, Number(row.input_tokens ?? 0) || 0);
      const cacheRead = Math.max(0, Number(row.cache_read_tokens ?? 0) || 0);
      const cacheWrite = Math.max(0, Number(row.cache_creation_tokens ?? 0) || 0);
      const output = Math.max(0, Number(row.output_tokens ?? 0) || 0);

      // semantics=1 (Codex/OpenAI/Grok): input_tokens includes cache_read_tokens.
      // semantics=0 (Claude) & semantics=2 (AGY/Gemini): input_tokens is uncached input.
      const uncached = semantics === 1 ? Math.max(0, rawInput - cacheRead) : rawInput;
      const input = uncached + cacheRead + cacheWrite;

      uncachedInputTokens += uncached;
      cacheReadTokens += cacheRead;
      cacheWriteTokens += cacheWrite;
      inputTokens += input;
      outputTokens += output;
      totalTokens += input + output;

      const rowModel = asNonEmptyString(row.pricing_model ?? row.model ?? row.request_model);
      if (rowModel) model = rowModel;
      const rowProvider = asNonEmptyString(row.provider_type ?? row.app_type);
      if (rowProvider) provider = rowProvider;
      const rowEffort = asNonEmptyString(row.reasoning_effort);
      if (rowEffort) effort = rowEffort;
    }

    return {
      usageSource: 'cc_switch_session',
      sessionId: cleanSessionId,
      provider,
      model,
      effort,
      modelCalls: uniqueRows.length,
      toolCalls: null,
      commandCalls: null,
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      uncachedInputTokens,
      outputTokens,
      thinkingTokens: null,
      totalTokens,
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore close error */ }
  }
}

export interface ResolveStepUsageOptions {
  sessionId?: string | null;
  ccSwitchDbPath?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Strictly follows the 3-tier priority:
 * 1. Native structured usage (`native_usage`)
 * 2. Read-only CC Switch SQLite exact session match (`cc_switch_session`)
 * 3. `unavailable` with all token columns set to `null` (never fabricates estimates).
 */
export function resolveStepUsage(
  sources: NativeUsageSources,
  options: ResolveStepUsageOptions = {},
): ResolvedUsageMetrics {
  const native = extractNativeUsage(sources);
  if (native) return native;

  const sessionId = asNonEmptyString(options.sessionId) ?? extractSessionId(sources);
  const meta = extractModelMetadata(sources);

  if (sessionId) {
    const fromCcSwitch = queryCcSwitchSessionUsage(sessionId, {
      ...(options.ccSwitchDbPath ? { dbPath: options.ccSwitchDbPath } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    if (fromCcSwitch) return fromCcSwitch;
  }

  return {
    usageSource: 'unavailable',
    sessionId,
    provider: meta.provider,
    model: meta.model,
    effort: meta.effort,
    modelCalls: null,
    toolCalls: null,
    commandCalls: null,
    inputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    uncachedInputTokens: null,
    outputTokens: null,
    thinkingTokens: null,
    totalTokens: null,
  };
}

export function recordStepUsage(
  ledger: Pick<Ledger, 'db'>,
  input: StepUsageInput,
): RecordStepUsageResult {
  const id = input.id?.trim() || randomUUID();
  const stage: StepStage = isStepStage(input.stage) ? input.stage : 'other';
  const role: StepRole = isStepRole(input.role) ? input.role : 'other';
  const outcome: StepOutcome = isStepOutcome(input.outcome) ? input.outcome : 'unknown';
  const usageSource: UsageSource = isUsageSource(input.usageSource) ? input.usageSource : 'unavailable';
  const attempt = Math.max(0, Math.trunc(input.attempt ?? 1));
  const startedAt = Math.trunc(input.startedAt);
  const endedAt = input.endedAt === undefined || input.endedAt === null ? null : Math.trunc(input.endedAt);
  const durationMs = input.durationMs !== undefined && input.durationMs !== null
    ? Math.max(0, Math.trunc(input.durationMs))
    : (endedAt !== null ? Math.max(0, endedAt - startedAt) : null);
  const createdAt = Math.trunc(input.createdAt ?? Date.now());
  const dedupeKey = input.dedupeKey.trim();
  if (!dedupeKey) throw new Error('step_token_usage requires a non-empty dedupeKey');

  // Enforce strict no-fabrication invariant: unavailable steps ALWAYS have null token columns.
  const inputTokens = usageSource === 'unavailable' ? null : asNonNegInt(input.inputTokens);
  const cacheReadTokens = usageSource === 'unavailable' ? null : asNonNegInt(input.cacheReadTokens);
  const cacheWriteTokens = usageSource === 'unavailable' ? null : asNonNegInt(input.cacheWriteTokens);
  const uncachedInputTokens = usageSource === 'unavailable' ? null : asNonNegInt(input.uncachedInputTokens);
  const outputTokens = usageSource === 'unavailable' ? null : asNonNegInt(input.outputTokens);
  const thinkingTokens = usageSource === 'unavailable' ? null : asNonNegInt(input.thinkingTokens);
  const totalTokens = usageSource === 'unavailable' ? null : asNonNegInt(input.totalTokens);

  const metaObj: Record<string, unknown> = {
    ...(input.meta ?? {}),
    ...(input.thinkingIncludedInOutput !== undefined ? { thinkingIncludedInOutput: input.thinkingIncludedInOutput } : {}),
  };
  const metaJson = Object.keys(metaObj).length > 0 ? JSON.stringify(metaObj) : null;

  const res = ledger.db.prepare(`
    INSERT OR IGNORE INTO step_token_usage (
      id, task_id, project_id, run_id, dispatch_id, session_id,
      stage, role, attempt, provider, model, effort, workflow_mode,
      outcome, exit_code, duration_ms, model_calls, tool_calls, command_calls,
      input_tokens, cache_read_tokens, cache_write_tokens, uncached_input_tokens,
      output_tokens, thinking_tokens, total_tokens, usage_source, dedupe_key,
      started_at, ended_at, created_at, meta_json
    ) VALUES (
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?
    )
  `).run(
    id,
    asNonEmptyString(input.taskId),
    asNonEmptyString(input.projectId),
    asNonEmptyString(input.runId),
    asNonEmptyString(input.dispatchId),
    asNonEmptyString(input.sessionId),
    stage,
    role,
    attempt,
    asNonEmptyString(input.provider),
    asNonEmptyString(input.model),
    asNonEmptyString(input.effort),
    asNonEmptyString(input.workflowMode),
    outcome,
    asIntOrNull(input.exitCode),
    durationMs,
    asNonNegInt(input.modelCalls),
    asNonNegInt(input.toolCalls),
    asNonNegInt(input.commandCalls),
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    uncachedInputTokens,
    outputTokens,
    thinkingTokens,
    totalTokens,
    usageSource,
    dedupeKey,
    startedAt,
    endedAt,
    createdAt,
    metaJson,
  );

  const recorded = Number(res.changes) > 0;
  return {
    recorded,
    duplicate: !recorded,
    id,
    dedupeKey,
    usageSource,
  };
}

/** Side-channel safe wrapper: catches and logs any exception so telemetry never interrupts main task flow. */
export function safeRecordStepUsage(
  ledger: Pick<Ledger, 'db'>,
  input: StepUsageInput,
  onError?: (error: unknown) => void,
): RecordStepUsageResult | null {
  try {
    return recordStepUsage(ledger, input);
  } catch (error) {
    onError?.(error);
    return null;
  }
}

export interface CollectAndRecordOptions {
  orca?: WorkerObserver;
  ccSwitchDbPath?: string;
  env?: NodeJS.ProcessEnv;
  local?: boolean;
  onError?: (error: unknown) => void;
  readTranscript?: boolean;
}

type WorkerUsageStep = Pick<StepUsageInput,
  'dispatchId' | 'sessionId' | 'provider' | 'startedAt' | 'endedAt' | 'meta'>;

function localBinding(step: WorkerUsageStep, options: CollectAndRecordOptions): OrcaUsageBinding | null {
  if (options.local === false) return null;
  return findOrcaUsageBinding({ ...step, worktreePath: asNonEmptyString(step.meta?.worktreePath) }, options.env);
}

function resolveWorkerUsage(step: WorkerUsageStep, sources: NativeUsageSources, options: CollectAndRecordOptions,
  binding = localBinding(step, options),
) {
  const sessionId = step.sessionId ?? extractSessionId(sources);
  const startedAt = Math.max(step.startedAt, binding?.dispatchedAt ?? step.startedAt);
  const window = step.endedAt != null && step.endedAt > startedAt
    ? { startedAt, endedAt: step.endedAt } : null;
  const ccOptions = { ...(options.ccSwitchDbPath ? { dbPath: options.ccSwitchDbPath } : {}),
    ...(options.env ? { env: options.env } : {}) };
  const aliases = binding ? [binding.orcaSessionId, ...binding.sessions.map((session) => session.id)] : [];
  if (window && binding) {
    const usage = [];
    for (const session of binding.sessions) {
      const rollout = session.rollout
        ? readCodexRolloutUsage(session.rollout, session.id, binding.worktreePath, window) : null;
      const counts = rollout ? {
        ...rollout.usage, modelCalls: rollout.modelCalls,
        uncached_input_tokens: rollout.usage.input_tokens
          - rollout.usage.cached_input_tokens - rollout.usage.cache_write_input_tokens,
      } : session.transcript ? readAntigravityTranscriptUsage(session.transcript, window) : null;
      const counted = counts ? extractNativeUsage({ usage: counts }) : null;
      if (counted) {
        usage.push({ ...counted, sessionId: session.id,
          thinkingTokens: rollout ? counted.thinkingTokens : null });
      } else if (!session.rollout && !session.transcript) {
        const cc = queryCcSwitchSessionUsage(session.id, { ...ccOptions, window,
          appType: step.provider === 'antigravity' ? 'agy' : step.provider! });
        if (cc) usage.push(cc);
      }
    }
    if (usage.length === 1) return { metrics: usage[0]!, aliases, window };
    // An aggregate transcript for a reused Orca chat can contain prior dispatches.
  } else {
    const native = extractNativeUsage(sources);
    if (native && !binding) return { metrics: { ...native, sessionId }, aliases, window: null };
    if (window && options.local !== false && sessionId) {
      const cc = queryCcSwitchSessionUsage(sessionId, { ...ccOptions, window });
      if (cc) return { metrics: cc, aliases, window };
    }
  }
  return { metrics: { ...resolveStepUsage({}, {}), sessionId: binding?.orcaSessionId ?? sessionId },
    aliases, window: null };
}

function hasUsageConflict(
  ledger: Pick<Ledger, 'db'>, step: WorkerUsageStep, sessionId: string | null,
  aliases: string[], window: UsageWindow | null, id?: string,
): boolean {
  const sessions = [...new Set([sessionId, ...aliases].filter((value): value is string => Boolean(value)))];
  const existing = ledger.db.prepare(`
    SELECT id, ended_at,
      CASE WHEN json_valid(meta_json) THEN json_extract(meta_json, '$.usageStartedAt') END AS usage_started_at
    FROM step_token_usage
    WHERE usage_source <> 'unavailable' AND (dispatch_id = ? OR session_id IN (${sessions.map(() => '?').join(',')}))
  `).all(step.dispatchId ?? null, ...sessions);
  return existing.some((row) => {
    if (row.id === id) return false;
    return !window || typeof row.usage_started_at !== 'number' || row.ended_at === null
      || (row.usage_started_at < window.endedAt && window.startedAt < Number(row.ended_at));
  });
}

/** Fill only unavailable rows using local, attributable evidence. Safe to rerun as logs arrive. */
export function backfillStepUsage(ledger: Pick<Ledger, 'db'>, options: CollectAndRecordOptions = {}) {
  const rows = ledger.db.prepare(`
    SELECT * FROM step_token_usage WHERE usage_source = 'unavailable' AND ended_at IS NOT NULL
    ORDER BY started_at, id
  `).all().map(rowFromDb);
  const update = ledger.db.prepare(`
    UPDATE step_token_usage SET session_id = ?, usage_source = ?, model_calls = coalesce(model_calls, ?),
      input_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?, uncached_input_tokens = ?,
      output_tokens = ?, thinking_tokens = ?, total_tokens = ?, meta_json = ?
    WHERE id = ? AND usage_source = 'unavailable'
  `);
  let recovered = 0;
  for (const row of rows) {
    if (row.meta?.localUsage === false) continue;
    const { metrics, aliases, window } = resolveWorkerUsage(row, {}, options);
    if (metrics.usageSource === 'unavailable' || !window) continue;
    recovered += writeTransaction(ledger.db, () => {
      if (hasUsageConflict(ledger, row, metrics.sessionId, aliases, window, row.id)) return 0;
      return Number(update.run(metrics.sessionId, metrics.usageSource, metrics.modelCalls,
        metrics.inputTokens, metrics.cacheReadTokens, metrics.cacheWriteTokens, metrics.uncachedInputTokens,
        metrics.outputTokens, metrics.thinkingTokens, metrics.totalTokens,
        JSON.stringify({ ...row.meta, usageStartedAt: window.startedAt,
          ...(metrics.thinkingIncludedInOutput === undefined ? {} : {
            thinkingIncludedInOutput: metrics.thinkingIncludedInOutput,
          }) }), row.id).changes);
    });
  }
  return { examined: rows.length, recovered, remaining: rows.length - recovered };
}

/**
 * Best-effort async telemetry collector for worker-backed stages (planning / coding / rework / review / failover).
 * Never throws; never blocks main flow on telemetry errors.
 */
export async function collectAndRecordStepUsage(
  ledger: Pick<Ledger, 'db'>,
  base: Omit<
    StepUsageInput,
    | 'usageSource'
    | 'inputTokens'
    | 'cacheReadTokens'
    | 'cacheWriteTokens'
    | 'uncachedInputTokens'
    | 'outputTokens'
    | 'thinkingTokens'
    | 'totalTokens'
  >,
  sources: NativeUsageSources = {},
  options: CollectAndRecordOptions = {},
): Promise<RecordStepUsageResult | null> {
  try {
    let workerOutput = sources.workerOutput;
    const binding = localBinding(base, options);
    if (!binding && !extractNativeUsage(sources) && !workerOutput && options.readTranscript !== false
      && base.dispatchId && options.orca?.readWorkerOutput) {
      workerOutput = await options.orca
        .readWorkerOutput(base.dispatchId, { source: 'transcript', limit: 200 })
        .catch(() => undefined);
    }

    const { metrics: resolved, aliases, window } = resolveWorkerUsage(
      base, { ...sources, ...(workerOutput ? { workerOutput } : {}) }, options, binding);

    const input: StepUsageInput = {
      ...base,
      sessionId: resolved.sessionId,
      meta: { ...base.meta, ...(window ? { usageStartedAt: window.startedAt } : {}),
        ...(options.local === false ? { localUsage: false } : {}) },
      provider: base.provider ?? resolved.provider,
      model: base.model ?? resolved.model,
      effort: base.effort ?? resolved.effort,
      modelCalls: base.modelCalls ?? resolved.modelCalls,
      toolCalls: base.toolCalls ?? resolved.toolCalls,
      commandCalls: base.commandCalls ?? resolved.commandCalls,
      inputTokens: resolved.inputTokens,
      cacheReadTokens: resolved.cacheReadTokens,
      cacheWriteTokens: resolved.cacheWriteTokens,
      uncachedInputTokens: resolved.uncachedInputTokens,
      outputTokens: resolved.outputTokens,
      thinkingTokens: resolved.thinkingTokens,
      totalTokens: resolved.totalTokens,
      usageSource: resolved.usageSource,
      ...(resolved.thinkingIncludedInOutput === undefined
        ? {}
        : { thinkingIncludedInOutput: resolved.thinkingIncludedInOutput }),
    };

    return writeTransaction(ledger.db, () => {
      if (input.usageSource !== 'unavailable'
        && hasUsageConflict(ledger, base, resolved.sessionId, aliases, window)) {
        input.usageSource = 'unavailable';
        input.modelCalls = base.modelCalls ?? null;
      }
      return recordStepUsage(ledger, input);
    });
  } catch (error) {
    options.onError?.(error);
    return null;
  }
}

export function mapFailureToOutcome(category: string | null | undefined, message?: string): StepOutcome {
  const cat = (category ?? '').toLowerCase();
  const msg = (message ?? '').toLowerCase();
  if (cat === 'rate_limited' || /\b429\b|rate.?limit/i.test(msg)) return 'rate_limited';
  if (cat === 'insufficient_balance' || cat === 'quota_exhausted' || /insufficient.*balance|quota/i.test(msg)) {
    return 'insufficient_balance';
  }
  if (cat === 'timeout' || cat === 'timed_out' || cat === 'stalled' || /timed?\s*out|stalled/i.test(msg)) {
    return 'timed_out';
  }
  if (cat === 'canceled' || cat === 'cancelled') return 'canceled';
  if (cat === 'rejected') return 'rejected';
  if (cat) return 'failed';
  return 'unknown';
}

function rowFromDb(raw: Record<string, unknown>): StepUsageRow {
  const metaJson = typeof raw.meta_json === 'string' ? raw.meta_json : null;
  let meta: Record<string, unknown> | null = null;
  if (metaJson) {
    try {
      const parsed = JSON.parse(metaJson) as unknown;
      meta = asRecord(parsed) ?? null;
    } catch {
      meta = null;
    }
  }
  return {
    id: String(raw.id),
    taskId: raw.task_id === null ? null : String(raw.task_id),
    projectId: raw.project_id === null ? null : String(raw.project_id),
    runId: raw.run_id === null ? null : String(raw.run_id),
    dispatchId: raw.dispatch_id === null ? null : String(raw.dispatch_id),
    sessionId: raw.session_id === null ? null : String(raw.session_id),
    stage: isStepStage(raw.stage) ? raw.stage : 'other',
    role: isStepRole(raw.role) ? raw.role : 'other',
    attempt: Number(raw.attempt ?? 1),
    provider: raw.provider === null ? null : String(raw.provider),
    model: raw.model === null ? null : String(raw.model),
    effort: raw.effort === null ? null : String(raw.effort),
    workflowMode: raw.workflow_mode === null ? null : String(raw.workflow_mode),
    outcome: isStepOutcome(raw.outcome) ? raw.outcome : 'unknown',
    exitCode: raw.exit_code === null ? null : Number(raw.exit_code),
    durationMs: raw.duration_ms === null ? null : Number(raw.duration_ms),
    modelCalls: raw.model_calls === null ? null : Number(raw.model_calls),
    toolCalls: raw.tool_calls === null ? null : Number(raw.tool_calls),
    commandCalls: raw.command_calls === null ? null : Number(raw.command_calls),
    inputTokens: raw.input_tokens === null ? null : Number(raw.input_tokens),
    cacheReadTokens: raw.cache_read_tokens === null ? null : Number(raw.cache_read_tokens),
    cacheWriteTokens: raw.cache_write_tokens === null ? null : Number(raw.cache_write_tokens),
    uncachedInputTokens: raw.uncached_input_tokens === null ? null : Number(raw.uncached_input_tokens),
    outputTokens: raw.output_tokens === null ? null : Number(raw.output_tokens),
    thinkingTokens: raw.thinking_tokens === null ? null : Number(raw.thinking_tokens),
    totalTokens: raw.total_tokens === null ? null : Number(raw.total_tokens),
    usageSource: isUsageSource(raw.usage_source) ? raw.usage_source : 'unavailable',
    dedupeKey: String(raw.dedupe_key),
    startedAt: Number(raw.started_at),
    endedAt: raw.ended_at === null ? null : Number(raw.ended_at),
    createdAt: Number(raw.created_at),
    meta,
  };
}

function enrichStepViews(rows: readonly StepUsageRow[]): { totalTokens: number; views: StepUsageView[] } {
  let totalTokens = 0;
  for (const row of rows) {
    if (row.usageSource !== 'unavailable') totalTokens += row.totalTokens ?? 0;
  }
  const views: StepUsageView[] = rows.map((row) => {
    const known = row.usageSource !== 'unavailable';
    const stepTotal = known ? (row.totalTokens ?? 0) : 0;
    const cacheHitRate = known
      ? computeCacheHitRate(row.cacheReadTokens ?? 0, row.uncachedInputTokens ?? 0)
      : null;
    return {
      ...row,
      cacheHitRate,
      tokenShare: computeShare(stepTotal, totalTokens),
    };
  });
  return { totalTokens, views };
}

function isFailedOutcome(outcome: StepOutcome): boolean {
  return outcome === 'failed'
    || outcome === 'timed_out'
    || outcome === 'canceled'
    || outcome === 'rate_limited'
    || outcome === 'insufficient_balance';
}

function buildStageBreakdown(
  rows: readonly StepUsageView[],
  totalRuns: number,
  totalTokens: number,
): StageUsageBreakdown[] {
  type StageAcc = Omit<StageUsageBreakdown, 'avgDurationMs' | 'cacheHitRate' | 'runShare' | 'tokenShare'>;
  const stageMap = new Map<StepStage, StageAcc>();

  for (const row of rows) {
    const isSucceeded = row.outcome === 'succeeded';
    const isRejected = row.outcome === 'rejected';
    const isFailed = isFailedOutcome(row.outcome);
    const known = row.usageSource !== 'unavailable';

    let sAcc = stageMap.get(row.stage);
    if (!sAcc) {
      sAcc = {
        stage: row.stage, runs: 0, succeededRuns: 0, failedRuns: 0, rejectedRuns: 0,
        totalDurationMs: 0, modelCalls: 0, toolCalls: 0, commandCalls: 0,
        inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, uncachedInputTokens: 0,
        outputTokens: 0, thinkingTokens: 0, totalTokens: 0,
      };
      stageMap.set(row.stage, sAcc);
    }
    sAcc.runs += 1;
    if (isSucceeded) sAcc.succeededRuns += 1;
    else if (isRejected) sAcc.rejectedRuns += 1;
    else if (isFailed) sAcc.failedRuns += 1;
    sAcc.totalDurationMs += row.durationMs ?? 0;
    sAcc.modelCalls += row.modelCalls ?? 0;
    sAcc.toolCalls += row.toolCalls ?? 0;
    sAcc.commandCalls += row.commandCalls ?? 0;
    if (known) {
      sAcc.inputTokens += row.inputTokens ?? 0;
      sAcc.cacheReadTokens += row.cacheReadTokens ?? 0;
      sAcc.cacheWriteTokens += row.cacheWriteTokens ?? 0;
      sAcc.uncachedInputTokens += row.uncachedInputTokens ?? 0;
      sAcc.outputTokens += row.outputTokens ?? 0;
      sAcc.thinkingTokens += row.thinkingTokens ?? 0;
      sAcc.totalTokens += row.totalTokens ?? 0;
    }
  }

  return [...stageMap.values()]
    .map((s) => ({
      ...s,
      avgDurationMs: s.runs > 0 ? Math.round(s.totalDurationMs / s.runs) : 0,
      cacheHitRate: computeCacheHitRate(s.cacheReadTokens, s.uncachedInputTokens),
      runShare: computeShare(s.runs, totalRuns),
      tokenShare: computeShare(s.totalTokens, totalTokens),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs || a.stage.localeCompare(b.stage));
}

function queryFilteredRows(
  ledger: Pick<Ledger, 'db'>,
  filter: UsageAnalyticsFilter,
): { totalTokens: number; rows: StepUsageView[] } {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.since !== undefined && filter.since !== null) {
    clauses.push('started_at >= ?');
    params.push(filter.since);
  }
  if (filter.until !== undefined && filter.until !== null) {
    clauses.push('started_at < ?');
    params.push(filter.until);
  }
  if (filter.projectId) {
    clauses.push('project_id = ?');
    params.push(filter.projectId);
  }
  if (filter.stage) {
    clauses.push('stage = ?');
    params.push(filter.stage);
  }
  if (filter.role) {
    clauses.push('role = ?');
    params.push(filter.role);
  }
  if (filter.model) {
    clauses.push('model = ?');
    params.push(filter.model);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rawRows = ledger.db
    .prepare(`SELECT * FROM step_token_usage ${where} ORDER BY started_at ASC, created_at ASC, id ASC`)
    .all(...params) as Record<string, unknown>[];
  const enriched = enrichStepViews(rawRows.map((row) => rowFromDb(row)));
  return { totalTokens: enriched.totalTokens, rows: enriched.views };
}

export function listStepUsage(
  ledger: Pick<Ledger, 'db'>,
  filter: UsageAnalyticsFilter = {},
): { totalTokens: number; rows: StepUsageView[] } {
  return queryFilteredRows(ledger, filter);
}

export function getTaskUsageReport(
  ledger: Pick<Ledger, 'db'>,
  taskId: string,
): TaskUsageReport {
  const rawRows = ledger.db
    .prepare('SELECT * FROM step_token_usage WHERE task_id = ? ORDER BY started_at ASC, created_at ASC, id ASC')
    .all(taskId) as Record<string, unknown>[];
  const { totalTokens: enrichedTotal, views: steps } = enrichStepViews(rawRows.map((row) => rowFromDb(row)));

  let succeededRuns = 0;
  let failedRuns = 0;
  let rejectedRuns = 0;
  let durationMs = 0;
  let modelCalls = 0;
  let toolCalls = 0;
  let commandCalls = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let uncachedInputTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let totalTokens = 0;
  let knownUsageSteps = 0;
  let unavailableSteps = 0;
  let reworkRuns = 0;
  let reworkTokens = 0;
  let failoverRuns = 0;

  for (const step of steps) {
    if (step.outcome === 'succeeded') succeededRuns += 1;
    else if (step.outcome === 'rejected') rejectedRuns += 1;
    else if (isFailedOutcome(step.outcome)) failedRuns += 1;

    durationMs += step.durationMs ?? 0;
    modelCalls += step.modelCalls ?? 0;
    toolCalls += step.toolCalls ?? 0;
    commandCalls += step.commandCalls ?? 0;

    if (step.usageSource !== 'unavailable') {
      knownUsageSteps += 1;
      inputTokens += step.inputTokens ?? 0;
      cacheReadTokens += step.cacheReadTokens ?? 0;
      cacheWriteTokens += step.cacheWriteTokens ?? 0;
      uncachedInputTokens += step.uncachedInputTokens ?? 0;
      outputTokens += step.outputTokens ?? 0;
      thinkingTokens += step.thinkingTokens ?? 0;
      totalTokens += step.totalTokens ?? 0;
    } else {
      unavailableSteps += 1;
    }

    if (step.stage === 'rework') {
      reworkRuns += 1;
      if (step.usageSource !== 'unavailable') reworkTokens += step.totalTokens ?? 0;
    }
    if (step.stage === 'failover') {
      failoverRuns += 1;
    }
  }

  const runs = steps.length;
  const coverageRate = computeShare(knownUsageSteps, runs);
  const cacheHitRate = computeCacheHitRate(cacheReadTokens, uncachedInputTokens);
  const byStage = buildStageBreakdown(steps, runs, enrichedTotal);

  const anomalies: UsageAnomaly[] = [];
  const reworkTokenShare = computeShare(reworkTokens, totalTokens);
  if (reworkRuns >= 2 || (reworkRuns >= 1 && reworkTokenShare >= 0.35)) {
    anomalies.push({
      code: 'high_rework_ratio',
      severity: reworkTokenShare >= 0.5 || reworkRuns >= 3 ? 'critical' : 'warning',
      message: `返工占比偏高：返工 ${reworkRuns} 次，占任务总 Token 的 ${(reworkTokenShare * 100).toFixed(1)}%`,
      details: { reworkRuns, reworkTokens, totalTokens, reworkTokenShare },
    });
  }
  if (uncachedInputTokens >= 50_000 && (cacheHitRate === null || cacheHitRate < 0.4)) {
    anomalies.push({
      code: 'high_uncached_input',
      severity: uncachedInputTokens >= 150_000 ? 'critical' : 'warning',
      message: `未缓存输入 Token 偏高（${uncachedInputTokens.toLocaleString()}），缓存命中率 ${cacheHitRate === null ? 'N/A' : `${(cacheHitRate * 100).toFixed(1)}%`}`,
      details: { uncachedInputTokens, cacheReadTokens, cacheHitRate },
    });
  }
  if (failoverRuns >= 1) {
    anomalies.push({
      code: 'frequent_failovers',
      severity: failoverRuns >= 2 ? 'warning' : 'info',
      message: `任务触发容灾换家 ${failoverRuns} 次`,
      details: { failoverRuns },
    });
  }
  if (runs >= 2 && (failedRuns + rejectedRuns) / runs >= 0.5) {
    anomalies.push({
      code: 'high_failure_rate',
      severity: 'warning',
      message: `异常结束步数偏高：失败 ${failedRuns} 次、驳回 ${rejectedRuns} 次（共 ${runs} 步）`,
      details: { runs, failedRuns, rejectedRuns },
    });
  }
  if (unavailableSteps > 0) {
    anomalies.push({
      code: 'missing_usage_coverage',
      severity: coverageRate < 0.5 ? 'warning' : 'info',
      message: `${unavailableSteps}/${runs} 步未采集到真实模型用量（usage_source=unavailable）`,
      details: { unavailableSteps, knownUsageSteps, coverageRate },
    });
  }

  return {
    taskId,
    steps,
    byStage,
    totals: {
      runs,
      succeededRuns,
      failedRuns,
      rejectedRuns,
      durationMs,
      modelCalls,
      toolCalls,
      commandCalls,
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      uncachedInputTokens,
      outputTokens,
      thinkingTokens,
      totalTokens,
      coverageRate,
      knownUsageSteps,
      unavailableSteps,
      cacheHitRate,
    },
    anomalies,
  };
}

export function getUsageAnalytics(
  ledger: Pick<Ledger, 'db'>,
  filter: UsageAnalyticsFilter = {},
  options: { topLimit?: number } = {},
): UsageAnalyticsReport {
  const topLimit = Math.max(1, Math.min(100, options.topLimit ?? 10));
  const { totalTokens: enrichedTotal, rows } = queryFilteredRows(ledger, filter);

  let succeededRuns = 0;
  let failedRuns = 0;
  let rejectedRuns = 0;
  let durationMs = 0;
  let modelCalls = 0;
  let toolCalls = 0;
  let commandCalls = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let uncachedInputTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let totalTokens = 0;
  let knownUsageRuns = 0;
  let unavailableRuns = 0;
  const taskIds = new Set<string>();

  type RoleAcc = Omit<RoleUsageBreakdown, 'avgDurationMs' | 'runShare' | 'tokenShare'>;
  type ModelAcc = Omit<ModelUsageBreakdown, 'cacheHitRate' | 'runShare' | 'tokenShare'>;
  type ProjectAcc = { projectId: string; runs: number; tasks: Set<string>; totalTokens: number; knownRuns: number };
  type TaskAcc = Omit<TopTaskUsage, 'tokenShare'>;

  const roleMap = new Map<StepRole, RoleAcc>();
  const modelMap = new Map<string, ModelAcc>();
  const projectMap = new Map<string, ProjectAcc>();
  const taskMap = new Map<string, TaskAcc>();

  for (const row of rows) {
    if (row.taskId) taskIds.add(row.taskId);
    const isSucceeded = row.outcome === 'succeeded';
    const isRejected = row.outcome === 'rejected';
    const isFailed = isFailedOutcome(row.outcome);
    if (isSucceeded) succeededRuns += 1;
    else if (isRejected) rejectedRuns += 1;
    else if (isFailed) failedRuns += 1;

    const stepDuration = row.durationMs ?? 0;
    const stepModelCalls = row.modelCalls ?? 0;
    const stepToolCalls = row.toolCalls ?? 0;
    const stepCommandCalls = row.commandCalls ?? 0;
    const stepInput = row.usageSource !== 'unavailable' ? (row.inputTokens ?? 0) : 0;
    const stepCacheRead = row.usageSource !== 'unavailable' ? (row.cacheReadTokens ?? 0) : 0;
    const stepCacheWrite = row.usageSource !== 'unavailable' ? (row.cacheWriteTokens ?? 0) : 0;
    const stepUncached = row.usageSource !== 'unavailable' ? (row.uncachedInputTokens ?? 0) : 0;
    const stepOutput = row.usageSource !== 'unavailable' ? (row.outputTokens ?? 0) : 0;
    const stepThinking = row.usageSource !== 'unavailable' ? (row.thinkingTokens ?? 0) : 0;
    const stepTotal = row.usageSource !== 'unavailable' ? (row.totalTokens ?? 0) : 0;

    durationMs += stepDuration;
    modelCalls += stepModelCalls;
    toolCalls += stepToolCalls;
    commandCalls += stepCommandCalls;
    if (row.usageSource !== 'unavailable') {
      knownUsageRuns += 1;
      inputTokens += stepInput;
      cacheReadTokens += stepCacheRead;
      cacheWriteTokens += stepCacheWrite;
      uncachedInputTokens += stepUncached;
      outputTokens += stepOutput;
      thinkingTokens += stepThinking;
      totalTokens += stepTotal;
    } else {
      unavailableRuns += 1;
    }

    // byRole
    let rAcc = roleMap.get(row.role);
    if (!rAcc) {
      rAcc = {
        role: row.role, runs: 0, succeededRuns: 0, failedRuns: 0, rejectedRuns: 0,
        totalDurationMs: 0, totalTokens: 0,
      };
      roleMap.set(row.role, rAcc);
    }
    rAcc.runs += 1;
    if (isSucceeded) rAcc.succeededRuns += 1;
    else if (isRejected) rAcc.rejectedRuns += 1;
    else if (isFailed) rAcc.failedRuns += 1;
    rAcc.totalDurationMs += stepDuration;
    rAcc.totalTokens += stepTotal;

    // byModel
    const modelName = row.model ?? 'unknown';
    const providerName = row.provider ?? 'unknown';
    const mKey = `${providerName}::${modelName}`;
    let mAcc = modelMap.get(mKey);
    if (!mAcc) {
      mAcc = {
        model: modelName, provider: providerName, runs: 0, modelCalls: 0,
        inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, uncachedInputTokens: 0,
        outputTokens: 0, thinkingTokens: 0, totalTokens: 0,
      };
      modelMap.set(mKey, mAcc);
    }
    mAcc.runs += 1;
    mAcc.modelCalls += stepModelCalls;
    mAcc.inputTokens += stepInput;
    mAcc.cacheReadTokens += stepCacheRead;
    mAcc.cacheWriteTokens += stepCacheWrite;
    mAcc.uncachedInputTokens += stepUncached;
    mAcc.outputTokens += stepOutput;
    mAcc.thinkingTokens += stepThinking;
    mAcc.totalTokens += stepTotal;

    // byProject
    const projectKey = row.projectId ?? 'unknown';
    let pAcc = projectMap.get(projectKey);
    if (!pAcc) {
      pAcc = { projectId: projectKey, runs: 0, tasks: new Set(), totalTokens: 0, knownRuns: 0 };
      projectMap.set(projectKey, pAcc);
    }
    pAcc.runs += 1;
    if (row.taskId) pAcc.tasks.add(row.taskId);
    pAcc.totalTokens += stepTotal;
    if (row.usageSource !== 'unavailable') pAcc.knownRuns += 1;

    // topTasks
    if (row.taskId) {
      let tAcc = taskMap.get(row.taskId);
      if (!tAcc) {
        tAcc = {
          taskId: row.taskId, projectId: row.projectId, runs: 0, reworkRuns: 0, failedRuns: 0,
          durationMs: 0, totalTokens: 0,
        };
        taskMap.set(row.taskId, tAcc);
      }
      tAcc.runs += 1;
      if (row.stage === 'rework') tAcc.reworkRuns += 1;
      if (isFailed || isRejected) tAcc.failedRuns += 1;
      tAcc.durationMs += stepDuration;
      tAcc.totalTokens += stepTotal;
    }
  }

  const totalRuns = rows.length;
  const coverageRate = computeShare(knownUsageRuns, totalRuns);
  const globalCacheHitRate = computeCacheHitRate(cacheReadTokens, uncachedInputTokens);

  const byStage = buildStageBreakdown(rows, totalRuns, enrichedTotal);

  const byRole: RoleUsageBreakdown[] = [...roleMap.values()]
    .map((r) => ({
      ...r,
      avgDurationMs: r.runs > 0 ? Math.round(r.totalDurationMs / r.runs) : 0,
      runShare: computeShare(r.runs, totalRuns),
      tokenShare: computeShare(r.totalTokens, enrichedTotal),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs || a.role.localeCompare(b.role));

  const byModel: ModelUsageBreakdown[] = [...modelMap.values()]
    .map((m) => ({
      ...m,
      cacheHitRate: computeCacheHitRate(m.cacheReadTokens, m.uncachedInputTokens),
      runShare: computeShare(m.runs, totalRuns),
      tokenShare: computeShare(m.totalTokens, enrichedTotal),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs || a.model.localeCompare(b.model));

  const byProject: ProjectUsageBreakdown[] = [...projectMap.values()]
    .map((p) => ({
      projectId: p.projectId,
      runs: p.runs,
      taskCount: p.tasks.size,
      totalTokens: p.totalTokens,
      coverageRate: computeShare(p.knownRuns, p.runs),
      runShare: computeShare(p.runs, totalRuns),
      tokenShare: computeShare(p.totalTokens, enrichedTotal),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs || a.projectId.localeCompare(b.projectId));

  const topTasks: TopTaskUsage[] = [...taskMap.values()]
    .map((t) => ({
      ...t,
      tokenShare: computeShare(t.totalTokens, enrichedTotal),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs || a.taskId.localeCompare(b.taskId))
    .slice(0, topLimit);

  // Detect optimization anomalies across the window.
  const anomalies: UsageAnomaly[] = [];
  const reworkStage = byStage.find((s) => s.stage === 'rework');
  if (reworkStage && reworkStage.tokenShare >= 0.3) {
    anomalies.push({
      code: 'high_rework_ratio',
      severity: reworkStage.tokenShare >= 0.45 ? 'critical' : 'warning',
      message: `返工消耗占比过高：返工 ${reworkStage.runs} 次，占总 Token ${(reworkStage.tokenShare * 100).toFixed(1)}%`,
      details: { runs: reworkStage.runs, tokenShare: reworkStage.tokenShare },
    });
  }
  if (globalCacheHitRate !== null && globalCacheHitRate < 0.4 && uncachedInputTokens >= 100_000) {
    anomalies.push({
      code: 'low_cache_hit_rate',
      severity: globalCacheHitRate < 0.2 ? 'critical' : 'warning',
      message: `全局缓存命中率偏低（${(globalCacheHitRate * 100).toFixed(1)}%），未缓存输入累计 ${uncachedInputTokens.toLocaleString()} tokens`,
      details: { cacheHitRate: globalCacheHitRate, uncachedInputTokens, cacheReadTokens },
    });
  }
  const failoverStage = byStage.find((s) => s.stage === 'failover');
  if (failoverStage && failoverStage.runs >= 3) {
    anomalies.push({
      code: 'frequent_failovers',
      severity: 'warning',
      message: `容灾换家频次较高：累计 ${failoverStage.runs} 次`,
      details: { runs: failoverStage.runs, tokenShare: failoverStage.tokenShare },
    });
  }
  if (totalRuns > 0 && unavailableRuns > 0 && coverageRate < 0.8) {
    anomalies.push({
      code: 'missing_usage_coverage',
      severity: coverageRate < 0.5 ? 'warning' : 'info',
      message: `真实用量采集覆盖率 ${(coverageRate * 100).toFixed(1)}%（${unavailableRuns}/${totalRuns} 步为 unavailable）`,
      details: { coverageRate, unavailableRuns, knownUsageRuns, totalRuns },
    });
  }
  for (const s of byStage) {
    if (s.runs >= 3 && (s.failedRuns + s.rejectedRuns) / s.runs >= 0.4) {
      anomalies.push({
        code: 'high_failure_rate',
        severity: 'warning',
        message: `环节 ${s.stage} 失败/驳回率偏高：${s.failedRuns + s.rejectedRuns}/${s.runs}`,
        details: { stage: s.stage, runs: s.runs, failedRuns: s.failedRuns, rejectedRuns: s.rejectedRuns },
      });
    }
  }

  return {
    window: {
      since: filter.since ?? null,
      until: filter.until ?? null,
    },
    filters: {
      projectId: filter.projectId ?? null,
      stage: filter.stage ?? null,
      role: filter.role ?? null,
      model: filter.model ?? null,
    },
    summary: {
      totalRuns,
      taskCount: taskIds.size,
      succeededRuns,
      failedRuns,
      rejectedRuns,
      durationMs,
      avgDurationMs: totalRuns > 0 ? Math.round(durationMs / totalRuns) : 0,
      modelCalls,
      toolCalls,
      commandCalls,
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      uncachedInputTokens,
      outputTokens,
      thinkingTokens,
      totalTokens,
      coverageRate,
      knownUsageRuns,
      unavailableRuns,
      cacheHitRate: globalCacheHitRate,
    },
    byStage,
    byRole,
    byModel,
    byProject,
    topTasks,
    anomalies,
  };
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

const CSV_COLUMNS = [
  'id', 'task_id', 'project_id', 'run_id', 'dispatch_id', 'session_id',
  'stage', 'role', 'attempt', 'provider', 'model', 'effort', 'workflow_mode',
  'outcome', 'exit_code', 'duration_ms', 'runs', 'model_calls', 'tool_calls', 'command_calls',
  'input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'uncached_input_tokens',
  'output_tokens', 'thinking_tokens', 'total_tokens', 'cache_hit_rate', 'token_share',
  'usage_source', 'dedupe_key',
  'started_at', 'ended_at', 'created_at', 'meta_json',
] as const;

/** Exports raw step-level rows as UTF-8 BOM CSV (Excel-friendly for Chinese text). */
export function exportStepUsageCsv(rows: readonly StepUsageView[]): string {
  const lines: string[] = [CSV_COLUMNS.join(',')];
  for (const row of rows) {
    lines.push([
      row.id, row.taskId, row.projectId, row.runId, row.dispatchId, row.sessionId,
      row.stage, row.role, row.attempt, row.provider, row.model, row.effort, row.workflowMode,
      row.outcome, row.exitCode, row.durationMs, 1, row.modelCalls, row.toolCalls, row.commandCalls,
      row.inputTokens, row.cacheReadTokens, row.cacheWriteTokens, row.uncachedInputTokens,
      row.outputTokens, row.thinkingTokens, row.totalTokens, row.cacheHitRate, row.tokenShare,
      row.usageSource, row.dedupeKey,
      row.startedAt, row.endedAt, row.createdAt, row.meta ? JSON.stringify(row.meta) : null,
    ].map(csvCell).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

function fmtPct(ratio: number | null): string {
  return ratio === null ? 'N/A' : `${(ratio * 100).toFixed(1)}%`;
}

function fmtDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function renderAsciiTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const sep = widths.map((w) => '-'.repeat(w)).join('  ');
  const formatRow = (cols: readonly string[]) => cols.map((c, i) => c.padEnd(widths[i]!)).join('  ');
  return [formatRow(headers), sep, ...rows.map(formatRow)].join('\n');
}

/** Formats an analytics report into a concise CLI table view. */
export function formatUsageReportTable(report: UsageAnalyticsReport): string {
  const s = report.summary;
  const lines: string[] = [
    '=== Agent Kernel 分步用量账本报告 ===',
    `窗口: ${report.window.since ? new Date(report.window.since).toISOString() : '不限'} ~ ${report.window.until ? new Date(report.window.until).toISOString() : '至今'}`
      + (report.filters.projectId ? ` | 项目: ${report.filters.projectId}` : ''),
    `总步数: ${s.totalRuns} (任务 ${s.taskCount}) | 成功 ${s.succeededRuns} / 失败 ${s.failedRuns} / 驳回 ${s.rejectedRuns} | 覆盖率 ${fmtPct(s.coverageRate)}`,
    `总 Token: ${fmtInt(s.totalTokens)} (未缓存输入 ${fmtInt(s.uncachedInputTokens)} / 缓存读 ${fmtInt(s.cacheReadTokens)} / 缓存写 ${fmtInt(s.cacheWriteTokens)} / 输出 ${fmtInt(s.outputTokens)} / 思考 ${fmtInt(s.thinkingTokens)})`,
    `缓存命中率: ${fmtPct(s.cacheHitRate)} | 总耗时: ${fmtDuration(s.durationMs)} (均 ${fmtDuration(s.avgDurationMs)})`,
  ];

  if (report.byStage.length > 0) {
    lines.push('', '[按环节汇总 byStage]');
    lines.push(renderAsciiTable(
      ['Stage', 'Runs', 'Fail/Rej', 'AvgDur', 'Uncached', 'CacheR', 'CacheW', 'Out', 'Think', 'Tokens', 'CacheHit', 'Token%'],
      report.byStage.map((item) => [
        item.stage,
        String(item.runs),
        `${item.failedRuns}/${item.rejectedRuns}`,
        fmtDuration(item.avgDurationMs),
        fmtInt(item.uncachedInputTokens),
        fmtInt(item.cacheReadTokens),
        fmtInt(item.cacheWriteTokens),
        fmtInt(item.outputTokens),
        fmtInt(item.thinkingTokens),
        fmtInt(item.totalTokens),
        fmtPct(item.cacheHitRate),
        fmtPct(item.tokenShare),
      ]),
    ));
  }

  if (report.byRole.length > 0) {
    lines.push('', '[按角色汇总 byRole]');
    lines.push(renderAsciiTable(
      ['Role', 'Runs', 'Fail/Rej', 'AvgDur', 'Tokens', 'Run%', 'Token%'],
      report.byRole.map((item) => [
        item.role,
        String(item.runs),
        `${item.failedRuns}/${item.rejectedRuns}`,
        fmtDuration(item.avgDurationMs),
        fmtInt(item.totalTokens),
        fmtPct(item.runShare),
        fmtPct(item.tokenShare),
      ]),
    ));
  }

  if (report.byModel.length > 0) {
    lines.push('', '[按模型汇总 byModel]');
    lines.push(renderAsciiTable(
      ['Provider', 'Model', 'Runs', 'Calls', 'Uncached', 'CacheR', 'Out', 'Tokens', 'CacheHit', 'Token%'],
      report.byModel.map((item) => [
        item.provider,
        item.model,
        String(item.runs),
        String(item.modelCalls),
        fmtInt(item.uncachedInputTokens),
        fmtInt(item.cacheReadTokens),
        fmtInt(item.outputTokens),
        fmtInt(item.totalTokens),
        fmtPct(item.cacheHitRate),
        fmtPct(item.tokenShare),
      ]),
    ));
  }

  if (report.anomalies.length > 0) {
    lines.push('', '[异常与优化提示 anomalies]');
    for (const anomaly of report.anomalies) {
      lines.push(`- [${anomaly.severity.toUpperCase()}] (${anomaly.code}) ${anomaly.message}`);
    }
  }

  return `${lines.join('\n')}\n`;
}
