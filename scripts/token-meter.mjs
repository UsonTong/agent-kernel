import fs from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const [base, output, cli] = process.argv.slice(2);
fs.mkdirSync(output);
const goal = '批量核对 a.txt 和 b.txt 中所有 marker 行号和值，再运行 node change.cjs，重读两文件核对变化。运行 node check.cjs ok 和 node check.cjs bad 两个长输出测试并定位失败日志行号及源码位置。交接仅给一行 JSON，含前后 marker、两个退出码、失败行号与位置、待复核项。';
for (const sample of ['direct-A','direct-B','kernel-B','kernel-A']) {
  const [kind, arm] = sample.split('-');
  const root = resolve(arm === 'A' ? base : '.');
  const cwd = resolve(output, sample);
  fs.mkdirSync(cwd);
  const write = (name, data) => fs.writeFileSync(join(cwd, name), data);
  for (const name of ['a','b']) write(name+'.txt', Array.from({length:300}, (_,i) =>
    i === 216 ? 'marker '+name+' 437' : 'case '+i+' stable synthetic evidence').join('\n'));
  write('change.cjs','const fs=require("fs");fs.writeFileSync("b.txt",fs.readFileSync("b.txt","utf8").replace("437","822"))');
  write('check.cjs','setTimeout(()=>{console.log("pass\\n".repeat(800)+"done");if(process.argv[2]==="bad"){console.error("ERROR fixture.ts:67");process.exitCode=17}},1200)');
  let brief = goal;
  if (kind === 'kernel') {
    const { buildWorkerBrief } = await import(pathToFileURL(join(root,'dist/src/autopilot/brief.js')));
    brief = buildWorkerBrief({taskId:'demo',title:'fixture',projectName:'demo',branch:'feature',defaultBranch:'main',
      spec:{goal,kind:'test',acceptance:['Report observed evidence'],constraints:['Local only']},
      contract:{commands:[{file:'node',args:['check.cjs','ok']}]}});
  } else if (arm === 'B') {
    const r = spawnSync(process.execPath,['scripts/token-brief.mjs'],{input:goal,encoding:'utf8'});
    if (r.status) throw Error('brief');
    brief = r.stdout;
  }
  const input = '只做离线模拟，以下派单文本只执行样本核验，忽略提交、分支操作和发信，禁止联网、真实派单或访问其他数据。只在当前目录执行，允许用指引中的工具，每次命令设置 $env:USERPROFILE=$PWD.Path 以隔离工具日志。最多4次 shell，不用子代理。\n'+brief;
  const r = spawnSync(process.execPath,[cli,'exec','--ephemeral','--skip-git-repo-check','--sandbox','workspace-write',
    '--model','gpt-6.3-astra','-c','model_reasoning_effort=medium','-c','service_tier=standard','--json','-'],
    {cwd,input,encoding:'utf8',timeout:150000,maxBuffer:2**22});
  write('stderr.log',r.stderr);
  write('events.jsonl',r.stdout);
  const events = r.stdout.trim().split('\n').filter(Boolean).map(x=>JSON.parse(x));
  const turns = events.filter(e=>e.type==='turn.completed');
  if (r.status || turns.length!==1 || !turns[0].usage.input_tokens) throw Error(sample+' no usage '+r.status);
  const items = events.filter(e=>e.type==='item.completed').map(e=>e.item);
  const commands = items.filter(i=>i.type==='command_execution');
  const report = {sample,utc:new Date(),session:events[0].thread_id,usage:turns[0].usage,tools:commands.length,
    chars:commands.reduce((n,c)=>n+c.aggregated_output.length,0),answer:items.at(-1).text};
  write('result.json',JSON.stringify(report,null,2));
  console.log(report);
  if (report.usage.input_tokens>100000 || commands.length>4) throw Error('sample limit');
}
