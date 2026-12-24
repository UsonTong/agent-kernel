import { createHash } from 'node:crypto';
import type { OrcaWorkerOutput, OrcaWorkerReadOptions } from './adapter.js';
import { record, string, type OrcaRecord } from './runner.js';

export interface WorkerObserver {
  showWorker?(dispatchId: string): Promise<OrcaRecord>;
  readWorkerOutput?(dispatchId: string, options: OrcaWorkerReadOptions): Promise<Pick<OrcaWorkerOutput, 'text' | 'transcript'>>;
}

export function successor(row: OrcaRecord): string | undefined {
  return string(row.handedOnTo) ?? string(record(row.handedOnTo)?.dispatchId);
}

/** Follow only an unbroken, identity-checked chain. Never act on a partial lookup. */
export async function followDispatch<T extends { dispatchId: string; handedOnTo?: string; runId?: string; followUpOf?: string }>(
  dispatchId: string, inspect: (id: string) => Promise<T>, runId?: string | null,
): Promise<{ ids: string[]; worker: T }> {
  const ids: string[] = [];
  for (;;) {
    if (ids.includes(dispatchId) || ids.length > 8) throw new Error('Invalid Orca handoff chain');
    const worker = await inspect(dispatchId);
    if (worker.dispatchId !== dispatchId || (runId && worker.runId && worker.runId !== runId)
      || (ids.length && worker.followUpOf && worker.followUpOf !== ids.at(-1))) throw new Error('Orca handoff identity mismatch');
    runId ??= worker.runId;
    ids.push(dispatchId);
    if (!worker.handedOnTo) return { ids, worker };
    dispatchId = worker.handedOnTo;
  }
}

export async function observeDispatch(orca: WorkerObserver, dispatchId: string, runId: string | null) {
  return followDispatch(dispatchId, async (id) => {
    const row = await orca.showWorker!(id);
    const handedOnTo = successor(row);
    const run = string(row.runId);
    const parent = string(row.followUpOf);
    return { dispatchId: string(row.dispatchId) ?? id, row, ...(handedOnTo ? { handedOnTo } : {}),
      ...(run ? { runId: run } : {}), ...(parent ? { followUpOf: parent } : {}) };
  }, runId);
}

export function waitingForHuman(row: OrcaRecord): boolean {
  return [row.state, row.stage, row.status, row.activity, row.waitingOnHuman, row.waiting_on_human]
    .some((value) => value === true || value === 'yes' || value === 'waiting_on_human' || value === 'waiting_for_human');
}

export type WorkerDiagnostic = { contentHash: string } | { fault: 'insufficient_balance' } | { httpStatus: number };

/** Only a standalone provider warning is evidence of account balance. */
export function providerFault(text: string) {
  const value = text.trim();
  if (/^⚠\uFE0F?[ \t]+Insufficient account balance$/i.test(value)) return { fault: 'insufficient_balance' } as const;
  const tail = value.split(/\r?\n/).at(-1) ?? '';
  const code = /^(?:Last error:\s*)?(?:API Error:\s*|HTTP(?:\/\d(?:\.\d)?)?\s+)(401|429|502)\b/i.exec(tail);
  return code ? { httpStatus: Number(code[1]) } : undefined;
}

/** Progress evidence is intentionally narrower than watchdog activity. Ignore polling
 * metadata, terminal history, generic chatter and failure or retry messages. */
function progressEvidence(text: string): WorkerDiagnostic | undefined {
  const fault = providerFault(text);
  if (fault) return fault;
  const line = text.trim().split(/\r?\n/).at(-1)?.trim()
    .replace(/^\[?(?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:\.\d+)?Z?\]?\s+/, '').replace(/\s+/g, ' ');
  if (!line || /^(?:>|["“]|status:)|⚠|\b(?:errors?|fail(?:ed|ure)?|exception|retry\w*|waiting|insufficient|denied|timeout|HTTP|not|unable)\b|报错|失败|错误|等待|重试|不足|未通过/i.test(line)) return;
  if (!/\b(?:compiled|completed|passed|built|implemented|fixed|committed|verified|finished|commit=[a-f0-9]{7,40})\b|已完成|通过|已提交|已修复|已验证|^\d+\/\d+\b/i.test(line)) return;
  return { contentHash: createHash('sha256').update(line).digest('hex') };
}

/** Hash bounded output, never persist terminal text, polling timestamps or opaque page cursors. */
export async function sampleWorker(orca: WorkerObserver, dispatchId: string, row: OrcaRecord) {
  const output = await orca.readWorkerOutput?.(dispatchId, { limit: 40 });
  const messages = record(output?.transcript)?.messages ?? output?.transcript;
  // The concise CLI can render lastActivity as a changing age ("4m ago"). Only hash absolute timestamps.
  const activityTime = typeof row.lastActivity === 'number' || /^\d{4}-\d\d-\d\dT/.test(string(row.lastActivity) ?? '')
    ? row.lastActivity : undefined;
  const fingerprint = createHash('sha256').update(JSON.stringify([dispatchId, row.state, row.stage, row.status,
    row.activity, waitingForHuman(row), activityTime, row.progressUpdatedAt,
    row.terminalState, row.lastActivityAt, row.lastActiveAt, row.lastOutputAt, output?.text, messages])).digest('hex');
  // Match a provider diagnostic, never a rate limit mentioned in the task brief or a tool result.
  const last = Array.isArray(messages) ? record(messages.at(-1)) : undefined;
  const diagnostic = (last?.role === 'assistant' || last?.role === 'system') && Array.isArray(last.blocks)
    ? last.blocks.map((block) => string(record(block)?.text) ?? '').join('\n') : output?.text ?? '';
  const tail = diagnostic.trim().split(/\r?\n/).at(-1) ?? '';
  const rateLimited = /^[⎿❯⚠!✻]*\s*(?:API Error:\s*429\b|HTTP(?:\/\d(?:\.\d)?)? 429\b|429 Too Many Requests\b)/i.test(tail);
  // Structured Orca chats surface provider retries as system blocks.
  const http = /^(?:Last error:\s*)?(?:API Error:\s*|HTTP(?:\/\d(?:\.\d)?)?\s+)(401|403|429|50[0234])\b/i.exec(tail);
  // Do not fall back to a terminal echo for a user prompt or tool result.
  let evidence: WorkerDiagnostic | undefined;
  if (!last) evidence = progressEvidence(output?.text ?? '');
  else if ((last.role === 'assistant' || last.role === 'system') && Array.isArray(last.blocks)) {
    const blocks = last.blocks.map(record).filter((block) => !block?.type || block.type === 'text');
    evidence = progressEvidence(blocks.map((block) => string(block?.text) ?? '').join('\n'));
  }
  return { fingerprint, rateLimited: rateLimited || http?.[1] === '429', httpStatus: http ? Number(http[1]) : undefined, evidence };
}
