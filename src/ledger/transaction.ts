import type { DatabaseSync } from 'node:sqlite';

const transactions = new WeakMap<DatabaseSync, Array<() => void>>();

export function afterCommit(database: DatabaseSync, notify: () => void): void {
  const callbacks = transactions.get(database);
  if (!callbacks) throw new Error('Expected a ledger write transaction');
  callbacks.push(notify);
}

export function writeTransaction<T>(database: DatabaseSync, write: () => T): T {
  const parent = transactions.get(database);
  if (parent) {
    const checkpoint = parent.length;
    database.exec('SAVEPOINT nested_write');
    try {
      const result = write();
      database.exec('RELEASE nested_write');
      return result;
    } catch (error) {
      parent.length = checkpoint;
      database.exec('ROLLBACK TO nested_write');
      database.exec('RELEASE nested_write');
      throw error;
    }
  }
  database.exec('BEGIN IMMEDIATE');
  const callbacks: Array<() => void> = [];
  transactions.set(database, callbacks);
  try {
    const result = write();
    database.exec('COMMIT');
    for (const notify of new Set(callbacks)) queueMicrotask(notify);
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
