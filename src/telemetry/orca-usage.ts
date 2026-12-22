import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface UsageWindow {
  startedAt: number;
  endedAt: number;
}

export interface OrcaUsageBinding {
  orcaSessionId: string;
  worktreePath: string;
  dispatchedAt: number | null;
  sessions: { id: string; rollout?: string; transcript?: string }[];
}

export function containsLoggedSecond(at: number, window: UsageWindow): boolean {
  return at >= Math.ceil(window.startedAt / 1000) && at < Math.floor(window.endedAt / 1000);
}

function antigravityTranscript(root: string, id: string): string | undefined {
  if (!/^[a-z0-9-]+$/i.test(id)) return undefined;
  const sessions = join(root, 'agy-sessions');
  try {
    const paths = readdirSync(sessions, { withFileTypes: true }).filter((entry) => entry.isDirectory())
      .map((entry) => join(sessions, entry.name, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl'))
      .filter((path) => {
        try { return statSync(path).isFile(); } catch { return false; }
      });
    return paths.length === 1 ? paths[0] : undefined;
  } catch {
    return undefined;
  }
}

function readRow(path: string, sql: string, id: string) {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 0 });
  try { return db.prepare(sql).get(id); } finally { db.close(); }
}

function workspacePath(value: string): string {
  const selector = value.replace(/^(?:id|path):/, '');
  const marker = selector.indexOf('::');
  return marker < 0 ? selector : selector.slice(marker + 2);
}

function normalizeWorkspace(value: string): string {
  const path = workspacePath(value);
  return /^[a-z]:[\\/]/i.test(path) ? win32.normalize(path).toLowerCase() : path;
}

interface OrcaSessionRecord {
  provider?: string;
  location?: { executionHostId?: string; wslDistro?: string | null; workspaceId?: string };
  accountHome?: { path?: string };
  launchedAccount?: { accountHome?: { path?: string } };
  providerHandleChain?: {
    handle?: { provider?: string; threadId?: string; sessionId?: string; transport?: string; agent?: string; nativeId?: string };
    codexRolloutSuffix?: string;
  }[];
}

/** Resolve Orca's chat ID to the provider's accounting IDs before querying usage. */
export function findOrcaUsageBinding(step: {
  dispatchId?: string | null;
  provider?: string | null;
  worktreePath?: string | null;
}, env: NodeJS.ProcessEnv = process.env): OrcaUsageBinding | null {
  if (!step.dispatchId || !['codex', 'antigravity', 'claude'].includes(step.provider ?? '')) return null;
  const root = env.KERNEL_ORCA_DATA_DIR || join(env.APPDATA || join(homedir(), '.config'), 'orca');
  try {
    const dispatch = readRow(join(root, 'orchestration.db'), `
      SELECT c.assignee_orca_session_id, c.dispatched_at, w.worktree_id
      FROM dispatch_contexts c LEFT JOIN worker_dispatches w ON w.dispatch_id = c.id WHERE c.id = ?
    `, step.dispatchId);
    const sid = dispatch?.assignee_orca_session_id;
    if (typeof sid !== 'string' || !sid) return null;
    const data = readRow(join(root, 'agent-session-domain.db'),
      'SELECT record_json FROM agent_session_records WHERE session_id = ?', sid);
    if (typeof data?.record_json !== 'string') return null;
    const session = JSON.parse(data.record_json) as OrcaSessionRecord;
    const workspace = session.location?.workspaceId;
    if (session.provider !== step.provider || session.location?.executionHostId !== 'local'
      || session.location.wslDistro || !workspace) return null;
    for (const expected of [step.worktreePath, dispatch?.worktree_id]) {
      if (typeof expected !== 'string') continue;
      const path = workspacePath(expected);
      if ((path.startsWith('/') || /^[a-z]:[\\/]/i.test(path))
        && normalizeWorkspace(path) !== normalizeWorkspace(workspace)) return null;
    }
    const sessions = new Map<string, OrcaUsageBinding['sessions'][number]>();
    for (const link of session.providerHandleChain ?? []) {
      const handle = link.handle;
      const codex = step.provider === 'codex' && handle?.provider === 'codex';
      const id = codex ? handle?.threadId
        : step.provider === 'claude' && handle?.provider === 'claude' ? handle.sessionId
          : handle?.transport === 'acp' && handle.agent === step.provider ? handle.nativeId : undefined;
      if (!id) continue;
      if (step.provider === 'antigravity') {
        if (!sessions.has(id)) {
          const transcript = antigravityTranscript(root, id);
          sessions.set(id, { id, ...(transcript ? { transcript } : {}) });
        }
        continue;
      }
      const suffix = link.codexRolloutSuffix;
      if (codex && suffix && /^\d{4}\/\d{2}\/\d{2}\/rollout-[a-z0-9-]+\.jsonl$/i.test(suffix)) {
        for (const home of [session.launchedAccount?.accountHome?.path, session.accountHome?.path,
          env.CODEX_HOME, join(homedir(), '.codex')]) {
          if (!home) continue;
          const dir = resolve(home, 'sessions');
          const path = resolve(dir, suffix);
          if (!path.startsWith(dir + sep)) continue;
          try {
            // The account rollout is authoritative; the default home can contain a synced copy.
            if (statSync(path).isFile()) {
              sessions.set(id, { id, rollout: path });
              break;
            }
          } catch { /* try the next local rollout root */ }
        }
      }
      if (!sessions.has(id)) sessions.set(id, { id });
    }
    const timestamp = dispatch?.dispatched_at;
    // SQLite datetime('now') lacks a zone and is UTC.
    const dispatchedAt = typeof timestamp === 'string'
      ? Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(timestamp)
        ? timestamp.replace(' ', 'T') + 'Z' : timestamp)
      : typeof timestamp === 'number' ? timestamp : NaN;
    return { orcaSessionId: sid, worktreePath: workspacePath(workspace),
      dispatchedAt: Number.isFinite(dispatchedAt) ? dispatchedAt : null, sessions: [...sessions.values()] };
  } catch {
    return null;
  }
}

