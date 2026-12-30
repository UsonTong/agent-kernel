import { chmodSync, closeSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { vacuumInto, type BackupVerification } from './backup.js';
import { appendEvent, queryEvents, type EventInput, type EventQuery, type LedgerEvent } from './events.js';
import { migrate } from './migrations.js';
import { afterCommit, writeTransaction } from './transaction.js';
import { OutboxStore, notificationType } from '../outbox/store.js';

const busyTimeoutMs = 5000;
const walRetrySignal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

function isMemoryDatabasePath(path: string): boolean {
  const trimmed = path.trim();
  return trimmed === ':memory:' || trimmed.startsWith('file::memory:');
}

export function resolveDocsDir(
  dbPath: string,
  docsDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const explicit = docsDir?.trim();
  if (explicit) return explicit;
  const fromEnv = env.KERNEL_PROJECT_DOCS_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  const dataDir = env.KERNEL_DATA_DIR?.trim();
  if (dataDir) return join(resolve(dataDir), 'projects');
  const trimmedPath = dbPath.trim();
  if (trimmedPath && !isMemoryDatabasePath(trimmedPath)) {
    return join(dirname(resolve(trimmedPath)), 'projects');
  }
  return platform === 'win32'
    ? join(tmpdir(), 'agent-kernel', 'projects')
    : '/srv/kernel/projects';
}

function enableWal(database: DatabaseSync, path: string): void {
  const deadline = performance.now() + busyTimeoutMs;
  for (;;) {
    try {
      const result = database.prepare('PRAGMA journal_mode = WAL').get();
      if (result?.journal_mode !== 'wal') throw new Error(`Could not enable WAL for ${path}`);
      return;
    } catch (error) {
      const { errcode } = error as { errcode?: number };
      const remaining = deadline - performance.now();
      // Concurrent rollback-journal upgrades can return SQLITE_BUSY without invoking the busy handler.
      if (errcode === undefined || (errcode & 0xff) !== 5 || remaining <= 0) throw error;
      Atomics.wait(walRetrySignal, 0, 0, Math.min(20, remaining));
    }
  }
}

export class Ledger {
  readonly path: string;
  readonly db: DatabaseSync;
  readonly docsDir: string;
  readonly outbox: OutboxStore;
  private readonly listeners = new Set<(event: LedgerEvent) => void>();

  onCommittedEvent(listener: (event: LedgerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  constructor(path: string, docsDir?: string, env: NodeJS.ProcessEnv = process.env) {
    const isMemory = isMemoryDatabasePath(path);
    this.path = isMemory ? path.trim() : resolve(path);
    this.docsDir = resolveDocsDir(this.path, docsDir);
    if (!isMemory) {
      try {
        closeSync(openSync(this.path, 'wx', 0o600));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      if (process.platform !== 'win32') chmodSync(this.path, 0o600);
    }

    this.db = new DatabaseSync(this.path);
    try {
      this.db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      if (!isMemory) enableWal(this.db, this.path);
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;');
      migrate(this.db);
      this.outbox = new OutboxStore(this.db, env);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  appendEvent(input: EventInput): LedgerEvent {
    const type = this.outbox.enabled && notificationType(input);
    if (!type && !this.listeners.size) return appendEvent(this.db, input);
    return writeTransaction(this.db, () => {
      const event = appendEvent(this.db, input);
      if (type) this.outbox.enqueue(event, type);
      if (this.listeners.size) afterCommit(this.db, () => {
        for (const listener of this.listeners) listener(event);
      });
      return event;
    });
  }

  queryEvents(query?: EventQuery): LedgerEvent[] {
    return queryEvents(this.db, query);
  }

  backupTo(destPath: string): BackupVerification {
    return vacuumInto(this.db, destPath);
  }
}
