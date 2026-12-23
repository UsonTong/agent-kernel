import { posix } from 'node:path';
import type { CommandEvidence, NewTestRunner, VerificationCommand } from './contract.js';
import { isRepoPath } from './git.js';
import { passedCommand } from './vitest-baseline.js';

const FILES_PLACEHOLDER = '{files}';

export function withEntryCoverage(commands: readonly VerificationCommand[], appendedEntries: readonly string[]) {
  return appendedEntries.length ? commands.map(command => ({ ...command, appendedEntries })) : commands;
}

type GeneratedCommand = VerificationCommand & { creditFiles: string[] };

function validNewTestPattern(pattern: unknown): pattern is string {
  if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > 500 || pattern !== pattern.trim()) return false;
  return isRepoPath(pattern);
}

function relativeToCwd(file: string, cwd: string): string {
  const relative = cwd === '.' ? file : posix.relative(cwd, file);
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
    const files = addedFiles.filter((path) => posix.matchesGlob(path, runner.pattern)).sort();
    if (!files.length) continue;
    const cwd = runner.cwd ?? '.';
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
    if (/\b(?:vitest|jest)\b|--test\b|\b(?:pnpm|npm|yarn)\b[^\n;]*\btest\b/.test([command.file, ...(command.args ?? [])].join(' '))) return;
    result.passedTestFiles = [...new Set([...(result.passedTestFiles ?? []), ...command.creditFiles])].sort();
  });
}

/** Returns the normalized runner, or undefined when any field is invalid. */
export function validateNewTestRunner(value: Record<string, unknown>): NewTestRunner | undefined {
  const { pattern, file, args = [FILES_PLACEHOLDER], cwd = '.', timeoutMs } = value;
  if (!validNewTestPattern(pattern) || typeof file !== 'string' || !file.trim() || file.length > 1000 || file.includes('\0')) return undefined;
  if (!Array.isArray(args) || args.length > 100 || args.some((arg) => typeof arg !== 'string' || arg.includes('\0') || arg.length > 4000)
    || !args.includes(FILES_PLACEHOLDER)) return undefined;
  if (typeof cwd !== 'string' || (cwd !== '.' && !isRepoPath(cwd))) return undefined;
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || (timeoutMs as number) < 1 || (timeoutMs as number) > 2_147_483_647)) return undefined;
  return { pattern, file, args: args as string[], cwd, ...(timeoutMs === undefined ? {} : { timeoutMs: timeoutMs as number }) };
}
