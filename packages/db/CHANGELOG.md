# @hulla/db

## 0.6.0

### Minor Changes

- 702ef4e: Share typed single-statement writes across database adapters. D1 supports projected inserts, filtered updates and deletes, atomic expressions, and affected-row counts with revision tracking.
- 8a2f0a6: Bind named queries and mutations on a D1 request with the shared schema declarations. Validate inputs and the returned statement or batch before dispatch. Direct calls and named calls use the same guarded SQL execution path.
- 75ac6b9: Run ordered batches of typed table operations directly or inside named queries and mutations. Mapped inputs keep their order and an empty batch resolves locally. PostgreSQL and SQLite support statement mode for synchronous handlers. The default transaction mode supports interactive work, including a directly returned builder.

  D1 verifies on first use and checks a schema fingerprint alongside the first read. Use `verify: "open"` for eager readiness checks. Generate SQL with `await d1.migration(schema)`. A callback batch advances one revision when it changes rows.

  Use `_generated/client` for browser imports and `_generated/shared` for replica metadata. The CLI accepts `--port` for dev and serve. Number-mode int64 writes enforce safe integer bounds. PostgreSQL enforces cumulative execution budgets and SQLite checks batch deadlines before committing.

## 0.5.0

### Minor Changes

- 2802b09: Add the Worker-native D1 provider with atomic writes, authorized EventSource subscriptions, and SQL generation for Wrangler migrations. A D1 handle opened before a schema migration rejects stale operations, and a live stream can reconnect to the upgraded Worker. Let embedded SQLite readers observe commits from other connections and use deferred read transactions.
- bceb30a: Add offset reads and affected-row counts across storage providers. Better Auth uses these operations for pagination and bulk writes. Embedded SQLite updates replica membership incrementally and tracks live query dependencies. PostgreSQL shares live revision checks and initializes pooled connections on demand. On an existing PostgreSQL installation, reapply one configured row or byte quota during maintenance to seed the counters for all affected scopes.

## 0.4.0

### Minor Changes

- 81eecde: Add `defaultInsertKeyPolicy` to `defineSchema`. A table can override it with
  `insertKeyPolicy`. Tables with a key generator now default to `generatedOnly`.
  Set `allowExplicit` for inserts that supply their own generated primary keys.
  Tables without a generator default to `allowExplicit` and require a supplied key.
  Use `createInsertSchema(schema.tables.name)` to inherit the schema policy in Zod.

## 0.3.4

### Patch Changes

- ceaacaa: Keep `@hulla/db` portable and move PostgreSQL bridge and service assets to
  `@hulla/db-postgres`. Install `@hulla/db-cli` as a development dependency for
  generation and build plugins. It uses the developer's Bun installation and its
  own pinned TypeScript dependency. Managed PostgreSQL downloads a verified
  archive on first use and reuses it from the cache. For Expo SQLite, use
  `@hulla/db-sqlite/expo` with the database filename and install the matching
  Expo native peers through Expo CLI.

## 0.3.3

### Patch Changes

- f367864: Retry SQLite startup once on lock contention and allow custom drivers to classify retryable errors. Applications can call `db.retry()` after a failed storage open while keeping the same bound operations and live queries. The Expo adapter uses Expo Crypto for UUID generation when Web Crypto is unavailable. The `randomBytes` option remains available for custom providers.

## 0.3.2

### Patch Changes

- 934027c: Start the requested PostgreSQL transaction directly on a reused bridge connection. If startup fails, replace the connection before running application code. Warm queries save a separate database transaction.

## 0.3.1

### Patch Changes

- c36898c: Publish the operation catalogue and generated HTTP client APIs as an installable database package family.

## 0.3.0

### Minor Changes

- 55f1c06: Register a static operation catalogue with either database adapter. `db.functions` exposes bound queries and mutations before storage opens, including for framework observers. Generated PostgreSQL clients expose the same operation catalogue through `createClient({ url }).functions` and connect directly over HTTP.

## 0.2.0

### Minor Changes

- c58b4db: ### Upgrading from 0.1.x
  
  Replace `mutation.withOptimistic(...)` with `mutation.optimistic(...)` in application code. Keep the same optimistic targets and regenerate client bindings with the new SDK. Upgrade the core and any adapters or framework bindings together.
  
  Add inert schema authoring with query/mutation helpers and PostgreSQL/SQLite instance constructors, immutable table extend/pick/omit composition, projected replica declarations and authorized query replica contracts. Generate per-database granular and namespace caller imports from explicit database entrypoints. Rename callable withOptimistic to optimistic. SQLite supports local-only application/server storage through Node/Bun drivers and portable WASM/Expo adapters. Typed source connections maintain authorized query coverage in read-only replicas and support durable queued server calls through mandatory device-side offline conflict callbacks, with account fences and receipt-only recovery of sent attempts. Native Rust SQLite database storage, SQLite managed HTTP hosting and full PostgreSQL native-package extraction remain separate work.
  
  Allow database function catalogues through lazy literal module imports or build-time globs, including CommonJS declarations. Generate shared source contracts that preserve field codecs and omit configured handlers and storage settings; use these contracts for replicas and explicit source URL connections.
  
  Keep engine settings and one optional function catalogue on application initialization. Share schema-bound declarations across independent instances, with per-instance source binding, credentials, conflict policies and lifecycle. Calls await startup, local function subscriptions react to committed writes and materialized replicas, and scope changes retire protected views. Generate metadata without evaluating application startup.
  
  Add opt-in `functionGlobs()` from `@hulla/db/build` for Bun and Node-hosted Vite/Rollup builds. Expand literal app glob properties into module imports with the build host’s parser and filesystem APIs. Watch glob membership in Vite; validate handler ownership through ordinary instance startup before storage opens. Bind registered local declarations with `db.bind(...)` for typed calls with globs or barrels. The hook has no compiler subprocess, production dependency or database-lifecycle integration.
  
  Load remote transport/recovery only for instances with sources. Remove redundant source listeners, duplicate catalogue alias tracking and unused SQLite write helpers. Cache SQLite column metadata and batch replica materialization within a bounded SQL parameter budget. Make shutdown reentrant and discard failed namespace bindings. Validate selected generation graphs in one bundle pass. Use the release configuration for archive tooling and include both optional drivers in release smoke imports and SQLite storage tests in CI.
  
  Allow PostgreSQL initializer entrypoints in dev/init/serve/Studio, with optional URLs resolved from explicit settings or DATABASE_URL. Generate server-only host settings without opening eager application instances or baking environment values into client contracts. Dev manages local PostgreSQL only when no URL is supplied; invalid or unreachable connections never fall back to local storage. External provisioning and migrations remain explicit. Reject unsupported SQLite managed hosting before PostgreSQL provisioning.

### Patch Changes

- e809066: Separate generated ownership comments from imports so import sorting does not cause false authored-file collisions. Add explicit setup --ignore-file support for a user-selected gitignore-syntax file without detecting or editing formatter configurations during generation.

## 0.1.4

No changes in this release.

## 0.1.3

### Patch Changes

- ead583e: Include real compiler files when release development assets are staged through symlinks, so installed schema generation works outside the checkout.
