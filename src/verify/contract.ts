// Adapted from Enderfga/claw-orchestrator src/verify/contract.ts, bf42e42981f18c09654501d4f20d7adbcac05aac (MIT).
// Copyright (c) 2026 enderfga. See THIRD_PARTY_NOTICES.md.

import type { ProcessRegistry } from '../control/process-registry.js';
import type { Ledger } from '../ledger/ledger.js';
import type { BlastRadius } from '../policy/blast-radius.js';
import type { AuditedFinding, PreviousReview, ReviewFinding, ReviewStats } from './review.js';
import type { KernelPolicy } from '../policy/policy.js';
import type { Verdict } from '../state/state-machine.js';
import type { WorkflowMode } from '../v2/workflow-modes.js';

export const VERIFY_PROFILES = ['standard', 'fast'] as const;
export type VerifyProfile = (typeof VERIFY_PROFILES)[number];

export interface VerificationCommand {
  vitestTmpfs?: boolean;
  file: string;
  args?: readonly string[];
  fastArgs?: readonly string[];
  /** Resolved by the kernel for direct Vitest changed runs, never read from contract input. */
  vitestSelection?: { base: string; head: string; requiredFiles: readonly string[] };
  cwd?: string;
  timeoutMs?: number;
  knownVitestFailures?: readonly TestIdentity[];
  nodeTestBaseline?: { directory: string; failures: readonly TestIdentity[] };
  /** Repository-relative Gradle/JUnit report directory and roots for conventional fully qualified test classes. */
  junitTestReport?: { directory: string; sourceDirectories: readonly string[] };
  continueAfterFailure?: boolean;
  /** Optional repository-relative path prefixes; when set, runs only if diff or new tests touch a matching path (unless forced full). */
  whenPaths?: readonly string[];
  /** Full-suite command reserved for v2_guarded and baseline verification. */
  guardedOnly?: boolean;
  /** Adjacent commands sharing the same parallelGroup run with bounded concurrency while preserving contract order. */
  parallelGroup?: string;
}

/** Runs only when the candidate adds files matching `pattern`; `{files}` expands to those files' paths relative to `cwd`. */
export interface NewTestRunner {
  /** Repository-relative glob (`*`, `**`, `?`) matched against newly added file paths. */
  pattern: string;
  file: string;
  args?: readonly string[];
  cwd?: string;
  timeoutMs?: number;
}

export type TestIdentity = { file: string; title: string };

/** The kernel supplies this contract from trusted project configuration. */
export interface AcceptanceContract {
  commands: readonly VerificationCommand[];
  /** Legacy protected paths: softened in V2 into riskPaths escalation (never hard-blocks edits). */
  protectedPaths?: readonly string[];
  /** Project-level risk path prefixes/keywords that escalate verification to strict V2 review. */
  riskPaths?: readonly string[];
  /** Offline gitlinks exported as empty directories, keyed by exact repository path. */
  pinnedGitlinks?: Readonly<Record<string, string>>;
  /** Exact dependency symlink paths and raw relative targets in the trusted baseline. */
  pinnedDependencyLinks?: Readonly<Record<string, string>>;
  /**
   * When true and the candidate also changes source files, new files added inside test directories pass protected_files
   * (modifying or deleting existing tests, test configuration and support setup files is still rejected).
   */
  allowNewTestsWithSourceChanges?: boolean;
  /** Protected files that may only grow: a candidate diff with added lines and no removed or changed lines passes protected_files. */
  appendOnlyPaths?: readonly string[];
  /** Extra acceptance commands run for newly added files matching a pattern; their success credits those files as passing. */
  newTestRunners?: readonly NewTestRunner[];
  externalVerification?: readonly string[];
  /** Test sources covered only by the project manager's external acceptance run. */
  externalTestDirectories?: readonly string[];
  /** Optional path prefixes that force all scoped commands to run when modified. */
  alwaysFullPaths?: readonly string[];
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
  testRun?: { failures: TestIdentity[]; executed: number; passed: boolean; reason?: string; partial?: boolean };
  passedTestFiles?: string[];
  incompleteTestFiles?: string[];
  skipped?: boolean;
  skipReason?: string;
};

export type ReviewEvidence = Partial<ReviewStats & Pick<BlastRadius, 'reviewDepth'>> & {
  findings?: AuditedFinding[];
  repeats?: number;
  oscillationDetected?: boolean;
  diffBaseCommit?: string;
  status: 'approved' | 'rejected' | 'unavailable' | 'not_run';
  authorProvider: string;
  reviewerProvider: string;
  summary?: string;
};

