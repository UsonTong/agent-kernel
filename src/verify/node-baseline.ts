import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { VerificationCommand } from './contract.js';
import { isInside, isRepoPath } from './git.js';
import { compareTestReport, type TestReport, type TestRun } from './vitest-baseline.js';

// pnpm test:agents starts a separate node --test process for every compiled test file.
// Use Node's native reporter so the project script still controls discovery and execution.
export async function prepareNodeReporter(scratch: string, tree: string, sequence: number,
  baseline: VerificationCommand['nodeTestBaseline'], newTests: ReadonlySet<string>) {
  let expected: Set<string> | undefined;
  if (baseline) {
    const directory = join(tree, baseline.directory);
    if (!isRepoPath(baseline.directory) || !isInside(await realpath(tree), await realpath(directory))) {
      throw new Error('Invalid Node test directory');
    }
    expected = new Set((await readdir(directory, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.test.js'))
      .map((entry) => relative(tree, join(entry.parentPath, entry.name)).split(sep).join('/')));
    if (!expected.size) throw new Error('No compiled Node tests');
  }
  const reports = join(scratch, `node-reports-${sequence}`);
  const reporter = join(scratch, `node-reporter-${sequence}.mjs`);
  await mkdir(reports);
  await writeFile(reporter, `
import { writeFile } from 'node:fs/promises';
import { relative, sep, join } from 'node:path';
export default async function* kernelReporter(source) {
  const tests = [];
  const names = [];
  const files = [];
  let fault = false;
  let complete = false;
  const pathOf = file => relative(${JSON.stringify(tree)}, file).split(sep).join('/');
  for await (const { type, data } of source) {
    if (type === 'test:start') names[data.nesting] = data.name;
    if (type === 'test:summary') {
      if (data.file) files.push(pathOf(data.file));
      else {
        complete = true;
        if (data.counts.cancelled || data.counts.failed !== tests.filter(test => test.state === 'fail').length
          || data.counts.tests !== tests.length) fault = true;
      }
    }
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    if (data.details?.type === 'suite') {
      if (type === 'test:fail' && data.details.error?.failureType !== 'subtestsFailed') fault = true;
      continue;
    }
    if (type === 'test:fail' && data.details?.error?.failureType !== 'testCodeFailure') fault = true;
    const state = data.skip ? 'skip' : data.todo ? 'todo' : type === 'test:pass' ? 'pass' : 'fail';
    // Node also emits a passing file wrapper when the file registered no test cases.
    const fileOnly = data.nesting === 0 && data.line === 1 && data.column === 1
      && data.name === relative(process.cwd(), data.file);
    tests.push({ file: pathOf(data.file), title: [...names.slice(0, data.nesting), data.name].join(' '), state, fileOnly });
  }
  await writeFile(join(${JSON.stringify(reports)}, process.pid + '.json'),
    JSON.stringify({ tests, files, fault: fault || !complete }), { flag: 'wx' });
}
`, { flag: 'wx' });
  return {
    nodeOptions: `--test-reporter=${pathToFileURL(reporter).href}`,
    async read(exitCode: number | null): Promise<TestRun> {
      const aggregate: TestReport = { tests: [], fault: false };
      for (const name of await readdir(reports)) {
        const report = JSON.parse(await readFile(join(reports, name), 'utf8')) as TestReport & { files: string[] };
        for (const file of report.files) if (expected && !expected.delete(file)) aggregate.fault = true;
        if (report.fault !== false) aggregate.fault = true;
        aggregate.tests.push(...report.tests);
      }
      if (expected?.size) aggregate.fault = true;
      return compareTestReport(aggregate, exitCode, baseline?.failures ?? [], newTests);
    },
    async produced() { return (await readdir(reports)).length > 0; },
  };
}
