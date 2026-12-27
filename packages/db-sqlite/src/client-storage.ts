import { replicaSources, type ClientStorage, type DatabaseIdentity, type CompiledTable, type QueuedMutation, type StoredSession, type StorageChange } from "@hulla/db/internal/engine";
import type { SchemaDefinition } from "@hulla/db";
import { sqliteFailure } from "./layout.ts";
import { SQLiteEngine } from "./engine.ts";
import type { SQLiteValue } from './driver.ts';

type Atomic = <T>(handler: () => Promise<T>) => Promise<T>;
const coverage = "_hulla_client_replica";
const revisions = "_hulla_client_replica_revisions";
type Affected = Map<CompiledTable, Map<string, unknown>>;
type StoredSnapshot = { snapshot: Awaited<ReturnType<ClientStorage["snapshot"]>>; replica: { table: string; columns: readonly string[] }; rows: readonly Record<string, unknown>[] };

/** Persistent client state shares the connection scheduler with application transactions. */
export function sqliteClientStorage(engine: SQLiteEngine, schema: SchemaDefinition, atomic: Atomic, notify: (change: StorageChange) => void) {
  const replicas = Object.entries(schema.tables).flatMap(([name, definition]) => {
    const source = replicaSources.get(definition);
    return source ? [{ name, source }] : [];
  });
  const stores = new Map<DatabaseIdentity, ClientStorage>();
  const activeOwners = new Map<DatabaseIdentity, string>();
  let epoch = 0;
  const namespace = (group: string, key: string) => JSON.stringify([group, key]);
  async function read<T>(space: string, kind: string, key: string): Promise<T | undefined> {
    const rows = await engine.execute("SELECT value FROM _hulla_client WHERE namespace=? AND kind=? AND key=?", [space, kind, key]);
    return rows.length ? JSON.parse(String(rows[0]!.value)) as T : undefined;
  }
  async function list<T>(space: string, kind: string): Promise<T[]> {
    const rows = await engine.execute("SELECT value FROM _hulla_client WHERE namespace=? AND kind=? ORDER BY sequence", [space, kind]);
    return rows.map(row => JSON.parse(String(row.value)) as T);
  }
  async function checkCapacity(space: string, kind: string, key: string, text: string): Promise<void> {
    const bytes = new TextEncoder().encode(text).byteLength;
    const quota = await engine.execute("SELECT count(*) AS n, coalesce(sum(length(CAST(value AS BLOB))),0) AS bytes FROM _hulla_client WHERE kind=? AND NOT(namespace=? AND key=?)", [kind, space, key]);
    if (Number(quota[0]?.n) >= 128 || Number(quota[0]?.bytes) + bytes > 16 * 1024 * 1024) throw sqliteFailure("capacity", "Persistent client storage is full; acknowledge completed calls or release downloaded queries explicitly");
  }
  async function put(space: string, kind: string, key: string, value: unknown) {
    const text = JSON.stringify(value);
    await checkCapacity(space, kind, key, text);
    const [row] = await engine.execute("INSERT INTO _hulla_client(namespace,kind,key,value) VALUES(?,?,?,?) ON CONFLICT(namespace,kind,key) DO UPDATE SET value=excluded.value RETURNING CAST(sequence AS TEXT) AS sequence", [space, kind, key, text]);
    return String(row!.sequence);
  }
  for (const table of engine.tables) if (!replicas.some(replica => replica.name === table.name) && Object.values(table.fields).some(field => typeof field.target === "string" && replicas.some(replica => replica.name === field.target)))
    throw new TypeError("Local foreign keys cannot target partially downloaded replicas; store an unconstrained scalar ID instead");
  type Target = typeof replicas[number];
  const fits = ({ source }: Target, { replica }: StoredSnapshot) =>
    source.name === replica.table && source.columns.every(column => replica.columns.includes(column));

  function affect(affected: Affected, table: CompiledTable, key: string, value: unknown) {
    const keys = affected.get(table);
    if (keys) keys.set(key, value);
    else affected.set(table, new Map([[key, value]]));
  }

  async function indexSnapshot(space: string, sequence: string, saved: StoredSnapshot, targets: readonly Target[], affected: Affected, rebuild = false) {
    const revision = String(BigInt(saved.snapshot!.revision));
    const previous = rebuild ? [] : await engine.execute(`
      SELECT r.target, r.row_key, r.row_value, EXISTS (
        SELECT 1 FROM ${coverage} other JOIN _hulla_client c USING(sequence)
        WHERE other.target=r.target AND other.row_key=r.row_key AND other.sequence<>r.sequence AND c.namespace=?
      ) AS overlap
      FROM ${coverage} r WHERE r.sequence=CAST(? AS INTEGER)`, [space, sequence]);
    const old = new Map(previous.map(row => [JSON.stringify([row.target, row.row_key]), row]));
    await engine.execute(`INSERT INTO ${revisions}(sequence, revision) VALUES (CAST(? AS INTEGER), CAST(? AS INTEGER))
      ON CONFLICT(sequence) DO UPDATE SET revision=excluded.revision WHERE revision<>excluded.revision`, [sequence, revision]);
    const changed: [string, string, string][] = [];
    for (const target of targets.filter(target => fits(target, saved))) {
      const table = engine.table(target.name);
      const names = Object.keys(table.fields);
      const rows = new Map<string, Record<string, unknown>>();
      for (const row of saved.rows) rows.set(JSON.stringify(row[table.primaryKey]), row);
      for (const [key, row] of rows) {
        const oldKey = JSON.stringify([table.name, key]);
        const before = old.get(oldKey);
        old.delete(oldKey);
        const value = JSON.stringify(Object.fromEntries(names.map(name => [name, row[name]])));
        if (before?.row_value !== value) changed.push([table.name, key, value]);
        if (before?.row_value !== value || before.overlap === 1) affect(affected, table, key, row[table.primaryKey]);
      }
    }
    const removed = new Map<string, string[]>();
    for (const row of old.values()) {
      const table = engine.table(String(row.target));
      const key = String(row.row_key);
      const keys = removed.get(table.name) ?? [];
      keys.push(key);
      removed.set(table.name, keys);
      affect(affected, table, key, JSON.parse(key));
    }
    for (const [target, keys] of removed) {
      for (let offset = 0; offset < keys.length; offset += 997) {
        const chunk = keys.slice(offset, offset + 997);
        await engine.execute(`DELETE FROM ${coverage} WHERE sequence=CAST(? AS INTEGER) AND target=? AND row_key IN (${chunk.map(() => "?").join(",")})`, [sequence, target, ...chunk]);
      }
    }
    for (let offset = 0; offset < changed.length; offset += 249) {
      const chunk = changed.slice(offset, offset + 249);
      await engine.execute(`INSERT INTO ${coverage}(sequence, target, row_key, row_value)
        VALUES ${chunk.map(() => "(CAST(? AS INTEGER),?,?,?)").join(",")}
        ON CONFLICT(sequence, target, row_key) DO UPDATE SET row_value=excluded.row_value`,
        chunk.flatMap(([target, key, row]) => [sequence, target, key, row]));
    }
  }

  async function materialize(space: string, affected: Affected, emptyTables = false) {
    for (const [table, keys] of affected) {
      const names = Object.keys(table.fields);
      const physical = engine.physical(table);
      const primary = engine.column(table, table.primaryKey);
      const pending: Record<string, unknown>[] = [];
      const entries = [...keys];
      for (let offset = 0; offset < entries.length; offset += 497) {
        const chunk = entries.slice(offset, offset + 497);
        const finalists = await engine.execute(`
          SELECT row_key, row_value FROM (
            SELECT r.row_key, r.row_value, row_number() OVER (
              PARTITION BY r.row_key ORDER BY v.revision DESC, r.sequence DESC
            ) AS rank
            FROM ${coverage} r JOIN ${revisions} v USING(sequence) JOIN _hulla_client c USING(sequence)
            WHERE r.target=? AND c.namespace=? AND r.row_key IN (${chunk.map(() => "?").join(",")})
          ) WHERE rank=1`, [table.name, space, ...chunk.map(([key]) => key)]);
        const winners = new Map(finalists.map(row => [row.row_key, row.row_value]));
        const parameters: SQLiteValue[] = [];
        const bindings = chunk.map(([, value]) => engine.bind(table, table.primaryKey, value, parameters));
        const current = emptyTables ? [] : await engine.execute(
          `SELECT ${engine.fields(table)} FROM ${physical} WHERE ${primary} IN (${bindings.join(",")})`, parameters);
        const currentRows = new Map(current.map(value => {
          const row = engine.decode(table, value);
          return [JSON.stringify(row[table.primaryKey]), JSON.stringify(row)];
        }));
        const deletions: SQLiteValue[] = [];
        const remove = [];
        for (const [key, value] of chunk) {
          const old = currentRows.get(key);
          const next = winners.get(key);
          if (old === next) continue;
          if (old !== undefined) remove.push(engine.bind(table, table.primaryKey, value, deletions));
          if (typeof next === "string") pending.push(JSON.parse(next) as Record<string, unknown>);
        }
        if (remove.length) await engine.execute(`DELETE FROM ${physical} WHERE ${primary} IN (${remove.join(",")})`, deletions);
      }
      // Delete all superseded rows first so updates can exchange unique values.
      const chunkSize = Math.max(1, Math.floor(999 / names.length));
      for (let offset = 0; offset < pending.length; offset += chunkSize) {
        const parameters: SQLiteValue[] = [];
        const values = pending.slice(offset, offset + chunkSize).map(row =>
          `(${names.map(name => engine.bind(table, name, row[name], parameters)).join(",")})`);
        await engine.execute(`INSERT INTO ${physical} (${names.map(name => engine.column(table, name)).join(",")}) VALUES ${values.join(",")}`, parameters);
      }
    }
  }

  async function rebuild(space: string, targets: readonly Target[]) {
    await engine.execute(`CREATE TABLE IF NOT EXISTS ${revisions} (
      sequence INTEGER PRIMARY KEY REFERENCES _hulla_client(sequence) ON DELETE CASCADE,
      revision INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID`);
    await engine.execute(`CREATE TABLE IF NOT EXISTS ${coverage} (
      sequence INTEGER NOT NULL REFERENCES ${revisions}(sequence) ON DELETE CASCADE,
      target TEXT NOT NULL, row_key TEXT NOT NULL, row_value TEXT NOT NULL,
      PRIMARY KEY(sequence, target, row_key)
    ) STRICT, WITHOUT ROWID`);
    await engine.execute(`CREATE INDEX IF NOT EXISTS _hulla_client_replica_row ON ${coverage}(target, row_key)`);
    const snapshots = await engine.execute("SELECT CAST(sequence AS TEXT) AS sequence, value FROM _hulla_client WHERE namespace=? AND kind='snapshot'", [space]);
    await engine.execute(`DELETE FROM ${revisions} WHERE sequence IN (SELECT sequence FROM _hulla_client WHERE namespace=? AND kind='snapshot')`, [space]);
    for (const target of targets) await engine.execute(`DELETE FROM ${engine.physical(engine.table(target.name))}`);
    const affected: Affected = new Map();
    for (const row of snapshots) await indexSnapshot(space, String(row.sequence), JSON.parse(String(row.value)) as StoredSnapshot, targets, affected, true);
    await materialize(space, affected, true);
  }
  async function snapshotRevision(space: string, query: string) {
    const [row] = await engine.execute(`SELECT CAST(v.revision AS TEXT) AS revision FROM ${revisions} v JOIN _hulla_client c USING(sequence)
      WHERE c.namespace=? AND c.kind='snapshot' AND c.key=?`, [space, query]);
    return typeof row?.revision === "string" ? BigInt(row.revision) : undefined;
  }
  async function markPrevious(space: string, query: string, affected: Affected) {
    const rows = await engine.execute(`SELECT target, row_key FROM ${coverage}
      WHERE sequence=(SELECT sequence FROM _hulla_client WHERE namespace=? AND kind='snapshot' AND key=?)`, [space, query]);
    for (const row of rows) {
      const table = engine.table(String(row.target));
      const key = String(row.row_key);
      affect(affected, table, key, JSON.parse(key));
    }
  }
  return {
    get epoch() { return epoch; },
    isReplica: (name: string) => replicas.some(replica => replica.name === name),
    assertReadable(name: string) { const replica = replicas.find(replica => replica.name === name); if (replica && !activeOwners.has(replica.source.database)) throw sqliteFailure("replica_scope_uninitialized", "Connect an authenticated upstream before reading replica rows"); },
    factory(owner: DatabaseIdentity): ClientStorage {
      const existing = stores.get(owner);
      if (existing) return existing;
      const targets = replicas.filter(replica => replica.source.database === owner);
      if (!targets.length) throw new TypeError("The device schema has no replicas of this source database");
      const group = JSON.stringify(targets.map(replica => replica.name));
      const space = (key: string) => namespace(group, key);
      let active: string | undefined, generation = 0;
      const store: ClientStorage = {
        deactivate() { active = undefined; activeOwners.delete(owner); generation++; epoch++; notify('scope'); },
        async activate(key) {
          if (active === key) return;
          const token = ++generation; active = undefined; activeOwners.delete(owner); epoch++;
          notify('scope');
          await atomic(async () => { if (token !== generation) return; await rebuild(space(key ?? "anonymous"), targets); if (token !== generation) throw sqliteFailure("context_changed", "Replica scope changed"); });
          if (token !== generation) throw sqliteFailure("context_changed", "Replica scope changed");
          active = key ?? "anonymous"; activeOwners.set(owner, active);
          notify('rows');
        },
        session: key => atomic(() => read<StoredSession>(space(key), "session", "last")),
        async bind(key, session) {
          await atomic(async () => {
            const previous = await read<StoredSession>(space(key), "session", "last");
            const anchor = await read<string>(group, "source", "id");
            if (anchor && anchor !== session.source) { store.deactivate(); throw sqliteFailure("reset_required", "The replica source changed; existing rows and pending calls were retained"); }
            if (previous && (previous.scope !== session.scope || previous.principal !== session.principal)) { store.deactivate(); throw sqliteFailure("context_changed", "Verified identity changed within the same local account key"); }
            if (previous && previous.authorizationScope !== session.authorizationScope) {
              store.deactivate();
              await engine.execute("DELETE FROM _hulla_client WHERE namespace=? AND kind='snapshot'", [space(key)]);
            }
            await put(group, "source", "id", session.source);
            await put(space(key), "session", "last", session);
          });
        },
        mutations: key => atomic(() => list<QueuedMutation>(space(key), "intent")),
        async enqueue(key, mutation) {
          await atomic(async () => {
            if (await read(space(key), "intent", mutation.id)) throw sqliteFailure("request_id_reused", "Queued call already exists");
            await put(space(key), "intent", mutation.id, mutation);
          });
        },
        async update(key, mutation, previous) {
          return atomic(async () => {
            const text = JSON.stringify(mutation);
            await checkCapacity(space(key), "intent", mutation.id, text);
            return (await engine.execute("UPDATE _hulla_client SET value=? WHERE namespace=? AND kind='intent' AND key=? AND value=? RETURNING key", [text, space(key), mutation.id, JSON.stringify(previous)])).length === 1;
          });
        },
        async remove(key, id) { await atomic(async () => { await engine.execute("DELETE FROM _hulla_client WHERE namespace=? AND kind='intent' AND key=?", [space(key), id]); }); },
        snapshot: keyQuery,
        async saveSnapshot(key, query, snapshot, contract, input) {
          await store.apply(key, [{ query, snapshot, replica: contract, rows: input }]);
        },
        async apply(key, changes) {
          const token = generation;
          const scope = space(key);
          const affected: Affected = new Map();
          const assertGeneration = () => {
            if (token !== generation) throw sqliteFailure("context_changed", "Replica scope changed");
          };
          const remove = async (query: string) => {
            if (active === key) await markPrevious(scope, query, affected);
            await engine.execute("DELETE FROM _hulla_client WHERE namespace=? AND kind='snapshot' AND key=?", [scope, query]);
          };
          const outcome = await atomic(async () => {
            assertGeneration();
            if (changes.some(change => change.snapshot)) {
              if (active !== key) throw sqliteFailure("context_changed", "Replica scope changed");
              const session = await read<StoredSession>(scope, "session", "last");
              for (const { snapshot } of changes) if (snapshot && (
                !session || snapshot.source !== session.source || snapshot.scope !== session.scope ||
                snapshot.principal !== session.principal || snapshot.authorization_scope !== session.authorizationScope
              )) throw sqliteFailure("context_changed", "Snapshot does not match the verified replica scope");
            }
            const accepted = [];
            for (const change of changes) {
              if (change.snapshot) {
                const previous = await snapshotRevision(scope, change.query);
                if (previous !== undefined && previous > BigInt(change.snapshot.revision)) continue;
                if (!targets.some(target => target.source.name === change.replica.table)) continue;
              }
              accepted.push(change);
            }
            if (!accepted.length) return;
            assertGeneration();
            await engine.execute("SAVEPOINT _hulla_replica_round");
            try {
              for (const change of accepted) {
                if (!change.snapshot) { await remove(change.query); continue; }
                assertGeneration();
                const { snapshot, replica: contract, rows: input } = change;
                // Repeated entries for one query must still respect the newest revision.
                const previous = await snapshotRevision(scope, change.query);
                if (previous !== undefined && previous > BigInt(snapshot.revision)) continue;
                if (!Array.isArray(input)) throw new TypeError("Replica results must be rows");
                const fields = targets.find(target => target.source.name === contract.table)!.source.table.fields;
                const rows = input.map(value => Object.fromEntries(contract.columns.map(name => {
                  if (!value || typeof value !== "object" || !Object.hasOwn(value, name) || !fields[name]) throw new TypeError("Invalid replica row");
                  const encoded = fields[name]!.encode((value as Record<string, unknown>)[name]);
                  return [name, typeof encoded === "bigint" ? encoded.toString() : encoded];
                })));
                const saved = { snapshot, replica: contract, rows };
                const sequence = await put(scope, "snapshot", change.query, saved);
                await indexSnapshot(scope, sequence, saved, targets, affected);
              }
              if (active === key) await materialize(scope, affected);
              assertGeneration();
            } catch (error) {
              // Restore the prior round first, then revoke superseded coverage before readers can run.
              assertGeneration();
              try {
                await engine.execute("ROLLBACK TO _hulla_replica_round");
                affected.clear();
                for (const change of accepted) await remove(change.query);
                if (active === key) await materialize(scope, affected);
                assertGeneration();
              } catch (recoveryError) {
                if (token === generation) store.deactivate();
                throw recoveryError;
              }
              return { error };
            } finally {
              await engine.execute("RELEASE _hulla_replica_round");
            }
          });
          if (affected.size) notify('rows');
          if (outcome) throw outcome.error;
        },

        async forgetSnapshot(key, query) {
          await store.apply(key, [{ query }]);
        },
      };
      async function keyQuery(key: string, query: string) { return atomic(async () => (await read<StoredSnapshot>(space(key), "snapshot", query))?.snapshot); }
      stores.set(owner, store);
      return store;
    },
  };
}
