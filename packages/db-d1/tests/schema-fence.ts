import { defineSchema, defineTable, v } from "@hulla/db";
import { d1, liveResponse } from "@hulla/db-d1";
import type { D1Database } from "@cloudflare/workers-types";

const keys = { primaryKey: "sku", keyGeneration: "none" } as const;
export const before = defineSchema({ items: defineTable({ sku: v.string(), title: v.string(), category: v.string() }, keys) });
export const after = defineSchema({ items: defineTable({ sku: v.string(), category: v.string(), title: v.string() }, keys) });

async function outcome(action: () => PromiseLike<unknown>) {
  try { await action(); return "success"; }
  catch (error) { return error instanceof Error && "code" in error ? String(error.code) : String(error); }
}

export default {
  async fetch(request: Request, env: { DB: D1Database }) {
    const path = new URL(request.url).pathname;
    if (path === "/init") {
      const db = await d1.initialize({ schema: before, binding: env.DB });
      await db.batch([db.prepare.insert("items", { sku: "a", title: "original", category: "game" })], { requestId: "seed" });
      return new Response("initialized");
    }
    if (path === "/current") {
      const db = await d1({ schema: after, binding: env.DB });
      return Response.json({ rows: await db.select("items"), revision: await db.revision() });
    }
    const old = await d1({ schema: before, binding: env.DB, verify: "first-use" });
    await old.select("items");
    const cold = await d1({ schema: before, binding: env.DB });
    if (path === "/watch") return liveResponse(request, {
      authorize: () => "public",
      query: () => old.live(q => q.select("items"), { pollIntervalMs: 20 }),
    });
    const setTitle = old.prepare.update("items", "a", { title: "updated" });
    const seed = old.prepare.insert("items", { sku: "a", title: "original", category: "game" });
    const sql = await d1.migration(after, before);
    await env.DB.batch(sql.trimEnd().split("\n").map(line => env.DB.prepare(line)));
    return Response.json({
      open: await outcome(() => d1({ schema: before, binding: env.DB, verify: "open" })),
      initialize: await outcome(() => d1.initialize({ schema: before, binding: env.DB })),
      coldRead: await outcome(() => cold.select("items")),
      readBatch: await outcome(() => old.batch(q => [q.select("items"), q.select("items").unique()])),
      coldLive: await outcome(() => cold.live(q => q.select("items"))),
      coldRevision: await outcome(() => cold.revision()),
      coldWrite: await outcome(() => cold.delete("items").where(true)),
      statement: await outcome(() => old.update("items", { title: "stale" }).where({ sku: "a" })),
      write: await outcome(() => old.batch([setTitle])),
      withReceipt: await outcome(() => old.batch([setTitle], { requestId: "stale" })),
      replay: await outcome(() => old.batch([seed], { requestId: "seed" })),
      emptyReceipt: await outcome(() => old.batch([], { requestId: "empty" })),
      empty: await outcome(() => old.batch([])),
      read: await outcome(() => old.select("items")),
      live: await outcome(() => old.live(q => q.select("items"))),
      revision: await outcome(() => old.revision()),
    });
  },
};
