# @hulla/db-d1

Use a Cloudflare D1 binding from trusted Worker or Pages Functions code. This adapter uses schema definitions and codecs from `@hulla/db` and the compiler from `@hulla/db-sqlite`. Each handle belongs to the request that owns its binding.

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

By default `d1` verifies the installed schema on first use. Opening an unused handle makes no D1 calls. The first selection checks the contract and fetches rows in one batch. A mismatch rejects the operation before returning data. Concurrent first reads must agree on the schema generation. A live snapshot or revision check includes verification in its metadata read. A write-first request verifies separately before its guarded batch.

Provisioning stores a SHA-256 fingerprint of the schema for the installed generation. The first read checks this marker in the same snapshot. A missing or stale marker falls back to exact contract comparison. Migration advances the generation, so handles pinned to older schemas fail. Only the application's immutable fingerprint is cached across handles.

Use `verify: "open"` for a readiness check or when you must detect a mismatch before other work starts. Code that previously relied on `await d1(...)` alone to verify connectivity or the schema should pass this option explicitly. `d1.initialize` always verifies during initialization.

## Ordered batches

Return a tuple or mapped array of table operations synchronously from `db.batch`. For example, `await db.batch(q => keys.map(sku => q.select("offers").where({ sku }).unique()))` preserves key order. An empty array resolves to `[]` locally. A named query can return a read batch. A mutation or trusted server handle can also write. All three SQL adapters preserve tuple positions, projections and result types.

```ts
import { defineSchema, defineTable, v } from "@hulla/db";
import { d1 } from "@hulla/db-d1";
import type { D1Database } from "@cloudflare/workers-types";

const schema = defineSchema({
  offers: defineTable({ sku: v.string(), price: v.int64() }, {
    primaryKey: "sku", keyGeneration: "none",
  }),
});

const catalogue = schema.query(({ db }) => db.batch(q => [
  q.select("offers", ["sku", "price"]).orderBy("price").limit(20),
  q.select("offers").aggregate(a => ({ total: a.count() })),
]));

const discount = schema.mutation(({ db }) => db.batch(q => [
  q.update("offers", { price: 1999 }).where({ sku: "example", price: 2499 }).affectedRows(),
  q.select("offers", ["price"]).where({ sku: "example" }).unique(),
]));

export async function offers(binding: D1Database) {
  const db = await d1({ schema, binding, functions: { catalogue, discount } });
  const [rows, summary] = await db.functions.catalogue();
  return { rows, total: summary.total };
}
```

D1 compiles every item before dispatch. One native batch executes the statements in order under one schema guard. A cold write also needs the initial contract check. SQL errors roll back the batch. A batch that changes rows advances the global revision once and marks the affected tables. A batch of misses leaves revisions unchanged. A missed predicate returns zero or an empty result and later statements still run. In `discount`, the second statement reads the resulting price even if the update missed.

Use distinct builders from the callback. Nested batches, named calls and async callbacks cannot participate. JavaScript decoding, including the cardinality check in `unique()`, runs after D1 commits. A decoding error rejects the result and leaves committed writes intact. Use database constraints for invariants and avoid blind retries.

