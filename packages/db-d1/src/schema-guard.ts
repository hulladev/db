import { DatabaseError } from "@hulla/db/internal/engine";
import type { SQLiteBatchExecutor, SQLiteStatement } from "@hulla/db-sqlite/internal/statements";

// Physical application table names start with _hulla_t. Reserve one revision row
// for the layout so every operation can check it without sending the schema JSON.
const revisions = "_hulla_d1_table_revisions";
export const generation = `(SELECT revision FROM ${revisions} WHERE name='$schema')`;
export const installGuard = [
  { sql: `INSERT OR IGNORE INTO ${revisions}(name, revision) VALUES ('$schema', 0)` },
  { sql: `CREATE TRIGGER IF NOT EXISTS _hulla_d1_contract_changed AFTER UPDATE OF contract ON _hulla_d1_meta WHEN OLD.contract IS NOT NEW.contract BEGIN UPDATE ${revisions} SET revision=revision+1 WHERE name='$schema'; END` },
];
export const schemaMismatch = () => new DatabaseError({ code: "schema_mismatch", message: "D1 schema differs from the application contract" });

export function schemaGuard(storage: SQLiteBatchExecutor, epoch: string) {
  const predicate = `${generation}=CAST(? AS INTEGER)`;
  const check = { sql: `SELECT 1 WHERE ${predicate}`, parameters: [epoch] };
  // Violating the metadata ID check aborts D1's entire atomic batch. A matching
  // generation inserts zero rows and never advances the application revision.
  const assertWrite = { sql: `INSERT INTO _hulla_d1_meta(id, contract, revision) SELECT 0, '', 0 WHERE ${generation} IS NOT CAST(? AS INTEGER)`, parameters: [epoch] };

  async function checkedBatch(statements: readonly SQLiteStatement[], beforeDiagnostic?: () => void) {
    try { return await storage.batch(statements); }
    catch (error) {
      // D1 may report a stale physical column or a constraint failure before it
      // returns a result set. Preserve other failures, including transport errors.
      beforeDiagnostic?.();
      let current;
      try { current = await storage.execute(check.sql, check.parameters); }
      catch { throw error; }
      if (!current.length) throw schemaMismatch();
      throw error;
    }
  }

  return {
    predicate, parameters: check.parameters,
    async read(statement: SQLiteStatement) {
      const [current, rows] = await checkedBatch([check, statement]);
      if (!current?.length) throw schemaMismatch();
      if (!rows) throw new Error("Missing D1 query result");
      return rows;
    },
    async write(statements: readonly SQLiteStatement[]) {
      const [, ...results] = await checkedBatch([assertWrite, ...statements]);
      return results;
    },
    checkedBatch,
  };
}