export type ReviewMode = 'fast' | 'standard' | 'strict_v2';

export type VerificationEvidence = Partial<BlastRadius & ReviewStats> & {
  baseCommit: string;
  headCommit: string;
  checks: VerificationCheck[];
  protectedFingerprints: Record<string, string>;
  exemptedProtectedFiles?: string[];
  commands: CommandEvidence[];
  review: ReviewEvidence;
  externalVerification?: string[];
  pendingExternalTests?: string[];
  fastPath?: 'docs_only' | 'read_only';
  verifyProfile?: VerifyProfile;
  workflowMode?: WorkflowMode;
  effectiveWorkflowMode?: WorkflowMode;
  reviewMode?: ReviewMode;
  escalatedByRiskPaths?: string[];
  scaleThresholdExceeded?: boolean;
  escalationReasons?: string[];
  tamperGateRetired?: boolean;
  cleanupError?: string;
};

export interface VerificationResult {
  verdict: Verdict;
  evidence: VerificationEvidence;
}

export function canDeliverPendingExternalTests(evidence: VerificationEvidence): boolean {
  const fastBypassAllowed = (evidence.reviewDepth ? evidence.reviewDepth === 'bypass' : evidence.verifyProfile === 'fast')
    && evidence.reviewMode !== 'strict_v2'
    && (evidence.escalatedByRiskPaths?.length ?? 0) === 0;
  return (evidence.review.status === 'approved' || fastBypassAllowed)
    && (evidence.pendingExternalTests?.length ?? 0) > 0
    && verificationCheckIds.every((id) => evidence.checks.find((check) => check.id === id)?.status === 'passed');
}

export interface CrossModelReviewRequest {
  readonly authorProvider: string;
  readonly reviewerProvider: string;
  readonly diff: string;
  readonly previousReview?: PreviousReview;
  readonly evidence: Readonly<VerificationEvidence>;
}

export interface CrossModelReviewResult {
  findings?: ReviewFinding[];
  decision: 'approve' | 'reject' | 'unavailable';
  summary?: string;
}

/** The reviewer receives the diff and evidence without a working-directory or mutation interface. */
export type CrossModelReviewer = (request: CrossModelReviewRequest) => CrossModelReviewResult | Promise<CrossModelReviewResult>;

export interface VerifyCommitRequest {
  repoPath: string;
  allowedProtectedFiles?: readonly string[];
  /** Registered project checkout, supplied by the kernel independently of the worker checkout. */
  trustedDependencyRepo?: string;
  baseCommit: string;
  headCommit: string;
  contract: AcceptanceContract;
  authorProvider: string;
  reviewerProvider: string;
  /** Optional project identifier for project-level policy riskPaths lookup. */
  projectId?: string;
  /** Optional policy snapshot used for riskPaths escalation. */
  policy?: KernelPolicy;
  /** Opt-in emergency fallback when no distinct cross-model reviewer is available. Defaults to false. */
  allowSameProviderReview?: boolean;
  forceFullVerify?: boolean;
  previousReview?: PreviousReview;
  /** Requested profile. The committed change determines the effective profile and review depth. */
  verifyProfile?: VerifyProfile;
  waveRole?: 'intermediate' | 'join';
  express?: boolean;
  isExpressPriority?: () => boolean;
  priority?: number;
  /** The caller verified the task worktree is clean at the submitted baseline. */
  cleanReadOnlySubmission?: boolean;
  /** Optional V2 three-tier workflow mode ('v0_direct' | 'v1_standard' | 'v2_guarded'). */
  workflowMode?: WorkflowMode;
  /** Opt-in legacy regex tamper check (retired and disabled by default in V2). */
  enableLegacyTamperCheck?: boolean;
  /** Optional process registry + taskId so running verification subprocesses can be force-stopped on cancel/steer. */
  processRegistry?: ProcessRegistry;
  taskId?: string;
  signal?: AbortSignal;
  /** Optional ledger for side-channel verify step telemetry (zero model calls/tokens). */
  ledger?: Pick<Ledger, 'db'>;
  executionId?: string;
  attempt?: number;
  onTelemetryError?: (error: unknown) => void;
  reviewer?: CrossModelReviewer;
  executeClean?: (head: string, commands: readonly VerificationCommand[], addedTests: readonly string[],
    dependencySnapshotBase?: string) => Promise<CommandEvidence[]>;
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
