import type { ReadOperation } from "@hulla/db/internal/engine";
import type { SQLiteRecord, SQLiteStatement } from "./driver.ts";
import { SQLiteCompiler } from "./compiler.ts";

export { SQLiteCompiler };
export { SQLiteLayout } from "./layout.ts";
export type { SQLiteExecutor, SQLiteBatchExecutor, SQLiteStatement, SQLiteRecord, SQLiteValue } from "./driver.ts";

/** Both drivers decode exactly the columns selected by the same compiler. */
export async function executeRead(
  compiler: SQLiteCompiler, operation: ReadOperation,
  execute: (statement: SQLiteStatement) => Promise<readonly SQLiteRecord[]>,
) {
  const table = compiler.table(operation.table);
  const rows = await execute(compiler.readStatement(table, operation));
  if (operation.method === "aggregate") return rows[0];
  return rows.map(row => compiler.envelope(compiler.decode(table, row, operation.projection)));
}
