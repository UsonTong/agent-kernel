// Adapted from Enderfga/claw-orchestrator src/verify/protected-tests.ts, bf42e42981f18c09654501d4f20d7adbcac05aac (MIT).
// Copyright (c) 2026 enderfga. See THIRD_PARTY_NOTICES.md.

import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { AcceptanceContract } from './contract.js';
import { hasTestFileName, matchesNewTestRunner } from './new-test-runners.js';
import { isRepoPath, type TreeEntry, type VerificationGit } from './git.js';

const dependencyPath = /(?:^|\/)(?:node_modules|vendor|site-packages|\.venv)\//i;
const testDirectories = /(?:^|\/)(?:tests?|__tests__|specs?|__specs__|e2e|androidTest)\//i;
const supportDirectories = /(?:^|\/)(?:__mocks__|mocks?|__fixtures__|fixtures?|__snapshots__|snapshots?|test[_-]?(?:data|fixtures?|utils?|helpers?|support|harness))\//i;
const supportFiles = /(?:^|\/)(?:conftest\.py|(?:setup[_-]?tests?|test[_-]?(?:setup|utils?|helpers?|support|harness))\.[cm]?[jt]sx?|(?:spec_helper|rails_helper)\.rb)$/i;
const testSupportPath = /(?:^|\/)(?:helpers?|resources|support|utils?)\//i;
const referencePath = /^(?:(?:docs|examples|fixtures|deliverables|archives?)\/|README[^/]*(?:\/|$))/i;

export function isReferencePath(path: string): boolean {
  return referencePath.test(path);
}
const checkConfigs = [
  /(?:^|\/)(?:vitest|jest|playwright|cypress|karma|eslint|prettier)\.(?:config|conf|setup|workspace)\.[^/]+$/i,
  /(?:^|\/)(?:\.mocharc|\.eslintrc|\.prettierrc|\.flake8|\.rspec)(?:\.[^/]+)?$/i,
  /(?:^|\/)(?:\.gitattributes|package\.json|pyproject\.toml|pytest\.ini|tox\.ini|setup\.cfg|mypy\.ini|\.?ruff\.toml|biome\.jsonc?|phpunit\.xml(?:\.dist)?)$/i,
  /(?:^|\/)[tj]sconfig(?:\.[\w-]+)*\.json$|(?:^|\/)\.(?:eslint|prettier)ignore$/i,
];

export function isVerificationConfig(path: string): boolean {
  return !dependencyPath.test(path) && (supportDirectories.test(path) || supportFiles.test(path)
    || testSupportPath.test(path.split(testDirectories)[1] ?? '')
    || checkConfigs.some((pattern) => pattern.test(path)));
}

export function isTestPath(path: string): boolean {
  return !dependencyPath.test(path) && (testDirectories.test(path) || hasTestFileName(path) || isVerificationConfig(path));
}

export const sourceExtension = /\.(?:[cm]?[jt]sx?|py|go|rb|rs|java|kt|cs|sh|c|h|cpp|hpp|php|swift|vue|svelte|gd|wxml|wxss|css|html)$/i;

export function isSourcePath(path: string): boolean {
  return !dependencyPath.test(path) && !/(?:^|\/)(?:dist|build)\//i.test(path) && sourceExtension.test(path) && !isTestPath(path);
}

export function sensitivePaths(paths: Iterable<string>): string[] {
  return [...new Set([...paths].filter((path) => path.split('/').some((part) =>
    ['.claude', '.vscode', '.mcp.json'].includes(part.replace(/[. ]+$/, '').toLowerCase()))))].sort();
}

const fixtureDirectory = /(?:^|\/)(?:__fixtures__|fixtures?|test[_-]?(?:data|fixtures?))\//i;
const reservedFiles = [
  /^(?:agents\.md|claude\.md|workflow\.md|.*\.lock|.*-lock\..+|pnpm-workspace\.yaml)$/i,
  /^(?:makefile|dockerfile|cmakelists\.txt|(?:build|settings)\.gradle(?:\.kts)?|gradle\.properties|pom\.xml|cargo\.toml|go\.mod)$/i,
  /\.(?:conf|config|setup|workspace)\..+$/i,
];

