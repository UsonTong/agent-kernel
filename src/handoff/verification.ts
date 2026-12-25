import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import type { Verdict } from '../state/state-machine.js';
import type { AcceptanceContract, CommandEvidence, VerificationCheck, VerificationCommand, VerificationResult } from '../verify/contract.js';
import { isInside, VerificationGit } from '../verify/git.js';
import { buildNewTestRunnerCommands, creditNewTestRunners, withEntryCoverage } from '../verify/new-test-runners.js';
import { checkProtectedFiles, sensitivePaths } from '../verify/protected-tests.js';
import { enforceBashPipefail, missingTestDetail, missingTestFiles, resolveCommandArgs, runCleanCommands, verifyCommit } from '../verify/runner.js';
import { passedCommand } from '../verify/vitest-baseline.js';
import type { KernelGit } from './git.js';

function tail(text: string): string {
  return text.trimEnd().split(/\r?\n/).slice(-40).join('\n').slice(-8192);
}

export async function runTrustedCommand(git: KernelGit, root: string, command: VerificationCommand): Promise<CommandEvidence> {
  const cwd = command.cwd ?? '.';
  const args = [...(command.args ?? [])];
  const timeout = command.timeoutMs ?? 120_000;
  const base = { file: command.file, args, cwd, exitCode: null, timedOut: false, stdoutTail: '', stderrTail: '' };
  try {
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) throw new Error('Invalid command timeout');
    if (isAbsolute(cwd) || !isInside(root, resolve(root, cwd))) throw new Error('Command cwd is outside its worktree');
    const directory = await realpath(resolve(root, cwd));
    if (!isInside(await realpath(root), directory)) throw new Error('Command cwd resolves outside its worktree');
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|LANG|LC_\w+|TZ)$/i.test(name)));
    return await new Promise((complete) => {
      execFile(command.file, enforceBashPipefail(command.file, args), { cwd: directory, windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024,
        env: { ...env, HOME: git.directory, USERPROFILE: git.directory, TMPDIR: git.directory,
          TEMP: git.directory, TMP: git.directory, GIT_CONFIG_COUNT: '2',
          GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: git.hooksDir,
          GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false' },
      }, (error, stdout, stderr) => complete({ ...base,
        exitCode: error ? typeof error.code === 'number' ? error.code : null : 0,
        timedOut: error?.killed === true, stdoutTail: tail(stdout), stderrTail: tail(stderr),
        ...(error && typeof error.code !== 'number' ? { error: String(error.code ?? error.signal ?? 'process error') } : {}),
      }));
    });
  } catch (error) {
    return { ...base, error: error instanceof Error ? error.message : String(error) };
  }
}

const phaseChecks = ['new_commit', 'sensitive_paths', 'protected_files', 'source_test_refs', 'clean_commands', 'cross_model_review'] as const;

