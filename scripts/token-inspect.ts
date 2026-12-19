import { execFileSync } from 'node:child_process';
import { statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { kernelEndpoint, loadKernelClientConfig, readKernelJson } from '../src/api/mcp-stdio.js';
import { checkpoint, inspectSnapshot, readCheckpoint, readEvents } from '../src/autopilot/token-precheck.js';

export async function collect(dir: string) {
  const config = await loadKernelClientConfig({
    AGENT_KERNEL_CLIENT_CONFIG: join(homedir(), '.config', 'agent-kernel', 'client.json'),
  });
  const url = kernelEndpoint(config.url, '/health');
  if (url.href !== 'http://127.0.0.1:7420/health') throw new Error();
  const signal = AbortSignal.timeout(12000);
  const get = async (path: string) => {
    const response = await fetch(new URL(path, url), {
      headers: { authorization: 'Bearer ' + config.token }, signal, redirect: 'error',
    });
    if (!response.ok) throw new Error();
    return readKernelJson(response);
  };
  const [health, cards, tasks, events] = await Promise.all([
    get('/health'), get('/api/decisions?limit=1000'), get('/api/tasks?compact=true'),
    readEvents(get, readCheckpoint(dir)?.events),
  ]);
  const local = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference='Stop'
    $ip=[Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties()
    $ports=@($ip.GetActiveTcpListeners().Port) + @($ip.GetActiveTcpConnections() | ForEach-Object {
      $_.LocalEndPoint.Port
      $_.RemoteEndPoint.Port
    })
    ConvertTo-Json -Compress -InputObject @{processes=@((Get-Process).ProcessName);port5037=($ports -contains 5037)}`],
  { windowsHide: true, timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  const freeGiB = Math.min(...['C:/', 'D:/'].map(root => {
    const disk = statfsSync(root);
    return disk.bavail * disk.bsize / 2 ** 30;
  }));
  return { health, cards, tasks, processes: local.processes, port5037: local.port5037, events, freeGiB };
}

export function evaluate(dir: string, snapshot: unknown, now: number) {
  const result = inspectSnapshot(snapshot, now);
  if (typeof result !== 'string') return checkpoint(dir, now, result);
  checkpoint(dir, now, { risk: true });
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = join(homedir(), '.agent-kernel-inspection', 'f78ac350-e023-4330-933d-abf706a30e5b');
  try {
    if (process.argv[2] === 'pending' && process.argv.length === 3) {
      console.log(readCheckpoint(dir)?.pending ?? '');
    } else if (process.argv[2] === 'ack' && process.argv.length === 4 && process.argv[3]) {
      console.log(checkpoint(dir, Date.now(), { ack: process.argv[3] }));
    } else if (process.argv.length === 2 && process.platform === 'win32') {
      const reason = evaluate(dir, await collect(dir), Date.now());
      console.log(reason);
      if (reason === 'stable') process.exitCode = 42;
    } else throw new Error();
  } catch {
    if (process.argv.length === 2) {
      try { checkpoint(dir, Date.now(), { risk: true }); } catch { /* always wake */ }
    }
    console.log('uncertain');
    process.exitCode = 1;
  }
}
