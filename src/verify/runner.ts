// Adapted from Enderfga/claw-orchestrator src/verify/runner.ts, bf42e42981f18c09654501d4f20d7adbcac05aac (MIT).
// Copyright (c) 2026 enderfga. See THIRD_PARTY_NOTICES.md.

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix, resolve } from 'node:path';
import type { ProcessRegistry } from '../control/process-registry.js';
import { classifyBlastRadius } from '../policy/blast-radius.js';
import { adjudicateReview, emptyReviewStats, reviewRepetition, reviewTelemetry } from './review.js';
import { DEFAULT_POLICY, isLegacyProtectedTestPath, matchRiskPaths } from '../policy/policy.js';
import { killProcessGroup } from '../reconcile/watchdog.js';
import { createKernelTempDir, removeKernelTempDir, removeTempTree } from '../runtime/temp-directories.js';
import type { Verdict } from '../state/state-machine.js';
import { safeRecordStepUsage, type StepOutcome } from '../telemetry/step-usage.js';
import { evaluateWorkflowEscalation, resolveWorkflowMode } from '../v2/workflow-modes.js';
import type {
  AcceptanceContract, CommandEvidence, VerificationCheck, VerificationCheckId, VerificationCommand,
  VerificationEvidence, VerificationResult, VerifyCommitRequest, VerifyProfile,
} from './contract.js';
import { verificationCheckIds as checks } from './contract.js';
import { dependencyInputsUnchanged, isSnapshotInstall, matchingTrustedInstall, seedDependencySnapshot } from './dependency-snapshot.js';
import { isInside, isRepoPath, VerificationGit, type TreeEntry } from './git.js';
import { prepareLegacyTestRunners, seedLegacyPrismaCache } from './legacy-adapters.js';
import { buildNewTestRunnerCommands, creditNewTestRunners, withEntryCoverage } from './new-test-runners.js';
import { checkProtectedFiles, exemptedProtectedFiles, isReferencePath, isTestPath, isVerificationConfig, sensitivePaths } from './protected-tests.js';
import { acquireVerifySlot, effectiveVerifyLane, type VerifySlotOptions } from './slots.js';
import { checkSourceTestRefs } from './tamper.js';
import { passedCommand } from './vitest-baseline.js';

async function waitForGit<const T extends readonly Promise<unknown>[]>(operations: T) {
  try {
    return await Promise.all(operations);
  } catch (error) {
    // A sibling Git process can still hold its working directory open on Windows.
    await Promise.allSettled(operations);
    throw error;
  }
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1000);
}

function tail(output: string): string {
  return output.trimEnd().split(/\r?\n/).slice(-40).join('\n').slice(-8192);
}

const SANDBOX_RESERVED_ENV_RE = /^(?:HOME|USERPROFILE|TMPDIR|TEMP|TMP|GIT_CONFIG_\w+|KERNEL_VERIFY_PASS_ENV)$/i;
const VALID_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function commandEnv(scratch: string, hooks: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|LANG|LC_\w+|TZ)$/i.test(name)));
  if (process.platform === 'win32') {
    for (const name of ['JAVA_HOME', 'ANDROID_HOME', 'GRADLE_USER_HOME', 'SWC_NATIVE_BINDING_CACHE']) {
      if (process.env[name]) env[name] = process.env[name];
    }
    env.HOST = '127.0.0.1';
  }
  const extraPass = process.env.KERNEL_VERIFY_PASS_ENV;
  if (extraPass) {
    for (const raw of extraPass.split(',')) {
      const name = raw.trim();
      if (!name || !VALID_ENV_NAME_RE.test(name) || SANDBOX_RESERVED_ENV_RE.test(name)) continue;
      if (process.platform === 'win32' && Object.keys(env).some((existing) => existing.toLowerCase() === name.toLowerCase())) continue;
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
  }
  return {
    ...env, HOME: scratch, USERPROFILE: scratch, TMPDIR: scratch, TEMP: scratch, TMP: scratch,
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: hooks,
    GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false',
  };
}

const MAX_COMMAND_BUFFER = 16 * 1024 * 1024;

function isBashExecutable(file: string): boolean {
  const base = file.trim().replace(/^.*[\\/]/, '').toLowerCase();
  return base === 'bash' || base === 'bash.exe';
}

/**
 * Ensures every bash verification command enables `set -o pipefail` so pipelines
 * like `cmd | tail` never mask a real non-zero exit code.
 */
export function enforceBashPipefail(file: string, args: readonly string[]): string[] {
  if (!isBashExecutable(file)) return [...args];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--' || arg === '-c' || (arg.startsWith('-') && !arg.startsWith('--') && arg.includes('c'))) {
      break;
    }
    if (arg === '-o' && args[i + 1] === 'pipefail') {
      return [...args];
    }
  }
  return ['-o', 'pipefail', ...args];
}

export interface CommandRuntimeContext {
  projectId?: string;
  processRegistry?: ProcessRegistry;
  taskId?: string;
  worktreePath?: string;
  signal?: AbortSignal;
  dependencySnapshotBase?: string;
  validateDependencyInstall?: boolean;
  trustedDependencyRepo?: string;
  verifySlot?: VerifySlotOptions;
  onVerifyQueueWait?: (ms: number) => void;
}

async function waitForVerifySlot(projectId?: string, signal?: AbortSignal, options?: VerifySlotOptions,
  onWait?: (ms: number) => void): Promise<() => void> {
  const started = performance.now();
  try {
    return await acquireVerifySlot(projectId, signal, options);
  } finally {
    onWait?.(Math.round(performance.now() - started));
  }
}

