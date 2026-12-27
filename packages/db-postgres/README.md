# @hulla/db-postgres

PostgreSQL application instances using shared `@hulla/db` schemas and execution.

```ts
import { defineSchema, defineTable, v } from '@hulla/db'
import { postgres } from '@hulla/db-postgres'

const schema = defineSchema({ tasks: defineTable({ title: v.string() }) })
const db = postgres({ schema, url: process.env.DATABASE_URL, namespace: 'app' })
await db.insert('tasks', { title: 'A task' })
```

For local named operations, pass a static `functions` object and `execution: "statement"` when every handler immediately returns one builder or ordered `db.batch`. Keep the default `"transaction"` for interactive handlers and result checks that need rollback. See [execution modes](../../docs/architecture.md#choosing-execution-for-local-named-handlers). Deploy the adapter and its matching native executables together. A custom `HULLADB_ENGINE` must support bridge protocol version 2. Each process negotiates the version before receiving the connection URL, credentials or schema. Provisioning and migration use the same handshake. A version mismatch stops startup. Roll back both together if necessary. Check the [number-mode integer migration](../../docs/schema-migrations.md#number-mode-integer-bounds) before upgrading an existing schema.

Schema imports are inert; `postgres({...})` starts the instance. Optional `functions`
selects one handler barrel or build-time glob. Handlers use `ctx.db` and can be shared
between instances of the same schema. Optional `ready()`, `state`/`subscribe()` and
terminal `close()` expose lifecycle. Use `postgres.initialize({...})` for explicit
fresh provisioning. PostgreSQL cannot store device replicas.

`url` takes precedence over `DATABASE_URL`. Run `hulla-db dev ./db/server.ts` against
an exported initializer to start the development service. Without either URL, dev
starts and initializes its own persistent PostgreSQL; with a URL, it starts the
same service using that database. External databases require explicit `init` or
`migrate`. Invalid or unreachable URLs never fall back to managed storage.

Outside the development launcher, opening an instance needs `url` or `DATABASE_URL`;
the adapter never starts a PostgreSQL server. Generation prepares server-only
settings without opening the instance, and evaluates environment URLs at hosting
time. Deploy the generated directory along with the application.

The package manager installs the matching native bridge, service and handler
executables as an optional dependency. Keep optional dependencies enabled
when installing for the deployment target.
Run `hulla-db-serve db/server.ts` to serve prepared artifacts in production.
Generation and local provisioning use the separate `@hulla/db-cli` package.
See the [deployment guide](../../docs/deployment.md).
