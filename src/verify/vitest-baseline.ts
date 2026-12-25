import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { CommandEvidence, TestIdentity } from './contract.js';
import { isRepoPath } from './git.js';

export const vitestReporterArg = '--reporter={kernel-vitest-reporter}';

export function testKey(test: TestIdentity): string {
  return JSON.stringify([test.file, test.title]);
}

export async function prepareVitestReporter(scratch: string, tree: string, sequence: number) {
  const report = join(scratch, `vitest-${sequence}.json`);
  const reporter = join(scratch, `vitest-${sequence}.mjs`);
  await writeFile(reporter, `
import { writeFile } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';

const pathOf = file => relative(${JSON.stringify(tree)}, resolve(file.split(String.fromCharCode(92)).join('/'))).split(sep).join('/');

export default class KernelReporter {
  // Vitest 4+ removed onFinished. During the transition both hooks may fire.
  async onTestRunEnd(modules, errors, reason) {
    if (!modules.every(module => module.type === 'module' && module.children)) {
      return this.onFinished(modules.map(module => module.task), errors, reason);
    }
    if (this.reported) return;
    this.reported = true;
    const tests = [];
    let fault = reason === 'interrupted' || errors.length > 0;
    function collect(suite, file, parents) {
      if (suite.errors().length) fault = true;
      for (const child of suite.children) {
        if (child.type === 'suite') {
          collect(child, file, [...parents, child.name]);
          continue;
        }
        const state = child.result().state;
        if (state === 'pending') fault = true;
        tests.push({ file, title: [...parents, child.name].join(' ').trim(),
          state: state === 'passed' ? 'pass' : state === 'failed' ? 'fail' : child.options.mode === 'todo' ? 'todo' : 'skip' });
      }
    }
    for (const module of modules) collect(module, pathOf(module.moduleId), []);
    await writeFile(${JSON.stringify(report)}, JSON.stringify({ tests, fault }), { flag: 'wx' });
  }
  async onFinished(files, errors, reason) {
    if (this.reported) return;
    this.reported = true;
    const tests = [];
    let fault = reason === 'interrupted' || !Array.isArray(files) || !Array.isArray(errors) || errors.length > 0;
    function collect(task, file, parents) {
      if (task.type === 'test') {
        const state = task.result?.state ?? task.mode;
        if (state === 'run' || state === 'only') fault = true;
        tests.push({ file, title: [...parents, task.name].join(' ').trim(), state });
        return;
      }
      if (task.result?.errors?.length) fault = true;
      if (!Array.isArray(task.tasks)) { fault = true; return; }
      for (const child of task.tasks) collect(child, file, task.filepath ? parents : [...parents, task.name]);
    }
    for (const file of files ?? []) {
      const name = pathOf(file.filepath);
      collect(file, name, []);
    }
    await writeFile(${JSON.stringify(report)}, JSON.stringify({ tests, fault }), { flag: 'wx' });
  }
}
`, { flag: 'wx' });
  return { report, reporter };
}

export type TestReport = { tests: (TestIdentity & { state: string; fileOnly?: boolean })[]; fault: boolean };
export type TestRun = NonNullable<CommandEvidence['testRun']> & { passedFiles?: string[]; incompleteFiles?: string[] };

export function compareTestReport(data: TestReport, exitCode: number | null, known: readonly TestIdentity[],
  newTests: ReadonlySet<string> = new Set(), compiledSources?: ReadonlyMap<string, string>,
  selection?: { allowEmpty: boolean }): TestRun {
  if (typeof data.fault !== 'boolean' || !Array.isArray(data.tests) || data.tests.some((test) =>
    typeof test?.file !== 'string' || !isRepoPath(test.file) || typeof test.title !== 'string' || !test.title
    || !['pass', 'fail', 'skip', 'todo'].includes(test.state))) throw new Error('Invalid test report');
  const allowed = new Set(known.map(testKey));
  const executed = data.tests.filter((test) => test.state === 'pass' || test.state === 'fail').length;
  const failures = data.tests.filter((test) => test.state === 'fail').map(({ file, title }) => ({ file, title }));
  const allKnownExecuted = known.every((target) => {
    const matches = data.tests.filter((test) => testKey(target) === testKey(test));
    return (selection && matches.length === 0) || (matches.length === 1 && ['pass', 'fail'].includes(matches[0]!.state));
  });
  const passed = !data.fault && (executed > 0 || (selection?.allowEmpty === true && data.tests.length === 0))
    && allKnownExecuted && failures.every((test) => allowed.has(testKey(test)))
    && exitCode === (failures.length ? 1 : 0);
  const observed = new Map<string, boolean>();
  if (passed) {
    for (const { file, state, fileOnly } of data.tests) {
      const source = compiledSources?.get(file) ?? file;
      if (newTests.has(source) && !fileOnly) {
        observed.set(source, state === 'pass' && (source === file || exitCode === 0) && observed.get(source) !== false);
      }
    }
  }
  const passedFiles = [...observed].filter(([, allPassed]) => allPassed).map(([file]) => file).sort();
  const incompleteFiles = [...observed].filter(([, allPassed]) => !allPassed).map(([file]) => file);
  return { failures, executed, passed, ...(selection ? { partial: true } : {}), ...(passedFiles.length ? { passedFiles } : {}),
    ...(incompleteFiles.length ? { incompleteFiles } : {}),
    ...(passed ? {} : { reason: 'New, skipped or ambiguous test failure, incomplete run, or suite error' }) };
}

type VitestSelection = {
  allowEmpty: boolean;
  hasRequiredFiles?: boolean;
  output?: Pick<CommandEvidence, 'stdoutTail' | 'stderrTail'>;
};

const noTestFilesFound = /^\s*No test files found(?:, exiting with code 0)?\s*$/im;

export async function readVitestBaseline(report: string, exitCode: number | null, known: readonly TestIdentity[],
  newTests?: ReadonlySet<string>, selection?: VitestSelection): Promise<TestRun> {
  const invalidReport = { failures: [], executed: 0, passed: false, reason: 'Vitest did not produce a valid completion report' };
  let raw: string;
  try {
    raw = await readFile(report, 'utf8');
  } catch (error) {
    // Vitest 1 exits before the reporter's completion hook when no files match.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && exitCode === 0 && selection?.allowEmpty === true
      && !(selection.hasRequiredFiles ?? newTests?.size) && selection.output
      && [selection.output.stdoutTail, selection.output.stderrTail].some(output => noTestFilesFound.test(stripVTControlCharacters(output)))) {
      return { failures: [], executed: 0, passed: true, partial: true };
    }
    return invalidReport;
  }
  try {
    return compareTestReport(JSON.parse(raw) as TestReport, exitCode, known, newTests, undefined, selection);
  } catch {
    return invalidReport;
  }
}

export function passedCommand(command: Pick<CommandEvidence, 'testRun' | 'exitCode' | 'skipped'> & { timedOut?: boolean }): boolean {
  return !command.timedOut && (command.skipped === true || (command.testRun?.passed ?? command.exitCode === 0));
}