async function runCommand(check: VerificationCommand, tree: string, env: NodeJS.ProcessEnv, sequence: number,
  newTests: ReadonlySet<string>, entries: ReadonlyMap<string, TreeEntry>, runtime?: CommandRuntimeContext,
  explicitFiles?: readonly string[]): Promise<CommandEvidence> {
  const cwd = check.cwd ?? '.';
  const args = [...(check.args ?? [])];
  if (explicitFiles) {
    const index = args.findIndex(isChangedArg);
    args.splice(index, args[index] === '--changed' ? 2 : 1);
    args.push(...explicitFiles.map(file => join(tree, file).replaceAll('\\', '/')));
  }
  const timeout = check.timeoutMs ?? 120_000;
  const base = { file: check.file, args, cwd, exitCode: null, timedOut: false, stdoutTail: '', stderrTail: '' };
  let legacyCleanup: (() => Promise<void>) | undefined;
  try {
    if (runtime?.signal?.aborted) {
      return { ...base, error: 'Verification aborted' };
    }
    if (isAbsolute(cwd) || !isInside(tree, resolve(tree, cwd))) throw new Error('Acceptance command cwd is outside the clean checkout');
    const directory = await realpath(resolve(tree, cwd));
    if (!isInside(tree, directory)) throw new Error('Acceptance command cwd resolves outside the clean checkout');
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) throw new Error('Invalid acceptance command timeout');
    const expected = check.vitestSelection ? new Set([...newTests, ...check.vitestSelection.requiredFiles]) : newTests;
    const hasScopedNewTests = check.vitestSelection ? [...newTests].some(inCommandTestScope(check)) : undefined;
    const legacy = await prepareLegacyTestRunners(check, args, env, tree, sequence, expected, entries,
      explicitFiles !== undefined, hasScopedNewTests);
    legacyCleanup = legacy.cleanup;
    const { argv, env: childEnv } = legacy;
    // Node cannot exec a .bat directly. Never interpolate arbitrary arguments into cmd.
    const gradle = process.platform === 'win32' && check.file === 'gradlew.bat';
    if (gradle && argv.some((arg) => !/^[a-zA-Z0-9_.=-]+$/.test(arg))) throw new Error('Invalid Gradle argument');
    const spawnFile = gradle ? process.env.ComSpec! : check.file;
    const spawnArgs = gradle ? ['/d', '/c', '.\\gradlew.bat', ...argv] : enforceBashPipefail(check.file, argv);
    const result = await new Promise<CommandEvidence>((complete) => {
      const child = spawn(spawnFile, spawnArgs, {
        cwd: directory,
        env: childEnv,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdoutBuf: Buffer = Buffer.alloc(0);
      let stderrBuf: Buffer = Buffer.alloc(0);
      let stdoutLen = 0;
      let stderrLen = 0;
      let timedOut = false;
      let aborted = false;
      let maxBufferExceeded = false;
      let settled = false;
      let killPromise: Promise<void> | undefined;

      const killChildTree = () => {
        if (killPromise || !child.pid) return;
        killPromise = killProcessGroup(child.pid, 500).catch(() => undefined);
      };

      const abortController = new AbortController();
      const unregister = runtime?.processRegistry && runtime.taskId
        ? runtime.processRegistry.register({
            taskId: runtime.taskId,
            kind: 'verify',
            ...(child.pid === undefined ? {} : { pid: child.pid }),
            child,
            ...(runtime.worktreePath ? { worktreePath: runtime.worktreePath } : {}),
            abortController,
          })
        : undefined;

      const onAbort = () => {
        aborted = true;
        killChildTree();
      };
      abortController.signal.addEventListener('abort', onAbort, { once: true });
      runtime?.signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        killChildTree();
      }, timeout);
      timer.unref();

      const finishRun = (payload: CommandEvidence) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        abortController.signal.removeEventListener('abort', onAbort);
        runtime?.signal?.removeEventListener('abort', onAbort);
        unregister?.();
        complete(payload);
      };

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutLen += chunk.length;
        if (stdoutLen > MAX_COMMAND_BUFFER) {
          maxBufferExceeded = true;
          killChildTree();
          return;
        }
        stdoutBuf = Buffer.concat([stdoutBuf, chunk]).subarray(-65_536);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderrLen += chunk.length;
        if (stderrLen > MAX_COMMAND_BUFFER) {
          maxBufferExceeded = true;
          killChildTree();
          return;
        }
        stderrBuf = Buffer.concat([stderrBuf, chunk]).subarray(-65_536);
      });

      child.once('error', (error: NodeJS.ErrnoException) => {
        finishRun({
          ...base,
          exitCode: null,
          timedOut: false,
          stdoutTail: tail(stdoutBuf.toString('utf8')),
          stderrTail: tail(stderrBuf.toString('utf8')),
          error: String(error.code ?? error.message ?? 'process error'),
        });
      });

      child.once('close', (code, signal) => {
        const finalize = () => {
          const errorField = aborted
            ? { error: 'Verification aborted' }
            : maxBufferExceeded
              ? { error: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }
              : timedOut
                ? { error: String(signal ?? 'SIGTERM') }
                : code === null
                  ? { error: String(signal ?? 'process error') }
                  : {};
          finishRun({
            ...base,
            exitCode: timedOut || aborted || maxBufferExceeded ? null : code,
            timedOut,
            stdoutTail: tail(stdoutBuf.toString('utf8')),
            stderrTail: tail(stderrBuf.toString('utf8')),
            ...errorField,
          });
        };
        if (killPromise) void killPromise.finally(finalize);
        else finalize();
      });
    });
    await legacy.applyEvidence(result);
    if (check.vitestSelection && !explicitFiles && passedCommand(result)) {
      const missing = check.vitestSelection.requiredFiles.filter(file => !result.passedTestFiles?.includes(file));
      if (missing.length) {
        const explicit = await runCommand(check, tree, env, -sequence - 1, newTests, entries, runtime, missing);
        const covered = [...new Set([...(result.passedTestFiles ?? []), ...(explicit.passedTestFiles ?? [])])];
        const absent = missing.filter(file => !covered.includes(file));
        const passed = passedCommand(explicit) && absent.length === 0;
        return {
          ...explicit,
          args: result.args,
          stdoutTail: tail(`${result.stdoutTail}\n[Explicit Vitest files] ${missing.join(', ')}\n${explicit.stdoutTail}`),
          passedTestFiles: covered,
          incompleteTestFiles: absent,
          testRun: {
            failures: [...(result.testRun?.failures ?? []), ...(explicit.testRun?.failures ?? [])],
            executed: (result.testRun?.executed ?? 0) + (explicit.testRun?.executed ?? 0),
            partial: true,
            passed,
            ...(!passed ? { reason: explicit.testRun?.reason ?? `Changed Vitest files lack a passing report: ${absent.join(', ')}` } : {}),
          },
        };
      }
    }
    return result;
  } catch (error) {
    return { ...base, error: errorMessage(error) };
  } finally {
    if (legacyCleanup) await legacyCleanup();
  }
}

const DOCS_TEXT_EXT_RE = /\.(?:md|mdx|txt)$/i;
const DOCS_ASSET_EXT_RE = /\.(?:png|jpe?g|svg|webp|gif|ico|avif|woff2?|ttf|pdf|zip)$/i;
const DISALLOWED_TXT_BASENAME_RE = /^(?:cmakelists|requirements(?:-[^/]+)?|constraints(?:-[^/]+)?)\.txt$/i;
const BUILTIN_FULL_PREFIXES = ['scripts', 'packages', 'shared', 'libs', 'common', 'config', '.github'] as const;

