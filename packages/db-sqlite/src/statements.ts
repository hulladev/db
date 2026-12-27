import type { ReadOperation } from "@hulla/db/internal/engine";
import type { SQLiteRecord, SQLiteStatement } from "./driver.ts";
import { SQLiteCompiler } from "./compiler.ts";

export { SQLiteCompiler };
export { SQLiteLayout } from "./layout.ts";
export type { SQLiteExecutor, SQLiteBatchExecutor, SQLiteStatement, SQLiteRecord, SQLiteValue } from "./driver.ts";

/** Both drivers decode exactly the columns selected by the same compiler. */
export function prepareRead(compiler: SQLiteCompiler, operation: ReadOperation) {
  const table = compiler.table(operation.table);
  return {
    statement: compiler.readStatement(table, operation),
    decode(rows: readonly SQLiteRecord[]) {
      if (operation.method === "aggregate") return rows[0];
      return rows.map(row => compiler.envelope(compiler.wireRow(table, row, operation.projection)));
    },
  };
}

export async function executeRead(
  compiler: SQLiteCompiler, operation: ReadOperation,
  execute: (statement: SQLiteStatement) => Promise<readonly SQLiteRecord[]>,
) {
  const plan = prepareRead(compiler, operation);
  return plan.decode(await execute(plan.statement));
}
