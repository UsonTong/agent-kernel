import { chmodSync, closeSync, openSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { vacuumInto, type BackupVerification } from './backup.js';
import { appendEvent, queryEvents, type EventInput, type EventQuery, type LedgerEvent } from './events.js';
import { migrate } from './migrations.js';

const busyTimeoutMs = 5000;
const walRetrySignal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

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

  constructor(path: string, readonly docsDir = process.env.KERNEL_PROJECT_DOCS_DIR || '/srv/kernel/projects') {
    this.path = resolve(path);
    try {
      closeSync(openSync(this.path, 'wx', 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (process.platform !== 'win32') chmodSync(this.path, 0o600);

    this.db = new DatabaseSync(this.path);
    try {
      this.db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      enableWal(this.db, this.path);
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;');
      migrate(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  appendEvent(input: EventInput): LedgerEvent {
    return appendEvent(this.db, input);
  }

  queryEvents(query?: EventQuery): LedgerEvent[] {
    return queryEvents(this.db, query);
  }

  backupTo(destPath: string): BackupVerification {
    return vacuumInto(this.db, destPath);
  }
}
