import type { SchemaDefinition } from "@hulla/db";
import { isWrite, statementDatabase, type StorageOperation, type RequestOperation } from "@hulla/db/internal/engine";
import { executeRead, prepareRead, type SQLiteRecord, type SQLiteCompiler, type SQLiteStatement } from "@hulla/db-sqlite/internal/statements";
import type { schemaGuard } from "./schema-guard.ts";

export function statementsFor<S extends SchemaDefinition>(
  schema: S, compiler: SQLiteCompiler, guard: ReturnType<typeof schemaGuard>,
) {
  const marker = "_hulla_d1_meta";
  const markers = "_hulla_d1_table_revisions";
  const physical = (tables: Set<string>) => JSON.stringify([...tables].map(name => compiler.physical(compiler.table(name))));
  const advance = `UPDATE ${marker} SET revision = revision + 1 WHERE id = 1`;
  function mark(tables: Set<string>, pending: boolean, conditional: boolean): SQLiteStatement {
    return {
      sql: `INSERT INTO ${markers} (name, revision)
        SELECT keys.value, meta.revision${pending ? " + 1" : ""} FROM json_each(?) AS keys, ${marker} AS meta
        WHERE meta.id=1${conditional ? " AND changes() > 0" : ""}
        ON CONFLICT(name) DO UPDATE SET revision=excluded.revision WHERE revision<>excluded.revision`,
      parameters: [physical(tables)],
    };
  }
  function invalidate(affected: Set<string>, conditional = false): SQLiteStatement[] {
    return [{ sql: advance + (conditional ? " AND changes() > 0" : "") }, mark(affected, false, conditional)];
  }
  type Pending = { tables: Set<string>; inserted: Set<string> };
  type Rows = readonly SQLiteRecord[];
  // Keep the result index beside each decoder. Guards and revision updates
  // produce their own result sets and are never visible in the user's tuple.
  function append(sql: SQLiteStatement[], operation: StorageOperation, pending?: Pending) {
    const index = sql.length;
    if (!isWrite(operation)) {
      const plan = prepareRead(compiler, operation);
      sql.push(plan.statement);
      return (rows: readonly Rows[]) => plan.decode(rows[index]!);
    }
    const table = compiler.table(operation.table);
    const statement = compiler.mutationStatement(table, operation);
    const affected = new Set<string>();
    compiler.markWritten(affected, table.name, operation.method === "delete");
    // A native INSERT either succeeds or aborts the batch. All such tables
    // can share one marker write. Other statements must inspect changes()
    // before another write can replace it, including cascaded deletions.
    let revisions: SQLiteStatement[];
    if (pending) {
      for (const name of affected) pending.tables.add(name);
      if (operation.method === "insert") {
        pending.inserted.add(table.name);
        revisions = [];
      } else {
        revisions = [mark(affected, true, true)];
      }
    } else revisions = invalidate(affected, true);
    if (operation.countOnly) {
      sql.push(statement, { sql: "SELECT changes() AS count" }, ...revisions);
      return (rows: readonly Rows[]) => rows[index + 1]?.[0]?.count;
    }
    const projection = operation.projection;
    sql.push(compiler.returningStatement(table, statement, projection), ...revisions);
    return (results: readonly Rows[]) => {
      const rows = results[index]!.map(row => compiler.envelope(compiler.wireRow(table, row, projection)));
      return operation.method === "insert" ? rows[0] : rows;
    };
  }
  const execute: RequestOperation = async (request, validate) => {
    if (request.method !== "batch" && !isWrite(request)) return executeRead(compiler, request, guard.read);
    const operations = request.method === "batch" ? request.operations : [request];
    const sql: SQLiteStatement[] = [];
    let writes = 0;
    for (const operation of operations) if (isWrite(operation)) writes++;
    const pending = writes > 1 ? { tables: new Set<string>(), inserted: new Set<string>() } : undefined;
    const decoders = operations.map(operation => append(sql, operation, pending));
    if (pending) {
      // Only one global revision becomes visible at commit. A batch of
      // conditional misses has no pending table marker and advances nothing.
      if (pending.inserted.size) {
        sql.push(mark(pending.inserted, true, false), { sql: advance });
      } else {
        sql.push({
          sql: `${advance} AND EXISTS (SELECT 1 FROM ${markers} WHERE name IN (SELECT value FROM json_each(?))
            AND revision = ${marker}.revision + 1)`,
          parameters: [physical(pending.tables)],
        });
      }
    }
    const results = await (writes ? guard.write(sql) : guard.readBatch(sql));
    if (results.length !== sql.length) throw new Error("Missing D1 statement result");
    const value = request.method === "batch" ? decoders.map(decode => decode(results)) : decoders[0]!(results);
    validate?.(value);
    return value;
  };
  return { database: statementDatabase(schema, execute), execute, invalidate };
}
