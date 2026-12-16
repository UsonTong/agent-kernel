import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { projectModels, readModelSettings } from '../autopilot/model-settings.js';
import { defaultWindowsModelConfigPath } from '../runtime/windows-native.js';

export const ALLOWED_CODING_PROVIDERS = ['antigravity', 'codex', 'claude'] as const;
export type AllowedCodingProvider = (typeof ALLOWED_CODING_PROVIDERS)[number];

export const MAX_SUBTASK_DEPTH = 3;

export class DisallowedProviderError extends Error {
  constructor(readonly provider: string, readonly role: 'coding' | 'review' = 'coding') {
    super(`Provider "${provider}" is disallowed for ${role} routes (Grok is permanently barred from coding and review)`);
    this.name = 'DisallowedProviderError';
  }
}

export class SubtaskDepthExceededError extends Error {
  constructor(readonly depth: number, readonly maxDepth = MAX_SUBTASK_DEPTH) {
    super(`Subtask nesting depth ${depth} exceeds maximum allowed depth ${maxDepth}`);
    this.name = 'SubtaskDepthExceededError';
  }
}

export function normalizeProviderName(provider: string): string {
  const lower = provider.trim().toLowerCase();
  if (lower === 'agy' || lower === 'antigravity') return 'antigravity';
  if (lower === 'codex' || lower === 'codex-app') return 'codex';
  if (lower === 'claude' || lower === 'claude-code') return 'claude';
  return lower;
}

/**
 * Hard iron-law guard: Grok (and xAI aliases) are strictly barred from both coding and review routes.
 */
export function assertAllowedCodingProvider(
  provider: string,
  role: 'coding' | 'review' = 'coding',
): AllowedCodingProvider {
  const normalized = normalizeProviderName(provider);
  if (!normalized || normalized === 'grok' || normalized.startsWith('grok-') || normalized.startsWith('xai')) {
    throw new DisallowedProviderError(provider, role);
  }
  if (!(ALLOWED_CODING_PROVIDERS as readonly string[]).includes(normalized)) {
    throw new DisallowedProviderError(provider, role);
  }
  return normalized as AllowedCodingProvider;
}

/** Hard iron-law guard: subtask nesting depth must be an integer within [0, 3]. */
export function assertValidSubtaskDepth(depth = 0): number {
  if (!Number.isSafeInteger(depth) || depth < 0 || depth > MAX_SUBTASK_DEPTH) {
    throw new SubtaskDepthExceededError(depth, MAX_SUBTASK_DEPTH);
  }
  return depth;
}

export interface ResolvedModelEffort {
  provider: AllowedCodingProvider;
  model?: string;
  effort?: string;
  source: 'explicit' | 'model-config' | 'default';
}

/**
 * Explicitly resolves `model` and `effort` from request overrides or `model-config.json`.
 * Never implicitly inherits maximum effort tiers to avoid burning quota.
 */
export function resolveAdapterModelEffort(
  provider: string,
  options: {
    model?: string;
    effort?: string;
    role?: 'backend' | 'frontend';
    projectId?: string;
    modelSettingsPath?: string;
  } = {},
): ResolvedModelEffort {
  const canonical = assertAllowedCodingProvider(provider, 'coding');
  if (options.model?.trim() || options.effort?.trim()) {
    return {
      provider: canonical,
      ...(options.model?.trim() ? { model: options.model.trim() } : {}),
      ...(options.effort?.trim() ? { effort: options.effort.trim() } : {}),
      source: 'explicit',
    };
  }
  const settingsPath = options.modelSettingsPath ?? defaultWindowsModelConfigPath();
  if (settingsPath && existsSync(settingsPath)) {
    try {
      const settings = readModelSettings(settingsPath);
      const roles = options.projectId ? projectModels(settings, options.projectId) : settings.roles;
      const preferred = options.role === 'frontend' ? roles.frontend : roles.backend;
      const candidate = [preferred, roles.backend, roles.frontend, ...roles.council]
        .find((r) => normalizeProviderName(r.provider) === canonical);
      if (candidate) {
        return {
          provider: canonical,
          ...(candidate.model ? { model: candidate.model } : {}),
          ...(candidate.effort ? { effort: candidate.effort } : {}),
          source: 'model-config',
        };
      }
    } catch {
      // Fall through to safe bounded default without implicitly escalating effort.
    }
  }
  return { provider: canonical, effort: 'medium', source: 'default' };
}

