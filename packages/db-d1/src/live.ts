import type { DatabaseOperation, QueryHandle, ReadDatabase, SchemaDefinition } from "@hulla/db";
import { QueryOperation, readonlyResult, transactionDatabase } from "@hulla/db/internal/engine";
import { SQLiteEngine, type SQLiteBatchExecutor, type SQLiteStatement } from "@hulla/db-sqlite/internal/statements";

export function liveQuery<S extends SchemaDefinition, T>(
  schema: S, storage: SQLiteBatchExecutor, head: SQLiteStatement,
  query: (db: ReadDatabase<S>) => DatabaseOperation<T>, intervalMs: number,
): QueryHandle<T> {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647) {
    throw new RangeError("pollIntervalMs must be a positive timer interval");
  }
  async function snapshot() {
    let revision: string | undefined;
    const engine = new SQLiteEngine({
      async execute(sql, parameters = []) {
        const [marker, rows] = await storage.batch([head, { sql, parameters }]);
        const value = marker?.[0]?.revision;
        if (typeof value !== "string" || !rows) throw new Error("Missing D1 query snapshot");
        if (revision !== undefined) throw new TypeError("A live query must select one result set");
        revision = value;
        return rows;
      },
    }, schema);
    const db = transactionDatabase(schema, false, operation => engine.operation(operation)) as ReadDatabase<S>;
    const data = await query(db);
    if (revision === undefined) throw new TypeError("A live query must use its supplied database");
    return { data, revision };
  }
  const initial = snapshot();
  let opening = true;
  void initial.then(() => { opening = false; }, () => { opening = false; });
  return new QueryOperation<T>(() => initial.then(result => result.data), listener => {
    let active = true;
    let last: string | undefined;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        if (last !== undefined) {
          const [row] = await storage.execute(head.sql);
          if (!active || last === row?.revision) return;
        }
        const result = await (opening ? initial : snapshot());
        if (active) {
          last = result.revision;
          listener({ status: "success", data: readonlyResult(result.data), isStale: false, isOptimistic: false });
        }
      } catch (error) {
        last = undefined;
        if (active) listener({ status: "error", error });
      } finally {
        if (active) timer = setTimeout(refresh, intervalMs);
      }
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  });
}
