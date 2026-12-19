import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { buildReworkMessage, buildWorkerBrief } from '../src/autopilot/brief.js';

test('task-scoped batch, revision and independent verification', t => {
  const home = mkdtempSync(join(process.cwd(), '.test-tmp-read-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'project');
  mkdirSync(cwd);
  const env = { ...process.env, USERPROFILE: home, HOME: home };
  function read(requests: unknown[], opts = {}, code = 0) {
    const r = spawnSync(process.execPath, [resolve('scripts/token-read.mjs')], {
      cwd, env, input: JSON.stringify({ task: 'demo', requests, ...opts }), encoding: 'utf8',
    });
    assert.equal(r.status, code, r.stderr);
    assert.doesNotMatch(r.stdout, /privateValue/);
    return JSON.parse(r.stdout);
  }
  const file = 'sample.ts';
  const queries = [{ file, start: 1, end: 2 }, { file, start: 2 }, { file: 'other.md', find: 'two' }];
  writeFileSync(join(cwd, file), 'one\ntwo\nthree');
  writeFileSync(join(cwd, 'other.md'), 'one\ntwo');
  assert.deepEqual(read(queries).results.map((r: any) => r.rows), [['1:one','2:two'],['3:three'],['2:two']]);
  assert.equal(read(queries).used, 0);
  writeFileSync(join(cwd, file), 'one\nnew\nthree');
  const changed = read(queries).results[0];
  assert.equal(changed.state, 'changed');
  assert.equal(changed.changedOrRemovedSeenLines, 1);
  assert.equal(changed.rows[1], '2:new');
  const diff = read([{ file, against: 'other.md' }]).results[0].diff;
  assert.deepEqual([diff.from, diff.oldSpan, diff.newSpan], [2, 1, 2]);
  assert.equal(read(queries, { force: true }).results[0].rows.length, 2);
  const cache = join(home, '.agent-kernel-reads');
  const path = join(cache, readdirSync(cache)[0]!);
  assert.doesNotMatch(readFileSync(path,'utf8'), /sample|three/);
  writeFileSync(path, '{');
  assert.equal(read(queries).cache, 'invalid');
  assert.equal(read(queries, { task: 'another' }).cache, 'cold');
  assert.equal(read([{ file }], { reset: true, budget: 6 }).results[0].next, 2);
  assert.deepEqual(read([{ file }]).results[0].rows, ['2:new','3:three']);
  writeFileSync(join(home, 'outside.txt'), 'privateValue');
  writeFileSync(join(cwd, 'bad.txt'), 'password=privateValue');
  symlinkSync(home, join(cwd, 'escape'), 'junction');
  const bad = ['../outside.txt','escape/outside.txt','bad.txt','C:bad.txt','.env','missing.ts'];
  assert.ok(read(bad.map(file => ({ file })), {}, 1).results.every((r: any) => r.error));
  writeFileSync(join(cwd, 'missing.ts'), 'ready');
  assert.equal(read([{ file: 'missing.ts' }]).results[0].state, 'new');
});

test('long merged log retains failure location without reflecting content', t => {
  const home = mkdtempSync(join(process.cwd(), '.test-tmp-log-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const r = spawnSync(process.execPath, ['dist/scripts/token-run.js','15000','--',process.execPath,'-e',
    "console.log('pass\\n'.repeat(20000)+'done'); console.error('ERROR fixture.ts:67'); process.exitCode=17"], {
    env: { ...process.env, USERPROFILE: home, HOME: home, KERNEL_SESSION_TOKENS: '0' }, encoding: 'utf8',
  });
  assert.equal(r.status, 17);
  assert.doesNotMatch(r.stdout, /fixture/);
  const result = JSON.parse(r.stdout);
  assert.equal(result.firstError, 20002);
  const dir = join(home,'.agent-kernel-logs',result.run);
  assert.match(readFileSync(join(dir,'output.log'),'utf8'), /fixture.ts:67/);
  assert.equal(JSON.parse(readFileSync(join(dir,'result.json'),'utf8')).code, 17);
});

test('rework carries original constraints and direct spec uses the same reader offline', () => {
  const msg = buildReworkMessage({ attempt: 1, maxRework: 2, branch: 'feature', verdict: 'failed', reasons: ['broken'],
    context: { taskId:'demo', baseCommit:'before', headCommit:'after',
      spec: { goal:'repair', kind:'test', dispatchable:true, verifyProfile:'standard', acceptance:['works'], constraints:['local'] },
      contract: { commands:[{file:'pnpm',args:['test']}] } } });
  for (const word of ['repair','works','local','before','after','broken','pnpm test','token-read.mjs','force:true'])
    assert.ok(msg.includes(word));
  const direct = spawnSync(process.execPath, ['scripts/token-brief.mjs'], {input:'goal\nacceptance',encoding:'utf8'});
  assert.match(direct.stdout,/token-read\.mjs/);
  assert.ok(direct.stdout.endsWith('goal\nacceptance\n'));
});

test('native batch guidance is compact, opt-in help and direct wrapping are idempotent', () => {
  function wrap(input: string, ...flags: string[]) {
    const result = spawnSync(process.execPath, ['scripts/token-brief.mjs', ...flags], { input, encoding:'utf8' });
    assert.equal(result.status, 0);
    return result.stdout;
  }
  const original = '  original goal\n  acceptance and constraints\n';
  const simple = wrap(original);
  assert.ok(simple.endsWith(original));
  assert.match(simple, /原生批处理/);
  assert.doesNotMatch(simple, /"requests"|force:true/);
  assert.equal(wrap(simple), simple);
  const complex = wrap(simple, '--complex');
  assert.equal(complex, wrap(original, '--complex'));
  assert.equal(wrap(complex, '--complex'), complex);
  assert.equal(complex.match(/token-read\.mjs/g)?.length, 1);
  assert.equal(complex.match(/token-run\.js/g)?.length, 1);
  assert.match(complex, /"requests"/);
  assert.ok(complex.endsWith(original));

  const baseInput = {
    taskId: 'demo-1', title: 'fixture', projectName: 'demo', branch: 'feature', defaultBranch: 'main',
    spec: { goal: 'check', kind: 'test' as const, dispatchable: true, verifyProfile: 'standard' as const, acceptance: ['ok'], constraints: ['local'] },
    contract: { commands: [{ file: 'pnpm', args: ['test'] }] },
  };
  const first = buildWorkerBrief(baseInput);
  assert.match(first, /原生批处理/);
  assert.doesNotMatch(first, /"requests"|force:true/);
  assert.equal(wrap(first), first + '\n');
  const retry = buildWorkerBrief({ ...baseInput, priorAttempt: 'previous failed' });
  assert.match(retry, /"requests"/);
  assert.match(retry, /force:true/);
  assert.equal(retry.match(/token-read\.mjs/g)?.length, 1);
  assert.equal(retry.match(/token-run\.js/g)?.length, 1);

  const empty = spawnSync(process.execPath, ['scripts/token-brief.mjs'], { input: '   \n', encoding: 'utf8' });
  assert.equal(empty.status, 2);
  const badFlag = spawnSync(process.execPath, ['scripts/token-brief.mjs', '--unknown'], { input: original, encoding: 'utf8' });
  assert.equal(badFlag.status, 2);
});
