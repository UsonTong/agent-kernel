import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { TreeEntry } from './git.js';
import { prepareNodeReporter } from './node-baseline.js';
import { compareTestReport, prepareVitestReporter, readVitestBaseline, type TestRun } from './vitest-baseline.js';

// Command text only selects instrumentation. Never infer execution, paths or a
// passing result from the command, package name, stdout or stderr.
export async function prepareWrappedTests(file: string, args: string[], env: NodeJS.ProcessEnv, tree: string,
  newTests: ReadonlySet<string>, entries: ReadonlyMap<string, TreeEntry>) {
  const command = [file, ...args].join(' ');
  const files = [...newTests];
  const js = files.some(path => /\.[cm]?[jt]sx?$/i.test(path))
    && /(?:--test\b|\b(?:vitest|jest)\b|\b(?:pnpm|npm|yarn)\b[^\n;]*\btest\b)/.test(command);
  const python = files.some(path => path.endsWith('.py')) && /\b(?:pytest|unittest|python[0-9.]*)\b/.test(command);
  if (!js && !python) return;
  const dir = await mkdtemp(join(env.HOME!, 'kernel-tests-'));
  const node = js ? await prepareNodeReporter(dir, tree, 0, undefined, newTests, entries) : undefined;
  const vitest = js ? await prepareVitestReporter(dir, tree, 0) : undefined;
  const jest = join(dir, 'jest.json');
  if (node && vitest) {
    // Only instrument the actual Vitest CLI process, even when nested inside
    // pnpm --filter. Both reporters resolve absolute source paths against tree.
    const preload = join(dir, 'vitest-cli.mjs');
    await writeFile(preload, `
import { realpathSync } from 'node:fs';
import { basename, sep } from 'node:path';
import { isMainThread } from 'node:worker_threads';
if (isMainThread && process.argv[1]) {
  const name = basename(process.argv[1]);
  if (['vitest', 'vitest.mjs', 'jest', 'jest.js'].includes(name)) {
    const cli = realpathSync(process.argv[1]).split(sep).join('/');
    if (cli.endsWith('/vitest.mjs') && !process.argv.includes(${JSON.stringify('--reporter=' + vitest.reporter)})) {
      process.argv.push(${JSON.stringify('--reporter=' + vitest.reporter)});
    }
    if ((cli.endsWith('/jest/bin/jest.js') || cli.endsWith('/jest-cli/bin/jest.js'))
      && !process.argv.some(arg => arg === '--outputFile' || arg.startsWith('--outputFile='))) {
      process.argv.push('--json', ${JSON.stringify('--outputFile=' + jest)});
    }
  }
}
`, { flag: 'wx' });
    // Node requires paired destinations when the trusted command already requests TAP/spec.
    const extra = /--test-reporter(?:=|\s+)(?:tap|spec)\b/.test(command)
      ? ' --test-reporter-destination=stdout --test-reporter-destination=stdout' : '';
    env.NODE_OPTIONS = `${node.nodeOptions}${extra} --import=${pathToFileURL(preload).href}`;
  }
  const reports = python ? await preparePython(dir, tree, args, env, command) : undefined;
  return async (exitCode: number | null): Promise<TestRun | undefined> => {
    const runs: TestRun[] = [];
    if (node && await node.produced()) runs.push(await node.read(exitCode));
    const artifacts = await readdir(dir);
    if (vitest && artifacts.includes('vitest-0.json')) {
      runs.push(await readVitestBaseline(vitest.report, exitCode, [], newTests));
    }
    if (js && artifacts.includes('jest.json')) {
      const report = JSON.parse(await readFile(jest, 'utf8')) as {
        wasInterrupted?: boolean;
        numRuntimeErrorTestSuites: number;
        testResults: { name: string; assertionResults: { fullName: string; status: string }[] }[];
      };
      const tests = report.testResults.flatMap(suite => suite.assertionResults.map(test => ({
        file: relative(tree, resolve(tree, suite.name.replaceAll('\\', '/'))).split(sep).join('/'),
        title: test.fullName,
        state: { passed: 'pass', failed: 'fail', pending: 'skip', skipped: 'skip', disabled: 'skip' }[test.status] ?? test.status,
      })));
      runs.push(compareTestReport({ tests, fault: Boolean(report.wasInterrupted) || report.numRuntimeErrorTestSuites !== 0 },
        exitCode, [], newTests));
    }
    if (reports) {
      for (const name of await readdir(reports)) {
        const data = JSON.parse(await readFile(join(reports, name), 'utf8'));
        runs.push(compareTestReport(data, exitCode, [], newTests));
      }
    }
    if (!runs.length) return;
    return {
      passed: exitCode === 0 && runs.every(run => run.passed),
      executed: runs.reduce((n, run) => n + run.executed, 0),
      failures: runs.flatMap(run => run.failures),
      passedFiles: runs.flatMap(run => run.passedFiles ?? []),
      incompleteFiles: runs.flatMap(run => run.incompleteFiles ?? []),
    };
  };
}