export interface AgentAdapterCapabilities {
  provider: AllowedCodingProvider;
  protocol: 'acp-jsonrpc-2.0' | 'codex-app-server-jsonrpc-2.0' | 'claude-stream-json';
  nativeSteer: boolean;
  softSteerFallback: boolean;
  nativeInterrupt: boolean;
  sessionResume: boolean;
}

export interface AgentSpawnRequest {
  taskId: string;
  prompt: string;
  cwd: string;
  projectId?: string;
  role?: 'backend' | 'frontend';
  model?: string;
  effort?: string;
  modelSettingsPath?: string;
  depth?: number;
  sessionId?: string;
  metadata?: Record<string, unknown>;
}

export interface AgentSessionHandle {
  sessionId: string;
  taskId: string;
  provider: AllowedCodingProvider;
  protocol: AgentAdapterCapabilities['protocol'];
  model: string | undefined;
  effort: string | undefined;
  depth: number;
  startedAt: number;
  transportLog: Record<string, unknown>[];
}

export interface AgentSteerResult {
  delivered: boolean;
  mode: 'native_steer' | 'soft_steer';
  payload: Record<string, unknown>;
}

export interface AgentFollowUpResult {
  delivered: boolean;
  mode: 'follow_up';
  payload: Record<string, unknown>;
}

export interface AgentCancelResult {
  cancelled: boolean;
  payload: Record<string, unknown>;
}

export type AdapterTransport = (payload: Record<string, unknown>) => Promise<unknown> | unknown;

export interface AgentAdapter {
  readonly provider: AllowedCodingProvider;
  capabilities(): AgentAdapterCapabilities;
  spawn(request: AgentSpawnRequest): Promise<AgentSessionHandle>;
  followUp(handle: AgentSessionHandle, message: string): Promise<AgentFollowUpResult>;
  steer(handle: AgentSessionHandle, message: string): Promise<AgentSteerResult>;
  cancel(handle: AgentSessionHandle, reason?: string): Promise<AgentCancelResult>;
}

abstract class BaseAgentAdapter implements AgentAdapter {
  abstract readonly provider: AllowedCodingProvider;
  protected seq = 0;

  constructor(protected readonly transport?: AdapterTransport) {}

  abstract capabilities(): AgentAdapterCapabilities;
  abstract spawn(request: AgentSpawnRequest): Promise<AgentSessionHandle>;
  abstract followUp(handle: AgentSessionHandle, message: string): Promise<AgentFollowUpResult>;
  abstract steer(handle: AgentSessionHandle, message: string): Promise<AgentSteerResult>;
  abstract cancel(handle: AgentSessionHandle, reason?: string): Promise<AgentCancelResult>;

  protected nextId(): number {
    this.seq += 1;
    return this.seq;
  }

  protected async emit(handle: AgentSessionHandle, payload: Record<string, unknown>): Promise<void> {
    handle.transportLog.push(payload);
    if (this.transport) await this.transport(payload);
  }

  protected prepareSession(request: AgentSpawnRequest): AgentSessionHandle {
    assertAllowedCodingProvider(this.provider, 'coding');
    const depth = assertValidSubtaskDepth(request.depth ?? 0);
    const resolved = resolveAdapterModelEffort(this.provider, {
      ...(request.model ? { model: request.model } : {}),
      ...(request.effort ? { effort: request.effort } : {}),
      ...(request.role ? { role: request.role } : {}),
      ...(request.projectId ? { projectId: request.projectId } : {}),
      ...(request.modelSettingsPath ? { modelSettingsPath: request.modelSettingsPath } : {}),
    });
    return {
      sessionId: request.sessionId ?? `${this.provider}-${randomUUID()}`,
      taskId: request.taskId,
      provider: this.provider,
      protocol: this.capabilities().protocol,
      model: resolved.model,
      effort: resolved.effort,
      depth,
      startedAt: Date.now(),
      transportLog: [],
    };
  }
}

