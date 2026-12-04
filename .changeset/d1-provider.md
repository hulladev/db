---
"@hulla/db": minor
"@hulla/db-sqlite": minor
"@hulla/db-d1": minor
---

Add the Worker-native D1 provider with atomic writes, authorized EventSource subscriptions, and SQL generation for Wrangler migrations. A D1 handle opened before a schema migration rejects stale operations, and a live stream can reconnect to the upgraded Worker. Let embedded SQLite readers observe commits from other connections and use deferred read transactions.
