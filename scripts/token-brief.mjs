import { complexBrief, tokenBrief } from '../dist/src/autopilot/token-budget.js';

// Pipe the coordinator's reviewed spec through stdin. Never persist the spec.
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const spec = Buffer.concat(chunks).toString('utf8');
const flags = process.argv.slice(2);
if (!spec.trim() || flags.some(flag => flag !== '--complex')) process.exitCode = 2;
else {
  let text = spec.includes(tokenBrief) ? spec : tokenBrief + '\n\n' + spec;
  if (flags.includes('--complex') && !text.includes(complexBrief))
    text = text.replace(tokenBrief, () => tokenBrief + '\n\n' + complexBrief);
  process.stdout.write(text + (text.endsWith('\n') ? '' : '\n'));
}
