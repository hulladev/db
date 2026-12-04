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

A request ID records a durable receipt in the same commit, including for an empty batch. An empty batch leaves the revision unchanged. Reusing the ID with the same prepared SQL and values recovers success after an ambiguous response. Reusing it for different commands raises a conflict. For a retry across requests, use stable application keys and reconstruct the same commands in the same order. Scope request IDs to the authorized caller or import. The application owns the receipt retention period and the retry window. New receipts record their insertion time in the internal receipt table’s `created_at` column as Unix seconds.

```ts
const handle = db.live(q => q.select("offers").orderBy("price").limit(20));
const stop = handle.subscribe(state => {
  if (state.status === "success") publish(state.data);
}, { signal: request.signal });
```

A live query takes one Hulla selection. D1 reads the result and revision in one batch. Observed queries on the same request-owned handle share revision polling, which defaults to every two seconds and is configurable through `pollIntervalMs`. A commit through this adapter triggers a fresh selection when it affects the observed table, including through a foreign-key cascade or set-null action. Writes made through raw SQL or the D1 dashboard bypass that revision.

Pass the request’s abort signal when subscribing or unsubscribe when the consumer disconnects. The handle budgets up to 32 live D1 calls per request by default, including revision checks and snapshot batches. Set `liveCallLimit` when opening the handle to adjust the budget to your Workers plan and the rest of the request’s D1 usage. Each observed query also has a lifetime of five minutes by default, configurable through `maxDurationMs`. The available Worker request budget can be smaller if other code uses D1 in the same request. When a limit is reached, the affected subscriptions emit a `live_reconnect` error and stop polling. Have the transport close the stream so the client can reconnect with a fresh Worker request and receive the current snapshot. The application supplies this transport and its access policy. Use a D1 session binding when opting into read replicas and pass bookmarks across requests to preserve session consistency.

Initialization provisions the schema explicitly and verifies the stored contract on subsequent opens. Schema upgrades require an explicit migration. The D1 mutation API accepts prepared batches. Existing JavaScript mutation handlers with interactive transaction callbacks require an embedded SQLite or PostgreSQL connection.
