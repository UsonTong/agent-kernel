import { randomUUID } from 'node:crypto';
import type { JsonValue } from '../ledger/events.js';
import type { Ledger } from '../ledger/ledger.js';
import { writeTransaction } from '../ledger/transaction.js';
import { TaskStateMachine } from '../state/state-machine.js';
import type { parsePlan } from './protocol.js';

export const statuses = ['queued','planning','needs_clarification','planned','answered','failed','cancelled'];
export const requestFields = `id,project_id AS projectId,prompt,mode,status,round,max_rounds AS maxRounds,
  active_dispatch_id AS activeDispatchId,active_environment AS activeEnvironment,provider,model,
  decision_card_id AS decisionCardId,enqueued_task_ids_json AS enqueuedTaskIds,summary,error,
  created_at AS createdAt,updated_at AS updatedAt`;

export function requestRow(row: Record<string, unknown>) {
  return { ...row, id: String(row.id), status: String(row.status), round: Number(row.round),
    decisionCardId: row.decisionCardId as string | null, enqueuedTaskIds: JSON.parse(String(row.enqueuedTaskIds)) as string[] };
}

export function requestEvent(ledger: Ledger, id: string, now: number, eventType: string, payload: JsonValue, note?: string) {
  const row = ledger.db.prepare('SELECT project_id, fencing_token FROM plan_requests WHERE id=?').get(id)!;
  const event = ledger.appendEvent({ ts: now, entityType: 'request', entityId: id, fencingToken: Number(row.fencing_token),
    eventType, payload });
  if (note) ledger.db.prepare('INSERT INTO project_notes VALUES (?,?,?)').run(event.seq, row.project_id!, note);
}

export function resumeRequest(ledger: Ledger, cardId: string, answer: string, now: number) {
  const row = ledger.db.prepare(`UPDATE plan_requests SET status='queued',round=round+1,decision_card_id=NULL,updated_at=?
    WHERE decision_card_id=? AND status='needs_clarification' AND round<max_rounds RETURNING id,round`).get(now, cardId);
  if (!row) throw new Error('Inactive clarification');
  const card = ledger.db.prepare('SELECT question,options_json,recommended_option FROM decision_cards WHERE id=?').get(cardId)!;
  const options = JSON.parse(String(card.options_json)) as string[];
  const choice = answer.trim();
  const selected = /^(推荐|推荐选项|recommended)$/i.test(choice) ? String(card.recommended_option)
    : /^[1-3]$/.test(choice) ? options[Number(choice) - 1] ?? answer : answer;
  requestEvent(ledger, String(row.id), now, 'request.clarification_answered',
    { decisionCardId: cardId, question: String(card.question), answer: selected, round: Number(row.round) - 1 },
    row.id + ' · ' + card.question + ' ' + selected);
}

export type RequestLease = { id: string; projectId: string; token: number; owner: string; round: number; maxRounds: number;
  mode: string; prompt: string; provider: string; model?: string | null; environment: string; dispatch: string | null; run: string | null;
  workspace: string | null; base: string | null; updatedAt: number };

export function fenced<T>(ledger: Ledger, request: RequestLease, now: number, operation: () => T) {
  return writeTransaction(ledger.db, () => {
    if (!ledger.db.prepare(`SELECT 1 FROM plan_requests WHERE id=? AND status='planning'
      AND fencing_token=? AND lease_owner=? AND lease_expires_at>?`).get(request.id, request.token, request.owner, now)) return;
    return operation();
  });
}

export function settleRequest(ledger: Ledger, request: RequestLease, now: number, result: ReturnType<typeof parsePlan>) {
  const { id, projectId, round } = request;
  fenced(ledger, request, now, () => {
    if (result.action === 'clarify' && round >= request.maxRounds) throw new Error('Clarification round limit reached');
    if (request.mode === 'grill' && round === 1 && result.action !== 'clarify') throw new Error('Missing grill clarification');
    const { db } = ledger;
    const status = result.action === 'enqueue' ? 'planned' : result.action === 'answer' ? 'answered' : 'needs_clarification';
    const taskIds: string[] = [];
    let cardId = null;
    if (result.action === 'clarify') {
      cardId = randomUUID();
      db.prepare(`INSERT INTO decision_cards (id,project_id,kind,title,context_md,question,options_json,recommended_option,created_at)
        VALUES (?,?,'plan_clarification',?,?,?,?,?,?)`).run(cardId, projectId, '规划澄清 · ' + id, result.context, result.question,
          JSON.stringify(result.options), result.options[result.recommended - 1]!, now);
      ledger.appendEvent({ ts: now, entityType: 'decision', entityId: cardId, eventType: 'decision.opened',
        payload: { kind: 'plan_clarification', requestId: id, projectId, round } });
      requestEvent(ledger, id, now, 'request.clarification_requested', { decisionCardId: cardId, round, ...result });
    } else if (result.action === 'enqueue') {
      const state = new TaskStateMachine(ledger);
      for (const { title, ...spec } of result.tasks) {
        const taskId = randomUUID();
        state.enqueue({ id: taskId, projectId, title, spec: JSON.stringify(spec), priority: 0, maxRework: 2 }, now);
        taskIds.push(taskId);
      }
      requestEvent(ledger, id, now, 'request.planned', { round, summary: result.summary, stateNote: result.stateNote, enqueuedTaskIds: taskIds },
        id + ' · ' + result.stateNote + ' · 已入队 ' + taskIds.join(', '));
    } else requestEvent(ledger, id, now, 'request.answered', { round, summary: result.summary });
    db.prepare(`UPDATE plan_requests SET status=?,summary=?,decision_card_id=?,enqueued_task_ids_json=?,lease_owner=NULL,
      lease_expires_at=NULL,updated_at=? WHERE id=?`).run(status, result.action === 'clarify' ? null : result.summary, cardId,
        JSON.stringify(taskIds), now, id);
  });
}
