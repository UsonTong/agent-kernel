import { posix } from 'node:path';
import { z } from 'zod';
import { DEFAULT_POLICY, REVIEW_CATEGORIES, type KernelPolicy } from '../policy/policy.js';
import type { CrossModelReviewResult, VerificationEvidence } from './contract.js';

const severityLevels = {
  P0: 'P0', P1: 'P1', P2: 'P2', CRITICAL: 'P0', HIGH: 'P1', MEDIUM: 'P2', LOW: 'P2', INFO: 'P2',
} as const;
const optionalText = z.string().nullable().transform(value => value ?? undefined).optional();
const findingSchema = z.object({
  severity: z.string().trim().toUpperCase().pipe(z.enum(Object.keys(severityLevels) as (keyof typeof severityLevels)[])),
  category: z.string().trim().toLowerCase().pipe(z.enum(REVIEW_CATEGORIES)),
  file: optionalText,
  line: z.int().positive().nullable().transform(value => value ?? undefined).optional(),
  summary: z.string().trim(),
  evidence: optionalText,
  fix: optionalText,
});
export type ReviewFinding = z.infer<typeof findingSchema>;
export type AuditedFinding = {
  category: ReviewFinding['category'];
  summary: string;
  file?: string;
  line?: number;
  evidence?: string;
  fix?: string;
  severity: 'P0' | 'P1' | 'P2';
  downgradedFrom?: ReviewFinding['severity'];
  ceilingApplied?: true;
};
export type ReviewStats = {
  rawVerdict: CrossModelReviewResult['decision'] | null;
  effectiveVerdict: CrossModelReviewResult['decision'] | null;
  blockingCount: number;
  advisoryCount: number;
  ceilingDowngradedCount: number;
  reviewBypassReason: string | null;
};

export function emptyReviewStats(reason: string | null = null): ReviewStats {
  return { rawVerdict: null, effectiveVerdict: null, blockingCount: 0, advisoryCount: 0,
    ceilingDowngradedCount: 0, reviewBypassReason: reason };
}

export function parseStructuredReview(body: string): CrossModelReviewResult | undefined {
  const json = body.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    // Surrounding prose is allowed only for a single, explicitly tagged JSON block.
    const parts = body.split('```');
    const block = parts[1]?.trim();
    if (parts.length !== 3 || !block || !/^json\b/i.test(block)) return undefined;
    try { parsed = JSON.parse(block.slice(4)); } catch { return undefined; }
  }
  const decision = typeof parsed?.verdict === 'string' ? parsed.verdict.trim().toLowerCase() : undefined;
  if (decision !== 'approve' && decision !== 'reject') return undefined;
  const summary = typeof parsed.summary === 'string' ? parsed.summary.slice(0, 8192) : '';
  const findings = findingSchema.array().safeParse(parsed.findings);
  if (!findings.success || typeof parsed.summary !== 'string') {
    return { decision: decision === 'reject' ? 'reject' : 'unavailable', summary: summary || 'Invalid structured review' };
  }
  return { decision, summary, findings: findings.data };
}

/** Only the kernel supplies audit fields. Invalid or legacy refusals cannot be converted into approvals. */
export function adjudicateReview(result: CrossModelReviewResult, policy = DEFAULT_POLICY.reviewPolicy) {
  const stats = { ...emptyReviewStats(), rawVerdict: result.decision, effectiveVerdict: result.decision };
  const parsed = findingSchema.array().safeParse(result.findings);
  if (!parsed.success || result.decision === 'unavailable') return { stats, findings: undefined };
  const findings: AuditedFinding[] = parsed.data.map(item => {
    const severity = severityLevels[item.severity];
    const advisory = policy.nonBlockingCategories.includes(item.category);
    const summary = !advisory && severity !== 'P2' && !item.summary ? item.evidence?.trim() ?? '' : item.summary;
    const fields = { category: item.category, summary,
      ...(item.file !== undefined ? { file: item.file } : {}),
      ...(item.line !== undefined ? { line: item.line } : {}),
      ...(item.evidence !== undefined ? { evidence: item.evidence } : {}),
      ...(item.fix !== undefined ? { fix: item.fix } : {}) };
    if (severity !== 'P2' && (advisory || !summary)) {
      stats.ceilingDowngradedCount++;
      return { ...fields, severity: 'P2', downgradedFrom: item.severity, ceilingApplied: true };
    }
    return { ...fields, severity };
  });
  stats.blockingCount = findings.filter(item => item.severity !== 'P2').length;
  stats.advisoryCount = findings.length - stats.blockingCount;
  // An empty refusal supplies no evidence that the objection was merely advisory.
  if (findings.length) stats.effectiveVerdict = stats.blockingCount ? 'reject' : 'approve';
  return { stats, findings };
}

export type PreviousReview = {
  headCommit: string;
  blockers: AuditedFinding[];
  summary: string;
  repeats: number;
};

export function previousRejection(evidence: Pick<VerificationEvidence, 'headCommit' | 'review'>): PreviousReview | undefined {
  if (evidence.review?.status !== 'rejected') return;
  return {
    headCommit: evidence.headCommit,
    blockers: evidence.review.findings?.filter(item => item.severity === 'P0' || item.severity === 'P1') ?? [],
    summary: evidence.review.summary ?? '',
    repeats: evidence.review.repeats ?? 1,
  };
}

function signatures(blockers: AuditedFinding[]): string | undefined {
  if (!blockers.length || blockers.some(item => item.severity !== 'P1')) return;
  const keys = blockers.map(item => {
    const file = posix.normalize((item.file ?? '').trim().replaceAll('\\', '/')).toLowerCase();
    const summary = item.summary.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim().replace(/[.。!！]+$/, '');
    return JSON.stringify([item.category, file, summary]);
  });
  return JSON.stringify([...new Set(keys)].sort());
}

export function reviewRepetition(findings: AuditedFinding[], previous: PreviousReview | undefined,
  policy: KernelPolicy['reviewPolicy']) {
  const key = signatures(findings.filter(item => item.severity !== 'P2'));
  if (!key) return {};
  const repeats = previous && key === signatures(previous.blockers) ? previous.repeats + 1 : 1;
  return { repeats, oscillationDetected: repeats >= policy.maxOscillationRepeats };
}

export function reviewTelemetry(evidence: VerificationEvidence) {
  if (!evidence.tier) return {};
  const { tier, effectiveVerifyProfile, reviewDepth, reasons, rawVerdict, effectiveVerdict, blockingCount,
    advisoryCount, ceilingDowngradedCount, reviewBypassReason } = evidence;
  return { tier, effectiveVerifyProfile: effectiveVerifyProfile ?? null, reviewDepth: reviewDepth ?? null, reasons: reasons ?? [],
    rawVerdict: rawVerdict ?? null, effectiveVerdict: effectiveVerdict ?? null, blockingCount: blockingCount ?? 0,
    advisoryCount: advisoryCount ?? 0, ceilingDowngradedCount: ceilingDowngradedCount ?? 0, reviewBypassReason: reviewBypassReason ?? null };
}