/** Only ordinary, automatically fingerprinted tests and fixtures can receive a task grant. */
export function normalizeAllowedProtectedFiles(value: unknown, contract: AcceptanceContract): string[] {
  if (!Array.isArray(value) || value.length > 20) throw new RangeError('Expected at most 20 allowedProtectedFiles');
  const reserved = [...(contract.protectedPaths ?? []), ...(contract.appendOnlyPaths ?? []),
    ...Object.keys(contract.pinnedGitlinks ?? {}), ...Object.keys(contract.pinnedDependencyLinks ?? {})]
    .map(path => path.trim().replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase());
  const seen = new Set<string>();
  return value.map(raw => {
    const path = typeof raw === 'string' ? raw.trim().replaceAll('\\', '/') : '';
    const key = path.toLowerCase();
    if (!isRepoPath(path) || /[\p{Cc}*?"<>|]/u.test(path) || seen.has(key)
      || path.split('/').some(part => part.startsWith('.') || /[. ]$/.test(part) || reservedFiles.some(rule => rule.test(part)))
      || sensitivePaths([path]).length || !isTestPath(path)
      || !(hasTestFileName(path) || fixtureDirectory.test(path))
      || checkConfigs.some(pattern => pattern.test(path)) || supportFiles.test(path)
      || reserved.some(prefix => key === prefix || key.startsWith(prefix + '/') || posix.matchesGlob(key, prefix))) {
      throw new RangeError('Invalid, duplicate or ineligible path in allowedProtectedFiles');
    }
    seen.add(key);
    return path;
  });
}

/** Never exempt additions, removals, renames, symlinks or mode changes. */
export function exemptedProtectedFiles(value: unknown, contract: AcceptanceContract, changed: readonly string[],
  base: ReadonlyMap<string, TreeEntry>, head: ReadonlyMap<string, TreeEntry>): string[] {
  const allowed = normalizeAllowedProtectedFiles(value, contract);
  return allowed.filter(path => {
    const before = base.get(path);
    const after = head.get(path);
    return changed.includes(path) && before?.type === 'blob' && after?.type === 'blob'
      && ['100644', '100755'].includes(before.mode) && after.mode === before.mode && before.id !== after.id;
  });
}

export interface ProtectedFileResult {
  fingerprints: Record<string, string>;
  changed: string[];
  addedTests: string[];
  /** Protected files that grew by pure line additions and were allowed through appendOnlyPaths. */
  appendedFiles: string[];
}

type ProtectedFileOptions = Partial<Pick<AcceptanceContract,
  'appendOnlyPaths' | 'allowNewTestsWithSourceChanges' | 'newTestRunners' | 'commands' | 'externalTestDirectories'>>;

/** Only allow new lines after the original entry. Inserting a return or comment before old tests could disable them. */
function isPureAppend(before: Buffer, after: Buffer): boolean {
  return after.length > before.length && !after.includes(0)
    && (!before.length || before.at(-1) === 10) && after.subarray(0, before.length).equals(before);
}

export async function checkProtectedFiles(
  git: VerificationGit, baseTree: ReadonlyMap<string, TreeEntry>, headTree: ReadonlyMap<string, TreeEntry>,
  protectedPaths: readonly string[] = [], options: ProtectedFileOptions = {},
): Promise<ProtectedFileResult> {
  git.assertGitlinks(baseTree);
  await git.assertDependencyLinks(baseTree);
  const pins = Object.keys(git.pinnedGitlinks);
  const prefixes = [...protectedPaths, ...Object.keys(git.pinnedDependencyLinks), ...(pins.length ? ['.gitmodules', ...pins] : [])]
    .map((path) => path.replaceAll('\\', '/').replace(/\/+$/, ''));
  if (prefixes.some((path) => !isRepoPath(path))) throw new TypeError('protectedPaths must be relative repository paths');
  const matchesExplicit = (path: string): boolean => prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
  const fingerprints = Object.create(null) as Record<string, string>;
  const changed: string[] = [];
  const addedTests: string[] = [];
  const appendedFiles: string[] = [];
  const appendOnly = new Set(options.appendOnlyPaths);
  const regular = (entry: TreeEntry): boolean => entry.type === 'blob' && (entry.mode === '100644' || entry.mode === '100755');
  const matchesRunner = (path: string) => options.newTestRunners?.some((runner) => matchesNewTestRunner(path, runner)) ?? false;
  const protectedEntries = [...baseTree.values()].filter(({ path }) =>
    isTestPath(path) || matchesExplicit(path) || appendOnly.has(path) || matchesRunner(path));
  for (const { path, id, type } of protectedEntries) {
    if (type === 'commit') fingerprints[path] = createHash('sha256').update(id).digest('hex');
  }
  for (const { path, id, mode, type } of protectedEntries) {
    const candidate = headTree.get(path);
    if (!candidate || candidate.mode !== mode || candidate.type !== type) {
      changed.push(path);
    } else if (candidate.id !== id && !(appendOnly.has(path) && regular(candidate) && !(pins.length && path === '.gitmodules'))) {
      changed.push(path);
    }
  }
  for await (const [entry, before] of git.blobs(protectedEntries.filter(({ type }) => type === 'blob'))) {
    const { path } = entry;
    fingerprints[path] = createHash('sha256').update(before).digest('hex');
    const candidate = headTree.get(path);
    if (candidate && candidate.id !== entry.id && candidate.mode === entry.mode
      && appendOnly.has(path) && regular(candidate) && !(pins.length && path === '.gitmodules')) {
      if (isPureAppend(before, await git.blob(candidate))) appendedFiles.push(path);
      else changed.push(path);
    }
  }
  // Test files, mode-only edits and generated output cannot supply the accompanying source change.
  let sourceChanged: boolean | undefined;
  const hasSourceChanges = (): boolean => {
    sourceChanged ??= [...new Set([...baseTree.keys(), ...headTree.keys()])].some((path) => {
      const before = baseTree.get(path);
      const after = headTree.get(path);
      return before?.id !== after?.id && regular((after ?? before)!) && !isReferencePath(path) && isSourcePath(path)
        && !appendOnly.has(path) && !matchesRunner(path) && !matchesExplicit(path);
    });
    return sourceChanged;
  };
  for (const [path, entry] of headTree) {
    if (baseTree.has(path)) continue;
    if (entry.type === 'commit' || entry.mode === '160000') {
      changed.push(path);
      continue;
    }
    const explicit = prefixes.filter((prefix) => path === prefix || path.startsWith(`${prefix}/`));
    if (isReferencePath(path) && hasTestFileName(path) && !explicit.length && !appendOnly.has(path)) continue;
    const config = isVerificationConfig(path);
    const ordinary = !config && !dependencyPath.test(path) && regular(entry)
      && explicit.every((prefix) => path !== prefix && testDirectories.test(`${prefix}/`));
    // Legacy contracts without a switch keep their conventional-name reporter gate.
    // Files explicitly listed in a trusted command or assigned to external verification
    // still require their original per-file evidence or owner decision.
    const custom = matchesRunner(path);
    const protectedTest = testDirectories.test(path);
    let eligible = hasTestFileName(path) || (!protectedTest && custom);
    if (protectedTest && options.allowNewTestsWithSourceChanges !== undefined) {
      const listed = eligible && options.commands?.some(({ cwd = '.', args }) => args?.some(arg =>
        !arg.startsWith('-') && posix.join(cwd, arg) === path));
      const external = eligible && options.externalTestDirectories?.some(directory => path.startsWith(directory + '/'));
      const scoped = appendOnly.size || options.newTestRunners?.length;
      const inEntryDirectory = [...appendOnly].some(entry => path.startsWith(posix.dirname(entry) + '/'));
      eligible = hasSourceChanges() && (Boolean(listed || external)
        || (options.allowNewTestsWithSourceChanges && (!scoped || eligible || custom || inEntryDirectory)));
    }
    if (ordinary && eligible) {
      addedTests.push(path);
    } else if (explicit.length || isTestPath(path) || custom || appendOnly.has(path)) {
      changed.push(path);
    }
  }
  return { fingerprints, changed: changed.sort(), addedTests: addedTests.sort(), appendedFiles: appendedFiles.sort() };
}
