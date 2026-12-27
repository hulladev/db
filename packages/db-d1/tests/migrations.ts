import { defineSchema, defineTable, v } from "@hulla/db";
import { d1 } from "@hulla/db-d1";
import type { D1Database } from "@cloudflare/workers-types";

const keys = { insertKeyPolicy: "allowExplicit" } as const;
const original = defineTable({ name: v.string() }, keys);
const old = defineSchema({ books: defineTable({ author: v.id(original) }, keys), authors: original });
const authors = original.extend({ description: v.string().default("It's new"), rank: v.int64({ mode: "bigint" }).default(9223372036854775807n) });
const next = defineSchema({
  books: defineTable({ author: v.id(authors), editor: v.id(authors).nullable().default(null) }, keys),
  authors,
  notes: defineTable({ label: v.string() }),
});

export default {
  async fetch(request: Request, env: { DB: D1Database }) {
    const path = new URL(request.url).pathname;
    if (path === "/initial") return new Response(await d1.migration(old));
    if (path === "/upgrade") return new Response(await d1.migration(next, old));
    if (path === "/destructive") {
      try { await d1.migration(old, next); }
      catch { return new Response(null, { status: 409 }); }
      return new Response(null);
    }
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const book = { id: "550e8400-e29b-41d4-a716-446655440001", author: id };
    if (path === "/seed") {
      const db = await d1({ schema: old, binding: env.DB });
      const author = db.prepare.insert("authors", { id, name: "Ada" });
      await db.batch([author, db.prepare.insert("books", book)], { requestId: "seed" });
      return Response.json(author.key);
    }
    const session = env.DB.withSession(request.headers.get("x-d1-bookmark") ?? "first-primary");
    const db = await d1({ schema: next, binding: session });
    if (path === "/retry") await db.batch([db.prepare.insert("authors", { id, name: "Ada" }), db.prepare.insert("books", book)], { requestId: "seed" });
    const [author] = await db.select("authors");
    const result = { ...author, rank: String(author!.rank), books: await db.select("books"), revision: await db.revision() };
    const bookmark = session.getBookmark();
    return Response.json(result, { headers: bookmark ? { "x-d1-bookmark": bookmark } : {} });
  },
};
