import type { DatabaseSync } from 'node:sqlite';

const transactions = new WeakSet<DatabaseSync>();

export function writeTransaction<T>(database: DatabaseSync, write: () => T): T {
  if (transactions.has(database)) {
    database.exec('SAVEPOINT nested_write');
    try {
      const result = write();
      database.exec('RELEASE nested_write');
      return result;
    } catch (error) {
      database.exec('ROLLBACK TO nested_write');
      database.exec('RELEASE nested_write');
      throw error;
    }
  }
  database.exec('BEGIN IMMEDIATE');
  transactions.add(database);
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
  } finally { transactions.delete(database); }
}
