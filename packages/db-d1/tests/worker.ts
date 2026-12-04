import { defineSchema, defineTable, v } from "@hulla/db";
import { d1 } from "@hulla/db-d1";
import type { D1Database } from "@cloudflare/workers-types";

const schema = defineSchema({
  offers: defineTable({ sku: v.string(), price: v.int64({ mode: "bigint" }) }, { primaryKey: "sku", keyGeneration: "none" }),
});
export default {
  async fetch(request: Request, env: { DB: D1Database }) {
    const path = new URL(request.url).pathname;
    const options = { schema, binding: env.DB };
    if (path === "/init") {
      await d1.initialize(options);
      return new Response("initialized");
    }
    const db = await d1(options);
    if (path === "/list") return Response.json({
      revision: await db.revision(),
      prices: (await db.select("offers").orderBy("sku")).map(row => String(row.price)),
    });
    if (path === "/page") {
      const rows = await db.select("offers", ["price"]).orderBy("sku").limit(1, { offset: 1 });
      return Response.json(rows.map(row => ({ ...row, price: String(row.price) })));
    }
    if (path === "/watch") {
      const handle = db.live(q => q.select("offers").orderBy("sku"), { pollIntervalMs: 20 });
      let stop: (() => void) | undefined;
      const body = new ReadableStream({
        start(controller) {
          const encode = new TextEncoder();
          stop = handle.subscribe(state => {
            if (state.status === "success") controller.enqueue(encode.encode(`data: ${JSON.stringify(state.data.map(row => String(row.price)))}\n\n`));
            if (state.status === "error") controller.error(state.error);
          });
        },
        cancel() { stop?.(); },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-transform" } });
    }
    const a = { sku: "alpha", price: 9223372036854775807n };
    try {
      if (path === "/seed") await db.batch([db.prepare.insert("offers", a)], { requestId: "seed" });
      if (path === "/conflict") await db.batch([db.prepare.delete("offers", "alpha")], { requestId: "seed" });
      if (path === "/rollback") await db.batch([db.prepare.update("offers", "alpha", { price: 42n }), db.prepare.insert("offers", a)], { requestId: "retry" });
      if (path === "/update") await db.batch([
        db.prepare.update("offers", "alpha", { price: 21n }),
        db.prepare.upsert("offers", { sku: "beta", price: 31n }),
      ], { requestId: "retry" });
      return new Response("ok");
    } catch (error) {
      return new Response(String(error), { status: 409 });
    }
  },
};
