import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

test('direct spec stdin preserves constraints and adds the shared policy once', () => {
  const result = spawnSync(process.execPath, ['scripts/token-brief.mjs'], { input: 'fixture acceptance', encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /fixture acceptance/);
  assert.equal(result.stdout.match(/token-run\.js/g)?.length, 1);
});

test('scheduled entry skips only for confirmed stable, including a real child timeout', { timeout: 60000 }, t => {
  const dir = mkdtempSync(join(process.cwd(), '.token-entry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const win = process.platform === 'win32';
  mkdirSync(join(dir, 'dist/scripts'), { recursive: true });
  mkdirSync(join(dir, 'scripts'));
  for (const name of ['token-precheck.ps1', 'token-precheck.mjs'])
    copyFileSync(join('scripts', name), join(dir, 'scripts', name));
  const run = (fixture?: string) => {
    if (fixture) writeFileSync(join(dir, 'dist/scripts/token-inspect.js'), fixture);
    const result = spawnSync(win ? 'powershell.exe' : process.execPath, win
      ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(dir, 'scripts/token-precheck.ps1')]
      : [join(dir, 'scripts/token-precheck.mjs')], { timeout: 35000, encoding: 'utf8' });
    return result.status;
  };
  assert.equal(run(), 0);
  assert.equal(run('process.exit(42)'), 0);
  assert.equal(run("console.log('stable');process.exitCode=42"), 42);
  assert.equal(run('throw Error()'), 0);
  assert.equal(run('setTimeout(()=>{},45000)'), 0);
});
import './token-execution.test.js';
