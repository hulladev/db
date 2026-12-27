import { schemaGuard, schemaMismatch } from "./schema-guard.ts";
import { authoritative, initialStatements, migration } from "./migration.ts";
import { statementsFor } from "./statements.ts";
import { liveQueries } from "./live.ts";
import type { DatabaseOperation, QueryHandle, MutationHandle, Id, Insert, Patch, ReadDatabase, StatementDatabase, SchemaDefinition } from "@hulla/db";
import {
  DatabaseError, MutationOperation, parsePatch, prepareInsert, type Predicate,
  statementFunctions, type StatementCatalogue, type StatementBindings, type CompiledTable,
} from "@hulla/db/internal/engine";
import {
  SQLiteCompiler, type SQLiteBatchExecutor, type SQLiteRecord, type SQLiteStatement, type SQLiteValue,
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
  /** Defer contract verification to the first operation. Initialization always verifies. */
  verify?: "open" | "first-use";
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
  { schema, binding, verify = "open", liveCallLimit = 32, functions, identity = null }: Options<S, P, F>, initialize: boolean,
): Promise<D1DatabaseHandle<S, F>> {
  authoritative(schema);
  if (verify !== "open" && verify !== "first-use") throw new TypeError("Invalid D1 verification mode");
  if (!Number.isSafeInteger(liveCallLimit) || liveCallLimit < 1) throw new RangeError("liveCallLimit must be a positive integer");
  // Validate registration before provisioning. No caller receives the bound
  // functions until storage and the request-owned executor are ready.
  const bound = functions === undefined ? Object.freeze({}) as StatementBindings<F>
    : statementFunctions(schema, functions, identity, (op, validate) => statements.execute(op, validate));
  const storage = executor(binding);
  const compiler = new SQLiteCompiler(schema);
  const marker = "_hulla_d1_meta";
  const exists = async () => (await storage.execute("SELECT name FROM sqlite_schema WHERE name = ?", [marker])).length > 0;
  if (initialize && !await exists()) {
    try {
      await storage.batch(initialStatements(compiler));
    } catch (error) {
      // A concurrent initializer can win the whole DDL batch.
      if (!await exists()) throw error;
    }
  }
  const guard = schemaGuard(storage, compiler.contract);
  if (initialize || verify === "open") await guard.ready(initialize);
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
  function byKey(table: CompiledTable, key: unknown): Predicate[] {
    const field = table.primaryKey;
    return [{ kind: "compare", field, operator: "=", operand: { kind: "value", value: encode(table, field, key) } }];
  }
  function insertion<T extends Table<S>>(name: T, input: Insert<S, T>, upsert: boolean) {
    const table = compiler.table(name);
    const parsed = prepareInsert(schema, name, input, false);
    const encoded = Object.fromEntries(Object.entries(parsed).map(([field, value]) => [field, encode(table, field, value)]));
    if (upsert && !Object.hasOwn(encoded, table.primaryKey)) throw new TypeError("D1 upserts require an explicit primary key");
    const row = compiler.prepareRow(table, encoded);
    const statement = compiler.insertStatement(table, row, upsert);
    const key = table.fields[table.primaryKey]!.decode(row[table.primaryKey]) as Id<S, T>;
    return write(table, key, statement, upsert ? "upsert" : "insert",
      Object.keys(table.fields).map(field => field === table.primaryKey || Object.hasOwn(input, field) ? field : undefined));
  }

  async function revision() {
    const { predicate, parameters } = await guard.ready();
    const [row] = await storage.execute(`SELECT CAST(revision AS TEXT) AS revision FROM ${marker} WHERE id = 1 AND ${predicate}`, parameters);
    if (typeof row?.revision !== "string") throw schemaMismatch();
    return row.revision;
  }
  const statements = statementsFor(schema, compiler, guard);
  const { database, invalidate } = statements;
  const liveHead = async () => {
    const { predicate, parameters } = await guard.ready();
    return { sql: `SELECT CAST(revision AS TEXT) AS revision,
      (SELECT json_group_object(name, CAST(revision AS TEXT)) FROM ${markers}) AS tables FROM ${marker} WHERE id=1 AND ${predicate}`, parameters };
  };
  let watch: ReturnType<typeof liveQueries<S>> | undefined;
  return {
    ...database,
    functions: bound,
    live<T>(query: (db: ReadDatabase<S>) => DatabaseOperation<T>, options: { pollIntervalMs?: number; maxDurationMs?: number } = {}) {
      watch ??= liveQueries(schema, compiler, { execute: storage.execute, batch: guard.checkedBatch }, liveHead, liveCallLimit);
      return watch(query, options.pollIntervalMs ?? 2000, options.maxDurationMs ?? 300_000);
    },
    prepare: {
      insert: <T extends Table<S>>(name: T, input: Insert<S, T>) => insertion(name, input, false),
      upsert: <T extends Table<S>>(name: T, input: Insert<S, T>) => insertion(name, input, true),
      update<T extends Table<S>>(name: T, key: Id<S, T>, patch: Patch<S, T>) {
        const table = compiler.table(name);
        const patchValues = Object.entries(parsePatch(schema, name, patch));
        if (!patchValues.length) throw new TypeError("D1 updates require at least one field");
        const values = Object.fromEntries(patchValues.map(([field, value]) =>
          [field, { kind: "value" as const, value: encode(table, field, value) }]));
        const statement = compiler.mutationStatement(table, { method: "update", table: name, filters: byKey(table, key), values });
        return write(table, key, statement, "update", [...Object.keys(values), table.primaryKey]);
      },
      delete<T extends Table<S>>(name: T, key: Id<S, T>) {
        const table = compiler.table(name);
        const statement = compiler.mutationStatement(table, { method: "delete", table: name, filters: byKey(table, key) });
        return write(table, key, statement, "delete", [table.primaryKey]);
      },
    },
    batch(writes: readonly D1Write[], options?: { requestId?: string }): MutationHandle<void> {
      return new MutationOperation<void>(async () => {
        const affected = new Set<string>();
        const payload: unknown[] = [];
        const statements = writes.map(command => {
          const prepared = commands.get(command);
          if (!prepared) throw new TypeError("D1 write belongs to another database handle");
          compiler.markWritten(affected, prepared.table.name, prepared.method === "delete");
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
