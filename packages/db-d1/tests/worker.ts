import { defineSchema, defineTable, v } from "@hulla/db";
import { d1, liveResponse } from "@hulla/db-d1";
import type { D1Database } from "@cloudflare/workers-types";

const offers = defineTable({ sku: v.string(), price: v.int64({ mode: "bigint" }) }, { primaryKey: "sku", keyGeneration: "none" });
const schema = defineSchema({
  offers,
  entries: defineTable({ owner: v.string(), title: v.string(), version: v.int64() }),
  notes: defineTable({ offer: v.id(offers, { onDelete: "cascade" }), label: v.string() }),
  audit: defineTable({ label: v.string() }),
});
export default {
  async fetch(request: Request, env: { DB: D1Database }) {
    const path = new URL(request.url).pathname;
    let polls = 0;
    let snapshots = 0;
    const binding = {
      prepare(sql: string) {
        const statement = env.DB.prepare(sql);
        if (sql.includes("json_group_object")) {
          const wrap = (prepared: typeof statement) => ({
            bind: (...values: unknown[]): unknown => wrap(prepared.bind(...values)),
            async all() { polls++; return prepared.all(); },
            statement: prepared,
          });
          return wrap(statement);
        }
        return statement;
      },
      batch(statements: ReturnType<typeof env.DB.prepare>[]) {
        const head = statements[0] as typeof statements[number] & { statement?: typeof statements[number] };
        if (head?.statement) {
          snapshots++;
          return env.DB.batch([head.statement, ...statements.slice(1)]);
        }
        return env.DB.batch(statements);
      },
    };
    const options = { schema, binding: path === "/watch-pair" ? binding as unknown as D1Database : env.DB };
    if (path === "/init") {
      await d1.initialize(options);
      return new Response("initialized");
    }
    if (path === "/live-budget") {
      const limited = await d1({ ...options, liveCallLimit: 1 });
      await limited.live(q => q.select("notes"));
      try { await limited.live(q => q.select("notes")); }
      catch (error) { return Response.json({ code: (error as { code?: string }).code }); }
      return Response.json({ code: "unexpected_success" });
    }
    const db = await d1(options);
    if (path === "/entry") {
      const row = await db.insert("entries", { owner: "alice", title: "before", version: 1 }).returning(["id"]);
      return Response.json(row);
    }
    if (path === "/edit" || path === "/foreign") {
      const id = new URL(request.url).searchParams.get("id")!;
      const owner = path === "/edit" ? "alice" : "bob";
      const changed = await db.update("entries", current => ({ title: "after", version: current.version.add(1) }))
        .where({ id, owner, version: 1 }).returning(["title", "version"]);
      return Response.json(changed);
    }
    if (path === "/remove") {
      const count = await db.delete("entries").where({ owner: "alice", version: 2 }).affectedRows();
      return Response.json(count);
    }
    if (path === "/unsupported") {
      try {
        // @ts-expect-error JavaScript callers must also fail before a write.
        await db.delete("entries").where(true).expectRows(0).affectedRows();
      } catch (error) { return Response.json(error instanceof TypeError); }
      return Response.json(false);
    }
    if (path.startsWith("/authorized")) {
      const limited = path === "/authorized-reconnect" ? await d1({ ...options, liveCallLimit: 1 }) : db;
      return liveResponse(request, {
        authorize: async () => (await env.DB.prepare("SELECT scope FROM access_policy").first<string>("scope")),
        query: scope => limited.live(q => q.select("offers", ["price"]).where("sku", "=", scope), { pollIntervalMs: 30 }),
        recheckIntervalMs: 40,
      });
    }
    if (path === "/list") return Response.json({
      revision: await db.revision(),
      prices: (await db.select("offers").orderBy("sku")).map(row => String(row.price)),
    });
    if (path === "/page") {
      const rows = await db.select("offers", ["price"]).orderBy("sku").limit(1, { offset: 1 });
      return Response.json(rows.map(row => ({ ...row, price: String(row.price) })));
    }
    if (path === "/watch") {
      return liveResponse(request, {
        authorize: () => "public-prices",
        query: () => db.live(q => q.select("offers").orderBy("sku"), { pollIntervalMs: 20 }),
        serialize: rows => rows.map(row => String(row.price)),
      });
    }
    if (path === "/watch-pair") {
      const first = db.live(q => q.select("notes").orderBy("label"), { pollIntervalMs: 30 });
      const second = db.live(q => q.select("notes").where("label", "=", "attached"), { pollIntervalMs: 30 });
      const labels: Record<string, string[]> = {};
      const stop: Array<() => void> = [];
      const body = new ReadableStream({
        start(controller) {
          const emit = (value: unknown) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`));
          for (const [key, handle] of [["first", first], ["second", second]] as const) {
            stop.push(handle.subscribe(state => {
              if (state.status === "success") {
                labels[key] = state.data.map(row => row.label);
                emit({ key, labels: labels[key], polls, snapshots });
              }
              if (state.status === "error") {
                emit({ key, error: state.error instanceof Error && "code" in state.error ? state.error.code : String(state.error), polls, snapshots });
                if (key === "second") { controller.close(); stop.forEach(cancel => cancel()); }
              }
            }));
          }
        },
        cancel() { stop.forEach(cancel => cancel()); },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-transform" } });
    }
    const a = { sku: "alpha", price: 9223372036854775807n };
    try {
      if (path === "/receipt") return Response.json(await env.DB.prepare("SELECT created_at FROM _hulla_d1_receipts WHERE request_id='empty'").first());
      if (path === "/empty") await db.batch([], { requestId: "empty" });
      if (path === "/empty-conflict") await db.batch([db.prepare.delete("offers", "alpha")], { requestId: "empty" });
      if (path === "/attach") await db.batch([db.prepare.insert("notes", { offer: "alpha", label: "attached" })]);
      if (path === "/audit") await db.batch([db.prepare.insert("audit", { label: "unrelated" })]);
      if (path === "/change-price") await db.batch([db.prepare.update("offers", "alpha", { price: 37n })]);
      if (path === "/cascade") await db.delete("offers").where({ sku: "alpha" });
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
