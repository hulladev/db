---
"@hulla/db": minor
"@hulla/db-d1": minor
"@hulla/db-sqlite": minor
"@hulla/db-postgres": minor
---

Share typed operations across dialect compilers. SQLite and PostgreSQL now support statement execution for static local function catalogues. D1 verifies the schema on first use by default. Callers relying on an immediate schema check must pass `verify: "open"`. Initialization still verifies eagerly. Upgrade the PostgreSQL adapter and its native binaries together for the single-command bridge protocol.

Export portable schema and function types for declaration emit. Reject unsupported named statements during type checking. Return an ordered `db.batch` of table operations from a named query or mutation, or run it directly on D1, SQLite and PostgreSQL. Reuse prepared statements in Bun and use direct affected-row counts on Node SQLite and PostgreSQL where rollback checks permit. The PostgreSQL bridge now requires protocol version 2 before opening a connection.
