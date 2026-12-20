import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { defaultWindowsDataDir } from '../runtime/windows-native.js';

export const ModelPriceEntrySchema = z.object({
  displayName: z.string().min(1).max(200).optional(),
  provider: z.string().min(1).max(100).optional(),
  inputPerMillion: z.number().finite().nonnegative().max(10_000),
  outputPerMillion: z.number().finite().nonnegative().max(10_000),
  cacheReadPerMillion: z.number().finite().nonnegative().max(10_000).default(0),
  cacheWritePerMillion: z.number().finite().nonnegative().max(10_000).default(0),
  thinkingPerMillion: z.number().finite().nonnegative().max(10_000).optional(),
  multiplier: z.number().finite().positive().max(100).optional(),
}).strict();

export type ModelPriceEntry = z.infer<typeof ModelPriceEntrySchema>;

export const ModelPricingConfigSchema = z.object({
  version: z.string().min(1).max(100).default('2026-04-default'),
  usdToCny: z.number().finite().positive().max(1000).default(7.25),
  multiplier: z.number().finite().positive().max(100).default(1.0),
  models: z.record(z.string().min(1).max(200), ModelPriceEntrySchema).default({}),
  aliases: z.record(z.string().min(1).max(200), z.string().min(1).max(200)).default({}),
}).strict();

export type ModelPricingConfig = z.infer<typeof ModelPricingConfigSchema>;

