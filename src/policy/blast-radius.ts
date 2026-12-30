import type { WorkflowMode } from '../v2/workflow-modes.js';
import type { VerifyProfile } from '../verify/contract.js';
import { isRepoPath } from '../verify/git.js';
import { hasTestFileName } from '../verify/new-test-runners.js';
import { isReferencePath, isTestPath, sensitivePaths } from '../verify/protected-tests.js';
import { DEFAULT_POLICY, matchRiskPaths, microEnabled, type MatchRiskPathsOptions } from './policy.js';

export type ReviewDepth = 'bypass' | 'light' | 'full';
export type BlastRadius = {
  tier: 'L0_docs' | 'L1_micro' | 'L1_fast' | 'L2_full';
  effectiveVerifyProfile: VerifyProfile | 'docs_only';
  reviewDepth: ReviewDepth;
  reasons: string[];
};

export interface BlastRadiusInput extends MatchRiskPathsOptions {
  changedPaths: readonly string[];
  changedLines: number;
  alwaysFullPaths?: readonly string[];
  workflowMode?: WorkflowMode;
  waveRole?: 'intermediate' | 'join' | null;
  verifyProfile?: VerifyProfile;
  forceFullVerify?: boolean;
  protectedEdit?: boolean;
  allowDocsOnly?: boolean;
  allowMicro?: boolean;
  protectedPaths?: readonly string[];
  addedTests?: readonly string[];
}

const buildInput = /(?:^|\/)(?:package\.json|(?:pnpm|package)-lock\..+|pnpm-workspace\.ya?ml|npm-shrinkwrap\.json|\.npmrc|\.pnpmrc|\.yarnrc(?:\.yml)?|[^/]+\.lock|bun\.lockb|[tj]sconfig[^/]*\.json|(?:vite|webpack|rollup|babel|next)\.config\.[^/]+|makefile|dockerfile(?:\.[^/]+)?|cmakelists\.txt|(?:requirements|constraints)(?:-[^/]+)?\.txt|pyproject\.toml|pom\.xml|(?:build|settings)\.gradle(?:\.kts)?|gradle\.properties|go\.(?:mod|sum)|cargo\.toml)$/i;
const asset = /\.(?:png|jpe?g|svg|webp|gif|ico|avif|woff2?|ttf|pdf)$/i;

function nonRuntime(path: string): boolean {
  if (!isRepoPath(path) || path.split('/').some(part => part.startsWith('.')) || sensitivePaths([path]).length) return false;
  if (/(?:^|\/)(?:constraints|requirements)(?:-[^/]+)?\.txt$/i.test(path)) return false;
  if (isTestPath(path)) return isReferencePath(path) && hasTestFileName(path);
  return /\.(?:md|mdx|txt|rst|adoc)$/i.test(path) || asset.test(path);
}

export function classifyBlastRadius(input: BlastRadiusInput): BlastRadius {
  const { changedLines, policy = DEFAULT_POLICY } = input;
  const changedPaths = input.changedPaths.map(path => path.replaceAll('\\', '/').replace(/^\.\//, ''));
  const { enabled, maxFastFiles, maxFastLines } = policy.blastRadius;
  const reasons: string[] = [];
  if (input.forceFullVerify) reasons.push('forceFullVerify');
  if (input.protectedEdit) reasons.push('protected_edit');
  if (input.workflowMode === 'v2_guarded') reasons.push('v2_guarded');
  if (input.waveRole === 'join') reasons.push('join');
  if (matchRiskPaths(changedPaths, input).length) reasons.push('riskPaths');
  if (enabled) {
    if (!changedPaths.length || !Number.isSafeInteger(changedLines) || changedLines < 0) reasons.push('unknown_diff');
    if (changedPaths.length > maxFastFiles) reasons.push('maxFastFiles');
    if (changedLines > maxFastLines) reasons.push('maxFastLines');
    if (changedPaths.some(path => buildInput.test(path))) reasons.push('build_config');
    if (input.alwaysFullPaths?.some(raw => {
      const prefix = raw.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
      return prefix && changedPaths.some(path => path.toLowerCase() === prefix || path.toLowerCase().startsWith(prefix + '/'));
    })) reasons.push('alwaysFullPaths');
  }
  if (reasons.length) return { tier: 'L2_full', effectiveVerifyProfile: 'standard', reviewDepth: 'full', reasons };
  if (!enabled) {
    const fast = input.verifyProfile === 'fast';
    return { tier: 'L1_fast', effectiveVerifyProfile: fast ? 'fast' : 'standard',
      reviewDepth: fast ? 'bypass' : 'light', reasons: ['legacy_profile'] };
  }
  if (input.allowDocsOnly !== false && changedPaths.every(nonRuntime)) {
    return { tier: 'L0_docs', effectiveVerifyProfile: 'docs_only', reviewDepth: 'bypass', reasons: ['docs_only'] };
  }
  const { maxFiles, maxLines } = policy.microFast;
  if (input.allowMicro !== false && microEnabled(policy, input.projectId)
    && changedPaths.length <= maxFiles && changedLines <= maxLines
    && changedPaths.every(path => isRepoPath(path) && (!isTestPath(path) || input.addedTests?.includes(path)))
    && !matchRiskPaths(changedPaths, { ...input, excludePaths: [], ignoreTestPaths: false,
      contractRiskPaths: [...(input.contractRiskPaths ?? []), ...(input.protectedPaths ?? [])] }).length) {
    return { tier: 'L1_micro', effectiveVerifyProfile: 'fast', reviewDepth: 'bypass', reasons: ['micro_fast_policy'] };
  }
  const intermediate = input.waveRole === 'intermediate';
  return { tier: 'L1_fast', effectiveVerifyProfile: 'fast',
    reviewDepth: intermediate ? policy.reviewPolicy.intermediateDepth : policy.reviewPolicy.standaloneDepth,
    reasons: [input.verifyProfile === 'fast' ? 'requested_fast' : 'auto_fast', ...(intermediate ? ['intermediate'] : [])] };
}