async function preparePython(dir: string, tree: string, args: string[], env: NodeJS.ProcessEnv, command: string) {
  const reports = await mkdtemp(join(dir, 'reports-'));
  const common = `
import json, os, pathlib
root = pathlib.Path(${JSON.stringify(tree)}).resolve()
def source(path):
    return pathlib.Path(path).resolve().relative_to(root).as_posix()
def report(tests, fault):
    path = pathlib.Path(${JSON.stringify(reports)}) / (str(os.getpid()) + '.json')
    with path.open('x', encoding='utf8') as f:
        json.dump(dict(tests=tests, fault=fault), f)
`;
  env.PYTHONPATH = dir;
  if (/\bpytest\b/.test(command)) {
    // Some offline contracts explicitly replace PYTHONPATH just for python -m pytest.
    // Preserve the project path and add our plugin directory without shell interpolation of the path.
    for (let i = 0; i < args.length; i++) {
      args[i] = args[i]!.replace(/(^|[;\s])PYTHONPATH=([\w./:-]+)(?=\s+(?:\w+=[\w.-]+\s+)*python[0-9.]*\s+(?:-B\s+)?-m\s+pytest\b)/g,
        '$1PYTHONPATH=$2:"$PYTHONPATH"');
    }
    env.PYTEST_PLUGINS = 'kernel_pytest';
    await writeFile(join(dir, 'kernel_pytest.py'), common + `
import pytest
results = {}
@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    outcome = yield
    result = outcome.get_result()
    state = 'fail' if result.failed else 'skip' if result.skipped or hasattr(result, 'wasxfail') else 'pass'
    results.setdefault(item, {})[result.when] = state

def pytest_sessionfinish(session, exitstatus):
    tests = []
    for item in session.items:
        phases = results.get(item, {})
        passed = all(phases.get(phase) == 'pass' for phase in ('setup', 'call', 'teardown'))
        state = 'pass' if passed else 'fail' if 'fail' in phases.values() else 'skip'
        tests.append(dict(file=source(item.path), title=item.nodeid, state=state))
    report(tests, bool(exitstatus))
`, { flag: 'wx' });
  }
  if (/\bunittest\b/.test(command)) {
    await writeFile(join(dir, 'sitecustomize.py'), common + `
import inspect, unittest
class KernelResult(unittest.TextTestResult):
    def startTestRun(self):
        self.tests = []
        super().startTestRun()
    def record(self, case, state):
        self.tests.append(dict(file=source(inspect.getfile(type(case))), title=case.id(), state=state))
    def addSuccess(self, case):
        super().addSuccess(case)
        self.record(case, 'pass')
    def stopTestRun(self):
        super().stopTestRun()
        for case, _ in self.skipped + self.expectedFailures:
            self.record(getattr(case, 'test_case', case), 'skip')
        report(self.tests, not self.wasSuccessful())
unittest.TextTestRunner.resultclass = KernelResult
`, { flag: 'wx' });
  }
  return reports;
}
