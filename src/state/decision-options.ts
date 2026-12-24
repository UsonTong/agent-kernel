import type { Ledger } from '../ledger/ledger.js';

export const OPTION_REREVIEW = '重跑审查';
export const OPTION_REWORK = '再派一轮返工';
export const OPTION_FAIL = '结案为失败';
export const OPTION_RETRY_LOST = '继续重试（清零失联计数）';
export const OPTION_PAUSE = '暂停任务';
export const reconcileLostCard = 'reconcile_lost_circuit';
export const OPTION_REDELIVER = '重试交付';
export const OPTION_DELIVER_PENDING = '交付到原仓库，标注待项目经理在 Windows 补验';
export const environmentCard = 'verification_environment_failed';
export const pendingExternalCard = 'verification_external_pending';

export const choiceDecisionKinds = ['verification_failed', 'circuit_tripped', 'dispatch_failed', 'delivery_failed',
  environmentCard, pendingExternalCard, reconcileLostCard];

const destructive = /失败|取消|fail|cancel/i;
const separator = /^[\s。.!！:：,，;；(（]/;
const alternative = /^(?:或|还是|\/|\bor\b)/i;

export function parseDecisionOption(options: readonly string[], answer: string): { option: string; guidance?: string } | undefined {
  const text = answer.trim();
  if (options.includes(text)) return { option: text };
  if (/^[1-9]\d*$/.test(text)) {
    const option = options[Number(text) - 1];
    return option === undefined ? undefined : { option };
  }
  const prefixes = options.filter((option) => text.startsWith(option) && separator.test(text.slice(option.length)));
  const option = prefixes.length === 1 ? prefixes[0] : undefined;
  if (!option || destructive.test(option)) return undefined;
  const guidance = text.slice(option.length).replace(/^[\s。.!！:：,，;；]+/, '');
  if (alternative.test(guidance) || options.some((other) => other !== option
    && (guidance === other || (guidance.startsWith(other) && separator.test(guidance.slice(other.length)))))) return undefined;
  return guidance ? { option, guidance } : { option };
}

const prompt = '请回复一个选项的完整原文或编号。结案或取消时请只回复选项原文或编号。';

/** Preserve the card for a fresh answer, including older answers awaiting processing. */
export function recordUnparsedDecision(ledger: Ledger, id: string, taskId: string | null, answer: string, now: number): void {
  ledger.db.prepare(`UPDATE decision_cards SET status='open', answer_text=NULL, answered_at=NULL,
    question=CASE WHEN instr(question,?)=0 THEN question || char(10) || ? ELSE question END WHERE id=?`).run(prompt, prompt, id);
  ledger.appendEvent({ ts: now, entityType: 'decision', entityId: id, taskId, eventType: 'decision.unparsed', payload: { answer } });
}
