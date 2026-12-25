import { chmod, constants, copyFile, lstat, mkdir, mkdtemp, open, readdir, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import type { CommandEvidence, VerificationCommand } from './contract.js';
import { isInside, type TreeEntry } from './git.js';
import { prepareJUnitReport } from './junit-report.js';
import { prepareNodeReporter } from './node-baseline.js';
import { prepareVitestReporter, readVitestBaseline, vitestReporterArg } from './vitest-baseline.js';
import { prepareWrappedTests } from './wrapped-tests.js';
import { prepareBundleCoverage } from './bundled-tests.js';

async function cacheDirectory(name: string, source: string, scratch: string): Promise<string> {
  const path = resolve(source);
  if (!isAbsolute(source) || await realpath(source) !== path || !(await lstat(path)).isDirectory()
    || isInside(path, await realpath(scratch))) {
    throw new Error(`${name} must be an absolute real directory separate from the scratch home`);
  }
  return path;
}

/**
 * Legacy compatibility adapter: injects scoped pnpm store / npm cache env variables
 * strictly for locked script-free installs (`npm ci --ignore-scripts` / `pnpm install --frozen-lockfile --ignore-scripts`).
 */
export async function resolveLegacyInstallEnv(file: string, args: string[], scratch: string): Promise<NodeJS.ProcessEnv> {
  if (!args.includes('--ignore-scripts')) return {};
  const retry = {
    npm_config_fetch_retries: '5', npm_config_fetch_retry_mintimeout: '2000',
    npm_config_fetch_retry_maxtimeout: '15000',
  };
  if (file === 'npm') {
    const cache = process.env.KERNEL_VERIFY_NPM_CACHE;
    const command = args[0] === '--prefix' && args[1] && !args[1].startsWith('-') ? args.slice(2) : args;
    if (!cache || command[0] !== 'ci' || !command.includes('--ignore-scripts')
      || command.slice(1).some((arg) => arg !== '--ignore-scripts' && arg !== '--offline')) return {};
    return { ...retry, npm_config_cache: await cacheDirectory('KERNEL_VERIFY_NPM_CACHE', cache, scratch) };
  }
  // Match only the locked install. Extra options could override either safety flag.
  const source = process.env.KERNEL_VERIFY_PNPM_STORE;
  if (!source || file !== 'pnpm' || args.length !== 3 || args[0] !== 'install' || !args.includes('--frozen-lockfile')) return {};
  return {
    ...retry, npm_config_store_dir: await cacheDirectory('KERNEL_VERIFY_PNPM_STORE', source, scratch),
    npm_config_verify_store_integrity: 'true', npm_config_network_concurrency: '6',
    // --ignore-scripts alone still permits .pnpmfile hooks. Avoid hard links to shared content.
    npm_config_ignore_pnpmfile: 'true', npm_config_package_import_method: 'clone-or-copy',
  };
}

async function copyPrismaEntry(source: string, destination: string): Promise<void> {
  const stat = await lstat(source);
  if (!stat.isFile() && !stat.isDirectory()) {
    throw new Error('KERNEL_VERIFY_PRISMA_CACHE rejects symlinks and special files');
  }
  // Pin each Linux directory while descending so replacing a parent with a link
  // cannot redirect later reads. Never open a link in place of a regular file.
  const linux = process.platform === 'linux';
  const handle = linux ? await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    | (stat.isDirectory() ? constants.O_DIRECTORY : 0)) : undefined;
  try {
    const path = handle ? `/proc/self/fd/${handle.fd}` : source;
    if (handle) {
      const opened = await handle.stat();
      if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error('Prisma cache changed during copy');
    } else if (await realpath(path) !== path) {
      throw new Error('KERNEL_VERIFY_PRISMA_CACHE rejects symlinks');
    }
    if (stat.isDirectory()) {
      await mkdir(destination, { mode: 0o700 });
      for (const name of await readdir(path)) {
        await copyPrismaEntry(join(path, name), join(destination, name));
      }
    } else {
      await copyFile(path, destination, constants.COPYFILE_EXCL);
      await chmod(destination, (stat.mode & 0o777) | 0o200);
    }
  } finally {
    await handle?.close();
  }
}

/**
 * Legacy compatibility adapter: seeds an isolated writable Prisma engine cache when
 * `KERNEL_VERIFY_PRISMA_CACHE` is configured. Generic V2 paths do not require this.
 */
