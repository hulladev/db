# @hulla/db-d1

Use a Cloudflare D1 binding from trusted Worker or Pages Functions code. This adapter shares Hulla schema definitions, field codecs and SQLite query generation. Each handle belongs to the request that owns its binding.

```ts
import { defineSchema, defineTable, v } from "@hulla/db";
import { d1 } from "@hulla/db-d1";

const schema = defineSchema({
  offers: defineTable({ sku: v.string(), price: v.int64({ mode: "bigint" }) }, {
    primaryKey: "sku", keyGeneration: "none",
  }),
});

// During provisioning, run await d1.initialize({ schema, binding: env.DB }).
const db = await d1({ schema, binding: env.DB });
await db.batch([
  db.prepare.upsert("offers", { sku: "example", price: 1999n }),
], { requestId: "catalog-import-123:example" });

const offers = await db.select("offers").where("price", "<", 2500n);
```

Selections use the same query implementation as embedded SQLite, including its [query limitations](../../docs/sqlite.md).

Preparation validates inputs and exposes the row's key on the command. A batch commits its inserts, primary-key upserts, updates and deletes in order with one revision increment. Upserts take a complete insert record and require an explicit primary key. Commands belong to their originating handle. D1 limits apply to the whole atomic operation.

A request ID records a durable receipt in the same commit. Reusing the ID with the same prepared SQL and values recovers success after an ambiguous response. Reusing it for different commands raises a conflict. For a retry across requests, use stable application keys and reconstruct the same commands in the same order. Scope request IDs to the authorized caller or import. The application owns the receipt retention period and the retry window.

```ts
const handle = db.live(q => q.select("offers").orderBy("price").limit(20));
const stop = handle.subscribe(state => {
  if (state.status === "success") publish(state.data);
}, { signal: request.signal });
```

A live query takes one Hulla selection. D1 reads the result and revision in one batch. Active subscriptions poll the revision every two seconds by default, configurable through `pollIntervalMs`. Unsubscribe when the consumer disconnects. After reconnect, opening a new subscription reads the current snapshot. Each observed handle polls independently. Its subscribers share that poll within the request. A commit through this adapter advances the revision and causes the next poll to refresh the selection. Writes made through raw SQL or the D1 dashboard bypass that revision. The application supplies its HTTP transport and access policy. Use a D1 session binding when opting into read replicas and pass bookmarks across requests to preserve session consistency.

Initialization provisions the schema explicitly and verifies the stored contract on subsequent opens. Schema upgrades require an explicit migration. The D1 mutation API accepts prepared batches. Existing JavaScript mutation handlers with interactive transaction callbacks require an embedded SQLite or PostgreSQL connection.
