import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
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

/** Map fresh Gradle reports back to conventional Java/Kotlin source paths. */
export async function prepareJUnitReport(tree: string, config: NonNullable<VerificationCommand['junitTestReport']>,
  newTests: ReadonlySet<string>): Promise<(() => Promise<string[]>) | undefined> {
  if (!isRepoPath(config.directory) || !config.sourceDirectories.every(isRepoPath)) throw new Error('Invalid JUnit report paths');
  const classes = new Map<string, string[]>();
  for (const file of newTests) {
    const root = config.sourceDirectories.find((prefix) => file.startsWith(`${prefix}/`));
    if (!root || !/\.(?:java|kt)$/.test(file)) continue;
    const className = file.slice(root.length + 1).replace(/\.(?:java|kt)$/, '').replaceAll('/', '.');
    if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(className)) continue;
    classes.set(className, [...(classes.get(className) ?? []), file]);
  }
  if (!classes.size) return undefined;
  const directory = join(tree, config.directory);
  const previous = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (previous) return undefined;
  return async () => {
    const fresh = await realpath(directory);
    if (!isInside(await realpath(tree), fresh)) throw new Error('JUnit report directory resolves outside the clean export');
    const results = new Map<string, boolean>();
    for (const entry of await readdir(fresh, { withFileTypes: true })) {
      if (!entry.isFile() || !/^TEST-.+\.xml$/.test(entry.name)) continue;
      const report = join(fresh, entry.name);
      if ((await lstat(report)).size > 16 * 1024 * 1024) throw new Error('JUnit report is too large');
      for (const { className, passed } of readSuite(await readFile(report, 'utf8'))) {
        if (classes.has(className)) results.set(className, passed && results.get(className) !== false);
      }
    }
    return [...classes].flatMap(([name, files]) => files.length === 1 && results.get(name) === true ? files : []).sort();
  };
}
