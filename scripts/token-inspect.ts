import { execFileSync } from 'node:child_process';
import { statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { kernelEndpoint, loadKernelClientConfig, readKernelJson } from '../src/api/mcp-stdio.js';
import { checkpoint, inspectSnapshot } from '../src/autopilot/token-precheck.js';

async function inspect() {
  const dir = join(homedir(), '.agent-kernel-inspection', 'f78ac350-e023-4330-933d-abf706a30e5b');
  if (process.argv[2] === 'ack' && process.argv[3]) return checkpoint(dir, Date.now(), { ack: process.argv[3] });
  if (process.argv.length !== 2 || process.platform !== 'win32') throw new Error();
  const config = await loadKernelClientConfig({
    AGENT_KERNEL_CLIENT_CONFIG: join(homedir(), '.config', 'agent-kernel', 'client.json'),
  });
  const url = kernelEndpoint(config.url, '/health');
  if (url.href !== 'http://127.0.0.1:7420/health') throw new Error();
  const signal = AbortSignal.timeout(8000);
  const [health, cards, tasks] = await Promise.all(['/health', '/api/decisions?limit=1000', '/api/tasks?compact=true']
    .map(async path => {
      const response = await fetch(new URL(path, url), {
        headers: { authorization: 'Bearer ' + config.token }, signal, redirect: 'error',
      });
      if (!response.ok) throw new Error();
      return readKernelJson(response);
    }));
  const processes = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; ConvertTo-Json -Compress -InputObject @((Get-Process).ProcessName)"],
  { windowsHide: true, timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  const freeGiB = Math.min(...['C:/', 'D:/'].map(root => {
    const disk = statfsSync(root);
    return disk.bavail * disk.bsize / 2 ** 30;
  }));
  const result = inspectSnapshot({ health, cards, tasks, processes, freeGiB }, Date.now());
  return typeof result === 'string' ? result : checkpoint(dir, Date.now(), result);
}

try {
  const reason = await inspect();
  console.log(reason);
  if (reason === 'stable') process.exitCode = 42;
} catch {
  console.log('uncertain');
  process.exitCode = 1;
}
