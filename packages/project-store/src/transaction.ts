import type { DatabaseSync } from "node:sqlite";

export class NestedTransactionError extends Error {
  public constructor() {
    super("A project-store transaction is already active on this connection.");
    this.name = "NestedTransactionError";
  }
}

/**
 * Runs `work` inside one `BEGIN IMMEDIATE` transaction and commits only if it returns
 * normally. `work` must be synchronous: an awaited gap would let other requests interleave
 * with the open transaction, so a returned promise rolls back and throws.
 */
export function runInTransaction<T>(database: DatabaseSync, work: () => T): T {
  if (database.isTransaction) {
    throw new NestedTransactionError();
  }

  database.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    if (result instanceof Promise) {
      // Prevent an unhandled rejection from the discarded promise.
      result.catch(() => undefined);
      throw new TypeError("Transaction work must be synchronous.");
    }
    database.exec("COMMIT");
    return result;
  } catch (error) {
    if (database.isTransaction) {
      database.exec("ROLLBACK");
    }
    throw error;
  }
}