const counters = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
  'output_tokens', 'reasoning_output_tokens', 'total_tokens'] as const;
type RolloutUsage = Record<(typeof counters)[number], number>;

function emptyUsage(): RolloutUsage {
  return { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0,
    output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 };
}

export function readCodexRolloutUsage(
  path: string, sessionId: string, worktree: string, window: UsageWindow,
): { usage: RolloutUsage; modelCalls: number } | null {
  try {
    const lines = readFileSync(path, 'utf8').split('\n');
    const meta = JSON.parse(lines.shift() ?? '');
    if (meta.type !== 'session_meta' || meta.payload?.id !== sessionId || typeof meta.payload.cwd !== 'string'
      || normalizeWorkspace(meta.payload.cwd) !== normalizeWorkspace(worktree)) return null;
    let previous = emptyUsage();
    const usage = emptyUsage();
    let modelCalls = 0;
    for (const line of lines) {
      if (!line.includes('"token_count"')) continue;
      let event;
      try { event = JSON.parse(line); } catch { return null; }
      if (event.type !== 'event_msg' || event.payload?.type !== 'token_count') continue;
      const raw = event.payload.info?.total_token_usage;
      if (!raw) continue; // Rate-limit-only events carry no token count.
      const at = Date.parse(event.timestamp);
      if (!Number.isFinite(at)) return null;
      if (at >= window.endedAt) break;
      const next = { ...raw, cache_write_input_tokens: raw.cache_write_input_tokens ?? 0,
        reasoning_output_tokens: raw.reasoning_output_tokens ?? 0 } as RolloutUsage;
      if (counters.some((key) => !Number.isSafeInteger(next[key]) || next[key] < 0)) return null;
      if (next.cached_input_tokens + next.cache_write_input_tokens > next.input_tokens
        || next.reasoning_output_tokens > next.output_tokens
        || next.input_tokens + next.output_tokens !== next.total_tokens) return null;
      if (counters.some((key) => next[key] < previous[key])) return null;
      if (at >= window.startedAt) {
        if (next.total_tokens > previous.total_tokens) {
          modelCalls += 1;
          for (const key of counters) usage[key] += next[key] - previous[key];
        }
      }
      previous = next;
    }
    return modelCalls ? { usage, modelCalls } : null;
  } catch {
    return null;
  }
}

export function readAntigravityTranscriptUsage(path: string, window: UsageWindow) {
  try {
    const counts = new Map<number, { at: number; input: number; cache: number; output: number }>();
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line.includes('"input_tokens"')) continue;
      const row = JSON.parse(line);
      if (row.source !== 'MODEL' || row.type !== 'PLANNER_RESPONSE' || row.status !== 'DONE') continue;
      const at = Date.parse(row.created_at) / 1000;
      if (!Number.isFinite(at)) return null;
      const { step_index: index, input_tokens: input, cache_read_tokens: cache, output_tokens: output } = row;
      if ([index, input, cache, output].some((count) => !Number.isSafeInteger(count) || count < 0)) return null;
      const prior = counts.get(index);
      if (prior) {
        if (prior.input !== input || prior.cache !== cache || prior.output !== output) return null;
        continue;
      }
      counts.set(index, { at, input, cache, output });
    }
    const usage = { uncached_input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, modelCalls: 0 };
    for (const { at, input, cache, output } of counts.values()) {
      if (!containsLoggedSecond(at, window)) continue;
      usage.uncached_input_tokens += input;
      usage.cache_read_tokens += cache;
      usage.output_tokens += output;
      usage.modelCalls += 1;
    }
    return usage.modelCalls ? usage : null;
  } catch {
    return null;
  }
}
