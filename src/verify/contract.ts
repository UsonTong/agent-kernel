// Adapted from Enderfga/claw-orchestrator src/verify/contract.ts, bf42e42981f18c09654501d4f20d7adbcac05aac (MIT).
// Copyright (c) 2026 enderfga. See THIRD_PARTY_NOTICES.md.

import type { Verdict } from '../state/state-machine.js';

export interface VerificationCommand {
  vitestTmpfs?: boolean;
  file: string;
  args?: readonly string[];
  cwd?: string;
  timeoutMs?: number;
  knownVitestFailures?: readonly TestIdentity[];
  nodeTestBaseline?: { directory: string; failures: readonly TestIdentity[] };
  /** Repository-relative Gradle/JUnit report directory and roots for conventional fully qualified test classes. */
  junitTestReport?: { directory: string; sourceDirectories: readonly string[] };
  continueAfterFailure?: boolean;
}

export type TestIdentity = { file: string; title: string };

/** The kernel supplies this contract from trusted project configuration. */
export interface AcceptanceContract {
  commands: readonly VerificationCommand[];
  protectedPaths?: readonly string[];
  /** Offline gitlinks exported as empty directories, keyed by exact repository path. */
  pinnedGitlinks?: Readonly<Record<string, string>>;
  /** Exact dependency symlink paths and raw relative targets in the trusted baseline. */
  pinnedDependencyLinks?: Readonly<Record<string, string>>;
  allowNewTestsWithSourceChanges?: boolean;
  externalVerification?: readonly string[];
  /** Test sources covered only by the project manager's external acceptance run. */
  externalTestDirectories?: readonly string[];
}

export const verificationCheckIds = [
  'new_commit', 'sensitive_paths', 'protected_files', 'source_test_refs', 'clean_commands', 'cross_model_review',
] as const;
export type VerificationCheckId = typeof verificationCheckIds[number];

export type VerificationCheck = {
  id: VerificationCheckId;
  status: 'passed' | 'failed' | 'unverified' | 'not_run';
  detail: string;
  paths?: string[];
};

export type CommandEvidence = {
  file: string;
  args: string[];
  cwd: string;
  exitCode: number | null;
  timedOut: boolean;
  stdoutTail: string;
  stderrTail: string;
  error?: string;
  testRun?: { failures: TestIdentity[]; executed: number; passed: boolean; reason?: string };
  passedTestFiles?: string[];
  incompleteTestFiles?: string[];
};

export type ReviewEvidence = {
  status: 'approved' | 'rejected' | 'unavailable' | 'not_run';
  authorProvider: string;
  reviewerProvider: string;
  summary?: string;
};

export type VerificationEvidence = {
  baseCommit: string;
  headCommit: string;
  checks: VerificationCheck[];
  protectedFingerprints: Record<string, string>;
  commands: CommandEvidence[];
  review: ReviewEvidence;
  externalVerification?: string[];
  pendingExternalTests?: string[];
  cleanupError?: string;
};

export interface VerificationResult {
  verdict: Verdict;
  evidence: VerificationEvidence;
}

export function canDeliverPendingExternalTests(evidence: VerificationEvidence): boolean {
  return evidence.review.status === 'approved' && (evidence.pendingExternalTests?.length ?? 0) > 0
    && verificationCheckIds.every((id) => evidence.checks.find((check) => check.id === id)?.status === 'passed');
}

export interface CrossModelReviewRequest {
  readonly authorProvider: string;
  readonly reviewerProvider: string;
  readonly diff: string;
  readonly evidence: Readonly<VerificationEvidence>;
}

export interface CrossModelReviewResult {
  decision: 'approve' | 'reject' | 'unavailable';
  summary?: string;
}

/** The reviewer receives the diff and evidence without a working-directory or mutation interface. */
export type CrossModelReviewer = (request: CrossModelReviewRequest) => CrossModelReviewResult | Promise<CrossModelReviewResult>;

export interface VerifyCommitRequest {
  repoPath: string;
  baseCommit: string;
  headCommit: string;
  contract: AcceptanceContract;
  authorProvider: string;
  reviewerProvider: string;
  /** Opt-in emergency fallback when no distinct cross-model reviewer is available. Defaults to false. */
  allowSameProviderReview?: boolean;
  reviewer?: CrossModelReviewer;
  executeClean?: (head: string, commands: readonly VerificationCommand[], addedTests: readonly string[]) => Promise<CommandEvidence[]>;
  tempRoot?: string;
}

export type ReworkDecision = 'accepted' | 'rework' | 'escalate_needs_decision';

export function decideRework(verdict: Verdict, reworkCount: number, maxRework = 2): ReworkDecision {
  if (!Number.isSafeInteger(reworkCount) || reworkCount < 0 || !Number.isSafeInteger(maxRework) || maxRework < 0) {
    throw new RangeError('Rework counts must be non-negative safe integers');
  }
  if (verdict === 'verified') return 'accepted';
  return reworkCount < maxRework ? 'rework' : 'escalate_needs_decision';
}