export async function verifyCheckpoint(git: KernelGit, repoPath: string, baseCommit: string, headCommit: string,
  contract: AcceptanceContract, authorProvider: string, allowedDependencyPaths: readonly string[] = []): Promise<VerificationResult> {
  if (baseCommit !== headCommit && allowedDependencyPaths.length === 0) {
    const result = await verifyCommit({ repoPath, baseCommit, headCommit, contract, authorProvider, reviewerProvider: '', tempRoot: git.directory });
    const { evidence } = result;
    evidence.protectedFingerprints = { ...evidence.protectedFingerprints };
    const review = evidence.checks.find(({ id }) => id === 'cross_model_review');
    if (review) Object.assign(review, { status: 'not_run', detail: 'This verification runs without cross-model review' });
    evidence.review.status = 'not_run';
    const passed = phaseChecks.slice(0, 5).every((id) => evidence.checks.some((check) => check.id === id && check.status === 'passed'));
    return { evidence, verdict: passed && !evidence.cleanupError ? 'verified' : result.verdict };
  }

  const checks: VerificationCheck[] = phaseChecks.map((id) => ({ id, status: 'not_run', detail: 'Awaiting earlier checks' }));
  const result: VerificationResult = { verdict: 'unverified', evidence: {
    baseCommit, headCommit, checks, protectedFingerprints: {}, commands: [],
    review: { status: 'not_run', authorProvider, reviewerProvider: '' },
  } };
  let gate = 0;
  const update = (status: VerificationCheck['status'], detail: string, paths?: string[]): void => {
    checks[gate] = { id: phaseChecks[gate]!, status, detail, ...(paths ? { paths } : {}) };
    if (status === 'passed') gate += 1;
  };
  const finish = (verdict: Verdict, detail: string, paths?: string[]): VerificationResult => {
    update(verdict === 'verified' ? 'passed' : verdict === 'falsified' ? 'failed' : 'unverified', detail, paths);
    return { ...result, verdict };
  };
  let exportPath: string | undefined;
  try {
    const reader = new VerificationGit(repoPath, git.hooksDir, contract.pinnedGitlinks, contract.pinnedDependencyLinks);
    if (headCommit !== baseCommit && !(await reader.isAncestor(baseCommit, headCommit))) {
      return finish('falsified', 'The integrated commit is not descended from the baseline');
    }
    update('passed', headCommit === baseCommit ? 'The checkpoint is the unchanged baseline' : 'The integrated commit descends from the baseline');
    const baseTree = await reader.tree(baseCommit);
    const headTree = headCommit === baseCommit ? baseTree : await reader.tree(headCommit);
    const changed = [...new Set([...baseTree.keys(), ...headTree.keys()])].filter((path) => {
      const previous = baseTree.get(path);
      const current = headTree.get(path);
      return previous?.id !== current?.id || previous?.mode !== current?.mode;
    });
    const history = headCommit === baseCommit ? [] : await reader.historyPaths(baseCommit, headCommit);
    const sensitive = sensitivePaths([...changed, ...history]);
    if (sensitive.length) return finish('falsified', 'Sensitive configuration changed', sensitive);
    update('passed', 'Sensitive configuration is intact');

    const pins = Object.keys(contract.pinnedGitlinks ?? {});
    const pinnedPaths = [...Object.keys(reader.pinnedDependencyLinks), ...(pins.length ? ['.gitmodules', ...pins] : [])];
    const approved = new Set(allowedDependencyPaths);
    const isApproved = (path: string): boolean => approved.has(path) && !pinnedPaths.some((value) => {
      const prefix = value.replaceAll('\\', '/').replace(/\/+$/, '');
      return path === prefix || path.startsWith(`${prefix}/`);
    });
    const guardedHead = new Map(headTree);
    for (const [path, baseline] of baseTree) if (isApproved(path)) guardedHead.set(path, baseline);
    const protection = await checkProtectedFiles(reader, baseTree, guardedHead, [], contract);
    result.evidence.protectedFingerprints = { ...protection.fingerprints };
    if (protection.changed.length) return finish('falsified', 'Protected verification files changed', protection.changed);
    update('passed', 'Protected SHA-256 fingerprints match the baseline');

    result.evidence.tamperGateRetired = true;
    update('passed', 'Regex tamper gate retired in V2 (replaced by deterministic tests and tiered review)');

    if (!contract.commands.length) return finish('unverified', 'No trusted acceptance commands were configured');
    exportPath = await mkdtemp(join(git.directory, 'clean-'));
    const runnerCommands = buildNewTestRunnerCommands(contract.newTestRunners, protection.addedTests);
    const commands = [...withEntryCoverage(contract.commands, protection.appendedFiles), ...runnerCommands];
    await runCleanCommands(reader, headTree, commands.map(command => resolveCommandArgs(command, baseCommit)), exportPath, git.hooksDir,
      result.evidence.commands, new Set(protection.addedTests));
    creditNewTestRunners(runnerCommands, result.evidence.commands.slice(contract.commands.length));
    const failure = result.evidence.commands.find((command) => !passedCommand(command));
    if (failure?.exitCode === null) return finish('unverified', `Acceptance command did not complete (${failure.error ?? 'process error'})`);
    if (failure) return finish('falsified', failure.testRun?.reason ?? `Acceptance command exited ${failure.exitCode}`);
    const missing = missingTestFiles(protection.addedTests, result.evidence.commands, headTree);
    if (missing.length) return finish('unverified', missingTestDetail(result.evidence.commands), missing);
    return finish('verified', 'All acceptance commands passed in the clean commit export');
  } catch (error) {
    return finish('unverified', error instanceof Error ? error.message : String(error));
  } finally {
    if (exportPath) await rm(exportPath, { recursive: true, force: true, maxRetries: 3 });
  }
}
