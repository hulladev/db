import { d1 } from "@hulla/db-d1";
import { defineSchema, defineTable, v } from "@hulla/db";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { schema } from "../../db/tests/fixtures/local-schema.ts";
import { invalidOutput } from "../../db/tests/fixtures/local-functions.ts";
import { tasks, exercise, stock, inventory, exerciseStock, batches } from "../../db/tests/fixtures/statement-contract.ts";

const restricted = schema.mutation(({ db, identity }) => {
  if (identity !== "editor") throw new Error("Forbidden");
  return db.delete("tasks").where(true).affectedRows();
});
const functions = { tasks, restricted };
const other = defineSchema({ tasks: defineTable({ title: v.string() }) });

async function rejected(action: () => unknown) {
  try { await action(); return false; }
  catch { return true; }
}

export default {
  async fetch(request: Request, env: { DB: D1Database }) {
    const path = new URL(request.url).pathname;
    const calls: number[] = [];
    type Traced = {
      statement: D1PreparedStatement;
      bind(...args: unknown[]): Traced;
      all(): Promise<{ results: unknown[] }>;
    };
    function wrap(statement: D1PreparedStatement): Traced {
      return {
        statement,
        bind(...args: unknown[]): Traced { return wrap(statement.bind(...args)); },
        all() { calls.push(1); return statement.all(); },
      };
    }
    const binding = {
      prepare(sql: string) { return wrap(env.DB.prepare(sql)); },
      batch(items: Traced[]) {
        calls.push(items.length);
        return env.DB.batch(items.map(item => item.statement));
      },
    };
    if (path === "/inserts") {
      const inventoryDb = await d1.initialize({ schema: inventory, binding });
      calls.length = 0;
      const inserted = await inventoryDb.batch(q => ["a", "b", "c"].map(sku =>
        q.insert("stock", { sku, tag: null, version: Number.MAX_SAFE_INTEGER }).returning(["sku"])));
      const inserts = calls.splice(0);
      const overflow = await rejected(() => inventoryDb.batch(q => [
        q.delete("stock").where({ sku: "c" }),
        q.update("stock", row => ({ version: row.version.add(1) })).where({ sku: "a" }).affectedRows(),
      ]));
      const rows = await inventoryDb.select("stock", ["sku"]).orderBy("sku");
      return Response.json({ inserts, inserted, overflow, rows, revision: await inventoryDb.revision() });
    }
    if (path === "/ordered") {
      const inventoryDb = await d1.initialize({ schema: inventory, binding, functions: batches });
      calls.length = 0;
      const received = await inventoryDb.functions.receive();
      const mixedCalls = calls.splice(0);
      const before = await inventoryDb.revision();
      const failed = await rejected(() => inventoryDb.functions.duplicate());
      const dynamic = (keys: string[]) => inventoryDb.batch(q => keys.map(sku =>
        q.update("stock", row => ({ version: row.version.add(1) })).where({ sku }).affectedRows()));
      const counts = await dynamic(["a", "missing", "a", "missing"]);
      const advanced = await inventoryDb.revision();
      const missed = await inventoryDb.batch(q => [
        q.update("stock", { tag: null }).where({ version: 1 }).affectedRows(),
        q.delete("stock").where({ sku: "b" }).returning(["sku"]),
      ]);
      const unchanged = advanced === await inventoryDb.revision();
      calls.length = 0;
      const inspected = await inventoryDb.functions.inspect();
      await dynamic([]);
      return Response.json({ received, mixedCalls, before, counts, advanced, failed, unchanged, missed, inspected, calls });
    }
    if (path === "/stock") {
      const inventoryDb = await d1.initialize({ schema: inventory, binding, functions: stock });
      return Response.json(await exerciseStock(inventoryDb.functions));
    }
    const options = { schema, binding, functions, identity: "editor" };
    if (path === "/init") {
      const db = await d1.initialize(options);
      if (await db.functions.restricted() !== 0) throw new Error("Unexpected initial rows");
      return Response.json(await db.functions.tasks.list());
    }
    if (path === "/cold-live") {
      const db = await d1({ ...options, liveCallLimit: 1 });
      const rows = await db.live(q => q.select("tasks"));
      return Response.json({ calls, rows });
    }
    if (path === "/cold-revision") {
      const db = await d1(options);
      return Response.json({ calls, revision: await db.revision() });
    }
    if (path === "/first-use") {
      const db = await d1(options);
      const first = await db.functions.tasks.list();
      const second = await db.select("tasks");
      return Response.json({ calls, first, second });
    }
    const db = await d1(options);
    if (path === "/batch") {
      const foreign = await rejected(() => db.batch(q => [q.select("tasks"), db.select("tasks")]));
      const duplicate = await rejected(() => db.batch(q => {
        const insert = q.insert("tasks", { title: "twice" });
        return [insert, insert];
      }));
      let unsupported;
      try {
        // @ts-expect-error Untyped callers must also fail before any write.
        await db.batch(q => [
          q.insert("tasks", { title: "never" }), q.select("tasks").where("title", "like", "%"),
        ]);
      } catch (error) { unsupported = (error as Error).message; }
      const results = await db.batch(q => {
        const tasks = q.select("tasks");
        return [tasks.limit(5), tasks.aggregate(a => ({ total: a.count() })), tasks.where({ title: "missing" }).unique()];
      });
      return Response.json({ calls, foreign, duplicate, unsupported, results });
    }
    if (path === "/invalid") {
      const invalid = {
        asyncWrite: schema.mutation(async ({ db }) => { await db.delete("tasks").where(true); }),
        twoWrites: schema.mutation(({ db }) => {
          db.insert("tasks", { title: "leaked" });
          return db.delete("tasks").where(true);
        }),
        early: schema.mutation(({ db }) => {
          db.delete("tasks").where(true).then(() => {});
          return db.insert("tasks", { title: "leaked" });
        }),
        foreign: schema.mutation(() => db.delete("tasks").where(true)),
        wrongSchema: other.query(({ db }) => db.select("tasks")),
        invalidOutput,
        expectation: schema.mutation(({ db }) => db.delete("tasks").where(true).expectRows(1)),
        chained: schema.mutation.extend(() => ({}))(({ db }) => db.delete("tasks").where(true)),
        bulk: schema.mutation(({ db }) => db.insert("tasks", [{ title: "leaked" }])),
      };
      const rejectedHandlers = [];
      for (const [name, handler] of Object.entries(invalid)) {
        const failed = await rejected(async () => {
          // Model an untyped caller. Some declarations fail registration and others fail invocation.
          const bad = await d1({ schema, binding, functions: { run: handler as unknown as typeof restricted } });
          await bad.functions.run();
        });
        if (failed) rejectedHandlers.push(name);
      }
      const reader = await d1({ ...options, identity: "reader" });
      return Response.json({
        rejectedHandlers,
        unauthorized: await rejected(() => reader.functions.restricted()),
        invalidInput: await rejected(() => db.functions.tasks.create({ title: "" })),
        calls: [...calls],
        rows: await db.functions.tasks.list(),
        revision: await db.revision(),
      });
    }
    if (path === "/named") return Response.json({ calls, ...await exercise(db.functions.tasks) });
    const created = await db.insert("tasks", { title: "before" });
    const rows = await db.select("tasks");
    const updated = await db.update("tasks", { title: "after" }).where({ title: "before" }).returning(["title"]);
    const removed = await db.delete("tasks").where(true).affectedRows();
    return Response.json({ calls, created: created.title, titles: rows.map(row => row.title), updated, removed });
  },
};
