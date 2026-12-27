import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const KERNEL_RUNTIME_MODES = ['windows-native', 'wsl-legacy'] as const;
export type KernelRuntimeMode = (typeof KERNEL_RUNTIME_MODES)[number];

export interface WindowsNativeRuntimeConfig {
  runtimeMode: KernelRuntimeMode;
  dataDir: string;
  dbPath: string;
  policyPath: string;
  worktreesDir: string;
  scratchDir: string;
  scratchRetentionMs: number;
  tempRoot: string;
  modelSettingsPath: string | undefined;
  orcaBin: string;
  executionEnvironment: string;
  host: string;
  port: number;
}

export function detectRuntimeMode(env: NodeJS.ProcessEnv = process.env): KernelRuntimeMode {
  const explicit = env.KERNEL_RUNTIME_MODE?.trim().toLowerCase();
  if (explicit === 'windows-native') return 'windows-native';
  if (explicit === 'wsl-legacy') return 'wsl-legacy';
  return process.platform === 'win32' ? 'windows-native' : 'wsl-legacy';
}

export function resolveOrcaBin(env: NodeJS.ProcessEnv): string {
  const explicit = env.KERNEL_ORCA_BIN?.trim() || env.ORCA_BIN?.trim() || env.ORCA_CLI_COMMAND?.trim();
  if (explicit && !/^orca(?:\.exe)?$/i.test(explicit)) return explicit;
  if (process.platform === 'win32' && env.LOCALAPPDATA?.trim()) {
    const dir = join(env.LOCALAPPDATA.trim(), 'Programs', 'orca', 'resources', 'bin');
    for (const name of ['orca.exe', 'orca.cmd']) {
      const path = join(dir, name);
      if (existsSync(path)) return path;
    }
  }
  return explicit || (process.platform === 'win32' ? 'orca.exe' : 'orca-ide');
}

export function defaultWindowsDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.KERNEL_DATA_DIR?.trim()) return resolve(env.KERNEL_DATA_DIR.trim());
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local');
    return join(localAppData, 'agent-kernel');
  }
  return join(homedir(), '.local', 'share', 'agent-kernel');
}

export function defaultScratchBaseDir(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.KERNEL_SCRATCH_ROOT?.trim();
  if (root) return resolve(root);
  const temp = env.KERNEL_TEMP_ROOT?.trim();
  if (temp) return resolve(temp, 'scratch');
  const legacy = env.KERNEL_SCRATCH_DIR?.trim();
  return legacy ? resolve(legacy) : join(defaultWindowsDataDir(env), 'scratch');
}

export const DEFAULT_SCRATCH_RETENTION_MS = 60 * 60_000;

export function defaultWindowsModelConfigPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.KERNEL_MODEL_SETTINGS_PATH?.trim()) return resolve(env.KERNEL_MODEL_SETTINGS_PATH.trim());
  const home = env.USERPROFILE?.trim() || homedir();
  const candidate = join(home, '.orca', 'bots', 'bot-3', 'model-config.json');
  return existsSync(candidate) ? candidate : undefined;
}

/**
 * Resolves native Windows daemon settings (`KERNEL_RUNTIME_MODE=windows-native`):
 * - Uses local `%LOCALAPPDATA%\agent-kernel` (or explicit overrides)
 * - Reads native Windows `bot-3/model-config.json` directly (no WSL 5s sync timer)
 * - Invokes local `orca.exe` directly (no WSL<->Windows cross-host mailbox drift)
 * - Defaults to `127.0.0.1:7420` for drop-in compatibility with `mcp-bridge.mjs` and `project-queue`
 */
export function resolveWindowsNativeConfig(env: NodeJS.ProcessEnv = process.env): WindowsNativeRuntimeConfig {
  const runtimeMode = detectRuntimeMode(env);
  const dataDir = defaultWindowsDataDir(env);
  const dbPath = env.KERNEL_DB_PATH?.trim()
    ? resolve(env.KERNEL_DB_PATH.trim())
    : join(dataDir, 'ledger.sqlite');
  const policyPath = env.KERNEL_POLICY_PATH?.trim()
    ? resolve(env.KERNEL_POLICY_PATH.trim())
    : join(dataDir, 'policy.json');
  const worktreesDir = env.KERNEL_WORKTREES_DIR?.trim()
    ? resolve(env.KERNEL_WORKTREES_DIR.trim())
    : join(dataDir, 'worktrees');
  const retention = env.KERNEL_SCRATCH_RETENTION_MS?.trim() || String(DEFAULT_SCRATCH_RETENTION_MS);
  if (!/^\d+$/.test(retention) || !Number.isSafeInteger(Number(retention))) {
    throw new Error('Invalid KERNEL_SCRATCH_RETENTION_MS');
  }

  const explicitNative = env.KERNEL_RUNTIME_MODE?.trim().toLowerCase() === 'windows-native';
  const defaultPort = explicitNative ? '7420' : '8787';
  const rawPort = env.KERNEL_PORT ?? defaultPort;
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error('Invalid KERNEL_PORT');
  }

  const orcaBin = resolveOrcaBin(env);

  const modelSettingsPath = runtimeMode === 'windows-native'
    ? defaultWindowsModelConfigPath(env)
    : (env.KERNEL_MODEL_SETTINGS_PATH?.trim() || undefined);

  return {
    runtimeMode,
    dataDir,
    dbPath,
    policyPath,
    worktreesDir,
    scratchDir: defaultScratchBaseDir(env),
    scratchRetentionMs: Number(retention),
    tempRoot: env.KERNEL_TEMP_ROOT?.trim() ? resolve(env.KERNEL_TEMP_ROOT.trim()) : tmpdir(),
    modelSettingsPath,
    orcaBin,
    executionEnvironment: runtimeMode === 'windows-native' ? 'win-native' : 'wsl-local',
    host: env.KERNEL_HOST?.trim() || '127.0.0.1',
    port,
  };
}
