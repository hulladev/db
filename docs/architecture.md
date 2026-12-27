# Database architecture

The [SDK contract](sdk-architecture.md) specifies interfaces and correctness
guarantees. The [delivery plan](sdk-implementation-plan.md) tracks remaining work.

## Product and storage model

PostgreSQL is the default for the main database. A TypeScript app can keep all
its data there and use live queries and mutations from web or mobile. Add a
device database when particular records should stay on the device or when a
feature needs persistent offline storage.

| Data | Storage | Behavior |
| --- | --- | --- |
| Main application data | PostgreSQL on the server | Authoritative records, server-verified identity and shared access. |
| Worker-owned application data | Cloudflare D1 | Request-scoped typed selections, conditional statements and prepared atomic batches. See the [D1 adapter](../packages/db-d1/README.md). |
| Device-owned data | Optional SQLite on the device | Private logs, drafts or scratch data stay in that installation. A fully local app can store all its data here. |
| Shared data needed offline | Optional SQLite on the device plus PostgreSQL on the server | Explicit readonly replica coverage and opt-in queued server mutations. The server remains authoritative. |
| Server data for an app that chooses embedded storage | SQLite on the server | The same TypeScript instance API in a standalone server. Managed SQLite HTTP hosting has a separate delivery gate. |

A local SQLite file and a SQLite replica have different ownership. A device-owned
row can be edited and committed immediately. A replicated row reflects a server
query's authorized coverage and receives updates through synchronization. An app
can keep its main records in PostgreSQL and offer separately stored private data.
Moving existing records between the two is an explicit product and data migration.
Local development runs the selected engine. libSQL and Turso drivers require
their own conformance evidence.

### Where application code lives

| Module | Owns | Used by |
| --- | --- | --- |
| `db/schema.ts` | Tables, constraints, codecs and inferred data types. Imports are inert. | Storage initializers and application code that shares the contract |
| `db/device.ts` | One platform-specific database instance per device file and application lifetime. Exposes bound local operations to the UI. | Device features |
| `db/server.ts` | Authoritative connection, deployment settings and selection of externally callable operations. | Server routes, jobs and managed hosting tooling |
| `db/operations/` | Named queries and mutations, their inputs, database operations and any authorization required by their execution context. | The runtime executing the operation |
| `db/client.ts` | The generated remote client bound to the public service endpoint and the application's credentials. | Browser and mobile features that call the server |

Create the modules the chosen layout needs. A screen imports its operation API and
supplies feature inputs. Query and mutation handlers use scoped `ctx.db`. Trusted
routes, jobs and storage maintenance can use a direct database instance. Keep a
device-only schema with its app until another consumer needs it. Enforce remote
import boundaries with package exports and bundle checks so that server
initializers, database credentials and handlers stay on the server.

### Generated imports

Run `hulla-db generate db/server.ts`. Import the database from your own
`db/server.ts` in server code. Generated files have three destinations.

| Destination | Consumer |
| --- | --- |
| `db/_generated/client` | `createClient` and typed operation references for application clients |
| `db/_generated/shared` | Schema metadata and the `source` export for device replicas |
| `db/_generated/server` | Host and worker artifacts loaded by deployment tooling |

For a second entrypoint such as `db/archive.ts`, each destination gets an
`archive` subdirectory. Config-only generation from `db.config.ts` keeps its
existing entrypoints. When upgrading an entrypoint project, move aside the old
generated directory, regenerate every entrypoint, switch imports and review the
old files before removing them. Keep handwritten modules outside `_generated`.

Use `hulla-db dev db/server.ts --port 0` to select an available service port.
Both `dev` and `serve` accept `--port`. Studio has its own `--studio-port`.

### Application API

Declare named queries and mutations once, import the catalogue at the instance
boundary, and use the resulting callable API in the screen. The SDK binds calls
and refreshes observed queries after committed writes.

```ts
// db/server.ts
import { postgres } from '@hulla/db-postgres'
import { schema } from './schema'
import * as operations from './operations'

export const db = postgres({ schema, url: process.env.DATABASE_URL, functions: operations })
```

```ts
// db/client.ts for a same-origin app, after hulla-db generate db/server.ts
import { createClient } from './_generated/client'

export const client = createClient({ url: '/db', credentials: 'include' })
export const api = client.functions
```

