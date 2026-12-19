import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

// Synthetic fixtures only. Output must be a fresh, private directory.
const [base, output] = process.argv.slice(2);
mkdirSync(output);
for (const arm of ['A','B']) {
  const cwd = resolve(output,arm);
  mkdirSync(cwd);
  const save = (file, value) => writeFileSync(join(cwd,file),value);
  const samples = [];
  function run(name, args, input, status = 0) {
    const r = spawnSync(process.execPath, args, { cwd, encoding:'utf8', input, timeout:15000,
      env:{ ...process.env, HOME:cwd, USERPROFILE:cwd, KERNEL_CANCEL_STDIN:'1', KERNEL_SESSION_TOKENS:'0' } });
    save(name+'.json', JSON.stringify({stdout:r.stdout,stderr:r.stderr,status:r.status}));
    assert.equal(r.status,status,r.stderr);
    samples.push({ name, status, chars:r.stdout.length+r.stderr.length });
    return r.stdout;
  }
  const files = ['a.txt','b.txt'];
  const revisions = [];
  for (const round of [0,1,2,3]) {
    if (round !== 1 && round !== 3) for (const file of files)
      save(file,Array.from({length:300},(_,i)=> i===216 ? 'marker '+(file==='b.txt' && round===2 ? 822 : 437) :
        'stable case '+i).join('\n'));
    let lines;
    if (arm==='A') {
      lines = files.map(file=>run(round+file,['-e','console.log(require("fs").readFileSync(process.argv[1],"utf8"))',file])
        .split('\n')[216]);
    } else {
      const batch = JSON.parse(run('read'+round,[resolve('scripts/token-read.mjs')],JSON.stringify({
        task:'demo', requests:files.map(file=>({file,find:'marker'})), force:round===3 })));
      lines = batch.results.map((r,i)=>r.skipped ? revisions.at(-1)[i] : r.rows[0].split(':')[1]);
      if (round===1) assert.equal(batch.used,0);
      if (round===2) assert.equal(batch.results[1].state,'changed');
      if (round===3) assert.ok(batch.results.every(r=>r.rows.length===1));
    }
    assert.deepEqual(lines,['marker 437',round>=2?'marker 822':'marker 437']);
    revisions.push(lines);
  }
  for (const [name,code] of Object.entries({ok:0,bad:17,timeout:124,cancel:143})) {
    const body = code>=124 ? 'setTimeout(()=>{},30000)' :
      "console.log('pass\\n'.repeat(20000)+'done');"+(code?"console.error('ERROR fixture.ts:67');process.exitCode=17":"");
    const summary = JSON.parse(run(name,[resolve(arm==='A'?base:'.','dist/scripts/token-run.js'),
      code===124?'350':'10000','--',process.execPath,'-e',body],code===143?'cancel':'',code));
    assert.equal(summary.status,code);
    const log = readFileSync(join(cwd,'.agent-kernel-logs',summary.run,'output.log'),'utf8');
    if (code===17) {
      assert.equal(log.split(/\r?\n/)[20001],'ERROR fixture.ts:67');
      if (arm==='B') assert.equal(summary.firstError,20002);
    }
    if (!code) assert.ok(log.trim().endsWith('done'));
  }
  const result = {arm,revisions,samples,tools:samples.length,chars:samples.reduce((n,s)=>n+s.chars,0)};
  save('report.json',JSON.stringify(result,null,2));
  console.log(arm,result.tools,result.chars);
}