export async function seedLegacyPrismaCache(scratch: string): Promise<boolean> {
  const cache = process.env.KERNEL_VERIFY_PRISMA_CACHE;
  if (!cache) return false;
  const source = await cacheDirectory('KERNEL_VERIFY_PRISMA_CACHE', cache, scratch);
  await mkdir(join(scratch, '.cache'), { mode: 0o700 });
  await copyPrismaEntry(source, join(scratch, '.cache', 'prisma'));
  return true;
}

export interface LegacyRunnerSetup {
  argv: string[];
  env: NodeJS.ProcessEnv;
  applyEvidence: (result: CommandEvidence) => Promise<void>;
  cleanup: () => Promise<void>;
}

/**
 * Legacy compatibility adapter: encapsulates stack-specific test baseline & source-credit hooks
 * (Vitest baseline/tmpfs, Node `--test` tsconfig outDir->rootDir mapping, wrapped tests, Gradle JUnit).
 */
export async function prepareLegacyTestRunners(
  check: VerificationCommand & { appendedEntries?: readonly string[] },
  args: string[],
  baseEnv: NodeJS.ProcessEnv,
  tree: string,
  sequence: number,
  newTests: ReadonlySet<string>,
  entries: ReadonlyMap<string, TreeEntry>,
  explicitSelection = false,
  hasScopedNewTests = newTests.size > 0,
): Promise<LegacyRunnerSetup> {
  let temporary: string | undefined;
  const home = baseEnv.HOME!;
  const vitest = check.knownVitestFailures === undefined && !check.vitestSelection
    ? undefined : await prepareVitestReporter(home, tree, sequence);
  const node = check.nodeTestBaseline
    ? await prepareNodeReporter(home, tree, sequence, check.nodeTestBaseline, newTests, entries) : undefined;
  const junit = check.junitTestReport && newTests.size
    ? await prepareJUnitReport(tree, check.junitTestReport, newTests) : undefined;
  const childEnv: NodeJS.ProcessEnv = { ...baseEnv, ...await resolveLegacyInstallEnv(check.file, args, home) };
  if (node) childEnv.NODE_OPTIONS = node.nodeOptions;
  if (vitest && check.vitestTmpfs) {
    temporary = await mkdtemp('/dev/shm/agent-kernel-vitest-');
    childEnv.TMPDIR = childEnv.TMP = childEnv.TEMP = temporary;
  }
  const argv = vitest ? args.map((arg) => arg === vitestReporterArg ? `--reporter=${vitest.reporter}` : arg) : [...args];
  if (vitest && check.vitestSelection && !args.includes(vitestReporterArg)) argv.push(`--reporter=${vitest.reporter}`);
  const wrapped = newTests.size && !vitest && !node && !junit
    ? await prepareWrappedTests(check.file, argv, childEnv, tree, newTests, entries) : undefined;
  const bundle = wrapped && check.appendedEntries?.length
    ? await prepareBundleCoverage(childEnv, tree, entries, check.appendedEntries, newTests) : undefined;

  return {
    argv,
    env: childEnv,
    applyEvidence: async (result: CommandEvidence) => {
      const selection = check.vitestSelection
        ? {
          allowEmpty: !explicitSelection && args.some(arg => arg === '--passWithNoTests' || arg === '--passWithNoTests=true'),
          hasRequiredFiles: hasScopedNewTests || check.vitestSelection.requiredFiles.length > 0,
          output: result,
        }
        : undefined;
      const testRun = vitest ? await readVitestBaseline(vitest.report, result.exitCode, check.knownVitestFailures ?? [], newTests, selection)
        : node ? await node.read(result.exitCode) : await wrapped?.(result.exitCode);
      if (testRun) {
        const { passedFiles, incompleteFiles, ...commandRun } = testRun;
        result.testRun = commandRun;
        if (incompleteFiles?.length) result.incompleteTestFiles = incompleteFiles;
        if (passedFiles?.length && testRun.passed) result.passedTestFiles = passedFiles;
      } else if (bundle && result.exitCode === 0) {
        const passed = await bundle();
        if (passed.length) result.passedTestFiles = passed;
      }
      if (junit && result.exitCode === 0) {
        const { passed, incomplete } = await junit();
        result.passedTestFiles = passed;
        if (incomplete.length) result.incompleteTestFiles = incomplete;
      }
    },
    cleanup: async () => {
      if (temporary) await rm(temporary, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}
