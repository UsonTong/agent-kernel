import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { DOMParser } from '@xmldom/xmldom';
import type { VerificationCommand } from './contract.js';
import { isInside, isRepoPath } from './git.js';

interface CaseResult {
  className: string;
  passed: boolean;
}

function readSuite(xml: string): CaseResult[] {
  const document = new DOMParser({ onError: (_level, message) => { throw new Error(message); } }).parseFromString(xml, 'application/xml');
  const suite = document.documentElement;
  const expected = suite?.getAttribute('tests') ?? '';
  if (document.doctype || suite?.tagName !== 'testsuite' || !/^\d+$/.test(expected)) throw new Error('Invalid JUnit test suite');
  const cases: CaseResult[] = [];
  const outcomes = ['failure', 'error', 'skipped'];
  for (const element of Array.from(suite.getElementsByTagName('testcase'))) {
    if (element.parentNode !== suite) continue;
    const className = element.getAttribute('classname');
    if (!className || !element.getAttribute('name')) throw new Error('Invalid JUnit test case');
    const passed = outcomes.every((outcome) => element.getElementsByTagName(outcome).length === 0);
    cases.push({ className: className.split('$')[0]!, passed });
  }
  if (cases.length !== Number(expected)) throw new Error('Incomplete JUnit test suite');
  return cases;
}

/** Map fresh Gradle reports to source files within their own modules. */
export async function prepareJUnitReport(tree: string, config: NonNullable<VerificationCommand['junitTestReport']>,
  newTests: ReadonlySet<string>): Promise<(() => Promise<{ passed: string[]; incomplete: string[] }>) | undefined> {
  const directory = config.directory.replaceAll('\\', '/');
  const sources = config.sourceDirectories.map(path => path.replaceAll('\\', '/'));
  if (!isRepoPath(directory) || !sources.every(isRepoPath)) throw new Error('Invalid JUnit report paths');
  const key = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
  const configuredModule = /^(.*)\/build\/test-results\/([^/]+)$/i.exec(directory);
  const reports = new Map<string, Map<string, string[]>>();
  for (const file of newTests) {
    const source = /^(.*)\/src\/([^/]+)\/(?:java|kotlin)\//i.exec(file);
    let root = sources.find(prefix => key(file).startsWith(key(prefix) + '/'));
    let report = directory;
    if (source && configuredModule) {
      const module = source[1]!;
      const sameModule = key(module) === key(configuredModule[1]!);
      const siblingModule = key(posix.dirname(module)) === key(posix.dirname(configuredModule[1]!));
      if (!sameModule && !siblingModule) continue;
      if (!root && !/^test(?:[A-Z].*)?$/.test(source[2]!)) continue;
      report = sameModule ? directory : `${module}/build/test-results/${configuredModule[2]}`;
      root ??= source[0].slice(0, -1);
    }
    if (!root || !/\.(?:java|kt)$/i.test(file)) continue;
    const className = file.slice(root.length + 1).replace(/\.(?:java|kt)$/i, '').replaceAll('/', '.');
    if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(className)) continue;
    const classes = reports.get(report) ?? new Map<string, string[]>();
    classes.set(className, [...(classes.get(className) ?? []), file]);
    reports.set(report, classes);
  }
  const freshReports: { path: string; classes: Map<string, string[]> }[] = [];
  for (const [report, classes] of reports) {
    const path = join(tree, report);
    const previous = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!previous) freshReports.push({ path, classes });
  }
  if (!freshReports.length) return undefined;
  return async () => {
    const passed: string[] = [];
    const incomplete: string[] = [];
    const exportRoot = await realpath(tree);
    for (const { path, classes } of freshReports) {
      try {
        const fresh = await realpath(path);
        if (!isInside(exportRoot, fresh)) throw new Error('JUnit report directory resolves outside the clean export');
        const results = new Map<string, boolean>();
        for (const entry of await readdir(fresh, { withFileTypes: true })) {
          if (!entry.isFile() || !/^TEST-.+\.xml$/i.test(entry.name)) continue;
          const report = join(fresh, entry.name);
          if ((await lstat(report)).size > 16 * 1024 * 1024) throw new Error('JUnit report is too large');
          for (const { className, passed: casePassed } of readSuite(await readFile(report, 'utf8'))) {
            if (classes.has(className)) results.set(className, casePassed && results.get(className) !== false);
          }
        }
        for (const [name, files] of classes) {
          if (results.get(name) === true && files.length === 1) passed.push(...files);
          if (results.get(name) === false) incomplete.push(...files);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') incomplete.push(...[...classes.values()].flat());
      }
    }
    return { passed: passed.sort(), incomplete: incomplete.sort() };
  };
}
