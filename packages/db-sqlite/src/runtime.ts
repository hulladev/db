import { executeInOrder, isWrite, writesData, type StorageRequest, type StorageOperation } from "@hulla/db/internal/engine";
import { failStorageStartup, registerClientStorage, registerStorageExecution, registerStorageChanges, registerStorageFootprint, transactionDatabase, type WriteDatabase, type StorageExecution, type StorageChange } from "@hulla/db/internal/engine";
import type { ReadDatabase, SchemaDefinition } from "@hulla/db";
import type { SQLiteDriver } from "./driver.ts";
import { sqliteFailure } from "./layout.ts";
import { SQLiteEngine } from "./engine.ts";
import { sqliteClientStorage } from "./client-storage.ts";
type Access = "read" | "write";


export interface SQLiteOptions {
  /** Platform CSPRNG when Web Crypto is unavailable. */
  readonly randomBytes?: (length: number) => Uint8Array;
  /** Callback deadline, excluding time in the connection queue. Defaults to 5000. */
  readonly transactionTimeoutMs?: number;
}
export interface SQLiteDatabase<S extends SchemaDefinition> extends WriteDatabase<S> {
  /** Runs once. Use only the supplied tx until the callback completes. */
  transaction<T>(handler: (tx: WriteDatabase<S>) => T | PromiseLike<T>): Promise<T>;
  readTransaction<T>(handler: (tx: ReadDatabase<S>) => T | PromiseLike<T>): Promise<T>;
  watchExternalChanges(invalidate: () => void): () => void;
  close(): Promise<void>;
}

