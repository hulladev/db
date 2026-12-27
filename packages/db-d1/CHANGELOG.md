# @hulla/db-d1

## 0.6.0

### Minor Changes

- 702ef4e: Share typed single-statement writes across database adapters. D1 supports projected inserts, filtered updates and deletes, atomic expressions, and affected-row counts with revision tracking.
- 8a2f0a6: Bind named queries and mutations on a D1 request with the shared schema declarations. Validate inputs and the returned statement or batch before dispatch. Direct calls and named calls use the same guarded SQL execution path.
- 75ac6b9: Run ordered batches of typed table operations directly or inside named queries and mutations. Mapped inputs keep their order and an empty batch resolves locally. PostgreSQL and SQLite support statement mode for synchronous handlers. The default transaction mode supports interactive work, including a directly returned builder.

  D1 verifies on first use and checks a schema fingerprint alongside the first read. Use `verify: "open"` for eager readiness checks. Generate SQL with `await d1.migration(schema)`. A callback batch advances one revision when it changes rows.

  Use `_generated/client` for browser imports and `_generated/shared` for replica metadata. The CLI accepts `--port` for dev and serve. Number-mode int64 writes enforce safe integer bounds. PostgreSQL enforces cumulative execution budgets and SQLite checks batch deadlines before committing.

### Patch Changes

- Updated dependencies [702ef4e]
- Updated dependencies [8a2f0a6]
- Updated dependencies [75ac6b9]
  - @hulla/db@0.6.0
  - @hulla/db-sqlite@0.6.0

## 0.5.0

### Minor Changes

- 2802b09: Add the Worker-native D1 provider with atomic writes, authorized EventSource subscriptions, and SQL generation for Wrangler migrations. A D1 handle opened before a schema migration rejects stale operations, and a live stream can reconnect to the upgraded Worker. Let embedded SQLite readers observe commits from other connections and use deferred read transactions.

### Patch Changes

- Updated dependencies [2802b09]
- Updated dependencies [bceb30a]
  - @hulla/db@0.5.0
  - @hulla/db-sqlite@0.5.0
