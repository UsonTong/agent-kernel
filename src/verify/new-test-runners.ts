import { posix } from 'node:path';
import type { CommandEvidence, NewTestRunner, VerificationCommand } from './contract.js';
import { isRepoPath } from './git.js';
import { passedCommand } from './vitest-baseline.js';

const FILES_PLACEHOLDER = '{files}';

const testFiles = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]*\.py$|_test\.(?:py|go|rs)$|_spec\.rb$|Tests?\.(?:java|kt|cs)$/i;

export function hasTestFileName(path: string): boolean {
  return testFiles.test(path);
}

export function withEntryCoverage(commands: readonly VerificationCommand[], appendedEntries: readonly string[]) {
  return appendedEntries.length ? commands.map(command => ({ ...command, appendedEntries })) : commands;
}

type GeneratedCommand = VerificationCommand & { creditFiles: string[] };

function validNewTestPattern(pattern: unknown): pattern is string {
  if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > 500 || pattern !== pattern.trim()) return false;
  return isRepoPath(pattern);
}

const testDirectory = /^(?:src|tests?|__tests__|specs?|__specs__)$/i;

export function matchesNewTestRunner(file: string, runner: NewTestRunner): boolean {
  const normalize = (value: string) => {
    const normalized = value.replaceAll('\\', '/');
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const path = normalize(file);
  const pattern = normalize(runner.pattern);
  const cwd = normalize(runner.cwd ?? '.');
  if (cwd !== '.' && !path.startsWith(cwd + '/')) return false;
  if (posix.matchesGlob(path, pattern)) return true;
  const parts = pattern.split('/');
  const directory = parts.findIndex(part => testDirectory.test(part));
  const filename = parts.at(-1)!;
  if (directory < 0 || !filename.includes('*')) return false;
  const root = parts.slice(0, directory).join('/');
  if (!root || /[*?\[\]{}]/.test(root) || !path.startsWith(root + '/')) return false;
  const relative = path.slice(root.length + 1);
  const directories = relative.split('/').slice(0, -1);
  if (!testDirectory.test(directories[0] ?? '')) return false;
  // A broad pattern from a test-only directory must not classify ordinary source as tests.
  if (!hasTestFileName(relative) && !directories.some(part => testDirectory.test(part) && !/^src$/i.test(part))) return false;
  return posix.matchesGlob(posix.basename(relative), filename);
}

function relativeToCwd(file: string, cwd: string): string {
  const relative = cwd === '.' ? file : file.slice(cwd.length + 1);
  // A leading dash would be parsed as an option by the test runner.
  return relative.startsWith('-') ? `./${relative}` : relative;
}

/**
 * Builds one extra acceptance command per runner whose pattern matches at least one newly added file.
 * Only a standalone `{files}` argument is expanded, so candidate-controlled file names are never interpolated into a string.
 */
export function buildNewTestRunnerCommands(runners: readonly NewTestRunner[] | undefined, addedFiles: readonly string[]): GeneratedCommand[] {
  const commands: GeneratedCommand[] = [];
  for (const runner of runners ?? []) {
    const files = addedFiles.filter((path) => matchesNewTestRunner(path, runner)).sort();
    if (!files.length) continue;
    const cwd = (runner.cwd ?? '.').replaceAll('\\', '/');
    const relative = files.map((path) => relativeToCwd(path, cwd));
    const args = (runner.args ?? [FILES_PLACEHOLDER]).flatMap((arg) => arg === FILES_PLACEHOLDER ? relative : [arg]);
    commands.push({
      file: runner.file, args, cwd, ...(runner.timeoutMs === undefined ? {} : { timeoutMs: runner.timeoutMs }),
      creditFiles: files,
    });
  }
  return commands;
}

/** For custom runners without a reporter, a successful explicit invocation provides file evidence. Never override a structured report. */
export function creditNewTestRunners(commands: readonly GeneratedCommand[], evidence: readonly (CommandEvidence | undefined)[]): void {
  commands.forEach((command, index) => {
    const result = evidence[index];
    if (!result || result.skipped || result.testRun || !passedCommand(result)) return;
    // Supported JS runners must provide a per-file report.
    if (/\b(?:vitest|jest|pytest|unittest|python[0-9.]*)\b|--test\b|\b(?:pnpm|npm|yarn)\b[^\n;]*\btest\b/.test([command.file, ...(command.args ?? [])].join(' '))) return;
    result.passedTestFiles = [...new Set([...(result.passedTestFiles ?? []), ...command.creditFiles])].sort();
  });
}

/** Returns the normalized runner, or undefined when any field is invalid. */
export function validateNewTestRunner(value: Record<string, unknown>): NewTestRunner | undefined {
  const { file, args = [FILES_PLACEHOLDER], timeoutMs } = value;
  const normalize = (input: unknown) => typeof input === 'string' ? input.replaceAll('\\', '/') : input;
  const pattern = normalize(value.pattern);
  const cwd = normalize(value.cwd ?? '.');
  if (!validNewTestPattern(pattern) || typeof file !== 'string' || !file.trim() || file.length > 1000 || file.includes('\0')) return undefined;
  if (!Array.isArray(args) || args.length > 100 || args.some((arg) => typeof arg !== 'string' || arg.includes('\0') || arg.length > 4000)
    || !args.includes(FILES_PLACEHOLDER)) return undefined;
  if (typeof cwd !== 'string' || (cwd !== '.' && !isRepoPath(cwd))) return undefined;
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || (timeoutMs as number) < 1 || (timeoutMs as number) > 2_147_483_647)) return undefined;
  return { pattern, file, args: args as string[], cwd, ...(timeoutMs === undefined ? {} : { timeoutMs: timeoutMs as number }) };
}