```ts
// In a screen
import { useQuery } from '@hulla/db-react'
import { api } from './db/client'

const workouts = useQuery(api.workouts.list, { day })

async function logWorkout(day: string, durationMinutes: number) {
  return api.workouts.create({ day, durationMinutes })
}
```

The generated client connects directly over HTTP. Device storage is optional.
Use one client per application session and a request-scoped client for
authenticated server rendering. The server catalogue is the publication boundary.
The application supplies identity verification and authorizes access in handlers.

For a local feature, register its operation catalogue with
`sqlite({ schema, filename, functions: operations })` on Node or Bun and export
`api = db.functions` from the device entrypoint. Expo takes a filename through
`@hulla/db-sqlite/expo`, and browser SQLite takes a driver opener. A static catalogue provides stable
callables before storage opens. Calls wait for startup and expose failures through
their usual state. The same framework bindings work with either API.

Replica binding and conflict resolution stay at the device boundary. See the
[SQLite guide](sqlite.md) for platform and replica setup and the
[managed service guide](browser-service.md) for hosting.

### Cloudflare Workers

Open the D1 adapter once per request with the native binding. Pass a static
catalogue and the request's verified identity for [named statements](../packages/db-d1/README.md#named-queries-and-mutations).
The common contract is a synchronous handler returning one typed builder and an
awaited result. A builder can represent a guarded statement or an ordered batch. Choose an interactive adapter for a handler that needs to read,
branch in JavaScript and write within one transaction.

## From typed operations to storage

The [builder](../packages/db/src/database.ts) encodes values and emits a [discriminated operation](../packages/db/src/storage-operation.ts). Every operation has a table and a method. For example, an update carries predicates and expressions, with a choice of returned columns or an affected-row count. Only the storage adapter receives this representation.

```mermaid
flowchart TD
  A[Direct call or named handler] --> B[Typed statement or ordered batch]
  B --> C[SQLite compiler]
  C --> D[Embedded SQLite driver]
  C --> E[D1 guarded batch]
  B --> F[PostgreSQL native bridge]
  F --> G[Rust compiler]
  G --> H[PostgreSQL transaction]
```

The [SQLite compiler](../packages/db-sqlite/src/compiler.ts) shares parameter binding, projections and SQL generation across embedded storage and D1. The embedded executor owns connection setup, transaction serialization and multi-step conflict handling. The Worker owns the binding, schema generation checks, revision tracking and retry receipts.

The [PostgreSQL compiler](../crates/hulladb_postgres/src/managed/compiler.rs) uses native parameter types and the existing scoped predicate and expression compilers. The Rust executor owns generated keys, access scope, transaction isolation, quotas and revisions. Aggregation and keyset pagination retain their specialized planners. A standalone operation without a JavaScript pre-commit check takes one request and response on a warm bridge. The bridge checks the encoded result size before commit, then sends it after commit. A lost write acknowledgement leaves the outcome unknown. Avoid automatic replay.

### Choosing where to compose work