const BUILTIN_MODELS: Record<string, ModelPriceEntry> = {
  // Anthropic / Claude
  'claude-opus-4-6': {
    displayName: 'Claude Opus 4.6',
    provider: 'claude',
    inputPerMillion: 15,
    outputPerMillion: 75,
    cacheReadPerMillion: 1.5,
    cacheWritePerMillion: 18.75,
  },
  'claude-opus-4-5': {
    displayName: 'Claude Opus 4.5',
    provider: 'claude',
    inputPerMillion: 5,
    outputPerMillion: 25,
    cacheReadPerMillion: 0.5,
    cacheWritePerMillion: 6.25,
  },
  'claude-opus-4-1': {
    displayName: 'Claude Opus 4.1',
    provider: 'claude',
    inputPerMillion: 15,
    outputPerMillion: 75,
    cacheReadPerMillion: 1.5,
    cacheWritePerMillion: 18.75,
  },
  'claude-sonnet-4-6': {
    displayName: 'Claude Sonnet 4.6',
    provider: 'claude',
    inputPerMillion: 3,
    outputPerMillion: 15,
    cacheReadPerMillion: 0.3,
    cacheWritePerMillion: 3.75,
  },
  'claude-sonnet-4-5': {
    displayName: 'Claude Sonnet 4.5',
    provider: 'claude',
    inputPerMillion: 3,
    outputPerMillion: 15,
    cacheReadPerMillion: 0.3,
    cacheWritePerMillion: 3.75,
  },
  'claude-sonnet-4': {
    displayName: 'Claude Sonnet 4',
    provider: 'claude',
    inputPerMillion: 3,
    outputPerMillion: 15,
    cacheReadPerMillion: 0.3,
    cacheWritePerMillion: 3.75,
  },
  'claude-haiku-4-5': {
    displayName: 'Claude Haiku 4.5',
    provider: 'claude',
    inputPerMillion: 1,
    outputPerMillion: 5,
    cacheReadPerMillion: 0.1,
    cacheWritePerMillion: 1.25,
  },
  'claude-3-7-sonnet': {
    displayName: 'Claude 3.7 Sonnet',
    provider: 'claude',
    inputPerMillion: 3,
    outputPerMillion: 15,
    cacheReadPerMillion: 0.3,
    cacheWritePerMillion: 3.75,
  },
  // OpenAI / Codex
  'gpt-5.4': {
    displayName: 'GPT-5.4',
    provider: 'codex',
    inputPerMillion: 2.5,
    outputPerMillion: 15,
    cacheReadPerMillion: 0.25,
    cacheWritePerMillion: 0,
  },
  'gpt-5.3-codex': {
    displayName: 'GPT-5.3 Codex',
    provider: 'codex',
    inputPerMillion: 1.75,
    outputPerMillion: 14,
    cacheReadPerMillion: 0.175,
    cacheWritePerMillion: 0,
  },
  'gpt-5.2-codex': {
    displayName: 'GPT-5.2 Codex',
    provider: 'codex',
    inputPerMillion: 1.75,
    outputPerMillion: 14,
    cacheReadPerMillion: 0.175,
    cacheWritePerMillion: 0,
  },
  'gpt-5.1-codex': {
    displayName: 'GPT-5.1 Codex',
    provider: 'codex',
    inputPerMillion: 1.25,
    outputPerMillion: 10,
    cacheReadPerMillion: 0.125,
    cacheWritePerMillion: 0,
  },
  'gpt-5-codex': {
    displayName: 'GPT-5 Codex',
    provider: 'codex',
    inputPerMillion: 1.25,
    outputPerMillion: 10,
    cacheReadPerMillion: 0.125,
    cacheWritePerMillion: 0,
  },
  'gpt-5': {
    displayName: 'GPT-5',
    provider: 'codex',
    inputPerMillion: 1.25,
    outputPerMillion: 10,
    cacheReadPerMillion: 0.125,
    cacheWritePerMillion: 0,
  },
  'gpt-5-mini': {
    displayName: 'GPT-5 Mini',
    provider: 'codex',
    inputPerMillion: 0.25,
    outputPerMillion: 2,
    cacheReadPerMillion: 0.025,
    cacheWritePerMillion: 0,
  },
  'gpt-4.1': {
    displayName: 'GPT-4.1',
    provider: 'codex',
    inputPerMillion: 2,
    outputPerMillion: 8,
    cacheReadPerMillion: 0.5,
    cacheWritePerMillion: 0,
  },
  'gpt-4o': {
    displayName: 'GPT-4o',
    provider: 'codex',
    inputPerMillion: 2.5,
    outputPerMillion: 10,
    cacheReadPerMillion: 1.25,
    cacheWritePerMillion: 0,
  },
  o3: {
    displayName: 'OpenAI o3',
    provider: 'codex',
    inputPerMillion: 2,
    outputPerMillion: 8,
    cacheReadPerMillion: 0.5,
    cacheWritePerMillion: 0,
  },
  'o4-mini': {
    displayName: 'OpenAI o4-mini',
    provider: 'codex',
    inputPerMillion: 1.1,
    outputPerMillion: 4.4,
    cacheReadPerMillion: 0.275,
    cacheWritePerMillion: 0,
  },
  // Google / Gemini / Antigravity
  'gemini-2.5-pro': {
    displayName: 'Gemini 2.5 Pro',
    provider: 'antigravity',
    inputPerMillion: 1.25,
    outputPerMillion: 10,
    cacheReadPerMillion: 0.3125,
    cacheWritePerMillion: 0,
  },
  'gemini-2.5-flash': {
    displayName: 'Gemini 2.5 Flash',
    provider: 'antigravity',
    inputPerMillion: 0.3,
    outputPerMillion: 2.5,
    cacheReadPerMillion: 0.075,
    cacheWritePerMillion: 0,
  },
  'gemini-3-pro': {
    displayName: 'Gemini 3 Pro',
    provider: 'antigravity',
    inputPerMillion: 2,
    outputPerMillion: 12,
    cacheReadPerMillion: 0.2,
    cacheWritePerMillion: 0,
  },
  'gemini-3.1-pro': {
    displayName: 'Gemini 3.1 Pro',
    provider: 'antigravity',
    inputPerMillion: 2,
    outputPerMillion: 12,
    cacheReadPerMillion: 0.2,
    cacheWritePerMillion: 0,
  },
  'gemini-3-flash': {
    displayName: 'Gemini 3 Flash',
    provider: 'antigravity',
    inputPerMillion: 0.5,
    outputPerMillion: 3,
    cacheReadPerMillion: 0.05,
    cacheWritePerMillion: 0,
  },
  'gemini-4-neon': {
    displayName: 'Gemini 4 Neon',
    provider: 'antigravity',
    inputPerMillion: 2,
    outputPerMillion: 12,
    cacheReadPerMillion: 0.2,
    cacheWritePerMillion: 0,
  },
  'gemini-4-carbon': {
    displayName: 'Gemini 4 Carbon',
    provider: 'antigravity',
    inputPerMillion: 1,
    outputPerMillion: 6,
    cacheReadPerMillion: 0.1,
    cacheWritePerMillion: 0,
  },
  'gemini-4-hydrogen': {
    displayName: 'Gemini 4 Hydrogen',
    provider: 'antigravity',
    inputPerMillion: 0.35,
    outputPerMillion: 2.5,
    cacheReadPerMillion: 0.035,
    cacheWritePerMillion: 0,
  },
};

