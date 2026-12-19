import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Orca skips on ANY failure. Only forward a positively identified stable result.
try {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../dist/scripts/token-inspect.js', import.meta.url))],
    { timeout: 20_000, killSignal: 'SIGKILL', windowsHide: true, encoding: 'utf8', maxBuffer: 4096 });
  if (!result.error && result.status === 42 && result.stdout.trim() === 'stable') process.exitCode = 42;
} catch {
  process.exitCode = 0;
}
