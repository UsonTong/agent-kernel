import type { DatabaseSync } from 'node:sqlite';

export function writeTransaction<T>(database: DatabaseSync, write: () => T): T {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = write();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch (rollbackError) {
      // A severe SQLite error can roll back the transaction before this handler runs.
      if (!(rollbackError instanceof Error) || !rollbackError.message.includes('no transaction is active')) {
        throw new AggregateError([error, rollbackError], 'Ledger transaction and rollback failed');
      }
    }
    throw error;
  }
}
