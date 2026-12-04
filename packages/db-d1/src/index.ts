import { liveQueries } from "./live.ts";
import type { DatabaseOperation, QueryHandle, MutationHandle, Id, Insert, Patch, ReadDatabase, SchemaDefinition } from "@hulla/db";
import {
  DatabaseError, MutationOperation, parsePatch, prepareInsert, replicaSources, transactionDatabase,
  type CompiledTable,
} from "@hulla/db/internal/engine";
import {
  SQLiteEngine, type SQLiteBatchExecutor, type SQLiteRecord, type SQLiteStatement, type SQLiteValue,
} from "@hulla/db-sqlite/internal/statements";

/** Structural subset shared by Cloudflare's D1Database and D1DatabaseSession. */
interface Prepared {
  bind(...parameters: SQLiteValue[]): Prepared;
  all(): Promise<{ results: unknown[] }>;
}
interface Binding<P extends Prepared> {
  prepare(sql: string): P;
  batch(statements: P[]): Promise<{ results: unknown[] }[]>;
}

function executor<P extends Prepared>(binding: Binding<P>): SQLiteBatchExecutor {
  function prepare(sql: string, parameters: readonly SQLiteValue[] = []) {
    const statement = binding.prepare(sql);
    return parameters.length ? statement.bind(...parameters) as P : statement;
  }
  return {
    async execute(sql, parameters) {
      return (await prepare(sql, parameters).all()).results as SQLiteRecord[];
    },
    async batch(statements) {
      if (!statements.length) return [];
      const results = await binding.batch(statements.map(s => prepare(s.sql, s.parameters)));
      return results.map(result => result.results as SQLiteRecord[]);
    },
  };
}

type Table<S extends SchemaDefinition> = Extract<keyof S["tables"], string>;
const writeBrand: unique symbol = Symbol("D1 write");
export interface D1Write<K = unknown> {
  readonly key: K;
  readonly [writeBrand]: true;
}

type Options<S extends SchemaDefinition, P extends Prepared> = { schema: S; binding: Binding<P>; liveCallLimit?: number };
export interface D1DatabaseHandle<S extends SchemaDefinition> extends ReadDatabase<S> {
  live<T>(query: (db: ReadDatabase<S>) => DatabaseOperation<T>, options?: { pollIntervalMs?: number; maxDurationMs?: number }): QueryHandle<T>;
  readonly prepare: {
    insert<T extends Table<S>>(name: T, input: Insert<S, T>): D1Write<Id<S, T>>;
    upsert<T extends Table<S>>(name: T, input: Insert<S, T>): D1Write<Id<S, T>>;
    update<T extends Table<S>>(name: T, key: Id<S, T>, patch: Patch<S, T>): D1Write<Id<S, T>>;
    delete<T extends Table<S>>(name: T, key: Id<S, T>): D1Write<Id<S, T>>;
  };
  batch(writes: readonly D1Write[], options?: { requestId?: string }): MutationHandle<void>;
  revision(): Promise<string>;
}