Prefer a single `where("sku", "in", keys)` selection for many keys with one projection when they fit the parameter budget. Each result in a batch still requires SQL. Use [prepared batches](#prepared-batches) for keyed upserts, a shared revision or durable retry receipts.

## Named queries and mutations

Pass a static catalogue of direct-return declarations to `d1` or `d1.initialize`. The same declarations also work on SQLite and PostgreSQL. Pass a verified identity per Worker request. It defaults to `null` and is typed as `unknown`, so narrow it before building the owner filter. This example uses Zod as the application's Standard Schema validator.

```ts
import { defineSchema, defineTable, v } from "@hulla/db";
import { d1 } from "@hulla/db-d1";
import { z } from "zod";

const schema = defineSchema({
  entries: defineTable({ owner: v.string(), title: v.string(), version: v.int64().default(1) })
    .index(["owner", "title"]),
});
const { query, mutation } = schema;
function owner(identity: unknown) {
  if (typeof identity !== "string" || !identity) throw new Error("Sign in required");
  return identity;
}
const list = query(({ db, identity }) => db.select("entries", ["id", "title", "version"])
  .where({ owner: owner(identity) }).orderBy("title").limit(50));

const rename = mutation({
  input: z.object({ id: z.uuid(), version: z.number().int().positive(), title: z.string().trim().min(1) }),
  handler: ({ db, identity }, edit) => db.update("entries", row => ({
    title: edit.title, version: row.version.add(1),
  })).where({ id: edit.id, owner: owner(identity), version: edit.version })
    .returning(["id", "version"]),
});

type Env = { DB: Parameters<typeof d1>[0]["binding"] };
export async function entries(env: Env, verifiedUserId: string) {
  const db = await d1({ schema, binding: env.DB, functions: { list, rename }, identity: verifiedUserId });
  return db.functions;
}
```

Await `operations.list()` or `operations.rename(edit)` on the returned object. A missed predicate returns an empty array. Calls run independently. D1 exposes request-scoped promises here. Use `db.live` separately for revision polling. A function registry grants no network access by itself. Keep handler code on the server and choose which operations to expose.

- Return one builder or batch synchronously from the provided `db`. Inputs may use asynchronous Standard Schema validation. The adapter checks the plan before sending it to the same executor used for direct statements.
- TypeScript rejects async handlers, output validators, extensions, limits, bulk inserts, conflict handlers, row expectations, cursor pagination and grouped aggregates in the D1 catalogue. Dynamic predicates and driver-specific scalar support are checked at execution. Registration verifies schema ownership and rejects extensions, limits, replicas and output validators. Invalid runtime returns, multiple statement roots, premature execution and foreign builders fail before the handler's statement reaches storage.
- The guarantee covers operations on the supplied handle. Keep external effects and captured database handles out of handlers. Project the returned columns in SQL. JavaScript code running after a successful D1 write cannot undo it.
- Keep keyed upserts and request receipts on the native prepared batch path. Interactive transaction functions stay on SQLite or PostgreSQL.

## Use one statement across adapters

Accept `ReadDatabase<typeof schema>` for reads and `StatementDatabase<typeof schema>` for single-statement writes. A trusted SQLite or PostgreSQL mutation handler can pass its scoped `ctx.db`. A Worker passes the handle opened for the current request. Derive the owner from verified identity and validate the user's changes before calling the operation.

```ts
import { defineSchema, defineTable, v, type StatementDatabase } from "@hulla/db";
import { d1 } from "@hulla/db-d1";

const schema = defineSchema({
  entries: defineTable({ owner: v.string(), title: v.string(), version: v.int64() }),
});
type Env = { DB: Parameters<typeof d1>[0]["binding"] };
type Edit = { id: string; version: number; title: string };

function rename(db: StatementDatabase<typeof schema>, owner: string, edit: Edit) {
  return db.update("entries", current => ({
    title: edit.title, version: current.version.add(1),
  })).where({ id: edit.id, owner, version: edit.version }).returning(["id", "version"]);
}

export async function renameOnWorker(env: Env, owner: string, edit: Edit) {
  const db = await d1({ schema, binding: env.DB });
  const [changed] = await rename(db, owner, edit);
  return changed ?? null;
}
```

A missing, unauthorized or stale entry produces the same empty result and leaves revisions unchanged. Use `.affectedRows()` instead of `.returning(...)` when only the count matters. Updates and deletes require `.where(...)`. Use `.where(true)` only for intentional whole-table changes. Single inserts return one row and accept a projection.

Each standalone write commits independently. The [D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch) includes the schema guard, write and revision updates in one binding call. Use native tables for these statements. SQLite `INSTEAD OF` view triggers do not contribute to direct change counts. Keep upserts and retry receipts on the explicit prepared batch API. D1 rejects interactive expectations, bulk inserts and conflict callbacks on the statement builder before execution. Checking the result in JavaScript cannot roll back a committed statement.

## Prepared batches

Preparation validates inputs and exposes the row's key on the command. A batch commits its inserts, primary-key upserts, updates and deletes in order with one revision increment. Upserts take a complete insert record and require an explicit primary key. Commands belong to their originating handle. D1 limits apply to the whole atomic operation.

A request ID records a durable receipt in the same commit, including for an empty batch. An empty batch leaves the revision unchanged. Reusing the ID with the same ordered commands, logical fields and encoded values recovers success after an ambiguous response. Reusing it for different commands raises a conflict. For a retry across requests, use stable application keys and reconstruct the same commands in the same order. Scope request IDs to the authorized caller or import. The application owns the receipt retention period and the retry window. New receipts record their insertion time in the internal receipt table’s `created_at` column as Unix seconds.

```ts
const handle = db.live(q => q.select("offers").orderBy("price").limit(20));
const stop = handle.subscribe(state => {
  if (state.status === "success") publish(state.data);
}, { signal: request.signal });
```

A live query takes a single selection. D1 reads the result and revision in one batch. Observed queries on the same request-owned handle share revision polling, which defaults to every two seconds and is configurable through `pollIntervalMs`. A commit through this adapter triggers a fresh selection when it affects the observed table, including through a foreign-key cascade or set-null action. Writes made through raw SQL or the D1 dashboard bypass that revision.

Pass the request’s abort signal when subscribing or unsubscribe when the consumer disconnects. The handle budgets up to 32 live D1 calls per request by default, including revision checks and snapshot batches. Set `liveCallLimit` when opening the handle to adjust the budget to your Workers plan and the rest of the request’s D1 usage. Each observed query also has a lifetime of five minutes by default, configurable through `maxDurationMs`. The available Worker request budget can be smaller if other code uses D1 in the same request. When a limit is reached, the affected subscriptions emit a `live_reconnect` error and stop polling. The `liveResponse` helper closes the stream at that boundary. A browser EventSource reconnects with a new request and receives the latest snapshot. Use a D1 session binding when opting into read replicas and pass bookmarks across requests to preserve session consistency.

Initialization provisions the schema explicitly and verifies the stored contract on subsequent initializations. Schema upgrades require an explicit migration. D1 supports independent statements and atomic batches. Existing JavaScript mutation handlers with interactive transaction callbacks require an embedded SQLite or PostgreSQL connection.

## Serve an authorized live query

Use the application's session policy to return a stable key for the authorized view. Include principal, tenant and permission version when any of them affects what the caller may see. Return `null` to deny access. The query factory receives the verified key and applies the matching row filters.

```ts
import { liveResponse } from "@hulla/db-d1";

// In the Worker GET handler. authorizedOfferSku verifies the session cookie
// and resolves the individual offer this route allows the caller to read.
return liveResponse(request, {
  authorize: request => authorizedOfferSku(request),
  query: sku => db.live(q => q.select("offers", ["sku", "price"]).where("sku", "=", sku)),
});
```

The helper checks the policy before opening the query, checks again before sending data and rechecks idle streams every 30 seconds. Set `recheckIntervalMs` to choose the idle interval. Account for D1 calls made by your own policy in the request budget. A changed scope ends the stream with an `access-revoked` event. A query or policy error after opening ends it with a `query-error` event. Snapshot events contain JSON. Bigints are encoded as decimal strings. Pass `serialize` to customize the payload. On a slow connection, newer snapshots supersede pending snapshots.

```ts
const stream = new EventSource("/api/offer");
stream.onmessage = event => renderOffer(JSON.parse(event.data));
stream.onerror = () => clearOffer();
for (const name of ["access-revoked", "query-error"]) {
  stream.addEventListener(name, () => { clearOffer(); stream.close(); });
}
// On sign-out or component disposal, call stream.close() and clearOffer().
```

The version on this development branch binds receipts to logical commands so retries work across additive migrations. Receipts written by the earlier SQL-digest prototype can report `request_conflict` on retry. Let outstanding retries finish before switching a database used with that prototype.

## Generate Wrangler migrations

`await d1.migration(schema)` returns initial SQL. `await d1.migration(nextSchema, previousSchema)` returns an additive upgrade bound to the exact previous contract. Keep both schema definitions in your migration tooling and save the generated SQL in a numbered Wrangler migration file.

```ts
import { d1 } from "@hulla/db-d1";
import { schema as previousSchema } from "./schema-v1";
import { schema as nextSchema } from "./schema-v2";

await Bun.write("migrations/0002_offers.sql", await d1.migration(nextSchema, previousSchema));
```

Run `wrangler d1 migrations apply <database> --local` in development. Before applying the reviewed files with `--remote`, back up the database, stop requests and drain streams using the old contract. Resume with the matching Worker after the migration commits. Each handle captures the installed schema generation when it first verifies the contract. Every read checks that generation in the same D1 snapshot, and every write checks it inside its atomic batch, including receipt recovery. An operation that races the migration either uses the old layout consistently or returns `schema_mismatch`. Active EventSource streams send a `schema-mismatch` event and close, allowing a fresh request to open the upgraded schema.

Before upgrading number-mode integer columns, review the [bounds migration](../../docs/schema-migrations.md#number-mode-integer-bounds).

If a development database was initialized before the schema guard was added, drain Workers running that prototype and run `d1.initialize` once with its installed schema before accepting traffic on the new provider. Generated upgrades also install the guard. Custom migration SQL must update the singleton metadata contract in place so the database trigger advances the generation.

The generator supports appending tables and ordinary indexes, reordering fields, and adding nullable or constant-defaulted columns. It preserves keys and references when physical column positions change. SQLite applies constant defaults to existing records. A new foreign key on an existing table must be a new nullable field with a null default. Changes to existing constraints, field types or keys require an explicitly authored migration. [Wrangler migration files](https://developers.cloudflare.com/d1/reference/migrations/)