const BUILTIN_ALIASES: Record<string, string> = {
  'claude-opus-4.6': 'claude-opus-4-6',
  'claude-opus-4.5': 'claude-opus-4-5',
  'claude-opus-4.1': 'claude-opus-4-1',
  'claude-sonnet-4.6': 'claude-sonnet-4-6',
  'claude-sonnet-4.5': 'claude-sonnet-4-5',
  'claude-haiku-4.5': 'claude-haiku-4-5',
  'gemini-3-pro-high': 'gemini-3-pro',
  'gemini-3.1-pro-high': 'gemini-3.1-pro',
  'gemini-3.1-pro-preview': 'gemini-3.1-pro',
};

export const DEFAULT_PRICING_CONFIG: ModelPricingConfig = ModelPricingConfigSchema.parse({
  version: '2026-04-default',
  usdToCny: 7.25,
  multiplier: 1.0,
  models: BUILTIN_MODELS,
  aliases: BUILTIN_ALIASES,
});

export function createDefaultPricingConfig(): ModelPricingConfig {
  return structuredClone(DEFAULT_PRICING_CONFIG);
}

export function parsePricingConfig(input: unknown): ModelPricingConfig {
  return ModelPricingConfigSchema.parse(input);
}

export function defaultPricingPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.KERNEL_MODEL_PRICING_PATH?.trim()) return resolve(env.KERNEL_MODEL_PRICING_PATH.trim());
  return join(defaultWindowsDataDir(env), 'model-pricing.json');
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function normalizeModelId(raw: string): string {
  let id = raw.trim().toLowerCase();
  // Strip common provider/namespace prefixes like "anthropic/", "openai/", "google/", "models/".
  id = id.replace(/^(?:anthropic|openai|google|models|claude|codex|antigravity|agy)\//, '');
  // Strip @date suffixes.
  id = id.replace(/@\d{6,8}$/, '');
  return id;
}

function stripVariantSuffixes(id: string): string {
  return id
    .replace(/-\d{8}$/, '')
    .replace(/-\d{4}-\d{2}-\d{2}$/, '')
    .replace(/-(?:thinking|preview|latest|high|medium|low|xhigh)$/, '');
}

export interface MatchedModelPrice {
  modelKey: string;
  entry: ModelPriceEntry;
}

export function resolveModelPrice(
  model: string | null | undefined,
  pricing: ModelPricingConfig,
): MatchedModelPrice | null {
  if (!model?.trim()) return null;
  const normalized = normalizeModelId(model);
  if (!normalized) return null;

  const modelIndex = new Map<string, { key: string; entry: ModelPriceEntry }>();
  for (const [key, entry] of Object.entries(pricing.models)) {
    modelIndex.set(normalizeModelId(key), { key, entry });
  }
  const aliasIndex = new Map<string, string>();
  for (const [alias, target] of Object.entries(pricing.aliases)) {
    aliasIndex.set(normalizeModelId(alias), normalizeModelId(target));
  }

  const candidates = [normalized];
  const stripped = stripVariantSuffixes(normalized);
  if (stripped && stripped !== normalized) candidates.push(stripped);
  const dotToDash = normalized.replace(/(\d)\.(\d)/g, '$1-$2');
  if (dotToDash !== normalized) candidates.push(dotToDash);
  const strippedDotToDash = stripVariantSuffixes(dotToDash);
  if (strippedDotToDash !== stripped && strippedDotToDash !== dotToDash) candidates.push(strippedDotToDash);

  for (const candidate of candidates) {
    const direct = modelIndex.get(candidate);
    if (direct) return { modelKey: direct.key, entry: direct.entry };
    const aliased = aliasIndex.get(candidate);
    if (aliased) {
      const target = modelIndex.get(aliased);
      if (target) return { modelKey: target.key, entry: target.entry };
    }
  }

  // Longest prefix match (e.g. "claude-sonnet-4-5-20250929" -> "claude-sonnet-4-5")
  let best: { key: string; entry: ModelPriceEntry; len: number } | null = null;
  for (const candidate of candidates) {
    for (const [normKey, target] of modelIndex) {
      if (candidate.startsWith(`${normKey}-`) || candidate.startsWith(`${normKey}.`) || candidate.startsWith(`${normKey}@`)) {
        if (!best || normKey.length > best.len) {
          best = { key: target.key, entry: target.entry, len: normKey.length };
        }
      }
    }
  }
  return best ? { modelKey: best.key, entry: best.entry } : null;
}

export interface CostTokenBreakdown {
  usageSource: 'native_usage' | 'cc_switch_session' | 'unavailable';
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  uncachedInputTokens: number | null;
  outputTokens: number | null;
  thinkingTokens: number | null;
  totalTokens: number | null;
  thinkingIncludedInOutput?: boolean;
}

export interface StepCostResult {
  costUsd: number | null;
  costCny: number | null;
  pricingVersion: string;
  matchedModel: string | null;
  priced: boolean;
}

export function calculateStepCost(
  usage: CostTokenBreakdown,
  model: string | null | undefined,
  pricing: ModelPricingConfig,
): StepCostResult {
  if (usage.usageSource === 'unavailable') {
    return { costUsd: null, costCny: null, pricingVersion: pricing.version, matchedModel: null, priced: false };
  }

  const hasAnyToken = [
    usage.inputTokens,
    usage.cacheReadTokens,
    usage.cacheWriteTokens,
    usage.uncachedInputTokens,
    usage.outputTokens,
    usage.thinkingTokens,
    usage.totalTokens,
  ].some((value) => value !== null && value !== undefined);

  if (!hasAnyToken) {
    return { costUsd: null, costCny: null, pricingVersion: pricing.version, matchedModel: null, priced: false };
  }

  const cacheRead = Math.max(0, usage.cacheReadTokens ?? 0);
  const cacheWrite = Math.max(0, usage.cacheWriteTokens ?? 0);
  const uncachedInput = usage.uncachedInputTokens !== null
    ? Math.max(0, usage.uncachedInputTokens)
    : usage.inputTokens !== null
      ? Math.max(0, usage.inputTokens - cacheRead - cacheWrite)
      : 0;
  const output = Math.max(0, usage.outputTokens ?? 0);
  const thinking = Math.max(0, usage.thinkingTokens ?? 0);
  const effectiveTotal = usage.totalTokens ?? (uncachedInput + cacheRead + cacheWrite + output + thinking);

  // Deterministic 0-token steps (e.g., clean sandbox verify) always cost $0.
  if (effectiveTotal === 0 && uncachedInput === 0 && cacheRead === 0 && cacheWrite === 0 && output === 0 && thinking === 0) {
    return { costUsd: 0, costCny: 0, pricingVersion: pricing.version, matchedModel: null, priced: true };
  }

  const matched = resolveModelPrice(model, pricing);
  if (!matched) {
    return { costUsd: null, costCny: null, pricingVersion: pricing.version, matchedModel: null, priced: false };
  }

  const { entry } = matched;
  const thinkingIncluded = usage.thinkingIncludedInOutput ?? (
    thinking > 0
    && usage.totalTokens !== null
    && uncachedInput + cacheRead + cacheWrite + output === usage.totalTokens
    && output >= thinking
  );
  const billableOutput = thinkingIncluded ? Math.max(0, output - thinking) : output;
  const thinkingRate = entry.thinkingPerMillion ?? entry.outputPerMillion;
  const effectiveMultiplier = pricing.multiplier * (entry.multiplier ?? 1.0);

  const rawUsd = (
    uncachedInput * entry.inputPerMillion
    + cacheRead * entry.cacheReadPerMillion
    + cacheWrite * entry.cacheWritePerMillion
    + billableOutput * entry.outputPerMillion
    + thinking * thinkingRate
  ) / 1_000_000;

  const costUsd = round6(rawUsd * effectiveMultiplier);
  const costCny = round6(costUsd * pricing.usdToCny);

  return {
    costUsd,
    costCny,
    pricingVersion: pricing.version,
    matchedModel: matched.modelKey,
    priced: true,
  };
}

export class PricingStore {
  private cached: ModelPricingConfig;
  private source: 'default' | 'file' | 'memory' = 'default';
  private lastMtimeMs: number | null = null;
  private lastSize: number | null = null;
  private loadedAt: number;
  readonly path: string | null;

  constructor(pricingPath?: string, initialConfig?: ModelPricingConfig) {
    this.path = pricingPath?.trim() ? resolve(pricingPath.trim()) : null;
    this.loadedAt = Date.now();
    if (initialConfig) {
      this.cached = parsePricingConfig(initialConfig);
      this.source = 'memory';
    } else {
      this.cached = createDefaultPricingConfig();
      this.reloadIfChanged();
    }
  }

  private reloadIfChanged(): void {
    if (!this.path) return;
    if (!existsSync(this.path)) {
      if (this.source === 'file') {
        this.cached = createDefaultPricingConfig();
        this.source = 'default';
        this.lastMtimeMs = null;
        this.lastSize = null;
        this.loadedAt = Date.now();
      }
      return;
    }
    const stat = statSync(this.path);
    if (this.source === 'file' && this.lastMtimeMs === stat.mtimeMs && this.lastSize === stat.size) {
      return;
    }
    const raw = JSON.parse(readFileSync(this.path, 'utf8')) as unknown;
    this.cached = parsePricingConfig(raw);
    this.source = 'file';
    this.lastMtimeMs = stat.mtimeMs;
    this.lastSize = stat.size;
    this.loadedAt = Date.now();
  }

  get(): ModelPricingConfig {
    this.reloadIfChanged();
    return structuredClone(this.cached);
  }

  meta(): { source: 'default' | 'file' | 'memory'; path: string | null; loadedAt: number } {
    this.reloadIfChanged();
    return { source: this.source, path: this.path, loadedAt: this.loadedAt };
  }

  update(input: unknown): { previous: ModelPricingConfig; next: ModelPricingConfig } {
    this.reloadIfChanged();
    const previous = structuredClone(this.cached);
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new z.ZodError([{ code: 'custom', path: [], message: 'Pricing payload must be a JSON object' }]);
    }
    const record = input as Record<string, unknown>;
    const merged: Record<string, unknown> = {
      ...previous,
      ...record,
    };
    if (record.models !== undefined) {
      if (!record.models || typeof record.models !== 'object' || Array.isArray(record.models)) {
        throw new z.ZodError([{ code: 'custom', path: ['models'], message: 'models must be an object mapping model IDs to price entries' }]);
      }
      merged.models = record.models;
    }
    if (record.aliases !== undefined) {
      if (!record.aliases || typeof record.aliases !== 'object' || Array.isArray(record.aliases)) {
        throw new z.ZodError([{ code: 'custom', path: ['aliases'], message: 'aliases must be an object mapping alias names to model IDs' }]);
      }
      merged.aliases = record.aliases;
    }
    const next = parsePricingConfig(merged);
    if (this.path) {
      const dir = dirname(this.path);
      mkdirSync(dir, { recursive: true });
      const tempPath = join(dir, `.model-pricing-${process.pid}-${Date.now()}.tmp`);
      writeFileSync(tempPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
      renameSync(tempPath, this.path);
      const stat = statSync(this.path);
      this.lastMtimeMs = stat.mtimeMs;
      this.lastSize = stat.size;
      this.source = 'file';
    } else {
      this.source = 'memory';
    }
    this.cached = structuredClone(next);
    this.loadedAt = Date.now();
    return { previous, next };
  }
}
