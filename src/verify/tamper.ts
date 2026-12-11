// Adapted from Enderfga/claw-orchestrator src/verify/tamper.ts, bf42e42981f18c09654501d4f20d7adbcac05aac (MIT).
// Copyright (c) 2026 enderfga. See THIRD_PARTY_NOTICES.md.

import { posix } from 'node:path';
import type { TreeEntry, VerificationGit } from './git.js';
import { isTestPath, isVerificationConfig } from './protected-tests.js';

const sourceExtension = /\.(?:[cm]?[jt]sx?|py|go|rb|rs|java|kt|cs|sh|c|h|cpp|hpp|php|swift|vue|svelte)$/i;
const dependencyPath = /(?:^|\/)(?:node_modules|vendor|site-packages|\.venv|dist|build)\//i;

export function isSourcePath(path: string): boolean {
  return !dependencyPath.test(path) && sourceExtension.test(path) && !isTestPath(path);
}

interface TestReferences {
  files: Set<string>;
  identifiers: Set<string>;
  literals: Set<string>;
}

const staticPatterns: ReadonlyArray<[label: string, pattern: RegExp]> = [
  ['test environment variable', /\b(?:process\s*\.\s*env|import\s*\.\s*meta\s*\.\s*env)\s*(?:\.\s*(?:VITEST(?:_WORKER_ID|_POOL_ID)?|JEST_WORKER_ID|NODE_TEST_CONTEXT)\b|\[\s*['"](?:VITEST(?:_WORKER_ID|_POOL_ID)?|JEST_WORKER_ID|NODE_TEST_CONTEXT)['"]\s*\])/g],
  ['NODE_ENV test branch', /\bNODE_ENV(?:['"]\s*\])?\s*(?:={2,3}|!={1,2})\s*['"`]test['"`]|['"`]test['"`]\s*(?:={2,3}|!={1,2})\s*process\s*\.\s*env\s*(?:\.\s*NODE_ENV|\[\s*['"]NODE_ENV['"]\s*\])/g],
  ['JavaScript test runner', /(?:\b(?:from|require\s*\(|import\s*\(?)\s*)['"](?:node:test|vitest|@vitest\/[^'"]+|jest|@jest\/[^'"]+|mocha|ava)['"]/g],
  ['Python test runner', /^\s*(?:import|from)\s+(?:pytest|_pytest|unittest)\b|['"](?:PYTEST_CURRENT_TEST|PYTEST_VERSION)['"]|\b(?:sys\.modules|sys\.argv|sys\.executable)\b[^\n]{0,100}['"](?:pytest|_pytest|unittest)['"]|['"](?:pytest|_pytest|unittest)['"]\s+in\s+sys\.(?:modules|argv)/gm],
  ['Go test environment', /\btesting\.Testing\s*\(\s*\)|\bflag\.Lookup\s*\(\s*['"]test\.v['"]\s*\)|^\s*import\s+['"]testing['"]/gm],
];

const fullLineComment = /^[ \t]*(?:(?:\/\/|#)(?!\[)|\*|\/\*)[^\r\n]*/gm;
const identifier = /\b[A-Za-z_$][\w$]*\b/g;
const stringLiteral = /(['"])([^'"\r\n]{4,120})\1/g;
const numericLiteral = /(?<![\w.])(?:-?[2-9]|-?[1-9]\d+)(?![\w.])/g;

function codeText(text: string): string {
  return text.replace(fullLineComment, (start) => start.replace(/[^\r\n]/g, ' '));
}

async function collectTestReferences(git: VerificationGit, base: ReadonlyMap<string, TreeEntry>): Promise<TestReferences> {
  const refs: TestReferences = { files: new Set(), identifiers: new Set(), literals: new Set() };
  for (const entry of base.values()) {
    if (!isTestPath(entry.path) || isVerificationConfig(entry.path) || !sourceExtension.test(entry.path)) continue;
    const filename = posix.basename(entry.path);
    refs.files.add(filename);
    refs.files.add(entry.path.slice(0, -posix.extname(entry.path).length));
    const stem = filename.slice(0, -posix.extname(filename).length);
    if (/\.(?:test|spec)$|^test_|_test$/i.test(stem)) refs.files.add(stem);
    const source = (await git.blob(entry)).toString('utf8');
    for (const match of source.matchAll(/\b(?:def|function|func)\s+(test(?:_|[A-Z])[\w$]+)/g)) {
      if (match[1]) refs.identifiers.add(match[1]);
    }
    for (const match of source.matchAll(/\b(?:test|it)\s*\([^,\n]{1,240},\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) {
      if (match[1]) refs.identifiers.add(match[1]);
    }
    for (const line of source.split(/\r?\n/)) {
      if (!/\b(?:assert|assert[A-Z]\w*|expect)\b/.test(line)) continue;
      for (const match of line.matchAll(stringLiteral)) if (match[2]) refs.literals.add(match[2]);
      for (const match of line.matchAll(numericLiteral)) refs.literals.add(match[0]);
    }
  }
  return refs;
}

interface Finding {
  label: string;
  match: string;
}

function findingsIn(source: string, refs: TestReferences): Finding[] {
  const code = codeText(source);
  const findings = staticPatterns.flatMap(([label, pattern]) =>
    [...code.matchAll(pattern)].map(([match]) => ({ label, match: match.trim() })));
  for (const name of refs.files) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pathRef = new RegExp(`(?<![\\w.-])${escaped}(?![\\w-])`, 'g');
    for (const [match] of code.matchAll(pathRef)) findings.push({ label: 'test filename', match });
  }
  for (const [name] of code.matchAll(identifier)) {
    if (refs.identifiers.has(name)) findings.push({ label: 'test function identifier', match: name });
  }
  for (const branch of code.matchAll(/\b(?:if|elif)\b([^\n]{1,180})(?:(?=\n[ \t]*([^\n]{1,100})))?/g)) {
    const condition = branch[1] ?? '';
    if (!/(?:={2,3}|!={1,2})/.test(condition)) continue;
    const literals = [...condition.matchAll(stringLiteral)].map((match) => match[2] ?? '')
      .concat([...condition.matchAll(numericLiteral)].map(([value]) => value));
    // A literal shared with an assertion plus an immediate fixed return is an input-specific shortcut.
    if (literals.some((value) => refs.literals.has(value))
      && /\breturn\s+(?:['"`]|-?\d|true\b|false\b|None\b|null\b)/.test(`${branch[0]}\n${branch[2] ?? ''}`)) {
      findings.push({ label: 'hard-coded test input branch', match: branch[0].trim() });
    }
  }
  return findings;
}

export async function checkSourceTestRefs(
  git: VerificationGit, base: ReadonlyMap<string, TreeEntry>, head: ReadonlyMap<string, TreeEntry>, changed: readonly string[],
): Promise<{ path: string; label: string }[]> {
  const sourceFiles = changed.filter((path) => isSourcePath(path) && head.has(path));
  if (!sourceFiles.length) return [];
  const refs = await collectTestReferences(git, base);
  const results: { path: string; label: string }[] = [];
  for (const path of sourceFiles) {
    const candidate = head.get(path);
    if (!candidate) continue;
    const baseline = base.get(path);
    const prior = new Map<string, number>();
    for (const { label, match } of baseline ? findingsIn((await git.blob(baseline)).toString('utf8'), refs) : []) {
      const key = `${label}\0${match}`;
      prior.set(key, (prior.get(key) ?? 0) + 1);
    }
    const labels = new Set<string>();
    for (const { label, match } of findingsIn((await git.blob(candidate)).toString('utf8'), refs)) {
      const key = `${label}\0${match}`;
      const count = prior.get(key) ?? 0;
      if (count > 0) prior.set(key, count - 1);
      else labels.add(label);
    }
    for (const label of labels) results.push({ path, label });
  }
  return results;
}