- For one screen, let the route loader own the response and reuse its data in descendants. A server handler can also share the same pending read within a request. Scope reuse to the authorized identity and inputs. Refresh after a relevant write. Independent calls can observe different database states, so the SQL adapters leave request memoization to the caller.
- Extract a named query or mutation when a use case needs a stable input, an authorization rule, reuse across callers, subscriptions or a generated client. With no framework, call the same catalogue directly. Transport coalescing belongs at the server or RPC boundary where authentication, cancellation, errors and retries are defined.
- Use a single selection for many keys with one projection. For several known statements that should run together, return [`db.batch(q => [...])`](../packages/db-d1/README.md#ordered-batches) from a named handler or issue it directly. The callback receives only table builders. Each named call retains its own validation, permissions and lifecycle.
- For decisions that require an intermediate result, use an interactive transaction on SQLite or PostgreSQL. On D1, express the condition in SQL when possible. A successful statement affecting zero rows still allows the rest of a batch to run.

The shared builder checks ownership and constructs the entire request before execution. D1 submits a native batch. Embedded SQLite executes in order inside one transaction. PostgreSQL sends a single operations list through the local bridge and runs each item against the same transaction and remaining operation budget. A bridge request can involve several database round trips. Managed handlers use their existing transaction and charge each operation.

SQL failures roll back grouped writes. After a successful standalone batch returns from storage, a JavaScript decoder can still reject the result. Keep constraints in the database. On interactive adapters, await the result and let validation failures escape the transaction callback when they must prevent commit.

### Choosing execution for local named handlers

`execution: "transaction"` is the default for SQLite and PostgreSQL. Choose it for async handlers, extensions, output validation, multiple operations and decisions that require one snapshot. Explicit transactions remain available independently.

Use `execution: "statement"` on a static catalogue of synchronous handlers that directly return a statement or batch. TypeScript erases return types. Probing a handler and falling back to interactive execution could repeat application code or run it outside the intended transaction. The caller chooses this mode explicitly. Supply input validators as usual. The runtime validates inputs before dispatch and rejects foreign builders or additional operation roots. The instance keeps subscriptions, invalidations and lifecycle management. Limits on interactive callbacks do not time out input validators in statement mode. Keep validation bounded and free of external side effects. Remote managed handlers keep their own authorization and transaction policy.

On embedded SQLite, standalone reads and simple single inserts use SQLite's implicit transaction. A driver that returns the direct change count in the same call, including Node SQLite, can also run count-only updates and deletes this way. Row-returning updates and deletes, conflict handling, bulk inserts and pre-commit checks retain explicit rollback. Bun uses its [bounded per-connection statement cache](https://bun.sh/docs/runtime/sqlite#query) and a separate `changes()` query for counts. Cascades must never inflate the number of directly affected rows. On D1, named handlers always follow the statement contract. The default `verify: "first-use"` combines the first ordinary selection and contract check in one batch. Use `verify: "open"` for readiness checks that must fail before any operations are submitted. A write-first request still verifies before writing.

PostgreSQL negotiates the bridge protocol once per process before any connection details are sent. Plain `affectedRows()` uses the native count and safe-integer check. An `expectRows` predicate still runs inside a transaction before commit.

### Measuring statement costs

In a local Miniflare run with a text primary key, one integer column and no secondary indexes, a warm projected update read seven rows and wrote three across four SQL statements. The application changed one row. The global and table revisions accounted for two writes. A stale conditional update with `affectedRows()` read four rows and wrote zero. Three prepared inserts in one batch wrote eight rows including index entries and both revisions. Prepared and callback batches each advance one global revision when rows change. Ten projected inserts in one callback batch took 13 top-level statements including the guard and revisions. With a provisioned fingerprint the cold selection guard returned 31 JSON bytes for 1, 30 and 100 tables in this fixture. Measurements vary with indexes, triggers, first writes and cascading relationships.

Three independent D1 reads via [`db.batch`](../packages/db-d1/README.md#ordered-batches) took one binding call and four statements including verification. The corresponding individual reads take three calls and six statements. These counts describe the adapter's top-level SQL. They exclude work inside triggers.

The installed archive check builds minified direct and named D1 Workers, reports raw and compressed sizes, and checks their module graphs for server or device runtimes.

To measure public type costs, run `bun scripts/release/declarations.ts <installed-consumer> [tsc]` in this repository. The consumer must contain the core package and all three adapters. The check emits a catalogue with 30 tables and 61 operations, records compiler diagnostics and checks a second consumer against only the emitted declarations. It also runs during installed archive verification.

## Declarations and application instances

Import `defineSchema`, `defineTable` and validators from `@hulla/db`. Declarations
are inert and reusable. Schemas own table names and expose `schema.query` and
`schema.mutation`; functions remain ordinary module exports selected by each
application. There is no additional `defineDatabase` or `defineFunctions` layer.

```ts
// db/schema.ts
import { defineSchema, defineTable, v } from '@hulla/db'

export const schema = defineSchema({
  drafts: defineTable({ title: v.string() }),
})
export const { query, mutation } = schema
```

```ts
// app/db.ts
import { sqlite } from '@hulla/db-sqlite'
import { schema } from '../db/schema'

export const db = sqlite({
  schema,
  filename: './app.sqlite',
  functions: () => import('./functions'),
})
```

`postgres({ schema, url, functions? })` from `@hulla/db-postgres` follows the same
instance model. The adapter constructor starts eagerly; operations await startup.
`ready()` is optional, state is observable, and `close()` explicitly terminates the
instance. Applications initialize once and share the instance across operations.
They do not connect/close around each query. Importing an application initializer
starts it; generation must inspect declarations without importing that initializer.

Ordinary startup opens and verifies storage. Explicit `.initialize(...)` provisions
it. Neither startup nor provisioning silently resets data or migrates incompatible
storage. Application credentials and provisioning credentials have different duties.
See [application instances and SQLite](sqlite.md) for executable examples and limits.

## Function ownership and execution

An instance optionally selects a static catalogue, a barrel import loader or a build-time glob.
Barrels can combine shared and application functions through ordinary exports;
no arrays or automatic discovery of neighboring modules are necessary. A declaration
must belong to the instance's schema. Sharing declarations shares neither data nor
connections. Omitted registration exposes no local handlers.

Handlers use invocation-scoped `ctx.db`. Queries are readonly; mutations own one
transaction. Reusable helpers take the least database capability they need and
inherit the caller's transaction, snapshot and restrictions. They cannot escape
through a captured root connection. Direct application operations and explicit
transaction callbacks are also supported; external work belongs outside database
transactions wherever practical.

Managed remote TypeScript handlers execute in the restricted native worker. Local
application handlers run in the application's runtime and do not gain that worker's
sandbox or PostgreSQL retry policy. Current local handlers receive `identity: null`;
the managed host supplies verified identity. Do not infer remote exposure or a
security boundary from the database engine, filename, function declaration or build.

Generation emits a browser-safe client factory, unbound references and source
contracts under `_generated/<entrypoint filename>`. The factory binds a remote
catalogue. The unbound references support explicit replica and granular binding.
Handler code, database URLs and server credentials stay out of remote client
artifacts. The optional [`functionGlobs()` build integration](build.md) expands
literal glob properties to ordinary imports.

## Replicas, offline calls and conflicts

Standalone tables compose with `.extend()`, `.pick()` and `.omit()`. Bound source
tables retain their ownership; `.replica()` explicitly declares a readonly local
replica. Server query declarations specify their replica projection and authorize
which rows are returned. Projections retain primary keys. Local reads cover only
downloaded authorized rows; cached function results do not imply arbitrary row
coverage.

Instances supply typed `sources` entries containing generated source identity,
service URL and auth configuration. All replica owners must be supplied; missing,
extra, duplicate or mismatched sources reject before opening storage. Multiple
sources are valid. A storage URL and a service URL serve different purposes;
schema imports never carry endpoint configuration.

`.offline(resolveConflict)` opts a device-bound server mutation into durable queuing.
It queues the server call and can be combined with `.optimistic(...)` for temporary
feedback. It does not execute the server handler on the device or make replica
tables writable. Conflict resolution runs on the device; the application explicitly
chooses retry with revised input, rejection, or deferral to its own UI. There is no
default merge policy or built-in conflict UI. Server guards and authorization still
apply on every newly submitted attempt.

Sent attempts recover using their original request identity and receipt. A missing
receipt or lost response is not permission to resubmit. Unsent queued calls and
uncertain sent calls have different recovery paths. Durable queue/receipt evidence
survives cache eviction and requires explicit acknowledgement or removal.

## Result identity, completeness and freshness

Query results, local instance readiness and network connectivity are distinct.
Online query caches retain authorized coherent results and mark them stale during
transport interruption. Local replica queries read downloaded coverage, including
when offline. Neither result retention nor an optimistic layer proves a server
commit or full-table coverage. Per-source observable connectivity remains work;
current instance readiness must not be presented as network status.

Auth, source and tenant boundaries fence caches, subscriptions, replica views and
mutation recovery. A source/account change cannot leak old rows or replay a pending
write into a different database. Client auth keys partition state; only the server
verifier establishes identity. Unauthorized data is retired even when ordinary
infrastructure errors would retain a stale result.

## Storage and protocol invariants

Authoritative writes preserve constraints and ACID. Managed writes commit business
rows, revisions and successful receipts atomically. PostgreSQL currently implements
this server path. A SQLite server adapter must preserve the same externally visible
guarantees using SQLite transactions; it must not copy PostgreSQL isolation or
locking assumptions mechanically.

Managed synchronization uses transaction revisions and authorized query evaluation.
Arbitrary independent SQL writers are outside this contract. PostgreSQL CDC capture
and snapshots remain separate diagnostics, not a second production change source.
Local SQLite subscriptions observe writes through their instance and replica
materialization, not arbitrary external connections.

Restricted PostgreSQL mutations use bounded whole-handler OCC retries after
confirmed rollback. Direct application transactions run once unless retry is
explicitly enabled. Network uncertainty and business/concurrency conflicts are not
such automatic retries. See [concurrency](concurrency-and-optimism.md),
[wire format](wire-format.md), [execution limits](execution-limits.md) and
[query coverage](query-coverage.md) for detailed contracts and current capabilities.

Queues, caches, subscriptions and subprocess lifetimes are bounded. Eviction of
disposable results must never discard durable recovery evidence. Unsupported query
or driver capabilities reject explicitly. Codecs preserve exact values; UUID/primary
key rules, constraints and wire validation remain shared contracts across adapters.

## Packages and development tooling

| Responsibility | Boundary |
| --- | --- |
| Shared TypeScript authoring and contracts | `@hulla/db` |
| Application storage and engine integration | `@hulla/db-postgres`, `@hulla/db-sqlite` |
| Framework lifecycle bindings | Separate React, Vue, Svelte and Solid packages |
| Generation and local provisioning | `@hulla/db-cli` in the development environment |
| Rust application API | `hulladb`, with optional `hulladb_postgres` and `hulladb_sqlite` adapters |

The Rust row describes the agreed public package direction, not a completed crate
refactor. Existing schema/macro/worker internals do not justify adding a mandatory
public runtime crate. Rust is not inherently a backend-only language.

| Runtime responsibility | Implementation boundary |
| --- | --- |
| TypeScript authoring, typed builders and observation | The portable TypeScript SDK owns schema and operation authoring, typed results and client call semantics. Framework packages translate those observations into component lifecycle. |
| Embedded SQLite execution | `@hulla/db-sqlite` compiles supported operations and owns its connection and transactions. Platform entrypoints own native SQLite integration and entropy. Expo supplies its native SQLite runtime. |
| Managed PostgreSQL execution | The Rust engine owns transaction execution, committed revisions and receipts. The managed service verifies credentials, dispatches and publishes authorized snapshots. Its restricted worker runs authored TypeScript handlers. The PostgreSQL npm adapter owns integration with the native assets. |
| Rust applications | Rust applications author typed operations through `hulladb` and choose an execution adapter or remote client. Rust and TypeScript clients use the same remote protocol and server guarantees. |

Direct databases and generated clients run with their runtime packages alone.
Projects that generate bindings or use build plugins add `@hulla/db-cli` for
those workflows. The CLI uses the project's Bun installation and its own pinned
TypeScript compiler. The PostgreSQL adapter ships the native bridge and HTTP
service. A separate opt-in package ships the local database server.

The database CLI releases alongside the SDK. Any future `hulla db` commands can
delegate to the database CLI installed in the project so generation uses the
version selected for that application. Use `hulla-db` today.

**Confirmed development behavior:** the dev command runs the supplied development
service against the selected storage. Omitting `url` and `DATABASE_URL` starts a
persistent local PostgreSQL instance using a verified, cached archive. An explicit
connection uses that database.
An explicit initializer URL wins over the environment. Empty, invalid and unreachable
connections error without falling back to managed storage. External databases keep
explicit provisioning/migration; the development server runs in both cases. There
is no required local-PostgreSQL flag.

The PostgreSQL launcher accepts the exported adapter initializer. Generation prepares
server-only runtime settings without executing its eager constructor, and deployment
environment values are read when hosting starts. Outside dev, the adapter needs a
URL and never starts PostgreSQL. The older config workflow remains supported.

SQLite runs in the application process or a platform worker. Managed SQLite HTTP
hosting remains unfinished. Production always requires configured storage.

Convex demonstrates a managed local backend process under its dev command;
[its documentation](https://docs.convex.dev/cli/local-deployments) also allows cloud
development. Zero's dev command starts its cache, while
[its installation guide](https://zero.rocicorp.dev/docs/install) requires a separately
configured PostgreSQL database. These are different provisioning models.

## Delivery and operational evidence

The [delivery plan](sdk-implementation-plan.md) lists remaining implementation and
review gates. Existing PostgreSQL deployment proof does not establish SQLite
hosting, Rust SQLite execution, pooler compatibility or every platform's support.
Use [deployment](deployment.md) and [dependency boundaries](dependencies.md) for the
current shipped implementation, including assets still awaiting extraction.

Prefer one supported implementation per capability. Remove superseded APIs and
guidance when their replacement lands, preserving supported published paths during
an explicit migration. Git history stores retired proposals. Schema upgrades follow
[schema migrations](schema-migrations.md); release/protocol changes need an explicit
upgrade/recovery plan. Never reset storage silently.
