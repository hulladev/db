import { DatabaseError } from "@hulla/db/internal/engine";
import type { SQLiteBatchExecutor, SQLiteRecord, SQLiteStatement } from "@hulla/db-sqlite/internal/statements";

// Physical application table names start with _hulla_t. Reserve one revision row
// for the layout so every operation can check it without sending the schema JSON.
const revisions = "_hulla_d1_table_revisions";
export const generation = `(SELECT revision FROM ${revisions} WHERE name='$schema')`;
export const installGuard = [
  { sql: `INSERT OR IGNORE INTO ${revisions}(name, revision) VALUES ('$schema', 0)` },
  { sql: `CREATE TRIGGER IF NOT EXISTS _hulla_d1_contract_changed AFTER UPDATE OF contract ON _hulla_d1_meta WHEN OLD.contract IS NOT NEW.contract BEGIN UPDATE ${revisions} SET revision=revision+1 WHERE name='$schema'; END` },
];
export const schemaMismatch = () => new DatabaseError({ code: "schema_mismatch", message: "D1 schema differs from the application contract" });

export function schemaGuard(storage: SQLiteBatchExecutor, contract: string) {
  const predicate = `${generation}=CAST(? AS INTEGER)`;
  const inspect = { sql: `SELECT contract, CAST(${generation} AS TEXT) AS epoch FROM _hulla_d1_meta WHERE id=1` };
  let epoch: string | undefined;
  let verifying: Promise<void> | undefined;
  function accept(meta: SQLiteRecord | undefined) {
    if (meta?.contract !== contract || (epoch !== undefined && epoch !== meta.epoch)) throw schemaMismatch();
    if (typeof meta.epoch !== "string") throw new Error("Run d1.initialize to install the D1 schema guard");
    epoch = meta.epoch;
  }
  async function verify(initialize: boolean) {
    let [meta] = await storage.execute(inspect.sql);
    if (initialize && meta?.contract === contract && meta.epoch === null) {
      await storage.batch(installGuard);
      [meta] = await storage.execute(inspect.sql);
    }
    accept(meta);
  }
  async function ready(initialize = false) {
    if (epoch === undefined) await (verifying ??= verify(initialize).finally(() => { verifying = undefined; }));
    return { predicate, parameters: [epoch!] };
  }

  async function checkedBatch(statements: readonly SQLiteStatement[], beforeDiagnostic?: () => void) {
    try { return await storage.batch(statements); }
    catch (error) {
      // Preserve the driver error unless a contract change explains it.
      beforeDiagnostic?.();
      let current;
      try { [current] = await storage.execute(inspect.sql); }
      catch { throw error; }
      accept(current);
      throw error;
    }
  }

  return {
    ready, checkedBatch,
    async read(statement: SQLiteStatement) {
      // A cold read checks the complete contract in the very same snapshot.
      // Concurrent first reads must agree on the pinned schema generation.
      const pinned = epoch;
      const check = pinned === undefined ? inspect : { sql: `SELECT 1 WHERE ${predicate}`, parameters: [pinned] };
      const [current, rows] = await checkedBatch([check, statement]);
      if (pinned === undefined) accept(current?.[0]);
      else if (!current?.length) throw schemaMismatch();
      if (!rows) throw new Error("Missing D1 query result");
      return rows;
    },
    async write(statements: readonly SQLiteStatement[]) {
      const { parameters } = await ready();
      // An invalid metadata ID aborts the entire batch if a migration raced the write.
      const assertion = { sql: `INSERT INTO _hulla_d1_meta(id, contract, revision) SELECT 0, '', 0 WHERE ${generation} IS NOT CAST(? AS INTEGER)`, parameters };
      const [, ...results] = await checkedBatch([assertion, ...statements]);
      return results;
    },
  };
}
