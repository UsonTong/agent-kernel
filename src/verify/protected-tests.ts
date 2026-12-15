// Adapted from Enderfga/claw-orchestrator src/verify/protected-tests.ts, bf42e42981f18c09654501d4f20d7adbcac05aac (MIT).
// Copyright (c) 2026 enderfga. See THIRD_PARTY_NOTICES.md.

import { createHash } from 'node:crypto';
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

export function sensitivePaths(paths: Iterable<string>): string[] {
  return [...new Set([...paths].filter((path) => path.split('/').some((part) =>
    ['.claude', '.vscode', '.mcp.json'].includes(part.replace(/[. ]+$/, '').toLowerCase()))))].sort();
}

export interface ProtectedFileResult {
  fingerprints: Record<string, string>;
  changed: string[];
  addedTests: string[];
}

export async function checkProtectedFiles(
  git: VerificationGit, baseTree: ReadonlyMap<string, TreeEntry>, headTree: ReadonlyMap<string, TreeEntry>,
  protectedPaths: readonly string[] = [],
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
  for (const [path, entry] of baseTree) {
    if (!isTestPath(path) && !matchesExplicit(path)) continue;
    const fingerprint = createHash('sha256').update(entry.type === 'commit' ? entry.id : await git.blob(entry)).digest('hex');
    fingerprints[path] = fingerprint;
    const candidate = headTree.get(path);
    if (!candidate || candidate.mode !== entry.mode || candidate.type !== entry.type || (candidate.id !== entry.id
      && (entry.type === 'commit' || createHash('sha256').update(await git.blob(candidate)).digest('hex') !== fingerprint))) {
      changed.push(path);
    }
  }
  for (const [path, entry] of headTree) {
    if (baseTree.has(path)) continue;
    if (entry.type === 'commit' || entry.mode === '160000') {
      changed.push(path);
      continue;
    }
    const explicit = prefixes.filter((prefix) => path === prefix || path.startsWith(`${prefix}/`));
    const config = isVerificationConfig(path);
    if (!config && !dependencyPath.test(path) && testFiles.test(path)
      && (entry.mode === '100644' || entry.mode === '100755')
      && explicit.every((prefix) => path !== prefix && testDirectories.test(`${prefix}/`))) {
      addedTests.push(path);
    } else if (explicit.length || isTestPath(path)) {
      changed.push(path);
    }
  }
  return { fingerprints, changed: changed.sort(), addedTests: addedTests.sort() };
}
