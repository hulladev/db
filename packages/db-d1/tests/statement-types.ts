import type { StatementDatabase, WriteDatabase } from "@hulla/db";
import type { D1DatabaseHandle } from "@hulla/db-d1";
import type { before } from "./schema-fence.ts";

type Schema = typeof before;
export function check(transaction: WriteDatabase<Schema>, worker: D1DatabaseHandle<Schema>) {
  const update = (db: StatementDatabase<Schema>) =>
    db.update("items", { title: "updated" }).where({ sku: "a" }).returning(["title"]);
  update(transaction);
  update(worker);
  // @ts-expect-error A prepared batch is required for multiple inserts.
  worker.insert("items", [{ sku: "a", title: "title", category: "game" }]);
  // @ts-expect-error Statement writes cannot silently emulate an interactive upsert.
  worker.insert("items", { sku: "a", title: "title", category: "game" }).onConflict(({ on }) => on("sku").skip());
  // @ts-expect-error A write requires a predicate before execution.
  worker.delete("items").affectedRows();
  // @ts-expect-error Only the projected title is available.
  update(worker).then(rows => rows[0]?.category);
}

export function requireTransaction(worker: D1DatabaseHandle<Schema>, run: (db: WriteDatabase<Schema>) => void) {
  // @ts-expect-error A D1 statement handle cannot execute interactive transaction helpers.
  run(worker);
}
