# @hulla/db-cli

## 0.6.0

### Minor Changes

- 75ac6b9: Run ordered batches of typed table operations directly or inside named queries and mutations. Mapped inputs keep their order and an empty batch resolves locally. PostgreSQL and SQLite support statement mode for synchronous handlers. The default transaction mode supports interactive work, including a directly returned builder.

  D1 verifies on first use and checks a schema fingerprint alongside the first read. Use `verify: "open"` for eager readiness checks. Generate SQL with `await d1.migration(schema)`. A callback batch advances one revision when it changes rows.

  Use `_generated/client` for browser imports and `_generated/shared` for replica metadata. The CLI accepts `--port` for dev and serve. Number-mode int64 writes enforce safe integer bounds. PostgreSQL enforces cumulative execution budgets and SQLite checks batch deadlines before committing.

### Patch Changes

- Updated dependencies [702ef4e]
- Updated dependencies [8a2f0a6]
- Updated dependencies [75ac6b9]
  - @hulla/db@0.6.0
  - @hulla/db-postgres@0.6.0
  - @hulla/db-studio@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies [2802b09]
- Updated dependencies [bceb30a]
  - @hulla/db@0.5.0
  - @hulla/db-postgres@0.5.0
  - @hulla/db-studio@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies [81eecde]
  - @hulla/db@0.4.0
  - @hulla/db-postgres@0.4.0
  - @hulla/db-studio@0.4.0

## 0.3.4

- Reuse managed PostgreSQL downloads across CLI releases that pin the same build.
  The cache retains verified archives for recent builds.

### Patch Changes

- ceaacaa: Keep `@hulla/db` portable and move PostgreSQL bridge and service assets to
  `@hulla/db-postgres`. Install `@hulla/db-cli` as a development dependency for
  generation and build plugins. It uses the developer's Bun installation and its
  own pinned TypeScript dependency. Managed PostgreSQL downloads a verified
  archive on first use and reuses it from the cache. For Expo SQLite, use
  `@hulla/db-sqlite/expo` with the database filename and install the matching
  Expo native peers through Expo CLI.
- Updated dependencies [ceaacaa]
  - @hulla/db@0.3.4
  - @hulla/db-postgres@0.3.4
  - @hulla/db-studio@0.3.4
