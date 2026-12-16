import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { appendEvent } from '../src/ledger/events.js';
import { migrate } from '../src/ledger/migrations.js';
import { writeTransaction } from '../src/ledger/transaction.js';
import { createDefaultPolicy, parsePolicy, type KernelPolicy } from '../src/policy/policy.js';

export interface MigrateV2Wave1Options {
  dbPath: string;
  policyOut?: string;
  dryRun?: boolean;
  preservedConcurrencyProjects?: Readonly<Record<string, number>>;
}

export interface MigrateV2Wave1Report {
  ok: boolean;
  dryRun: boolean;
  dbPath: string;
  signalsTableCreated: boolean;
  signalsTableReady: boolean;
  defaultProjectConcurrency: number;
  upgradedProjects: { id: string; previousMaxConcurrency: number; nextMaxConcurrency: number }[];
  preservedProjects: { id: string; maxConcurrency: number }[];
  policyOut: string | null;
  policyStatus: 'not_requested' | 'would_create' | 'created' | 'preserved';
  integrityCheck: string;
}

const DEFAULT_PRESERVED_CONCURRENCY: Readonly<Record<string, number>> = {
  'aigc-canvas-studio': 3,
};

function loadOrDefaultPolicy(policyOut?: string): { policy: KernelPolicy; existed: boolean } {
  if (policyOut && existsSync(policyOut)) {
    const raw = JSON.parse(readFileSync(policyOut, 'utf8')) as unknown;
    return { policy: parsePolicy(raw), existed: true };
  }
  return { policy: createDefaultPolicy(), existed: false };
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName));
}

function runOnDatabase(
  targetDbPath: string,
  policy: KernelPolicy,
  preservedMap: Readonly<Record<string, number>>,
): {
  signalsTableCreated: boolean;
  signalsTableReady: boolean;
  upgradedProjects: { id: string; previousMaxConcurrency: number; nextMaxConcurrency: number }[];
  preservedProjects: { id: string; maxConcurrency: number }[];
  integrityCheck: string;
} {
  const db = new DatabaseSync(targetDbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    const hadSignals = tableExists(db, 'signals');
    migrate(db);
    const hasSignals = tableExists(db, 'signals');

    const upgradedProjects: { id: string; previousMaxConcurrency: number; nextMaxConcurrency: number }[] = [];
    const preservedProjects: { id: string; maxConcurrency: number }[] = [];
    const targetConcurrency = policy.defaultProjectConcurrency;
    const now = Date.now();

    writeTransaction(db, () => {
      const projects = db.prepare('SELECT id, max_concurrency AS maxConcurrency FROM projects ORDER BY created_at, id')
        .all() as { id: string; maxConcurrency: number }[];
      const updateStmt = db.prepare('UPDATE projects SET max_concurrency = ?, updated_at = ? WHERE id = ?');

      for (const project of projects) {
        const current = Number(project.maxConcurrency);
        const pinned = preservedMap[project.id];
        if (pinned !== undefined) {
          if (current !== pinned) {
            updateStmt.run(pinned, now, project.id);
            upgradedProjects.push({ id: project.id, previousMaxConcurrency: current, nextMaxConcurrency: pinned });
          } else {
            preservedProjects.push({ id: project.id, maxConcurrency: current });
          }
          continue;
        }
        if (current === 1 && targetConcurrency > 1) {
          updateStmt.run(targetConcurrency, now, project.id);
          upgradedProjects.push({ id: project.id, previousMaxConcurrency: current, nextMaxConcurrency: targetConcurrency });
        } else {
          preservedProjects.push({ id: project.id, maxConcurrency: current });
        }
      }

      if (!hadSignals || upgradedProjects.length > 0) {
        appendEvent(db, {
          ts: now,
          entityType: 'kernel',
          entityId: 'migration-v2-wave1',
          eventType: 'migration.v2_wave1_applied',
          payload: {
            signalsTableCreated: !hadSignals && hasSignals,
            defaultProjectConcurrency: targetConcurrency,
            upgradedProjects,
            preservedProjects,
          },
        });
      }
    });

    const integrityRow = db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
    const integrityCheck = String(integrityRow?.integrity_check ?? 'unknown');
    return {
      signalsTableCreated: !hadSignals && hasSignals,
      signalsTableReady: hasSignals,
      upgradedProjects,
      preservedProjects,
      integrityCheck,
    };
  } finally {
    db.close();
  }
}

export function runV2Wave1Migration(options: MigrateV2Wave1Options): MigrateV2Wave1Report {
  const dbPath = resolve(options.dbPath);
  if (!existsSync(dbPath)) {
    throw new Error(`SQLite database not found: ${dbPath}`);
  }
  const policyOut = options.policyOut ? resolve(options.policyOut) : null;
  const dryRun = Boolean(options.dryRun);
  const preservedMap = { ...DEFAULT_PRESERVED_CONCURRENCY, ...(options.preservedConcurrencyProjects ?? {}) };
  const { policy, existed: policyExisted } = loadOrDefaultPolicy(policyOut ?? undefined);

  let tempDir: string | undefined;
  let workingDbPath = dbPath;
  try {
    if (dryRun) {
      tempDir = mkdtempSync(join(tmpdir(), 'agent-kernel-migrate-dryrun-'));
      workingDbPath = join(tempDir, basename(dbPath));
      copyFileSync(dbPath, workingDbPath);
      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(`${dbPath}${suffix}`)) {
          copyFileSync(`${dbPath}${suffix}`, `${workingDbPath}${suffix}`);
        }
      }
    }

    const dbResult = runOnDatabase(workingDbPath, policy, preservedMap);

    let policyStatus: MigrateV2Wave1Report['policyStatus'] = 'not_requested';
    if (policyOut) {
      if (policyExisted) {
        policyStatus = 'preserved';
      } else if (dryRun) {
        policyStatus = 'would_create';
      } else {
        const dir = dirname(policyOut);
        mkdirSync(dir, { recursive: true });
        const tmpFile = join(dir, `.policy-migrate-${process.pid}-${Date.now()}.tmp`);
        writeFileSync(tmpFile, `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
        renameSync(tmpFile, policyOut);
        policyStatus = 'created';
      }
    }

    const ok = dbResult.signalsTableReady && dbResult.integrityCheck === 'ok';
    return {
      ok,
      dryRun,
      dbPath,
      signalsTableCreated: dbResult.signalsTableCreated,
      signalsTableReady: dbResult.signalsTableReady,
      defaultProjectConcurrency: policy.defaultProjectConcurrency,
      upgradedProjects: dbResult.upgradedProjects,
      preservedProjects: dbResult.preservedProjects,
      policyOut,
      policyStatus,
      integrityCheck: dbResult.integrityCheck,
    };
  } finally {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

function main(): void {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      db: { type: 'string' },
      'policy-out': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  if (!values.db?.trim()) {
    throw new Error('Usage: migrate-v2-wave1 --db <path> [--policy-out <path>] [--dry-run]');
  }
  const report = runV2Wave1Migration({
    dbPath: values.db,
    ...(values['policy-out'] ? { policyOut: values['policy-out'] } : {}),
    dryRun: Boolean(values['dry-run']),
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
