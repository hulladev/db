import type { StatementDatabase, WriteDatabase } from "@hulla/db";
import type { D1DatabaseHandle } from "@hulla/db-d1";
import type { before } from "./schema-fence.ts";
import { d1 } from "@hulla/db-d1";
import { defineSchema, defineTable, v } from "@hulla/db";
import type { D1Database } from "@cloudflare/workers-types";
import { standard } from "../../db/tests/fixtures/standard.ts";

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

export async function named(binding: D1Database) {
  const schema = defineSchema({ notes: defineTable({ title: v.string() }) });
  const list = schema.query(({ db }) => db.select("notes", ["title"]).limit(5));
  const rename = schema.mutation({
    input: standard<string, { title: string }>(value => ({ title: String(value) })),
    handler: ({ db }, { title }) => db.update("notes", { title }).where(true).affectedRows(),
  });
  const db = await d1({ schema, binding, functions: { notes: { list, rename } } });
  const count: number = await db.functions.notes.rename("updated");
  const title: string | undefined = (await db.functions.notes.list())[0]?.title;
  // @ts-expect-error Submit the input before transformation.
  await db.functions.notes.rename({ title });
  // @ts-expect-error Only projected columns are available.
  (await db.functions.notes.list())[0]?.id;
  // @ts-expect-error A no-input operation accepts no arguments.
  db.functions.notes.list(count);
  const interactive = schema.mutation(async ({ db }) => await db.delete("notes").where(true));
  // @ts-expect-error JavaScript continuations require an interactive transaction.
  await d1({ schema, binding, functions: { interactive } });
  const checked = schema.mutation({ output: standard<number>(Number), handler: () => 1 });
  // @ts-expect-error Output validation cannot roll back a completed statement.
  await d1({ schema, binding, functions: { checked } });
}

export async function capabilities(binding: D1Database) {
  const schema = defineSchema({ notes: defineTable({ title: v.string() }) });
  const limited = schema.query({ limits: { readRows: 10 }, handler: ({ db }) => db.select("notes") });
  const extended = schema.query.extend(() => ({}))(({ db }) => db.select("notes"));
  const bulk = schema.mutation(({ db }) => db.insert("notes", [{ title: "two" }]).returning(["title"]));
  const checked = schema.mutation(({ db }) => db.delete("notes").expectRows(1).where(true).affectedRows());
  const conflict = schema.mutation(({ db }) => db.insert("notes", { title: "one" }).onConflict(({ on }) => on("id").skip()));
  const page = schema.query(({ db }) => db.select("notes").paginate({ limit: 3 }));
  const grouped = schema.query(({ db }) => db.select("notes").groupBy("title").aggregate(a => ({ n: a.count() })).limit(2));
  const pattern = schema.query(({ db }) => db.select("notes").where("title", "like", "a%").orderBy("title").limit(5));
  // @ts-expect-error Use startsWith for a literal prefix in this engine.
  await d1({ schema, binding, functions: { pattern } });
  const prices = defineSchema({ games: defineTable({ cost: v.int64(), score: v.number() }) });
  const average = prices.query(({ db }) => db.select("games").aggregate(a => ({ mean: a.avg("cost") })));
  // @ts-expect-error Exact integer averages need a decimal-capable engine.
  await d1({ schema: prices, binding, functions: { average } });
  const rating = prices.query(({ db }) => db.select("games").aggregate(a => ({ mean: a.avg("score") })));
  await d1({ schema: prices, binding, functions: { rating } });
  // @ts-expect-error Limits require interactive execution.
  await d1({ schema, binding, functions: { limited } });
  // @ts-expect-error Context extensions require interactive execution.
  await d1({ schema, binding, functions: { extended } });
  // @ts-expect-error Multiple inserts require a prepared batch.
  await d1({ schema, binding, functions: { bulk } });
  // @ts-expect-error Precommit row checks survive the whole write chain.
  await d1({ schema, binding, functions: { checked } });
  // @ts-expect-error Conflict handlers require interactive execution.
  await d1({ schema, binding, functions: { conflict } });
  // @ts-expect-error Keyset pagination requires PostgreSQL.
  await d1({ schema, binding, functions: { page } });
  // @ts-expect-error Grouped aggregates require PostgreSQL.
  await d1({ schema, binding, functions: { grouped } });
  const db = await d1({ schema, binding });
  const [rows, count] = await db.batch(q => [
    q.select("notes", ["title"]), q.select("notes").aggregate(a => ({ total: a.count() })),
  ]);
  // @ts-expect-error The tuple preserves projections.
  rows[0]?.id;
  // @ts-expect-error PostgreSQL-only plans cannot be batched.
  await db.batch(q => [q.select("notes").paginate({ limit: 3 })]);
  return [rows[0]?.title, count.total] satisfies [string | undefined, number];
}

export function batchCapabilities(db: D1DatabaseHandle<Schema>) {
  // @ts-expect-error Async callbacks cannot inspect intermediate results.
  db.batch(async q => [q.select("items")]);
  // @ts-expect-error Nested batches have no independent transaction boundary.
  db.batch(q => [q.batch(() => [])]);
  // @ts-expect-error An interactive rollback check cannot be batched.
  db.batch(q => [q.delete("items").where(true).expectRows(1)]);
  // @ts-expect-error A write must supply a predicate.
  db.batch(q => [q.delete("items")]);
  // @ts-expect-error Callback batches cannot replay returned rows from a D1 receipt.
  db.batch(q => [q.select("items")], { requestId: "retry" });
  const schema = defineSchema({ notes: defineTable({ title: v.string() }) });
  // @ts-expect-error Queries only expose read builders inside batches.
  schema.query(({ db }) => db.batch(q => [q.delete("notes").where(true)]));
}
