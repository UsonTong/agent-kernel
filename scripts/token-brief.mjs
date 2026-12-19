import { tokenBrief } from '../dist/src/autopilot/token-budget.js';

// Pipe the coordinator's reviewed spec through stdin. Never persist the spec.
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const spec = Buffer.concat(chunks).toString('utf8').trim();
if (!spec) process.exitCode = 2;
else process.stdout.write(tokenBrief + '\n\n' + spec + '\n');