export function isDocsOnlyDiff(paths: readonly string[]): boolean {
  if (!paths.length) return false;
  return paths.every((path) => {
    if (!isRepoPath(path)) return false;
    const parts = path.split('/');
    if (parts.some((part) => part.startsWith('.'))) return false;
    if (sensitivePaths([path]).length > 0) return false;
    const basename = parts[parts.length - 1]!;
    if (DISALLOWED_TXT_BASENAME_RE.test(basename)) return false;
    if (/^(?:docs|deliverables)\//i.test(path) && !/\.(?:json|ya?ml|toml|ini|sh|ps1|bat|cmd)$/i.test(path)) return true;
    return !isTestPath(path) && DOCS_TEXT_EXT_RE.test(basename);
  });
}

function normalizePrefix(prefix: string): string {
  return prefix.replaceAll('\\', '/').replace(/\/+$/, '');
}

function matchesPathPrefix(path: string, prefix: string): boolean {
  const normalized = normalizePrefix(prefix);
  return Boolean(normalized) && (path === normalized || path.startsWith(`${normalized}/`));
}

export function shouldForceFullVerification(changedPaths: readonly string[], alwaysFullPaths?: readonly string[]): boolean {
  if (!changedPaths.length) return true;
  return changedPaths.some((path) =>
    (!path.includes('/') && !isDocsOnlyDiff([path]))
    || BUILTIN_FULL_PREFIXES.some((prefix) => matchesPathPrefix(path, prefix))
    || Boolean(alwaysFullPaths?.some((prefix) => matchesPathPrefix(path, prefix))));
}

export function shouldRunCommand(
  command: Pick<VerificationCommand, 'whenPaths'>,
  changedPaths: readonly string[],
  newTests: ReadonlySet<string>,
  alwaysFullPaths?: readonly string[],
): boolean {
  if (!command.whenPaths?.length) return true;
  if (shouldForceFullVerification(changedPaths, alwaysFullPaths)) return true;
  if (changedPaths.some((path) => command.whenPaths!.some((prefix) => matchesPathPrefix(path, prefix)))) return true;
  for (const testPath of newTests) {
    if (command.whenPaths.some((prefix) => matchesPathPrefix(testPath, prefix))) return true;
  }
  return false;
}

function skippedCommandEvidence(command: VerificationCommand, skipReason: string): CommandEvidence {
  return {
    file: command.file,
    args: [...(command.args ?? [])],
    cwd: command.cwd ?? '.',
    exitCode: 0,
    timedOut: false,
    stdoutTail: '',
    stderrTail: '',
    skipped: true,
    skipReason,
  };
}

function parallelMax(): number {
  const raw = process.env.KERNEL_VERIFY_PARALLEL_MAX?.trim();
  if (raw && /^\d+$/.test(raw)) return Math.min(8, Math.max(1, Number(raw)));
  return 2;
}

export interface CleanCommandScope {
  micro?: boolean;
  changedPaths: readonly string[];
  alwaysFullPaths?: readonly string[];
  forceFull?: boolean;
  direct?: boolean;
  contractCommandCount?: number;
}

function commandPaths(command: VerificationCommand): readonly string[] | undefined {
  if (command.whenPaths?.length) return command.whenPaths;
  const args = command.args ?? [];
  const flag = args.findIndex(arg => /^(?:--prefix|--filter|--cwd|-C)(?:=|$)/.test(arg));
  const option = args[flag]?.split('=', 2);
  const target = (option?.[1] ?? (flag >= 0 ? args[flag + 1] : undefined))
    ?.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (target && isRepoPath(target) && /^(?:apps|packages|services)\/[\w.-]+$/.test(target)) return [target];
  if (command.cwd && /^(?:apps|packages|services)\/[\w.-]+$/.test(command.cwd)) return [command.cwd];
  return undefined;
}

function inCommandTestScope(command: VerificationCommand): (path: string) => boolean {
  const prefixes = commandPaths(command);
  const cwd = command.cwd;
  return path => (!prefixes || prefixes.some(prefix => matchesPathPrefix(path, prefix)))
    && (!cwd || cwd === '.' || matchesPathPrefix(path, cwd));
}

function isChangedArg(arg: string): boolean {
  return arg === '--changed' || arg.startsWith('--changed=');
}

export function resolveCommandArgs(command: VerificationCommand, base: string, fast = false): VerificationCommand {
  const args = (fast ? command.fastArgs ?? command.args : command.args) ?? [];
  return { ...command, args: args.map(arg => arg.replaceAll('{baseCommit}', base)) };
}

async function selectCommands(git: VerificationGit, commands: readonly VerificationCommand[],
  base: string, head: string, fast: boolean): Promise<VerificationCommand[]> {
  const selected = commands.map(command => resolveCommandArgs(command, base, fast));
  const changedMode = commands.map(command => fast && command.fastArgs?.some(isChangedArg));
  if (!changedMode.some(Boolean)) return selected;
  const tests = (await git.changedTestCandidates(base, head)).filter(path => /\.[cm]?[jt]sx?$/i.test(path)
    && isTestPath(path) && !isReferencePath(path) && !isVerificationConfig(path));
  return selected.map((command, index) => {
    if (!changedMode[index]) return command;
    const args = command.args!;
    const selector = args.findIndex(isChangedArg);
    if (args.filter(isChangedArg).length !== 1 || (args[selector] !== `--changed=${base}`
      && !(args[selector] === '--changed' && args[selector + 1] === base))) {
      throw new Error('Fast Vitest selection requires --changed={baseCommit}');
    }
    const requiredFiles = tests.filter(inCommandTestScope(command));
    return { ...command, vitestSelection: { base, head, requiredFiles } };
  });
}

function commandSkips(commands: readonly VerificationCommand[], newTests: ReadonlySet<string>, scope?: CleanCommandScope) {
  if (!scope || scope.forceFull) return commands.map(() => undefined);
  const skips = commands.map((command, index) => {
    if (index >= (scope.contractCommandCount ?? commands.length)) return undefined;
    const whenPaths = commandPaths(command);
    if (scope.micro && !whenPaths && !command.fastArgs && !isSnapshotInstall(command)) {
      return 'Micro verification requires fastArgs or a matching path scope';
    }
    if (whenPaths && !shouldRunCommand({ whenPaths }, scope.changedPaths, newTests, scope.alwaysFullPaths)) {
      return `Scoped skip: no changed paths matched whenPaths (${whenPaths.join(', ')})`;
    }
    if (command.guardedOnly || [command.file, ...(command.args ?? [])].some(arg =>
      /^(?:test[:_-](?:e2e|int|integration|all|full)|(?:e2e|integration)(?:[:_-]test)?)(?:[:_-].*)?$/i.test(arg)
      || /^(?:.*[\\/])?(?:playwright|cypress)(?:\.cmd|\.exe)?$/i.test(arg))) {
      return 'Skipped full-suite command for incremental verification';
    }
    return undefined;
  });
  if (scope.direct && dependencyInputsUnchanged(scope.changedPaths)
    && commands.every((command, i) => skips[i] || isSnapshotInstall(command))) {
    commands.forEach((_, i) => { skips[i] ??= 'Skipped dependency install because no direct check needs it'; });
  }
  return skips;
}

export async function runCleanCommands(
  git: VerificationGit, entries: ReadonlyMap<string, TreeEntry>, commands: readonly VerificationCommand[],
  directory: string, hooks: string, results: CommandEvidence[], newTests: ReadonlySet<string> = new Set(),
  scope?: CleanCommandScope, runtime?: CommandRuntimeContext,
): Promise<void> {
  const skips = commandSkips(commands, newTests, scope);
  if (skips.every(Boolean)) {
    commands.forEach((command, index) => results.push(skippedCommandEvidence(command, skips[index]!)));
    return;
  }
  const releaseSlot = await waitForVerifySlot(runtime?.projectId, runtime?.signal, runtime?.verifySlot, runtime?.onVerifyQueueWait);
  let prismaScratch: string | undefined;
  try {
    runtime?.signal?.throwIfAborted();
    const tree = join(directory, 'tree');
    // A unique home avoids matching common source terms in repository privacy checks.
    const scratch = await mkdtemp(join(directory, 'home-'));
    if (await seedLegacyPrismaCache(scratch)) prismaScratch = scratch;
    await mkdir(tree);
    await git.exportTree(entries, tree);
    const selection = commands.find((command, index) => !skips[index] && command.vitestSelection)?.vitestSelection;
    if (selection) await git.seedChangedTestGit(tree, selection.base, selection.head);
    const installs = commands.map((command, index) => !skips[index] && isSnapshotInstall(command));
    if (runtime?.dependencySnapshotBase && installs.some(Boolean)) {
      const trusted = runtime.trustedDependencyRepo
        ? await matchingTrustedInstall(runtime.trustedDependencyRepo, tree, hooks, entries) : undefined;
      const reused = await seedDependencySnapshot(tree, scratch, entries, runtime.dependencySnapshotBase,
        trusted, runtime.validateDependencyInstall);
      installs.forEach((install, index) => {
        if (install && reused) skips[index] = runtime.validateDependencyInstall
          ? 'Reused verified pnpm layout in the clean export: dependency inputs unchanged and install healthy'
          : 'Reused frozen dependency snapshot in the clean export';
      });
    }
    const env = commandEnv(scratch, hooks);
    const maxConcurrency = parallelMax();
    for (let index = 0; index < commands.length; ) {
      if (runtime?.signal?.aborted) break;
      const command = commands[index]!;
      const group = command.parallelGroup;
      if (group) {
        let end = index;
        while (end + 1 < commands.length && commands[end + 1]!.parallelGroup === group) end += 1;
        const batchResults = new Array<CommandEvidence>(end - index + 1);
        const queue: number[] = [];
        for (let k = index; k <= end; k += 1) {
          if (!skips[k]) queue.push(k);
          else batchResults[k - index] = skippedCommandEvidence(commands[k]!, skips[k]!);
        }
        let cursor = 0;
        const workers = Math.min(maxConcurrency, queue.length);
        await Promise.all(Array.from({ length: workers }, async () => {
          while (cursor < queue.length) {
            if (runtime?.signal?.aborted) break;
            const k = queue[cursor]!;
            cursor += 1;
            const cmdTmp = join(scratch, `tmp-${k}`);
            await mkdir(cmdTmp, { mode: 0o700 });
            const childEnv = { ...env, TMPDIR: cmdTmp, TEMP: cmdTmp, TMP: cmdTmp };
            batchResults[k - index] = await runCommand(commands[k]!, tree, childEnv, k, newTests, entries, runtime);
          }
        }));
        let shouldBreak = false;
        for (let offset = 0; offset < batchResults.length; offset += 1) {
          const res = batchResults[offset];
          if (!res) { shouldBreak = true; continue; }
          results.push(res);
          if (!passedCommand(res) && !commands[index + offset]!.continueAfterFailure) shouldBreak = true;
        }
        if (shouldBreak) break;
        index = end + 1;
        continue;
      }
      if (skips[index]) {
        results.push(skippedCommandEvidence(command, skips[index]!));
        index += 1;
        continue;
      }
      const result = await runCommand(command, tree, env, index, newTests, entries, runtime);
      results.push(result);
      if (!passedCommand(result) && !command.continueAfterFailure) break;
      index += 1;
    }
  } finally {
    try {
      if (prismaScratch) await removeTempTree(prismaScratch);
    } finally {
      releaseSlot();
    }
  }
}

export function missingTestFiles(addedTests: readonly string[], commands: readonly CommandEvidence[],
  entries?: ReadonlyMap<string, TreeEntry>): string[] {
  const normalize = (path: string) => {
    const clean = path.replaceAll('\\', '/').replace(/^\.\//, '');
    return process.platform === 'win32' ? clean.toLowerCase() : clean;
  };
  const expected = new Set(addedTests.map(normalize));
  const known = entries ? new Set([...entries.keys()].map(normalize)) : expected;
  const repoPath = (reported: string, cwd: string) => {
    const path = normalize(reported);
    if (!isRepoPath(path) || known.has(path)) return path;
    const base = normalize(cwd);
    return isRepoPath(base) ? `${base}/${path}` : path;
  };
  const passed = new Set(commands.filter(command => !command.skipped && passedCommand(command))
    .flatMap(({ cwd, passedTestFiles }) => (passedTestFiles ?? []).map(path => repoPath(path, cwd))));
  for (const command of commands) for (const path of command.incompleteTestFiles ?? []) passed.delete(repoPath(path, command.cwd));
  return addedTests.filter((file) => !passed.has(normalize(file)));
}

export function missingTestDetail(commands: readonly CommandEvidence[]): string {
  const details = commands.map(command => {
    const label = `[${command.cwd}] ${command.file} ${command.args.join(' ')}`.trimEnd();
    return `${label} — ${command.skipReason ?? (command.testRun ? 'report did not confirm a passing run for these files' : 'no supported per-file report was produced')}`;
  });
  return `New test files lack a passing run in the acceptance reports. ${details.join(' | ')}`.slice(0, 2000);
}

export async function checkProjectBaseline(repoPath: string, branch: string, contract: AcceptanceContract, tempRoot?: string) {
  const commands: CommandEvidence[] = [];
  const directory = await createKernelTempDir('baseline', tempRoot);
  try {
    const hooks = join(directory, 'empty-hooks');
    await mkdir(hooks);
    const git = new VerificationGit(resolve(repoPath), hooks, contract.pinnedGitlinks, contract.pinnedDependencyLinks);
    const commit = await git.resolveCommit(`refs/heads/${branch}`);
    const tree = await git.tree(commit);
    const { fingerprints } = await checkProtectedFiles(git, tree, tree, contract.protectedPaths);
    await runCleanCommands(git, tree, contract.commands.map(command => resolveCommandArgs(command, commit)), directory, hooks, commands);
    return { commit, commands, protectedFingerprints: fingerprints,
      ok: commands.length > 0 && commands.length === contract.commands.length && commands.every(passedCommand) };
  } finally {
    await removeKernelTempDir(directory);
  }
}

function changedPaths(base: ReadonlyMap<string, TreeEntry>, head: ReadonlyMap<string, TreeEntry>): string[] {
  return [...new Set([...base.keys(), ...head.keys()])].filter((path) => {
    const before = base.get(path);
    const after = head.get(path);
    return before?.id !== after?.id || before?.mode !== after?.mode;
  }).sort();
}

function providerIdentity(provider: string): string {
  const name = provider.trim().toLowerCase();
  if (name === 'agy') return 'antigravity';
  if (name === 'codex-app') return 'codex';
  if (name === 'claude-code') return 'claude';
  return name;
}

export async function verifyCommit(request: VerifyCommitRequest): Promise<VerificationResult> {
  const requestedWorkflowMode = request.workflowMode;
  const verifyProfile: VerifyProfile = requestedWorkflowMode && !request.waveRole
    ? (requestedWorkflowMode === 'v0_direct' ? 'fast' : 'standard')
    : (request.verifyProfile === 'fast' ? 'fast' : 'standard');
  const canUseFastLane = verifyProfile === 'fast' && request.waveRole !== 'join' && requestedWorkflowMode !== 'v2_guarded';
  const policy = request.policy ?? DEFAULT_POLICY;
  let verifyLane = effectiveVerifyLane(canUseFastLane ? 'fast' : 'heavy');
  let verifyQueueWaitMs = 0;
  const onVerifyQueueWait = (ms: number) => { verifyQueueWaitMs = ms; };
  const evidence: VerificationEvidence = {
    baseCommit: request.baseCommit, headCommit: request.headCommit,
    checks: checks.map((id) => ({ id, status: 'not_run', detail: 'Awaiting earlier checks' })),
    commands: [], protectedFingerprints: {},
    review: { status: 'not_run', authorProvider: request.authorProvider, reviewerProvider: request.reviewerProvider },
    verifyProfile,
    ...(requestedWorkflowMode ? { workflowMode: requestedWorkflowMode } : {}),
  };
  let current: VerificationCheckId = 'new_commit';
  let directory: string | undefined;
  const verifyStartedAt = Date.now();
  let verifyTelemetryRecorded = false;
  let verifyEndedAt: number | undefined;
  const recordVerifyTelemetry = (outcome: StepOutcome, exitCode: number | null): void => {
    if (verifyTelemetryRecorded || !request.ledger) return;
    verifyTelemetryRecorded = true;
    const endedAt = verifyEndedAt ?? Date.now();
    const executedCommands = evidence.commands.filter((command) => !command.skipped).length;
    const attempt = Math.max(1, Math.trunc(request.attempt ?? 1));
    const dedupeKey = `verify:${request.taskId ?? 'anon'}:${request.executionId ?? request.headCommit}:${attempt}`;
    safeRecordStepUsage(
      request.ledger,
      {
        taskId: request.taskId ?? null,
        projectId: request.projectId ?? null,
        stage: 'verify',
        role: 'other',
        attempt,
        provider: null,
        model: null,
        effort: null,
        workflowMode: evidence.effectiveWorkflowMode ?? request.workflowMode ?? null,
        outcome,
        exitCode,
        durationMs: Math.max(0, endedAt - verifyStartedAt),
        modelCalls: 0,
        toolCalls: 0,
        commandCalls: executedCommands,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        uncachedInputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        totalTokens: 0,
        usageSource: 'native_usage',
        dedupeKey,
        startedAt: verifyStartedAt,
        endedAt,
        meta: {
          baseCommit: evidence.baseCommit,
          headCommit: evidence.headCommit,
          verifyProfile,
          ...reviewTelemetry(evidence),
          verifyLane,
          verifyQueueWaitMs,
          ...(evidence.fastPath ? { fastPath: evidence.fastPath } : {}),
          commandCount: evidence.commands.length,
          skippedCommandCount: evidence.commands.length - executedCommands,
        },
      },
      request.onTelemetryError,
    );
  };
  const setCheck = (status: VerificationCheck['status'], detail: string, paths?: string[]): void => {
    evidence.checks[checks.indexOf(current)] = { id: current, status, detail, ...(paths ? { paths } : {}) };
  };
  const finish = (verdict: Verdict, detail: string, paths?: string[]): VerificationResult => {
    if (!verifyTelemetryRecorded && current !== 'cross_model_review') {
      const failedCmd = evidence.commands.find((command) => !passedCommand(command));
      const outcome: StepOutcome = request.signal?.aborted
        ? 'canceled'
        : failedCmd?.timedOut
          ? 'timed_out'
          : verdict === 'verified'
            ? 'succeeded'
            : 'failed';
      const exitCode = outcome === 'succeeded'
        ? 0
        : failedCmd
          ? failedCmd.exitCode
          : 1;
      recordVerifyTelemetry(outcome, exitCode);
    }
    setCheck(verdict === 'verified' ? 'passed' : verdict === 'falsified' ? 'failed' : 'unverified', detail, paths);
    return { verdict, evidence };
  };

  try {
    const contract = structuredClone(request.contract);
    if (contract.externalVerification?.length) evidence.externalVerification = [...contract.externalVerification];
    directory = await createKernelTempDir('verify', request.tempRoot);
    const hooks = join(directory, 'empty-hooks');
    await mkdir(hooks);
    const git = new VerificationGit(resolve(request.repoPath), hooks, contract.pinnedGitlinks, contract.pinnedDependencyLinks);
    const [base, head] = await waitForGit([git.resolveCommit(request.baseCommit), git.resolveCommit(request.headCommit)]);
    evidence.baseCommit = base;
    evidence.headCommit = head;
    if (base === head && request.cleanReadOnlySubmission && request.waveRole !== 'join'
      && !request.forceFullVerify && requestedWorkflowMode !== 'v2_guarded') {
      const stats = emptyReviewStats('read_only');
      Object.assign(evidence, stats, { tier: 'L0_docs', effectiveVerifyProfile: 'docs_only', reviewDepth: 'bypass', reasons: ['read_only'] });
      Object.assign(evidence.review, stats, { reviewDepth: 'bypass' });
      evidence.fastPath = 'read_only';
      evidence.review.summary = 'Read-only submission at the clean baseline';
      return finish('verified', 'Read-only exemption: clean workspace with zero repository changes');
    }
    if (base === head || !(await git.isAncestor(base, head))) {
      return finish('falsified', 'The candidate must be a new descendant of the baseline commit');
    }
    setCheck('passed', 'The candidate is a new descendant of the baseline');

    current = 'sensitive_paths';
    const [baseTree, headTree, history, stats] = await waitForGit([
      git.tree(base), git.tree(head), git.historyPaths(base, head), git.diffStats(base, head),
    ]);
    // Keep both sides of deletions, renames and mode changes even if local diff settings hide a path.
    const changed = [...new Set([...stats.paths, ...changedPaths(baseTree, headTree)])].sort();
    const sensitive = sensitivePaths([...changed, ...history]);
    if (sensitive.length) return finish('falsified', 'The candidate changes sensitive configuration', sensitive);
    setCheck('passed', 'Sensitive configuration is intact');

    current = 'protected_files';
    // V2: legacy contract.protectedPaths are softened into riskPaths escalation rather than hard-blocking edits.
    // Structural guards (baseline tests, pinnedGitlinks, pinnedDependencyLinks) remain enforced.
    const protectedFiles = await checkProtectedFiles(git, baseTree, headTree, [], contract);
    evidence.protectedFingerprints = protectedFiles.fingerprints;
    if (request.allowedProtectedFiles !== undefined) {
      try {
        const exempted = exemptedProtectedFiles(request.allowedProtectedFiles, contract, protectedFiles.changed, baseTree, headTree);
        if (exempted.length) evidence.exemptedProtectedFiles = exempted;
      } catch (error) {
        return finish('falsified', errorMessage(error), protectedFiles.changed);
      }
    }
    const blocked = protectedFiles.changed.filter(path => !evidence.exemptedProtectedFiles?.includes(path));
    const legacyProtectedPaths = contract.protectedPaths?.filter((entry) => {
      const normalized = entry.replaceAll('\\', '/').replace(/\/+$/, '');
      return Boolean(normalized) && !isLegacyProtectedTestPath(normalized) && !isTestPath(`${normalized}/sample.ts`);
    });
    const riskOptions = {
      ...(request.projectId ? { projectId: request.projectId } : {}),
      ...(contract.riskPaths ? { contractRiskPaths: contract.riskPaths } : {}),
      ...(legacyProtectedPaths?.length ? { legacyProtectedPaths } : {}),
      ...(protectedFiles.addedTests.length ? { excludePaths: protectedFiles.addedTests } : {}),
      ...(request.policy ? { policy: request.policy } : {}),
    };
    const escalatedByRiskPaths = matchRiskPaths(changed, riskOptions);
    const expressRisk = request.express === true && escalatedByRiskPaths.length > 0;
    const usedGrant = Boolean(evidence.exemptedProtectedFiles);
    const safeRegularDiff = changed.every(path => {
      const entry = headTree.get(path);
      return !entry || (entry.type === 'blob' && entry.mode === '100644');
    });
    const legacy = !policy.blastRadius.enabled;
    const fastIntermediate = request.waveRole === 'intermediate' && !usedGrant && !request.forceFullVerify
      && (legacy ? canUseFastLane && !expressRisk : !escalatedByRiskPaths.length);
    const deferRisk = legacy && fastIntermediate;
    const workflowDecision = evaluateWorkflowEscalation({
      requestedMode: usedGrant || request.forceFullVerify || request.waveRole === 'join' ? 'v2_guarded'
        : deferRisk ? 'v0_direct' : requestedWorkflowMode ?? resolveWorkflowMode({ verifyProfile }),
      changedPaths: changed, changedLines: stats.lines,
      isCodeRepo: Boolean(requestedWorkflowMode) && !deferRisk,
      escalatedByRiskPaths: deferRisk ? [] : escalatedByRiskPaths, trustMode: policy.trustMode,
    });
    const route = classifyBlastRadius({
      ...riskOptions, policy, changedPaths: changed, changedLines: stats.lines,
      ...(deferRisk ? { excludePaths: changed } : {}),
      ...(contract.alwaysFullPaths ? { alwaysFullPaths: contract.alwaysFullPaths } : {}),
      ...(request.waveRole ? { waveRole: request.waveRole } : {}),
      workflowMode: workflowDecision.effectiveMode, verifyProfile,
      forceFullVerify: request.forceFullVerify === true, protectedEdit: usedGrant,
      allowDocsOnly: safeRegularDiff && !protectedFiles.addedTests.length,
      allowMicro: safeRegularDiff && !stats.binary && !request.previousReview && !blocked.length,
      protectedPaths: contract.protectedPaths ?? [], addedTests: protectedFiles.addedTests,
    });
    if (route.tier === 'L1_micro') {
      const skips = commandSkips(contract.commands, new Set(protectedFiles.addedTests), { changedPaths: changed, micro: true });
      if (!contract.commands.some((command, i) => !skips[i] && !isSnapshotInstall(command))) {
        route.tier = 'L1_fast';
        route.reviewDepth = policy.reviewPolicy.standaloneDepth;
        route.reasons = ['no_matching_micro_command'];
      }
    }
    const forceFull = route.tier === 'L2_full';
    if (legacy && !forceFull && workflowDecision.requiresCrossModelReview) route.reviewDepth = 'light';
    if (request.previousReview && route.reviewDepth === 'bypass') {
      route.reviewDepth = 'light';
      route.reasons.push('previous_rejection');
    }
    const fast = route.effectiveVerifyProfile === 'fast' && !forceFull;
    const reviewStats = emptyReviewStats();
    Object.assign(evidence, route, reviewStats);
    Object.assign(evidence.review, reviewStats, { reviewDepth: route.reviewDepth });
    evidence.effectiveWorkflowMode = forceFull ? 'v2_guarded' : workflowDecision.effectiveMode;
    if (workflowDecision.scaleThresholdExceeded) evidence.scaleThresholdExceeded = true;
    if (workflowDecision.reasons.length) evidence.escalationReasons = workflowDecision.reasons;
    verifyLane = effectiveVerifyLane(fast && (canUseFastLane || contract.commands.some(command => command.fastArgs)) ? 'fast' : 'heavy');
    evidence.reviewMode = forceFull ? 'strict_v2' : workflowDecision.reviewMode;
    if (blocked.length) return finish('falsified', 'Protected tests, fixtures or verification configuration changed', blocked);
    if (escalatedByRiskPaths.length && !deferRisk) {
      evidence.escalatedByRiskPaths = escalatedByRiskPaths;
      setCheck('passed', 'Risk paths touched. Escalated to strict V2 review without blocking edits', escalatedByRiskPaths);
    } else {
      setCheck('passed', usedGrant ? 'Only task-authorized baseline files changed. Full verification required'
        : deferRisk && escalatedByRiskPaths.length
        ? 'Protected baseline intact. Final join verifies risk paths at guarded rigor'
        : 'Protected file SHA-256 fingerprints match the baseline', deferRisk && escalatedByRiskPaths.length ? escalatedByRiskPaths : undefined);
    }
    const protectedNotes = [
      ...(protectedFiles.addedTests.length ? [`new test files allowed: ${protectedFiles.addedTests.join(', ')}`] : []),
      ...(protectedFiles.appendedFiles.length ? [`append-only additions allowed: ${protectedFiles.appendedFiles.join(', ')}`] : []),
    ];
    if (protectedNotes.length) {
      const entry = evidence.checks[checks.indexOf(current)]!;
      entry.detail = `${entry.detail}; ${protectedNotes.join('; ')}`.slice(0, 2000);
    }

    current = 'source_test_refs';
    if (usedGrant || request.enableLegacyTamperCheck === true) {
      const suspicious = await checkSourceTestRefs(git, baseTree, headTree, changed);
      if (suspicious.length) return finish('falsified', suspicious.map(({ path, label, line }) => `${path}:${line} (${label})`).join(', '),
        [...new Set(suspicious.map(({ path }) => path))]);
      setCheck('passed', 'Production changes introduced no detected test-specific branches or references');
    } else {
      evidence.tamperGateRetired = true;
      setCheck('passed', 'Regex tamper gate retired in V2 (replaced by deterministic tests and tiered review)');
    }

    current = 'clean_commands';
    let pending: string[] = [];
    const docsOnly = !legacy ? route.tier === 'L0_docs' : !fastIntermediate && !forceFull
      && escalatedByRiskPaths.length === 0
      && protectedFiles.addedTests.length === 0
      && safeRegularDiff
      && (isDocsOnlyDiff(changed) || (workflowDecision.allowZeroCommands && changed.length > 0
        && changed.every((path) => !path.split('/').some(part => part.startsWith('.'))
          && (isDocsOnlyDiff([path]) || isReferencePath(path) || DOCS_ASSET_EXT_RE.test(path)))));
    if (docsOnly) {
      evidence.fastPath = 'docs_only';
      setCheck('passed', 'Docs-only fast path: skipped build/test commands');
    } else if (!forceFull && !fastIntermediate && !contract.commands.length && requestedWorkflowMode && workflowDecision.allowZeroCommands
      && safeRegularDiff && !protectedFiles.addedTests.length) {
      setCheck('passed', 'v0_direct workflow: no acceptance commands required');
    } else {
      if (!contract.commands.length) return finish('unverified', 'No trusted acceptance commands were configured');
      const newTests = new Set(protectedFiles.addedTests);
      const runnerCommands = buildNewTestRunnerCommands(contract.newTestRunners, protectedFiles.addedTests);
      const selected = await selectCommands(git, contract.commands, base, head, fast);
      const allCommands = [...withEntryCoverage(selected, protectedFiles.appendedFiles),
        ...runnerCommands.map(command => resolveCommandArgs(command, base))];
      const scope: CleanCommandScope = {
        micro: route.tier === 'L1_micro',
        changedPaths: changed,
        ...(contract.alwaysFullPaths ? { alwaysFullPaths: contract.alwaysFullPaths } : {}),
        ...(forceFull ? { forceFull: true } : {}),
        direct: !fastIntermediate && workflowDecision.allowZeroCommands,
        contractCommandCount: contract.commands.length,
      };
      const runtime: CommandRuntimeContext = {
        verifySlot: { lane: verifyLane, express: request.isExpressPriority ?? request.express === true, guarded: expressRisk,
          ...(request.priority === undefined ? {} : { priority: request.priority }) },
        onVerifyQueueWait,
        ...(request.processRegistry ? { processRegistry: request.processRegistry } : {}),
        ...(request.taskId ? { taskId: request.taskId } : {}),
        worktreePath: resolve(request.repoPath),
        ...(request.projectId !== undefined ? { projectId: request.projectId } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
        ...(!scope.forceFull && dependencyInputsUnchanged(changed) ? { dependencySnapshotBase: base } : {}),
        ...(process.platform === 'win32' && fast
          && process.env.KERNEL_VERIFY_PNPM_NATIVE_REUSE !== '0' ? {
            validateDependencyInstall: true,
            ...(request.trustedDependencyRepo ? { trustedDependencyRepo: request.trustedDependencyRepo } : {}),
          } : {}),
      };
      const skips = commandSkips(allCommands, newTests, scope);
      if (skips.every(Boolean) && !safeRegularDiff) {
        const validationTree = join(directory, 'link-validation');
        await mkdir(validationTree);
        await git.exportTree(headTree, validationTree);
      }
      if (request.executeClean) {
        const activeCommands = allCommands.filter((_, i) => !skips[i]);
        let executed: CommandEvidence[] = [];
        if (activeCommands.length) {
          const releaseSlot = await waitForVerifySlot(request.projectId, request.signal, runtime.verifySlot, onVerifyQueueWait);
          try {
            request.signal?.throwIfAborted();
            executed = await request.executeClean(head, activeCommands, protectedFiles.addedTests, runtime.dependencySnapshotBase);
          } finally {
            releaseSlot();
          }
        }
        if (executed.length !== activeCommands.length && executed.every(passedCommand)) {
          return finish('unverified', 'Incomplete acceptance evidence from target');
        }
        let execCursor = 0;
        for (let i = 0; i < allCommands.length; i += 1) {
          if (skips[i]) {
            evidence.commands.push(skippedCommandEvidence(allCommands[i]!, skips[i]!));
          } else if (execCursor < executed.length) {
            evidence.commands.push(executed[execCursor++]!);
          }
        }
      } else {
        await runCleanCommands(git, headTree, allCommands, directory, hooks, evidence.commands, newTests, scope, runtime);
      }
      request.signal?.throwIfAborted();
      creditNewTestRunners(runnerCommands, evidence.commands.slice(contract.commands.length));
      const failure = evidence.commands.find((command) => !passedCommand(command));
      if (failure?.timedOut) return finish('unverified', 'Acceptance command timed out');
      if (failure?.exitCode === null) return finish('unverified', `Acceptance command could not complete (${failure.error ?? 'process error'})`);
      if (failure) return finish('falsified', failure.testRun?.reason ?? `Acceptance command exited ${failure.exitCode}`);
      for (const [index, command] of allCommands.entries()) {
        if (!command.vitestSelection || evidence.commands[index]?.skipped) continue;
        const report = evidence.commands[index];
        const absent = command.vitestSelection.requiredFiles.filter(file => !report?.passedTestFiles?.includes(file));
        if (!report?.testRun?.passed || absent.length) return finish('unverified', 'Incomplete changed Vitest evidence', absent);
        report.testRun.partial = true;
      }
      const missingTests = missingTestFiles(protectedFiles.addedTests, evidence.commands, headTree);
      pending = missingTests.filter((file) => contract.externalTestDirectories?.some((dir) => file.startsWith(`${dir}/`)));
      const missingLocal = missingTests.filter((file) => !pending.includes(file));
      if (missingLocal.length) {
        const android = missingLocal.filter(file => /\.(?:kt|java)$/i.test(file) && /\/src\/(?:test|androidTest)\//i.test(file));
        const reportHint = android.length ? `Configure a Gradle junitTestReport that covers the affected module(s): ${android
          .map(file => file.split(/\/src\//i)[0]).filter((path, i, all) => all.indexOf(path) === i).join(', ')}. ` : '';
        return finish('unverified', reportHint + missingTestDetail(evidence.commands), missingLocal);
      }
      if (pending.length) evidence.pendingExternalTests = pending;
      setCheck('passed', skips.every(Boolean) ? 'No acceptance commands matched this change' : 'All selected acceptance commands passed in the clean commit export');
    }

    verifyEndedAt = Date.now();

    current = 'cross_model_review';
    if (route.reviewDepth === 'bypass') {
      const reason = route.tier === 'L1_micro' ? 'micro_fast_policy'
        : docsOnly ? 'docs_only' : fastIntermediate ? 'intermediate' : legacy ? 'legacy_fast' : 'standalone_policy';
      evidence.reviewBypassReason = evidence.review.reviewBypassReason = reason;
      const fastDetail = docsOnly ? 'Docs-only fast path: review bypassed' : fastIntermediate ? 'Intermediate wave: deterministic gates passed. Final join runs cross-model review.'
        : requestedWorkflowMode === 'v0_direct'
        ? 'v0_direct workflow: skipped second-model review after direct checks passed'
        : 'Fast verify profile: skipped second-model review after all deterministic gates passed';
      evidence.review.summary = fastDetail;
      if (pending.length) {
        setCheck('passed', fastDetail);
        return { verdict: 'unverified', evidence };
      }
      return finish('verified', fastDetail);
    }
    const author = providerIdentity(request.authorProvider);
    const reviewer = providerIdentity(request.reviewerProvider);
    if (!author || !reviewer || (author === reviewer && (route.reviewDepth === 'full' || !request.allowSameProviderReview))) {
      evidence.review.status = 'unavailable';
      return finish('unverified', 'Cross-model review requires a distinct author and reviewer provider');
    }
    if (!request.reviewer) {
      evidence.review.status = 'unavailable';
      return finish('unverified', 'Cross-model reviewer is unavailable');
    }
    const previous = request.previousReview;
    let diffBaseCommit = base;
    let diff: string | undefined;
    if (previous && previous.headCommit !== head && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(previous.headCommit)) {
      try {
        if (await git.isAncestor(previous.headCommit, head)) {
          diff = await git.diff(previous.headCommit, head);
          diffBaseCommit = previous.headCommit;
        }
      } catch { /* Prior worktree history may have been collected. Use the baseline instead. */ }
    }
    evidence.review.diffBaseCommit = diffBaseCommit;
    const result = await request.reviewer({ authorProvider: request.authorProvider, reviewerProvider: request.reviewerProvider,
      diff: diff ?? await git.diff(base, head), evidence: structuredClone(evidence),
      ...(previous ? { previousReview: structuredClone(previous) } : {}) });
    if (typeof result.summary === 'string') evidence.review.summary = result.summary.slice(0, 8192);
    const { stats: verdictStats, findings } = adjudicateReview(result, policy.reviewPolicy);
    Object.assign(evidence, verdictStats);
    Object.assign(evidence.review, verdictStats);
    if (findings) {
      evidence.review.findings = findings;
      Object.assign(evidence.review, reviewRepetition(findings, previous, policy.reviewPolicy));
    }
    if (verdictStats.effectiveVerdict === 'approve') {
      evidence.review.status = 'approved';
      if (pending.length) {
        setCheck('passed', 'Cross-model reviewer approved the candidate');
        return { verdict: 'unverified', evidence };
      }
      return finish('verified', 'Cross-model reviewer approved the candidate');
    }
    if (verdictStats.effectiveVerdict === 'reject') {
      evidence.review.status = 'rejected';
      return finish('falsified', evidence.review.oscillationDetected
        ? 'review_oscillation_detected: repeated P1 blockers require owner decision'
        : 'Cross-model reviewer rejected the candidate');
    }
    evidence.review.status = 'unavailable';
    return finish('unverified', 'Cross-model reviewer did not return an approval or rejection');
  } catch (error) {
    if (current === 'cross_model_review') {
      evidence.review.status = 'unavailable';
      evidence.review.summary = errorMessage(error);
    }
    return finish('unverified', errorMessage(error));
  } finally {
    if (current === 'cross_model_review') {
      if (evidence.review.status === 'unavailable') {
        evidence.effectiveVerdict = evidence.review.effectiveVerdict = 'unavailable';
      }
      recordVerifyTelemetry('succeeded', 0);
    }
    if (directory) {
      try {
        await removeKernelTempDir(directory);
      } catch (error) {
        evidence.cleanupError = errorMessage(error);
      }
    }
  }
}
