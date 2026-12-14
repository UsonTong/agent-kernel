import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { kernelEndpoint, readKernelJson } from '../api/mcp-stdio.js';
import { restoreFromBackup, vacuumInto } from '../ledger/backup.js';
import type { Ledger } from '../ledger/ledger.js';
import { OrcaAdapter, type OrcaAdapterOptions } from '../orca/adapter.js';

export interface CliVersionCheck {
  name: string;
  executable: string;
  expectedVersion: string;
  args?: readonly string[];
}

export interface DailySmokeOptions {
  dbPath?: string;
  ledger?: Ledger;
  apiUrl?: string;
  token?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  tempRoot?: string;
  orca?: Pick<OrcaAdapter, 'probeCapabilities'>;
  probeOrca?: boolean;
  orcaOptions?: OrcaAdapterOptions;
  versions?: readonly CliVersionCheck[];
  runVersion?: (check: CliVersionCheck) => Promise<string>;
}

export interface SmokeCheck {
  name: string;
  ok: boolean;
  durationMs: number;
  detail: string;
}

export interface DailySmokeReport {
  ok: boolean;
  startedAt: string;
  finishedAt: string;
  checks: SmokeCheck[];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function peekDatabase(path: string): DatabaseSync {
  const database = new DatabaseSync(resolve(path), { readOnly: true });
  database.exec('PRAGMA busy_timeout = 5000');
  return database;
}

function snapshotCounts(path: string): string {
  const database = peekDatabase(path);
  try {
    const tables = ['schema_migrations', 'projects', 'tasks', 'executions', 'events', 'decision_cards', 'resource_allocations'];
    const counts = tables.map((table) => database.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.total);
    return JSON.stringify(counts);
  } finally { database.close(); }
}

function readVersion(check: CliVersionCheck, timeoutMs: number): Promise<string> {
  return new Promise((resolveVersion, reject) => {
    execFile(check.executable, [...(check.args ?? ['--version'])], { timeout: timeoutMs, windowsHide: true, maxBuffer: 128 * 1024 },
      (error, stdout, stderr) => error ? reject(new Error('Version command could not complete')) : resolveVersion(`${stdout}\n${stderr}`));
  });
}

function matchingVersion(output: string, expected: string): boolean {
  return [...output.matchAll(/\bv?(\d+\.\d+\.\d+(?:-[A-Za-z\d.-]+)?(?:\+[A-Za-z\d.-]+)?)(?![\w.-])/g)]
    .some((match) => match[1] === expected.replace(/^v/, ''));
}

export async function runDailySmoke(options: DailySmokeOptions): Promise<DailySmokeReport> {
  const startedAt = new Date().toISOString();
  const checks: SmokeCheck[] = [];
  const timeoutMs = options.timeoutMs ?? 15_000;
  const check = async (name: string, perform: () => string | Promise<string>): Promise<boolean> => {
    const started = performance.now();
    let detail: string;
    let ok = false;
    try {
      detail = await perform();
      ok = true;
    } catch (error) { detail = error instanceof Error ? error.message : 'Check failed'; }
    if (options.token) detail = detail.replaceAll(options.token, '[redacted]');
    checks.push({ name, ok, durationMs: Math.round(performance.now() - started), detail: detail.slice(0, 1500) });
    return ok;
  };

  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    await check('configuration', () => { throw new Error('Invalid smoke request timeout'); });
  } else {
    if (!options.ledger && !options.dbPath && !options.apiUrl && !options.token) {
      await check('configuration', () => { throw new Error('Supply a ledger or an authenticated kernel URL'); });
    }

    if (options.ledger || options.dbPath) {
      let database: DatabaseSync | undefined;
      try {
        const integrity = await check('ledger.integrity', () => {
          database = options.ledger?.db ?? peekDatabase(options.dbPath!);
          const result = database.prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check);
          if (result.length !== 1 || result[0] !== 'ok') throw new Error(`SQLite integrity_check failed (${result.length} findings)`);
          return 'PRAGMA integrity_check passed';
        });
        if (options.probeOrca && database && integrity) {
          const targets = database.prepare("SELECT DISTINCT execution_environment FROM projects WHERE status='active'").all();
          for (const row of targets) {
            const environment = String(row.execution_environment);
            if (environment === (options.orcaOptions?.environment ?? 'wsl-local')) continue;
            await check(`orca.${environment}`, async () => {
              try {
                const adapter = new OrcaAdapter({ executable: 'orca-ide', ...options.orcaOptions, environment });
                await adapter.probeCapabilities();
                return `${environment} ready and reachable`;
              } catch {
                throw new Error(`${environment} unreachable. Check the paired endpoint against the current WSL NAT gateway.`);
              }
            });
          }
        }
        const wal = await check('ledger.wal', () => {
          if (!database) throw new Error('Ledger could not be opened');
          const mode = database.prepare('PRAGMA journal_mode').get()?.journal_mode;
          if (mode !== 'wal') throw new Error(`Expected WAL mode, observed ${mode ?? 'unknown'}`);
          return 'SQLite journal mode is WAL';
        });
        await check('ledger.backup_restore', () => {
          if (!database || !integrity || !wal) throw new Error('Backup was skipped after a ledger check failed');
          const directory = mkdtempSync(join(resolve(options.tempRoot ?? tmpdir()), 'agent-kernel-smoke-'));
          try {
            const backup = join(directory, 'snapshot.sqlite');
            const restored = join(directory, 'restored.sqlite');
            const snapshot = options.ledger ? options.ledger.backupTo(backup) : vacuumInto(database, backup);
            if (snapshot.integrityCheck.join(',') !== 'ok') throw new Error('Hot backup integrity_check failed');
            const recovery = restoreFromBackup(backup, restored);
            if (recovery.integrityCheck.join(',') !== 'ok' || snapshotCounts(backup) !== snapshotCounts(restored)) {
              throw new Error('Restored ledger does not match the hot backup');
            }
            return 'VACUUM INTO backup and restored ledger both passed integrity and table counts match';
          } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 3 }); }
        });
      } finally { if (database && !options.ledger) database.close(); }
    }

    if (options.apiUrl || options.token) {
      const request = options.fetch ?? globalThis.fetch;
      const getJson = async (path: '/health' | '/mcp', rpc?: Record<string, unknown>): Promise<Record<string, unknown>> => {
        if (!options.apiUrl || !options.token) throw new Error('Both the kernel URL and bearer token are required');
        let response: Response;
        try {
          response = await request(kernelEndpoint(options.apiUrl, path), { method: rpc ? 'POST' : 'GET',
            headers: { Authorization: `Bearer ${options.token}`, Accept: rpc ? 'application/json, text/event-stream' : 'application/json',
              ...(rpc ? { 'Content-Type': 'application/json' } : {}) },
            ...(rpc ? { body: JSON.stringify(rpc) } : {}), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        } catch { throw new Error('Kernel endpoint could not be reached'); }
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`Kernel endpoint returned HTTP ${response.status}`);
        }
        let value: Record<string, unknown> | undefined;
        try { value = record(await readKernelJson(response)); } catch { throw new Error('Kernel endpoint returned invalid JSON'); }
        if (!value) throw new Error('Kernel endpoint returned an invalid response');
        return value;
      };
      await check('http.health', async () => {
        if ((await getJson('/health')).status !== 'ok') throw new Error('Kernel did not report healthy status');
        return 'Authenticated /health returned ok';
      });
      await check('mcp.initialize', async () => {
        const response = await getJson('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
          protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'kernel-smoke', version: '0.1.0' },
        } });
        const result = record(response.result);
        if (response.jsonrpc !== '2.0' || response.id !== 1 || response.error || typeof result?.protocolVersion !== 'string') {
          throw new Error('Kernel MCP initialize did not succeed');
        }
        return 'Authenticated MCP initialize succeeded';
      });
      await check('mcp.tools_list', async () => {
        const response = await getJson('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
        const tools = record(response.result)?.tools;
        if (response.jsonrpc !== '2.0' || response.id !== 2 || response.error || !Array.isArray(tools)
          || !tools.some((tool: unknown) => record(tool)?.name === 'kernel_status')) throw new Error('MCP tools/list did not include kernel_status');
        return 'Authenticated MCP tools/list advertised kernel_status';
      });
    }

    if (options.orca || options.probeOrca) await check('orca.capabilities', async () => {
      const probe = options.orca ?? new OrcaAdapter({ executable: process.platform === 'win32' ? 'orca' : 'orca-ide', ...options.orcaOptions });
      const capabilities = await probe.probeCapabilities();
      return `Orca runtime is ready${capabilities.appVersion ? ` (${capabilities.appVersion})` : ''}`;
    });

    for (const version of options.versions ?? []) await check(`cli.${version.name}.version`, async () => {
      const output = options.runVersion ? await options.runVersion(version) : await readVersion(version, timeoutMs);
      if (!matchingVersion(output, version.expectedVersion)) throw new Error(`Expected CLI version ${version.expectedVersion}`);
      return `CLI version matches ${version.expectedVersion}`;
    });
  }
  return { ok: checks.length > 0 && checks.every(({ ok }) => ok), startedAt, finishedAt: new Date().toISOString(), checks };
}
