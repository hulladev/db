import type { SchemaDefinition } from "@hulla/db";
import { isWrite, statementDatabase, type StorageOperation, type RequestOperation } from "@hulla/db/internal/engine";
import { executeRead, prepareRead, type SQLiteRecord, type SQLiteCompiler, type SQLiteStatement } from "@hulla/db-sqlite/internal/statements";
import type { schemaGuard } from "./schema-guard.ts";

export function statementsFor<S extends SchemaDefinition>(
  schema: S, compiler: SQLiteCompiler, guard: ReturnType<typeof schemaGuard>,
) {
  const marker = "_hulla_d1_meta";
  const markers = "_hulla_d1_table_revisions";
  function invalidate(affected: Set<string>, conditional = false): SQLiteStatement[] {
    // changes() sees the preceding write on this D1 batch's connection. A missed
    // predicate changes neither the global revision nor any table marker.
    const condition = conditional ? " AND changes() > 0" : "";
    return [
      { sql: `UPDATE ${marker} SET revision = revision + 1 WHERE id = 1${condition}` },
      {
        sql: `INSERT INTO ${markers} (name, revision) SELECT keys.value, meta.revision FROM json_each(?) AS keys, ${marker} AS meta WHERE meta.id=1${condition}
          ON CONFLICT(name) DO UPDATE SET revision=excluded.revision`,
        parameters: [JSON.stringify([...affected].map(name => compiler.physical(compiler.table(name))))],
      },
    ];
  }
  type Rows = readonly SQLiteRecord[];
  // Keep the result index beside each decoder. Guards and revision updates
  // produce their own result sets and are never visible in the user's tuple.
  function append(sql: SQLiteStatement[], operation: StorageOperation) {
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
    const revisions = invalidate(affected, true);
    if (operation.countOnly) {
      sql.push(statement, { sql: "SELECT changes() AS count" }, ...revisions);
      return (rows: readonly Rows[]) => rows[index + 1]?.[0]?.count;
    }
    const projection = operation.projection;
    sql.push(compiler.returningStatement(table, statement, projection), ...revisions);
    return (results: readonly Rows[]) => {
      const rows = results[index]!.map(row => compiler.envelope(compiler.decode(table, row, projection)));
      return operation.method === "insert" ? rows[0] : rows;
    };
  }
  const execute: RequestOperation = async (request, validate) => {
    if (request.method !== "batch" && !isWrite(request)) return executeRead(compiler, request, guard.read);
    const operations = request.method === "batch" ? request.operations : [request];
    const sql: SQLiteStatement[] = [];
    const decoders = operations.map(operation => append(sql, operation));
    const results = await (operations.some(isWrite) ? guard.write(sql) : guard.readBatch(sql));
    if (results.length !== sql.length) throw new Error("Missing D1 statement result");
    const value = request.method === "batch" ? decoders.map(decode => decode(results)) : decoders[0]!(results);
    validate?.(value);
    return value;
  };
  return { database: statementDatabase(schema, execute), execute, invalidate };
}
