import { defineSchema, defineTable, v } from "../../src/index.ts";
import { schema } from "./local-schema.ts";
import { create, list } from "./local-functions.ts";
import { objectInput } from "./standard.ts";

export const tasks = {
  list, create,
  rename: schema.mutation({
    input: objectInput({ title: v.string().min(1) }),
    handler: ({ db }, { title }) => db.update("tasks", { title }).where({ title: "before" }).returning(["title"]),
  }),
  clear: schema.mutation(({ db }) => db.delete("tasks").where(true).affectedRows()),
};

// The portable surface is the awaited result. Local subscription handles and
// request-scoped Worker promises have different lifetimes.
type Title = { title: string };
export async function exercise(api: {
  create(input: Title): PromiseLike<Title>;
  list(): PromiseLike<readonly Title[]>;
  rename(input: Title): PromiseLike<Title[]>;
  clear(): PromiseLike<number>;
}) {
  const created = await api.create({ title: "before" });
  const rows = await api.list();
  const updated = await api.rename({ title: "after" });
  const removed = await api.clear();
  return { created: created.title, titles: rows.map(row => row.title), updated, removed };
}

export const inventory = defineSchema({
  stock: defineTable({ sku: v.string(), version: v.int64(), tag: v.string().nullable() },
    { primaryKey: "sku", keyGeneration: "none" }),
});
export const stock = {
  seed: inventory.mutation({
    input: objectInput({ sku: v.string(), tag: v.string().nullable() }),
    handler: ({ db }, item) => db.insert("stock", { ...item, version: 1 }).returning(["sku"]),
  }),
  claim: inventory.mutation(({ db }) => db.update("stock", { version: 2 })
    .where({ sku: "a", version: 1 }).affectedRows()),
  available: inventory.query(({ db }) => db.select("stock", ["sku", "version"])
    .where("tag", "in", ["game", null]).orderBy("version", "desc").orderBy("sku").limit(3)),
  missing: inventory.query(({ db }) => db.select("stock", ["sku"]).where("tag", "is", null).unique()),
};
export async function exerciseStock(api: {
  seed(item: { sku: string; tag: string | null }): PromiseLike<{ sku: string }>;
  claim(): PromiseLike<number>;
  available(): PromiseLike<readonly { sku: string; version: number }[]>;
  missing(): PromiseLike<{ sku: string } | null>;
}) {
  for (const [sku, tag] of [["c", "game"], ["b", null], ["d", "book"], ["a", "game"]] as const) {
    await api.seed({ sku, tag });
  }
  const changed = await api.claim();
  const stale = await api.claim();
  return { changed, stale, available: await api.available(), missing: await api.missing() };
}

export const batches = {
  receive: inventory.mutation(({ db }) => db.batch(q => [
    q.insert("stock", { sku: "a", version: 1, tag: null }).returning(["sku"]),
    q.update("stock", { version: 2 }).where({ sku: "a", version: 1 }).affectedRows(),
    q.update("stock", { tag: "sold" }).where({ version: 2 }).returning(["tag"]),
    q.select("stock", ["version"]).where({ sku: "a" }).unique(),
    q.delete("stock").where({ sku: "a", version: 1 }).affectedRows(),
  ])),
  inspect: inventory.query(({ db }) => db.batch(q => [
    q.select("stock", ["sku", "tag"]).orderBy("sku"),
    q.select("stock").aggregate(a => ({ total: a.count() })),
  ])),
  duplicate: inventory.mutation(({ db }) => db.batch(q => [
    q.delete("stock").where(true).affectedRows(),
    q.insert("stock", { sku: "b", version: 1, tag: null }),
    q.insert("stock", { sku: "b", version: 2, tag: null }),
  ])),
};
