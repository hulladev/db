import { v } from "../../src/index.ts";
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
