# @hulla/db-d1

## 0.5.0

### Minor Changes

- 2802b09: Add the Worker-native D1 provider with atomic writes, authorized EventSource subscriptions, and SQL generation for Wrangler migrations. A D1 handle opened before a schema migration rejects stale operations, and a live stream can reconnect to the upgraded Worker. Let embedded SQLite readers observe commits from other connections and use deferred read transactions.

### Patch Changes

- Updated dependencies [2802b09]
- Updated dependencies [bceb30a]
  - @hulla/db@0.5.0
  - @hulla/db-sqlite@0.5.0