async function open<S extends SchemaDefinition, P extends Prepared>({ schema, binding, liveCallLimit = 32 }: Options<S, P>, initialize: boolean): Promise<D1DatabaseHandle<S>> {
  if (Object.values(schema.tables).some(table => replicaSources.has(table))) {
    throw new TypeError("D1 requires authoritative tables");
  }
  if (!Number.isSafeInteger(liveCallLimit) || liveCallLimit < 1) throw new RangeError("liveCallLimit must be a positive integer");
  const storage = executor(binding);
  const engine = new SQLiteEngine(storage, schema);
  const marker = "_hulla_d1_meta";
  const exists = async () => (await storage.execute("SELECT name FROM sqlite_schema WHERE name = ?", [marker])).length > 0;
  if (initialize && !await exists()) {
    try {
      await storage.batch([
        { sql: `CREATE TABLE ${marker} (id INTEGER PRIMARY KEY CHECK(id = 1), contract TEXT NOT NULL, revision INTEGER NOT NULL) STRICT` },
        { sql: `INSERT INTO ${marker} VALUES (1, ?, 0)`, parameters: [engine.contract] },
        { sql: "CREATE TABLE _hulla_d1_receipts (request_id TEXT PRIMARY KEY, digest TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT" },
        { sql: "CREATE TABLE _hulla_d1_table_revisions (name TEXT PRIMARY KEY, revision INTEGER NOT NULL) STRICT" },
        ...Array.from(engine.schemaStatements(), sql => ({ sql })),
      ]);
    } catch (error) {
      // A concurrent initializer can win the whole DDL batch.
      if (!await exists()) throw error;
    }
  }
  const [meta] = await storage.execute(`SELECT contract FROM ${marker} WHERE id = 1`);
  if (meta?.contract !== engine.contract) throw new DatabaseError({ code: "schema_mismatch", message: "D1 schema differs from the application contract" });
  const markers = "_hulla_d1_table_revisions";
  type Command = { table: CompiledTable; statement: SQLiteStatement };
  const commands = new WeakMap<D1Write, Command>();
  function write<K>(table: CompiledTable, key: K, statement: SQLiteStatement): D1Write<K> {
    const command: D1Write<K> = Object.freeze({ key, [writeBrand]: true as const });
    commands.set(command, { table, statement });
    return command;
  }
  const dependents = new Map(engine.tables.map(table => [table.name, new Set<string>()]));
  for (const table of engine.tables) for (const field of Object.values(table.fields)) {
    if (typeof field.target === "string" && field.onDelete !== "restrict") dependents.get(field.target)?.add(table.name);
  }
  function encode(table: CompiledTable, name: string, value: unknown) {
    const encoded = table.fields[name]!.encode(value);
    return typeof encoded === "bigint" ? encoded.toString() : encoded;
  }
  function insertion<T extends Table<S>>(name: T, input: Insert<S, T>, upsert: boolean) {
    const table = engine.table(name);
    const parsed = prepareInsert(schema, name, input, false);
    const encoded = Object.fromEntries(Object.entries(parsed).map(([field, value]) => [field, encode(table, field, value)]));
    if (upsert && !Object.hasOwn(encoded, table.primaryKey)) throw new TypeError("D1 upserts require an explicit primary key");
    const row = engine.prepareRow(table, encoded);
    const statement = engine.insertStatement(table, row);
    let sql = statement.sql;
    if (upsert) {
      const fields = Object.keys(table.fields).filter(field => field !== table.primaryKey);
      const assignments = fields.map(field => engine.column(table, field)).map(column => `${column} = excluded.${column}`);
      sql += ` ON CONFLICT (${engine.column(table, table.primaryKey)}) `;
      sql += assignments.length ? `DO UPDATE SET ${assignments.join(", ")}` : "DO NOTHING";
    }
    const key = table.fields[table.primaryKey]!.decode(row[table.primaryKey]) as Id<S, T>;
    return write(table, key, { ...statement, sql });
  }
  const read = transactionDatabase(schema, false, operation => engine.operation(operation)) as ReadDatabase<S>;
  const head = { sql: `SELECT CAST(revision AS TEXT) AS revision FROM ${marker} WHERE id = 1` };
  const watch = liveQueries(schema, storage, { sql: `SELECT CAST(revision AS TEXT) AS revision,
    (SELECT json_group_object(name, CAST(revision AS TEXT)) FROM ${markers}) AS tables FROM ${marker} WHERE id=1` }, liveCallLimit);
  return {
    select: read.select,
    live<T>(query: (db: ReadDatabase<S>) => DatabaseOperation<T>, options: { pollIntervalMs?: number; maxDurationMs?: number } = {}) {
      return watch(query, options.pollIntervalMs ?? 2000, options.maxDurationMs ?? 300_000);
    },
    prepare: {
      insert: <T extends Table<S>>(name: T, input: Insert<S, T>) => insertion(name, input, false),
      upsert: <T extends Table<S>>(name: T, input: Insert<S, T>) => insertion(name, input, true),
      update<T extends Table<S>>(name: T, key: Id<S, T>, patch: Patch<S, T>) {
        const table = engine.table(name);
        const parameters: SQLiteValue[] = [];
        const assignments = Object.entries(parsePatch(schema, name, patch)).map(([field, value]) =>
          `${engine.column(table, field)} = ${engine.bind(table, field, encode(table, field, value), parameters)}`);
        if (!assignments.length) throw new TypeError("D1 updates require at least one field");
        const primary = table.primaryKey;
        const where = `${engine.column(table, primary)} = ${engine.bind(table, primary, encode(table, primary, key), parameters)}`;
        return write(table, key, { sql: `UPDATE ${engine.physical(table)} SET ${assignments.join(", ")} WHERE ${where}`, parameters });
      },
      delete<T extends Table<S>>(name: T, key: Id<S, T>) {
        const table = engine.table(name);
        const parameters: SQLiteValue[] = [];
        const primary = table.primaryKey;
        const where = `${engine.column(table, primary)} = ${engine.bind(table, primary, encode(table, primary, key), parameters)}`;
        return write(table, key, { sql: `DELETE FROM ${engine.physical(table)} WHERE ${where}`, parameters });
      },
    },
    batch(writes: readonly D1Write[], options?: { requestId?: string }): MutationHandle<void> {
      return new MutationOperation<void>(async () => {
        const affected = new Set<string>();
        const statements = writes.map(command => {
          const prepared = commands.get(command);
          if (!prepared) throw new TypeError("D1 write belongs to another database handle");
          affected.add(prepared.table.name);
          return prepared.statement;
        });
        // Cascades (including set-null) can affect selections on other tables.
        for (const table of affected) for (const dependent of dependents.get(table) ?? []) affected.add(dependent);
        if (statements.length) statements.push({ sql: `UPDATE ${marker} SET revision = revision + 1 WHERE id = 1` });
        const invalidations = statements.length ? [{
          sql: `INSERT INTO ${markers} (name, revision) SELECT keys.value, meta.revision FROM json_each(?) AS keys, ${marker} AS meta WHERE meta.id=1
            ON CONFLICT(name) DO UPDATE SET revision=excluded.revision`,
          parameters: [JSON.stringify([...affected].map(name => engine.physical(engine.table(name))))],
        }] : [];
        const requestId = options?.requestId;
        if (requestId === undefined) {
          if (statements.length) await storage.batch([...statements, ...invalidations]);
          return;
        }
        if (typeof requestId !== "string" || !requestId.length || requestId.length > 512) throw new RangeError("Invalid D1 requestId");
        const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(statements)));
        const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
        try {
          await storage.batch([
            { sql: "INSERT INTO _hulla_d1_receipts (request_id, digest, created_at) VALUES (?, ?, unixepoch())", parameters: [requestId, digest] },
            ...statements,
            ...invalidations,
          ]);
        } catch (error) {
          const [receipt] = await storage.execute("SELECT digest FROM _hulla_d1_receipts WHERE request_id = ?", [requestId]);
          if (!receipt) throw error;
          if (receipt.digest !== digest) throw new DatabaseError({ code: "request_conflict", message: "D1 requestId was already used for a different batch" });
        }
      });
    },
    /** Durable invalidation cursor for writes committed through this provider. */
    async revision(): Promise<string> {
      const [row] = await storage.execute(head.sql);
      if (typeof row?.revision !== "string") throw new Error("Missing D1 revision");
      return row.revision;
    },
  };
}

export const d1 = Object.assign(
  <S extends SchemaDefinition, P extends Prepared>(options: Options<S, P>) => open(options, false),
  { initialize: <S extends SchemaDefinition, P extends Prepared>(options: Options<S, P>) => open(options, true) },
);
