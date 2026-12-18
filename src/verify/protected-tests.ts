// Adapted from Enderfga/claw-orchestrator src/verify/protected-tests.ts, bf42e42981f18c09654501d4f20d7adbcac05aac (MIT).
// Copyright (c) 2026 enderfga. See THIRD_PARTY_NOTICES.md.

import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { AcceptanceContract } from './contract.js';
import { isRepoPath, type TreeEntry, type VerificationGit } from './git.js';

const dependencyPath = /(?:^|\/)(?:node_modules|vendor|site-packages|\.venv)\//i;
const testDirectories = /(?:^|\/)(?:tests?|__tests__|specs?|__specs__|e2e|androidTest)\//i;
const testFiles = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]*\.py$|_test\.(?:py|go|rs)$|_spec\.rb$|Tests?\.(?:java|kt|cs)$/i;
const supportDirectories = /(?:^|\/)(?:__mocks__|mocks?|__fixtures__|fixtures?|__snapshots__|snapshots?|test[_-]?(?:data|fixtures?|utils?|helpers?|support|harness))\//i;
const supportFiles = /(?:^|\/)(?:conftest\.py|(?:setup[_-]?tests?|test[_-]?(?:setup|utils?|helpers?|support|harness))\.[cm]?[jt]sx?|(?:spec_helper|rails_helper)\.rb)$/i;
const testSupportPath = /(?:^|\/)(?:helpers?|resources|support|utils?)\//i;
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
  return !dependencyPath.test(path) && (testDirectories.test(path) || testFiles.test(path) || isVerificationConfig(path));
}

export const sourceExtension = /\.(?:[cm]?[jt]sx?|py|go|rb|rs|java|kt|cs|sh|c|h|cpp|hpp|php|swift|vue|svelte|gd|wxml|wxss|css|html)$/i;

export function isSourcePath(path: string): boolean {
  return !dependencyPath.test(path) && !/(?:^|\/)(?:dist|build)\//i.test(path) && sourceExtension.test(path) && !isTestPath(path);
}

export function sensitivePaths(paths: Iterable<string>): string[] {
  return [...new Set([...paths].filter((path) => path.split('/').some((part) =>
    ['.claude', '.vscode', '.mcp.json'].includes(part.replace(/[. ]+$/, '').toLowerCase()))))].sort();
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

/** True when old is a line subsequence of new: every old line survives in order and only lines were inserted. */
function isPureAppend(before: Buffer, after: Buffer): boolean {
  if (after.length <= before.length || before.includes(0) || after.includes(0)) return false;
  const lineEnd = (buffer: Buffer, start: number) => {
    const newline = buffer.indexOf(10, start);
    return newline < 0 ? buffer.length : newline + 1;
  };
  let cursor = 0;
  let end = lineEnd(before, cursor);
  for (let start = 0; start < after.length && cursor < before.length;) {
    const next = lineEnd(after, start);
    if (before.subarray(cursor, end).equals(after.subarray(start, next))) {
      cursor = end;
      end = lineEnd(before, cursor);
    }
    start = next;
  }
  return cursor === before.length;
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
  const matchesRunner = (path: string) => options.newTestRunners?.some(({ pattern }) => posix.matchesGlob(path, pattern)) ?? false;
  for (const [path, entry] of baseTree) {
    if (!isTestPath(path) && !matchesExplicit(path) && !appendOnly.has(path) && !matchesRunner(path)) continue;
    const before = entry.type === 'commit' ? Buffer.from(entry.id) : await git.blob(entry);
    const fingerprint = createHash('sha256').update(before).digest('hex');
    fingerprints[path] = fingerprint;
    const candidate = headTree.get(path);
    if (!candidate || candidate.mode !== entry.mode || candidate.type !== entry.type) {
      changed.push(path);
    } else if (candidate.id !== entry.id) {
      if (appendOnly.has(path) && regular(entry) && !(pins.length && path === '.gitmodules')
        && isPureAppend(before, await git.blob(candidate))) appendedFiles.push(path);
      else changed.push(path);
    }
  }
  // Test files, mode-only edits and generated output cannot supply the accompanying source change.
  let sourceChanged: boolean | undefined;
  const hasSourceChanges = (): boolean => {
    sourceChanged ??= [...new Set([...baseTree.keys(), ...headTree.keys()])].some((path) => {
      const before = baseTree.get(path);
      const after = headTree.get(path);
      return before?.id !== after?.id && regular((after ?? before)!) && isSourcePath(path)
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
    const config = isVerificationConfig(path);
    const ordinary = !config && !dependencyPath.test(path) && regular(entry)
      && explicit.every((prefix) => path !== prefix && testDirectories.test(`${prefix}/`));
    // Legacy contracts without a switch keep their conventional-name reporter gate.
    // Files explicitly listed in a trusted command or assigned to external verification
    // still require their original per-file evidence or owner decision.
    const custom = matchesRunner(path);
    const protectedTest = testDirectories.test(path);
    let eligible = testFiles.test(path) || (!protectedTest && custom);
    if (protectedTest && options.allowNewTestsWithSourceChanges !== undefined) {
      const listed = eligible && options.commands?.some(({ cwd = '.', args }) => args?.some(arg =>
        !arg.startsWith('-') && posix.join(cwd, arg) === path));
      const external = eligible && options.externalTestDirectories?.some(directory => path.startsWith(directory + '/'));
      eligible = hasSourceChanges() && (options.allowNewTestsWithSourceChanges || Boolean(listed || external));
    }
    if (ordinary && eligible) {
      addedTests.push(path);
    } else if (explicit.length || isTestPath(path) || custom || appendOnly.has(path)) {
      changed.push(path);
    }
  }
  return { fingerprints, changed: changed.sort(), addedTests: addedTests.sort(), appendedFiles: appendedFiles.sort() };
}