/** Antigravity ACP JSON-RPC 2.0 adapter with Soft-Steer fallback. */
export class AntigravityAcpAdapter extends BaseAgentAdapter {
  readonly provider = 'antigravity' as const;

  capabilities(): AgentAdapterCapabilities {
    return {
      provider: 'antigravity',
      protocol: 'acp-jsonrpc-2.0',
      nativeSteer: false,
      softSteerFallback: true,
      nativeInterrupt: true,
      sessionResume: true,
    };
  }

  async spawn(request: AgentSpawnRequest): Promise<AgentSessionHandle> {
    const handle = this.prepareSession(request);
    const payload = {
      jsonrpc: '2.0',
      id: this.nextId(),
      method: 'session/new',
      params: {
        sessionId: handle.sessionId,
        taskId: request.taskId,
        cwd: request.cwd,
        prompt: request.prompt,
        ...(handle.model ? { model: handle.model } : {}),
        ...(handle.effort ? { effort: handle.effort } : {}),
        depth: handle.depth,
      },
    };
    await this.emit(handle, payload);
    return handle;
  }

  async followUp(handle: AgentSessionHandle, message: string): Promise<AgentFollowUpResult> {
    const payload = {
      jsonrpc: '2.0',
      id: this.nextId(),
      method: 'session/prompt',
      params: { sessionId: handle.sessionId, mode: 'follow_up', prompt: message },
    };
    await this.emit(handle, payload);
    return { delivered: true, mode: 'follow_up', payload };
  }

  async steer(handle: AgentSessionHandle, message: string): Promise<AgentSteerResult> {
    const cancelPayload = {
      jsonrpc: '2.0',
      id: this.nextId(),
      method: 'session/cancel',
      params: { sessionId: handle.sessionId, reason: 'soft_steer_redirect' },
    };
    await this.emit(handle, cancelPayload);
    const promptPayload = {
      jsonrpc: '2.0',
      id: this.nextId(),
      method: 'session/prompt',
      params: { sessionId: handle.sessionId, mode: 'soft_steer', prompt: `[STEER] ${message}` },
    };
    await this.emit(handle, promptPayload);
    return { delivered: true, mode: 'soft_steer', payload: promptPayload };
  }

  async cancel(handle: AgentSessionHandle, reason = 'cancelled'): Promise<AgentCancelResult> {
    const payload = {
      jsonrpc: '2.0',
      id: this.nextId(),
      method: 'session/cancel',
      params: { sessionId: handle.sessionId, reason },
    };
    await this.emit(handle, payload);
    return { cancelled: true, payload };
  }
}

/** Codex App Server JSON-RPC 2.0 adapter with first-class native `turn/steer` and `turn/interrupt`. */
export class CodexAppServerAdapter extends BaseAgentAdapter {
  readonly provider = 'codex' as const;

  capabilities(): AgentAdapterCapabilities {
    return {
      provider: 'codex',
      protocol: 'codex-app-server-jsonrpc-2.0',
      nativeSteer: true,
      softSteerFallback: true,
      nativeInterrupt: true,
      sessionResume: true,
    };
  }

  async spawn(request: AgentSpawnRequest): Promise<AgentSessionHandle> {
    const handle = this.prepareSession(request);
    const payload = {
      jsonrpc: '2.0',
      id: this.nextId(),
      method: 'turn/start',
      params: {
        threadId: handle.sessionId,
        taskId: request.taskId,
        cwd: request.cwd,
        input: request.prompt,
        ...(handle.model ? { model: handle.model } : {}),
        ...(handle.effort ? { reasoningEffort: handle.effort } : {}),
        depth: handle.depth,
      },
    };
    await this.emit(handle, payload);
    return handle;
  }

  async followUp(handle: AgentSessionHandle, message: string): Promise<AgentFollowUpResult> {
    const payload = {
      jsonrpc: '2.0',
      id: this.nextId(),
      method: 'turn/start',
      params: { threadId: handle.sessionId, mode: 'follow_up', input: message },
    };
    await this.emit(handle, payload);
    return { delivered: true, mode: 'follow_up', payload };
  }

