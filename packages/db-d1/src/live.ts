import type { DatabaseOperation, QueryHandle, ReadDatabase, SchemaDefinition } from "@hulla/db";
import { DatabaseError, QueryOperation, readonlyResult, transactionDatabase } from "@hulla/db/internal/engine";
import { SQLiteEngine, type SQLiteBatchExecutor, type SQLiteRecord, type SQLiteStatement } from "@hulla/db-sqlite/internal/statements";

type Head = { revision: string; tables: Record<string, string> };
function readHead(row: SQLiteRecord | undefined): Head {
  if (typeof row?.revision !== "string" || typeof row.tables !== "string") throw new Error("Missing D1 query snapshot");
  return { revision: row.revision, tables: JSON.parse(row.tables) as Head["tables"] };
}
function budgetError(error: unknown) {
  return /too many (?:subrequests|d1 queries|api requests)|(?:subrequest|d1 quer(?:y|ies)).{0,30}limit/i.test(String(error));
}
const reconnect = () => new DatabaseError({ code: "live_reconnect", message: "Open a new D1 request to resume the live query" });

type Observer = {
  due: number;
  deadline: number;
  intervalMs: number;
  poll: (head: Head) => Promise<void>;
  fail: (error: unknown) => void;
};

export function liveQueries<S extends SchemaDefinition>(
  schema: S, storage: SQLiteBatchExecutor, head: SQLiteStatement, callLimit: number,
) {
  const observers = new Set<Observer>();
  const started = Date.now();
  const nextDue = (intervalMs: number) => started + (Math.floor((Date.now() - started) / intervalMs) + 1) * intervalMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polling = false;
  let exhausted = false;
  let calls = 0;
  function retire(observer: Observer, error: unknown) {
    observers.delete(observer);
    observer.fail(error);
  }
  function finish() {
    exhausted = true;
    for (const observer of observers) retire(observer, reconnect());
  }
  function consume() {
    if (exhausted || calls >= callLimit) {
      finish();
      throw reconnect();
    }
    calls++;
  }
  function schedule() {
    clearTimeout(timer);
    let next = Infinity;
    for (const observer of observers) next = Math.min(next, observer.deadline, polling ? Infinity : observer.due);
    if (next !== Infinity) timer = setTimeout(tick, Math.max(0, next - Date.now()));
  }
  async function tick() {
    const now = Date.now();
    for (const observer of observers) if (observer.deadline <= now) retire(observer, reconnect());
    const due = [...observers].filter(observer => observer.due <= now);
    if (polling || !due.length) { schedule(); return; }
    polling = true;
    schedule();
    try {
      consume();
      const [row] = await storage.execute(head.sql);
      const current = readHead(row);
      await Promise.all(due.map(observer => observers.has(observer) ? observer.poll(current) : undefined));
    } catch (error) {
      if (budgetError(error)) finish();
      else for (const observer of due) if (observers.has(observer)) observer.fail(error);
    } finally {
      for (const observer of due) observer.due = nextDue(observer.intervalMs);
      polling = false;
      schedule();
    }
  }

  return function liveQuery<T>(
    query: (db: ReadDatabase<S>) => DatabaseOperation<T>, intervalMs: number, maxDurationMs: number,
  ): QueryHandle<T> {
    for (const [name, value] of [["pollIntervalMs", intervalMs], ["maxDurationMs", maxDurationMs]] as const) {
      if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) throw new RangeError(`${name} must be a positive timer interval`);
    }
    let observer: Observer | undefined;
    async function snapshot(observed?: Observer) {
      let revision: Head | undefined;
      let target: string | undefined;
      const engine = new SQLiteEngine({
        async execute(sql, parameters = []) {
          if (revision !== undefined) throw new TypeError("A live query must select one result set");
          if (observed && !observers.has(observed)) throw reconnect();
          if (observed || observer) consume();
          else calls++;
          const [marker, rows] = await storage.batch([head, { sql, parameters }]);
          revision = readHead(marker?.[0]);
          if (!rows) throw new Error("Missing D1 query snapshot");
          return rows;
        },
      }, schema);
      const db = transactionDatabase(schema, false, operation => {
        if (target !== undefined) throw new TypeError("A live query must select one result set");
        target = engine.physical(engine.table(String(operation.table)));
        return engine.operation(operation);
      }) as ReadDatabase<S>;
      const data = await query(db);
      if (revision === undefined || target === undefined) throw new TypeError("A live query must use its supplied database");
      return { data, head: revision, target };
    }
    const initial = snapshot();
    let opening = true;
    void initial.then(() => { opening = false; }, () => { opening = false; });
    return new QueryOperation<T>(() => initial.then(result => result.data), listener => {
      let last: Awaited<ReturnType<typeof snapshot>> | undefined;
      const current: Observer = {
        due: Infinity,
        deadline: Date.now() + maxDurationMs,
        intervalMs,
        async poll(value) {
          if (!last || last.head.tables[last.target] !== value.tables[last.target]) await refresh();
        },
        fail(error) {
          last = undefined;
          listener({ status: "error", error });
        },
      };
      async function refresh(useInitial = false) {
        try {
          const result = await (useInitial ? initial : snapshot(current));
          if (observers.has(current)) {
            last = result;
            listener({ status: "success", data: readonlyResult(result.data), isStale: false, isOptimistic: false });
          }
        } catch (error) {
          if (budgetError(error)) finish();
          else if (observers.has(current)) current.fail(error);
        }
      }
      if (exhausted || (!opening && calls >= callLimit)) {
        let subscribed = true;
        queueMicrotask(() => { if (subscribed) current.fail(reconnect()); });
        return () => { subscribed = false; };
      }
      observer = current;
      observers.add(current);
      void refresh(opening).finally(() => {
        current.due = nextDue(intervalMs);
        schedule();
      });
      schedule();
      return () => {
        observers.delete(current);
        if (observer === current) observer = undefined;
        schedule();
      };
    });
  };
}
