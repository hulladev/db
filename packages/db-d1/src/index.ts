import { generation, installGuard, schemaGuard, schemaMismatch } from "./schema-guard.ts";
import { authoritative, initialStatements, migration } from "./migration.ts";
import { statementsFor } from "./statements.ts";
import { liveQueries } from "./live.ts";
import type { DatabaseOperation, QueryHandle, MutationHandle, Id, Insert, Patch, ReadDatabase, StatementDatabase, SchemaDefinition } from "@hulla/db";
import {
  DatabaseError, MutationOperation, parsePatch, prepareInsert,
  statementFunctions, type StatementCatalogue, type StatementBindings, type CompiledTable,
} from "@hulla/db/internal/engine";
import {
  SQLiteEngine, SQLiteLayout, type SQLiteBatchExecutor, type SQLiteRecord, type SQLiteStatement, type SQLiteValue,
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

type Options<S extends SchemaDefinition, P extends Prepared, F extends StatementCatalogue> = {
  schema: S;
  binding: Binding<P>;
  liveCallLimit?: number;
  functions?: F;
  /** Trusted request identity. Defaults to null. */
  identity?: unknown;
};
export interface D1DatabaseHandle<S extends SchemaDefinition, F extends StatementCatalogue = {}> extends StatementDatabase<S> {
  readonly functions: StatementBindings<F>;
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

async function open<S extends SchemaDefinition, P extends Prepared, const F extends StatementCatalogue = {}>(
  { schema, binding, liveCallLimit = 32, functions, identity = null }: Options<S, P, F>, initialize: boolean,
): Promise<D1DatabaseHandle<S, F>> {
  authoritative(schema);
  if (!Number.isSafeInteger(liveCallLimit) || liveCallLimit < 1) throw new RangeError("liveCallLimit must be a positive integer");
  // Validate registration before provisioning. No caller receives the bound
  // functions until storage and the request-owned executor are ready.
  const bound = functions === undefined ? Object.freeze({}) as StatementBindings<F>
    : statementFunctions(schema, functions, identity, (op, validate) => statements.execute(op, validate));
  const storage = executor(binding);
  const layout = new SQLiteLayout(schema);
  const marker = "_hulla_d1_meta";
  const exists = async () => (await storage.execute("SELECT name FROM sqlite_schema WHERE name = ?", [marker])).length > 0;
  if (initialize && !await exists()) {
    try {
      await storage.batch(initialStatements(layout));
    } catch (error) {
      // A concurrent initializer can win the whole DDL batch.
      if (!await exists()) throw error;
    }
  }
  const inspect = () => storage.execute(`SELECT contract, CAST(${generation} AS TEXT) AS epoch FROM ${marker} WHERE id=1`);
  let [meta] = await inspect();
  if (meta?.contract !== layout.contract) throw schemaMismatch();
  if (initialize && meta.epoch === null) {
    await storage.batch(installGuard);
    [meta] = await inspect();
    if (meta?.contract !== layout.contract) throw schemaMismatch();
  }
  if (typeof meta.epoch !== "string") throw new Error("Run d1.initialize to install the D1 schema guard");
  const guard = schemaGuard(storage, meta.epoch);
  const engine = new SQLiteEngine({ execute: (sql, parameters) => guard.read({ sql, parameters: parameters ?? [] }) }, schema);
  const markers = "_hulla_d1_table_revisions";
  // Bind a receipt to logical field names and wire values, which survive physical column renames.
  type Command = { table: CompiledTable; statement: SQLiteStatement; method: string; fields: (string | undefined)[] };
  const commands = new WeakMap<D1Write, Command>();
  function write<K>(table: CompiledTable, key: K, statement: SQLiteStatement, method: string, fields: (string | undefined)[]): D1Write<K> {
    const command: D1Write<K> = Object.freeze({ key, [writeBrand]: true as const });
    commands.set(command, { table, statement, method, fields });
    return command;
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
    return write(table, key, { ...statement, sql }, upsert ? "upsert" : "insert",
      Object.keys(table.fields).map(field => field === table.primaryKey || Object.hasOwn(input, field) ? field : undefined));
  }

  const head = { sql: `SELECT CAST(revision AS TEXT) AS revision FROM ${marker} WHERE id = 1 AND ${guard.predicate}`, parameters: guard.parameters };
  async function revision() {
    const [row] = await storage.execute(head.sql, head.parameters);
    if (typeof row?.revision !== "string") throw schemaMismatch();
    return row.revision;
  }
  const statements = statementsFor(schema, engine, guard);
  const { database, invalidate } = statements;
  const watch = liveQueries(schema, { execute: storage.execute, batch: guard.checkedBatch }, { sql: `SELECT CAST(revision AS TEXT) AS revision,
    (SELECT json_group_object(name, CAST(revision AS TEXT)) FROM ${markers}) AS tables FROM ${marker} WHERE id=1 AND ${guard.predicate}`, parameters: guard.parameters }, liveCallLimit);
  return {
    ...database,
    functions: bound,
    live<T>(query: (db: ReadDatabase<S>) => DatabaseOperation<T>, options: { pollIntervalMs?: number; maxDurationMs?: number } = {}) {
      return watch(query, options.pollIntervalMs ?? 2000, options.maxDurationMs ?? 300_000);
    },
    prepare: {
      insert: <T extends Table<S>>(name: T, input: Insert<S, T>) => insertion(name, input, false),
      upsert: <T extends Table<S>>(name: T, input: Insert<S, T>) => insertion(name, input, true),
      update<T extends Table<S>>(name: T, key: Id<S, T>, patch: Patch<S, T>) {
        const table = engine.table(name);
        const parameters: SQLiteValue[] = [];
        const values = parsePatch(schema, name, patch);
        const assignments = Object.entries(values).map(([field, value]) =>
          `${engine.column(table, field)} = ${engine.bind(table, field, encode(table, field, value), parameters)}`);
        if (!assignments.length) throw new TypeError("D1 updates require at least one field");
        const primary = table.primaryKey;
        const where = `${engine.column(table, primary)} = ${engine.bind(table, primary, encode(table, primary, key), parameters)}`;
        return write(table, key, { sql: `UPDATE ${engine.physical(table)} SET ${assignments.join(", ")} WHERE ${where}`, parameters }, "update", [...Object.keys(values), primary]);
      },
      delete<T extends Table<S>>(name: T, key: Id<S, T>) {
        const table = engine.table(name);
        const parameters: SQLiteValue[] = [];
        const primary = table.primaryKey;
        const where = `${engine.column(table, primary)} = ${engine.bind(table, primary, encode(table, primary, key), parameters)}`;
        return write(table, key, { sql: `DELETE FROM ${engine.physical(table)} WHERE ${where}`, parameters }, "delete", [primary]);
      },
    },
    batch(writes: readonly D1Write[], options?: { requestId?: string }): MutationHandle<void> {
      return new MutationOperation<void>(async () => {
        const affected = new Set<string>();
        const payload: unknown[] = [];
        const statements = writes.map(command => {
          const prepared = commands.get(command);
          if (!prepared) throw new TypeError("D1 write belongs to another database handle");
          engine.markWritten(affected, prepared.table.name, prepared.method === "delete");
          if (options?.requestId !== undefined) {
            const values: [string, SQLiteValue][] = [];
            for (const [i, field] of prepared.fields.entries()) {
              if (field !== undefined) values.push([field, prepared.statement.parameters![i]!]);
            }
            values.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
            payload.push([prepared.method, prepared.table.name, values]);
          }
          return prepared.statement;
        });
        const invalidations = statements.length ? invalidate(affected) : [];
        const requestId = options?.requestId;
        if (requestId === undefined) {
          if (statements.length) await guard.write([...statements, ...invalidations]);
          else await revision();
          return;
        }
        if (typeof requestId !== "string" || !requestId.length || requestId.length > 512) throw new RangeError("Invalid D1 requestId");
        const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(payload)));
        const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
        try {
          await guard.write([
            { sql: "INSERT INTO _hulla_d1_receipts (request_id, digest, created_at) VALUES (?, ?, unixepoch())", parameters: [requestId, digest] },
            ...statements,
            ...invalidations,
          ]);
        } catch (error) {
          if (error instanceof DatabaseError && error.code === "schema_mismatch") throw error;
          const [receipt] = await guard.read({ sql: "SELECT digest FROM _hulla_d1_receipts WHERE request_id = ?", parameters: [requestId] });
          if (!receipt) throw error;
          if (receipt.digest !== digest) throw new DatabaseError({ code: "request_conflict", message: "D1 requestId was already used for a different batch" });
        }
      });
    },
    /** Durable invalidation cursor for writes committed through this provider. */
    revision,
  };
}

export const d1 = Object.assign(
  <S extends SchemaDefinition, P extends Prepared, const F extends StatementCatalogue = {}>(options: Options<S, P, F>) => open(options, false),
  { migration, initialize: <S extends SchemaDefinition, P extends Prepared, const F extends StatementCatalogue = {}>(options: Options<S, P, F>) => open(options, true) },
);

export { liveResponse } from "./response.ts";
