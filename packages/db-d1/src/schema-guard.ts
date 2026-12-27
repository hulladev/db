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
  const contractFields = `contract, CAST(${generation} AS TEXT) AS epoch`;
  const inspect = { sql: `SELECT ${contractFields} FROM _hulla_d1_meta WHERE id=1` };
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
    return epoch!;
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

  // A live snapshot already reads metadata. Include the contract in that read
  // until a generation is pinned, so verification costs no extra binding call.
  async function head(includeTables: boolean, selection?: SQLiteStatement, beforeDiagnostic?: () => void) {
    const pinned = epoch;
    const tables = includeTables
      ? `, (SELECT json_group_object(name, CAST(revision AS TEXT)) FROM ${revisions}) AS tables` : "";
    const fields = `CAST(revision AS TEXT) AS revision${tables}`;
    const statement = pinned === undefined
      ? { sql: `SELECT ${fields}, ${contractFields} FROM _hulla_d1_meta WHERE id=1`, parameters: [] }
      : { sql: `SELECT ${fields} FROM _hulla_d1_meta WHERE id=1 AND ${predicate}`, parameters: [pinned] };
    const [metadata, rows] = selection
      ? await checkedBatch([statement, selection], beforeDiagnostic)
      : [await storage.execute(statement.sql, statement.parameters)];
    const row = metadata?.[0];
    if (pinned === undefined) accept(row);
    if (typeof row?.revision !== "string") throw schemaMismatch();
    return { revision: row.revision, tables: row.tables, rows };
  }

  async function readBatch(statements: readonly SQLiteStatement[]) {
    // A cold read checks the complete contract in the very same snapshot.
    // Concurrent first reads must agree on the pinned schema generation.
    const pinned = epoch;
    const check = pinned === undefined ? inspect : { sql: `SELECT 1 WHERE ${predicate}`, parameters: [pinned] };
    const [current, ...rows] = await checkedBatch([check, ...statements]);
    if (pinned === undefined) accept(current?.[0]);
    else if (!current?.length) throw schemaMismatch();
    if (rows.length !== statements.length || rows.some(result => !Array.isArray(result))) throw new Error("Missing D1 query result");
    return rows;
  }

  return {
    ready,
    async revision() { return (await head(false)).revision; },
    liveHead: (selection?: SQLiteStatement, beforeDiagnostic?: () => void) => head(true, selection, beforeDiagnostic),
    readBatch,
    async read(statement: SQLiteStatement) { return (await readBatch([statement]))[0]!; },
    async write(statements: readonly SQLiteStatement[]) {
      const parameters = [await ready()];
      // An invalid metadata ID aborts the entire batch if a migration raced the write.
      const assertion = { sql: `INSERT INTO _hulla_d1_meta(id, contract, revision) SELECT 0, '', 0 WHERE ${generation} IS NOT CAST(? AS INTEGER)`, parameters };
      const [, ...results] = await checkedBatch([assertion, ...statements]);
      return results;
    },
  };
}
