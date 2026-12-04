import { defineSchema, defineTable, v } from "@hulla/db";
import { clientStorage } from "../../db/src/client-storage.ts";
import { schemaIdentity } from "../../db/src/database-metadata.ts";
import { bunSQLiteDriver } from "../src/bun-driver.ts";
import { openSQLiteDatabase } from "../src/runtime.ts";
import type { SQLiteDriver } from "../src/driver.ts";

const catalog = defineSchema({
  items: defineTable({ sku: v.string(), title: v.string() }, { primaryKey: "sku", keyGeneration: "none" }),
});
const device = defineSchema({ items: catalog.tables.items.replica() });
const account = { source: crypto.randomUUID(), scope: crypto.randomUUID(), principal: crypto.randomUUID(), authorizationScope: crypto.randomUUID() };
const contract = { table: "items", columns: ["sku", "title"] };
const sizes = [100, 5000];
const warmups = 5, samples = 31;

type Workload = "one-row-mutation" | "one-row-offline-sync" | "full-snapshot-one-row-changed";

async function workload(size: number, name: Workload) {
  const replicated = name !== "one-row-mutation";
  const native = await bunSQLiteDriver(":memory:");
  let statements = 0, returnedRows = 0;
  const observed: SQLiteDriver = {
    async execute(sql, parameters) {
      statements++;
      const rows = await native.execute(sql, parameters);
      returnedRows += rows.length;
      return rows;
    },
    close: () => native.close(),
  };
  const db = await openSQLiteDatabase(replicated ? device : catalog, observed, {}, true);
  try {
    const rows = Array.from({ length: size }, (_, i) => ({ sku: String(i), title: "seed" }));
    const store = replicated ? clientStorage(db, schemaIdentity(catalog)) : undefined;
    async function save(query: string, revision: number, result: typeof rows) {
      await store!.saveSnapshot("owner", query, {
        source: account.source, scope: account.scope, principal: account.principal,
        authorization_scope: account.authorizationScope, revision: String(revision), result,
      }, contract, result);
    }
    if (store) {
      await store.activate("owner");
      await store.bind("owner", account);
      await save("catalog", 1, rows);
    } else await db.insert("items", rows);

    async function changedRows() {
      const [row] = await native.execute("SELECT total_changes() AS count");
      return Number(row!.count);
    }
    const elapsed: number[] = [];
    let writes = 0, reads = 0, sqlCalls = 0;
    for (let i = 0; i < warmups + samples; i++) {
      const row = { sku: "0", title: String(i) };
      const before = await changedRows();
      statements = 0; returnedRows = 0;
      const start = performance.now();
      if (name === "full-snapshot-one-row-changed") {
        rows[0] = row;
        await save("catalog", i + 2, rows);
      } else if (store) await save("selected-item", i + 2, [row]);
      else await db.update("items", { title: row.title }).where({ sku: row.sku });
      const ms = performance.now() - start;
      if (i >= warmups) {
        elapsed.push(ms);
        writes += await changedRows() - before;
        reads += returnedRows;
        sqlCalls += statements;
      }
    }
    const result = await db.select("items").where({ sku: "0" }).unique();
    if (result?.title !== String(warmups + samples - 1)) throw new Error("Missing measured write");
    elapsed.sort((a, b) => a - b);
    console.log(JSON.stringify({ workload: name,
      engine: "bun:sqlite", bun: Bun.version, rows: size, samples,
      sqlCallsPerOperation: sqlCalls / samples, resultRowsPerOperation: reads / samples,
      changedRowsPerOperation: writes / samples, p95Ms: elapsed[Math.ceil(samples * .95) - 1] }));
  } finally { await db.close(); }
}

for (const size of sizes) {
  await workload(size, "one-row-mutation");
  await workload(size, "one-row-offline-sync");
  await workload(size, "full-snapshot-one-row-changed");
}