  async steer(handle: AgentSessionHandle, message: string): Promise<AgentSteerResult> {
    const payload = {
      jsonrpc: '2.0',
      id: this.nextId(),
      method: 'turn/steer',
      params: { threadId: handle.sessionId, input: message },
    };
    await this.emit(handle, payload);
    return { delivered: true, mode: 'native_steer', payload };
  }

  async cancel(handle: AgentSessionHandle, reason = 'cancelled'): Promise<AgentCancelResult> {
    const payload = {
      jsonrpc: '2.0',
      id: this.nextId(),
      method: 'turn/interrupt',
      params: { threadId: handle.sessionId, reason },
    };
    await this.emit(handle, payload);
    return { cancelled: true, payload };
  }
}

/** Claude Agent SDK / `stream-json` adapter supporting `interrupt` + same-`session_id` Soft-Steer. */
export class ClaudeStreamJsonAdapter extends BaseAgentAdapter {
  readonly provider = 'claude' as const;

  capabilities(): AgentAdapterCapabilities {
    return {
      provider: 'claude',
      protocol: 'claude-stream-json',
      nativeSteer: false,
      softSteerFallback: true,
      nativeInterrupt: true,
      sessionResume: true,
    };
  }

  async spawn(request: AgentSpawnRequest): Promise<AgentSessionHandle> {
    const handle = this.prepareSession(request);
    const payload = {
      type: 'session_start',
      session_id: handle.sessionId,
      task_id: request.taskId,
      cwd: request.cwd,
      prompt: request.prompt,
      ...(handle.model ? { model: handle.model } : {}),
      ...(handle.effort ? { effort: handle.effort } : {}),
      depth: handle.depth,
    };
    await this.emit(handle, payload);
    return handle;
  }

  async followUp(handle: AgentSessionHandle, message: string): Promise<AgentFollowUpResult> {
    const payload = {
      type: 'user_message',
      session_id: handle.sessionId,
      resume: true,
      content: message,
    };
    await this.emit(handle, payload);
    return { delivered: true, mode: 'follow_up', payload };
  }

  async steer(handle: AgentSessionHandle, message: string): Promise<AgentSteerResult> {
    const interruptPayload = {
      type: 'interrupt',
      session_id: handle.sessionId,
      reason: 'soft_steer',
    };
    await this.emit(handle, interruptPayload);
    const messagePayload = {
      type: 'user_message',
      session_id: handle.sessionId,
      resume: true,
      mode: 'soft_steer',
      content: `[STEER] ${message}`,
    };
    await this.emit(handle, messagePayload);
    return { delivered: true, mode: 'soft_steer', payload: messagePayload };
  }

  async cancel(handle: AgentSessionHandle, reason = 'cancelled'): Promise<AgentCancelResult> {
    const payload = {
      type: 'interrupt',
      session_id: handle.sessionId,
      reason,
    };
    await this.emit(handle, payload);
    return { cancelled: true, payload };
  }
}

export class AgentAdapterRegistry {
  private readonly adapters = new Map<AllowedCodingProvider, AgentAdapter>();

  constructor(options: {
    transports?: Partial<Record<AllowedCodingProvider, AdapterTransport>>;
    adapters?: readonly AgentAdapter[];
  } = {}) {
    const defaults: AgentAdapter[] = [
      new AntigravityAcpAdapter(options.transports?.antigravity),
      new CodexAppServerAdapter(options.transports?.codex),
      new ClaudeStreamJsonAdapter(options.transports?.claude),
    ];
    for (const adapter of [...defaults, ...(options.adapters ?? [])]) {
      this.adapters.set(adapter.provider, adapter);
    }
  }

  get(provider: string, role: 'coding' | 'review' = 'coding'): AgentAdapter {
    const allowed = assertAllowedCodingProvider(provider, role);
    const adapter = this.adapters.get(allowed);
    if (!adapter) throw new Error(`No adapter registered for provider ${allowed}`);
    return adapter;
  }

  listCapabilities(): AgentAdapterCapabilities[] {
    return [...this.adapters.values()].map((adapter) => adapter.capabilities());
  }
}
