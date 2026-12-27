import type { SchemaDefinition } from "@hulla/db";
import { statementDatabase, type RequestOperation } from "@hulla/db/internal/engine";
import type { SQLiteEngine, SQLiteStatement } from "@hulla/db-sqlite/internal/statements";
import type { schemaGuard } from "./schema-guard.ts";

export function statementsFor<S extends SchemaDefinition>(
  schema: S, engine: SQLiteEngine, guard: ReturnType<typeof schemaGuard>,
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
        parameters: [JSON.stringify([...affected].map(name => engine.physical(engine.table(name))))],
      },
    ];
  }
  const execute: RequestOperation = async (operation, validate) => {
    if (operation.method !== "insert" && operation.method !== "update" && operation.method !== "delete") {
      return engine.operation(operation);
    }
    const table = engine.table(operation.table as string);
    const statement = engine.mutationStatement(table, operation);
    const affected = new Set<string>();
    engine.markWritten(affected, table.name, operation.method === "delete");
    const revisions = invalidate(affected, true);
    if (operation.countOnly) {
      const [, count] = await guard.write([statement, { sql: "SELECT changes() AS count" }, ...revisions]);
      const value = count?.[0]?.count;
      validate?.(value);
      return value;
    }
    const projection = operation.projection as string[] | undefined;
    const sql = `${statement.sql} RETURNING ${engine.fields(table, projection)}`;
    const [result] = await guard.write([{ ...statement, sql }, ...revisions]);
    if (!result) throw new Error("Missing D1 write result");
    const rows = result.map(row => engine.envelope(engine.decode(table, row, projection)));
    return operation.method === "insert" ? rows[0] : rows;
  };
  return { database: statementDatabase(schema, execute), execute, invalidate };
}
