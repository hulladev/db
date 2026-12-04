---
"@hulla/db": minor
"@hulla/db-postgres": minor
"@hulla/db-sqlite": minor
"@hulla/db-better-auth": minor
---

Add offset reads and affected-row counts across storage providers. Better Auth uses these operations for pagination and bulk writes. Embedded SQLite updates replica membership incrementally and tracks live query dependencies. PostgreSQL shares live revision checks and initializes pooled connections on demand. On an existing PostgreSQL installation, reapply one configured row or byte quota during maintenance to seed the counters for all affected scopes.
