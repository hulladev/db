---
"@hulla/db": minor
"@hulla/db-d1": minor
"@hulla/db-sqlite": minor
"@hulla/db-postgres": minor
---

Share typed operations across dialect compilers. SQLite and PostgreSQL now support statement execution for static local function catalogues. D1 verifies the schema on first use by default. Callers relying on an immediate schema check must pass `verify: "open"`. Initialization still verifies eagerly. Upgrade the PostgreSQL adapter and its native binaries together for the single-command bridge protocol.
