import { closeSync, linkSync, mkdtempSync, openSync, rmSync, rmdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface BackupVerification {
  path: string;
  integrityCheck: string[];
}

export function verifyBackup(backupPath: string): BackupVerification {
  const path = resolve(backupPath);
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    database.exec('PRAGMA busy_timeout = 5000');
    const rows = database.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
    return { path, integrityCheck: rows.map((row) => row.integrity_check) };
  } finally {
    database.close();
  }
}

export function vacuumInto(database: DatabaseSync, destPath: string): BackupVerification {
  const path = resolve(destPath);
  const directory = mkdtempSync(join(dirname(path), '.ledger-'));
  const stagedPath = join(directory, 'snapshot.sqlite');
  try {
    closeSync(openSync(stagedPath, 'wx', 0o600));
    database.prepare('VACUUM INTO ?').run(stagedPath);
    const { integrityCheck } = verifyBackup(stagedPath);
    if (integrityCheck.length !== 1 || integrityCheck[0] !== 'ok') {
      throw new Error(`SQLite snapshot failed integrity_check: ${integrityCheck.join('; ')}`);
    }
    // Linking publishes the verified snapshot atomically and fails if the destination already exists.
    linkSync(stagedPath, path);
    return { path, integrityCheck };
  } finally {
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      rmSync(stagedPath + suffix, { force: true });
    }
    rmdirSync(directory);
  }
}

export function restoreFromBackup(backupPath: string, targetPath: string): BackupVerification {
  const source = new DatabaseSync(resolve(backupPath), { readOnly: true });
  try {
    source.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
    return vacuumInto(source, targetPath);
  } finally {
    source.close();
  }
}
