import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

// Run inside an installed consumer so declaration emit cannot silently resolve
// private workspace paths. Use the same workload to track compiler costs.
export async function verifyDeclarations(consumer: string, compiler = join(consumer, "node_modules/.bin/tsc")) {
  const cwd = await mkdtemp(join(consumer, "declarations-"));
  async function compile(files: string[], emit: boolean) {
    const compilerOptions = {
      target: "ES2023", module: "ESNext", moduleResolution: "Bundler", types: [], strict: true,
      declaration: emit, emitDeclarationOnly: emit, noEmit: !emit, outDir: "dist",
    };
    await Bun.write(join(cwd, "tsconfig.json"), JSON.stringify({ compilerOptions, files }));
    const result = Bun.spawnSync([compiler, "-p", ".", "--extendedDiagnostics"], { cwd, stdout: "pipe", stderr: "pipe" });
    assert.equal(result.exitCode, 0, (result.stdout.toString() + result.stderr.toString()).slice(0, 4000));
    if (emit) console.log(result.stdout.toString().split("\n").filter(line =>
        /^(Instantiations|Memory used|Check time|Total time):/.test(line)).join("\n"));
  }
  try {
    const names = Array.from({ length: 30 }, (_, i) => `tasks${i}`);
    await Bun.write(join(cwd, "catalogue.ts"), `
import { defineSchema, defineTable, v } from "@hulla/db";
export const schema = defineSchema({
  ${names.map(name => `${name}: defineTable({ title: v.string(), n: v.int64(), done: v.boolean() }),`).join("\n")}
});
${names.map((name, i) => `
export const list${i} = schema.query(({ db }) => db.select("${name}", ["title"]).where({ done: false }).limit(5));
export const add${i} = schema.mutation(({ db }) => db.insert("${name}", { title: "one", n: 0, done: false }).returning(["n"]));
`).join("\n")}
export const receive = schema.mutation(({ db }) => db.batch(q => [
  q.insert("tasks0", { title: "batch", n: 1, done: true }).returning(["n"]),
  q.select("tasks29", ["title"]),
]));
`);
    await compile(["catalogue.ts"], true);
    const emitted = Bun.file(join(cwd, "dist/catalogue.d.ts"));
    assert.doesNotMatch(await emitted.text(), /node_modules|import\(["'](?:\/|\.\.|[A-Za-z]:|@hulla\/db\/dist)/);
    console.log(`30 tables, 61 operations, ${emitted.size} declaration bytes`);
    await Bun.write(join(cwd, "consume.ts"), `
import { schema, list0, add29, receive } from "./dist/catalogue";
import { d1 } from "@hulla/db-d1";
import { sqlite } from "@hulla/db-sqlite";
import { postgres } from "@hulla/db-postgres";
const binding = { prepare(): never { throw Error() }, batch(): never { throw Error() } };
const db = await d1({ schema, binding, functions: { list0, add29, receive } });
const [item, rows] = await db.functions.receive();
const values: [number, string] = [item.n, rows[0].title];
// @ts-expect-error Batch positions must retain distinct result types.
rows[0].n;
const number: number = (await db.functions.add29()).n;
const title: string = (await db.functions.list0())[0].title;
// @ts-expect-error Declarations must preserve projections.
(await db.functions.list0())[0].done;
const page = schema.query(({ db }) => db.select("tasks0").paginate({ limit: 5 }));
postgres({ schema, url: "postgresql://unused/unused", execution: "statement", functions: { page } });
// @ts-expect-error SQLite has no cursor execution.
sqlite({ schema, filename: ":memory:", execution: "statement", functions: { page } });
// @ts-expect-error D1 cannot run an interactive write.
await d1({ schema, binding, functions: { checked: schema.mutation(({ db }) => db.delete("tasks0").where(true).expectRows(1)) } });
`);
    await compile(["consume.ts"], false);
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

if (import.meta.main) {
  if (!process.argv[2]) throw new Error("Usage: bun scripts/release/declarations.ts <installed-consumer> [tsc]");
  await verifyDeclarations(resolve(process.argv[2]), process.argv[3] && resolve(process.argv[3]));
}