/** Open schema-typed local storage. The driver belongs exclusively to the returned handle. */
export async function openSQLiteDatabase<S extends SchemaDefinition>(schema: S, driver: SQLiteDriver, options: SQLiteOptions = {}, initialize = false, privateMemory = false): Promise<SQLiteDatabase<S>> {
  const failOpen = (error: unknown) => failStorageStartup(error, () => driver.close());
  let engine: SQLiteEngine;
  const timeoutMs = options.transactionTimeoutMs ?? 5000;
  try {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new TypeError("transactionTimeoutMs must be an integer from 1 to 60000");
    engine = new SQLiteEngine(driver, schema, options.randomBytes);
  }
  catch (error) { return failOpen(error); }
  let closed = false, userTransaction = false, queued = 0;
  let tail: Promise<unknown> = Promise.resolve();
  function checkDeadline(deadline: number) {
    if (performance.now() >= deadline) throw sqliteFailure("transaction_timeout", "SQLite transaction exceeded its deadline");
  }
  function enqueue<T>(handler: (deadline: number) => T | PromiseLike<T>, access: Access | "autocommit", internal = false): Promise<T> {
    if (closed) return Promise.reject(sqliteFailure("database_closed", "Database is closed"));
    if (userTransaction && !internal) return Promise.reject(sqliteFailure("transaction_scope", "Use the supplied tx while a SQLite transaction is active"));
    if (queued >= 64) return Promise.reject(sqliteFailure("capacity", "SQLite connection queue is full"));
    queued++;
    const result = tail.then(async () => {
      let began = false;
      try {
        if (access !== "autocommit") {
          await engine.execute(access === "write" ? "BEGIN IMMEDIATE" : "BEGIN");
          began = true;
        }
        const deadline = began ? performance.now() + timeoutMs : Infinity;
        const value = await handler(deadline);
        if (began) {
          checkDeadline(deadline);
          await engine.execute("COMMIT");
        }
        return value;
      } catch (error) {
        if (began) {
          try { await engine.execute("ROLLBACK"); }
          catch { closed = true; await driver.close(); }
        }
        throw error;
      } finally { queued--; }
    });
    tail = result.catch(() => {});
    return result;
  }
  const listeners = new Set<(change: StorageChange) => void>();
  const notify = (change: StorageChange) => { for (const listener of [...listeners]) listener(change); };
  let storage: ReturnType<typeof sqliteClientStorage>;
  try { storage = sqliteClientStorage(engine, schema, handler => enqueue(handler, "write", true), notify); }
  catch (error) { return failOpen(error); }
  try { if (initialize) await engine.initialize(); else await engine.verify(); }
  catch (error) { return failOpen(error); }
  function guard(operation: StorageOperation) {
    if (storage.isReplica(operation.table)) {
      if (isWrite(operation)) throw sqliteFailure("replica_read_only", "Write through a server mutation; offline calls queue that mutation explicitly");
      storage.assertReadable(operation.table);
      return true;
    }
    return false;
  }

  function transaction<T>(handler: (tx: WriteDatabase<S>) => T | PromiseLike<T>, access: Access): Promise<T> {
    return enqueue(async deadline => {
      userTransaction = true;
      let replicaEpoch: number | undefined;
      const reads = new Set<string>(), writes = new Set<string>();
      let live = true, pending = 0, failed = false;
      let failure: unknown;
      let statements: Promise<unknown> = Promise.resolve();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const request = (request: StorageRequest, validate?: (result: unknown) => void) => {
        if (!live) return Promise.reject(sqliteFailure("transaction_closed", "Transaction handle is no longer active"));
        if (pending >= 64) {
          failed = true; failure = sqliteFailure("capacity", "Too many queued SQLite operations");
          return Promise.reject(failure);
        }
        pending++;
        const result = statements.then(async () => {
          if (!live) throw sqliteFailure("transaction_closed", "Transaction handle is no longer active");
          const result = await executeInOrder(request, async operation => {
            checkDeadline(deadline);
            if (!live) throw sqliteFailure("transaction_closed", "Transaction handle is no longer active");
            if (guard(operation)) replicaEpoch ??= storage.epoch;
            const value = await engine.operation(operation);
            if (isWrite(operation)) engine.markWritten(writes, operation.table, operation.method === "delete");
            else reads.add(operation.table);
            return value;
          });
          validate?.(result);
          return result;
        }).catch(error => { failed = true; failure = error; throw error; }).finally(() => { pending--; });
        statements = result;
        void result.catch(() => {});
        return result;
      };
      try {
        const tx = transactionDatabase(schema, access === "write", request) as WriteDatabase<S>;
        registerStorageFootprint(tx, { reads, writes });
        const result = await Promise.race([
          Promise.resolve().then(() => handler(tx)),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(sqliteFailure("transaction_timeout", "SQLite transaction callback exceeded its deadline")), timeoutMs);
          }),
        ]);
        live = false;
        if (pending) throw sqliteFailure("unawaited_operations", "Await all database operations before returning from a transaction");
        if (failed) throw failure;
        if (replicaEpoch !== undefined && replicaEpoch !== storage.epoch) throw sqliteFailure("context_changed", "Replica scope changed during the transaction");
        return result;
      } finally {
        clearTimeout(timer);
        live = false;
        // An already-started asynchronous driver operation must finish before rollback.
        await statements.catch(() => {});
        userTransaction = false;
      }
    }, access);
  }
  const execute: StorageExecution = async (operation, validate, committed) => {
    if (operation.method === "batch") {
      const writes = new Set<string>();
      const result = await enqueue(async deadline => {
        const epoch = storage.epoch;
        const replica = operation.operations.map(guard).some(Boolean);
        const values = await executeInOrder(operation, async item => {
          checkDeadline(deadline);
          if (isWrite(item)) engine.markWritten(writes, item.table, item.method === "delete");
          return engine.operation(item);
        });
        if (replica && epoch !== storage.epoch) throw sqliteFailure("context_changed", "Replica scope changed");
        return values;
      }, writesData(operation) ? "write" : "read");
      if (writes.size) committed?.(writes);
      return result;
    }
    const write = isWrite(operation);
    // A standalone SELECT owns its SQLite snapshot. A plain single insert is
    // fully checked before SQL. Keep a rollback boundary for multi-step writes
    // and every operation with a pre-commit result check.
    const atomic = !write || (!validate && (operation.method === "insert"
      ? !operation.conflict && !Array.isArray(operation.values)
      : operation.countOnly && driver.executeChanges !== undefined));
    const result = await enqueue(async () => {
      const replica = guard(operation), epoch = storage.epoch;
      const result = await engine.operation(operation);
      if (replica && epoch !== storage.epoch) throw sqliteFailure("context_changed", "Replica scope changed");
      validate?.(result);
      return result;
    }, atomic ? "autocommit" : "write");
    if (write && committed) {
      const tables = new Set<string>();
      engine.markWritten(tables, operation.table, operation.method === "delete");
      committed(tables);
    }
    return result;
  };
  const root = transactionDatabase(schema, true, execute) as WriteDatabase<S>;
  let closing: Promise<void> | undefined;
  const database = Object.freeze({
    ...root,
    transaction: <T>(handler: (tx: WriteDatabase<S>) => T | PromiseLike<T>) => transaction(handler, "write"),
    readTransaction: <T>(handler: (tx: ReadDatabase<S>) => T | PromiseLike<T>) => transaction(handler, "read"),
    watchExternalChanges(invalidate: () => void) {
      if (privateMemory) return () => {};
      let active = true;
      let previous: number | undefined;
      let missedCheck = false;
      let timer: ReturnType<typeof setTimeout>;
      const poll = async () => {
        try {
          const rows = await enqueue(() => engine.execute("PRAGMA data_version"), "autocommit", true);
          const version = rows[0]?.data_version;
          if (active && typeof version === "number") {
            if (missedCheck || (previous !== undefined && previous !== version)) invalidate();
            missedCheck = false;
            previous = version;
          }
        } catch {
          // A busy or full connection can be checked again after the interval.
          missedCheck = true;
        } finally {
          if (active && !closed) timer = setTimeout(poll, 500);
        }
      };
      void poll();
      return () => { active = false; clearTimeout(timer); };
    },
    close() {
      if (userTransaction) return Promise.reject(sqliteFailure("transaction_scope", "Close SQLite after the transaction completes"));
      if (!closing) { closed = true; closing = tail.then(() => driver.close()); }
      return closing;
    },
  } satisfies SQLiteDatabase<S>);
  registerClientStorage(database, storage.factory);
  registerStorageExecution(database, execute);
  registerStorageChanges(database, listener => { listeners.add(listener); return () => { listeners.delete(listener); }; });
  return database;
}
