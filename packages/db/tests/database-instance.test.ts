import { expect, test } from 'bun:test';
import { Database as NativeSQLite } from 'bun:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sqlite } from '@hulla/db-sqlite';
import { bunSQLiteDriver } from '@hulla/db-sqlite/bun';
import { postgres } from '@hulla/db-postgres';
import { schema } from './fixtures/local-schema.ts';
import { exercise, tasks, exerciseStock, inventory, stock, batches } from './fixtures/statement-contract.ts';
import * as declarations from './fixtures/local-functions.ts';
import { defineSchema, defineTable, v } from '../src/index.ts';
import { createQueryObserver } from '../src/bindings.ts';

test('PostgreSQL startup rejects missing or invalid explicit connections without local provisioning', async () => {
  const previous = process.env.DATABASE_URL;
  const databases: ReturnType<typeof postgres>[] = [];
  try {
    delete process.env.DATABASE_URL;
    const missing = postgres({ schema }); databases.push(missing);
    await expect(missing.ready()).rejects.toThrow('No PostgreSQL connection');
    process.env.DATABASE_URL = 'postgres://localhost/otherwise_valid';
    for (const url of ['', 'https://private-password@example.com']) {
      const invalid = postgres({ schema, url }); databases.push(invalid);
      await expect(invalid.ready()).rejects.toThrow('Invalid PostgreSQL connection URL');
    }
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
    await Promise.all(databases.map(db => db.close()));
  }
});

test('shared declarations use independent instances and await startup without manual connection calls', async () => {
  const first = sqlite.initialize({ schema, filename: ':memory:', functions: () => import('./fixtures/local-catalogue.ts') });
  const second = sqlite.initialize({ schema, filename: ':memory:', functions: () => import('./fixtures/local-catalogue.ts') });
  const states: string[] = [];
  const stop = first.subscribe(state => states.push(state.status));
  try {
    // Author and execute calls while the catalogue is still loading.
    const created = await first.functions.create({ title: 'First instance' });
    expect(await first.functions.list()).toEqual([created]);
    expect(await second.functions.list()).toEqual([]);
    expect(first.functions.list).toBe(first.functions.allTasks);
    expect(first.functions.shared.list).toBe(first.functions.list);
    expect(() => first.bind(schema.query(() => 'Not registered'))).toThrow('not registered');
    const invalidNamespace = { list: declarations.list, helper: () => 'not a declaration' };
    expect(() => first.bind(invalidNamespace)).toThrow();
    expect(() => first.bind(invalidNamespace)).toThrow();
    expect(first.functions.list).not.toBe(second.functions.list);
    await expect(Promise.resolve(first.functions.invalidOutput())).rejects.toThrow();
    expect(await first.functions.list()).toEqual([created]);
    expect(states).toEqual(['initializing', 'ready']);
    let reentered = false;
    let reentrantClose: Promise<void> | undefined;
    first.subscribe(state => {
      if (state.status === 'closed' && !reentered) {
        reentered = true;
        reentrantClose = first.close();
      }
    });
    const closing = first.close();
    expect(reentrantClose).toBe(closing);
    await closing;
    expect(states).toEqual(['initializing', 'ready', 'closed']);
    await expect(Promise.resolve(first.functions.list())).rejects.toMatchObject({ code: 'disposed' });
    expect(await second.functions.list()).toEqual([]);
    await expect(first.ready()).rejects.toMatchObject({ code: 'disposed' });
  } finally { stop(); await Promise.all([first.close(), second.close()]); }
});

test('closing while the driver opens releases its connection exactly once', async () => {
  const { bunSQLiteDriver } = await import('../../db-sqlite/src/bun-driver.ts');
  const { sqliteFactory } = await import('../../db-sqlite/src/descriptor.ts');
  const { openSQLiteDatabase } = await import('../../db-sqlite/src/runtime.ts');
  const driver = await bunSQLiteDriver(':memory:');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let closes = 0;
  const factory = sqliteFactory(async (schema, _settings, initialize) => {
    const storage = await openSQLiteDatabase(schema, driver, {}, initialize);
    entered.resolve();
    await release.promise;
    return { ...storage, close() { closes++; return storage.close(); } };
  });
  const db = factory.initialize({ schema, filename: ':memory:' });
  await entered.promise;
  const closing = db.close();
  release.resolve();
  try {
    await closing;
    expect(closes).toBe(1);
    expect(db.state.status).toBe('closed');
  } finally { await db.close(); }
});

test('an embedded screen can observe its static catalogue before the database opens', async () => {
  const db = sqlite.initialize({ schema, filename: ':memory:', functions: declarations });
  const api = db.functions;
  const observed: unknown[] = [];
  const initial = Promise.withResolvers<void>();
  const updated = Promise.withResolvers<void>();
  const retired = Promise.withResolvers<void>();
  let stop: (() => void) | undefined;
  try {
    const observer = createQueryObserver(api.list);
    stop = observer.subscribe(() => {
      const state = observer.getSnapshot();
      if (state.status === 'success') {
        observed.push(state.data.map(row => row.title));
        if (state.data.length) updated.resolve(); else initial.resolve();
      } else if (state.status === 'error') retired.resolve();
    });
    await initial.promise;
    await api.create({ title: 'Committed' });
    await updated.promise;
    expect(observed).toEqual([[], ['Committed']]);
    await db.close();
    await retired.promise;
  } finally { stop?.(); await db.close(); }
});

test('SQLite startup survives lock contention and runs waiting operations once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hulladb-startup-'));
  const filename = join(directory, 'journal.sqlite');
  const blocker = new NativeSQLite(filename);
  blocker.exec('BEGIN EXCLUSIVE');
  let opens = 0;
  let released = false;
  const db = sqlite.initialize({
    schema, functions: declarations,
    async open() {
      const driver = await bunSQLiteDriver(filename);
      const first = ++opens === 1;
      if (!first && !released) throw new Error('Opened before the failed lease was released');
      return {
        execute(sql, parameters) {
          // Make the real lock error immediate so this test exercises the SDK retry.
          return driver.execute(sql.startsWith('PRAGMA busy_timeout') ? 'PRAGMA busy_timeout = 0' : sql, parameters);
        },
        async close() {
          await driver.close();
          if (first) { blocker.exec('ROLLBACK'); released = true; }
        },
      };
    },
  });
  const states: string[] = [];
  const stop = db.subscribe(state => states.push(state.status));
  try {
    const created = await db.functions.create({ title: 'Saved once' });
    expect(await db.functions.list()).toEqual([created]);
    expect(opens).toBe(2);
    expect(states).toEqual(['initializing', 'ready']);
  } finally {
    stop();
    await db.close();
    blocker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('manual startup recovery keeps mounted observers and never replays a rejected write', async () => {
  const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
  const release = Promise.withResolvers<void>();
  let opens = 0;
  const db = sqlite.initialize({
    schema, functions: declarations, startupRetry: false,
    async open() {
      if (++opens === 1) throw busy;
      await release.promise;
      return bunSQLiteDriver(':memory:');
    },
  });
  const api = db.functions;
  const failed = Promise.withResolvers<void>(), recovered = Promise.withResolvers<void>();
  const observer = createQueryObserver(api.list);
  const stop = observer.subscribe(() => {
    const state = observer.getSnapshot();
    if (state.status === 'error') failed.resolve();
    if (state.status === 'success') recovered.resolve();
  });
  try {
    const write = api.create({ title: 'Must not replay' });
    await expect(Promise.resolve(write)).rejects.toBe(busy);
    await failed.promise;
    expect(opens).toBe(1);
    const first = db.retry(), second = db.retry();
    expect(db.state.status).toBe('initializing');
    release.resolve();
    await Promise.all([first, second, recovered.promise]);
    expect(db.functions).toBe(api);
    expect(observer.getSnapshot()).toMatchObject({ status: 'success', data: [] });
    expect(opens).toBe(2);
  } finally { stop(); release.resolve(); await db.close(); }
});

test('closing during startup retry cancels the pending reopen', async () => {
  const driverError = new Error('Temporarily unavailable');
  const retryDecided = Promise.withResolvers<void>();
  let opens = 0;
  const db = sqlite.initialize({
    schema,
    open() { opens++; throw driverError; },
    startupRetry(error) { expect(error).toBe(driverError); retryDecided.resolve(); return true; },
  });
  try {
    await retryDecided.promise;
    await db.close();
    expect(opens).toBe(1);
    await expect(db.retry()).rejects.toMatchObject({ code: 'disposed' });
  } finally { await db.close(); }
});

test('a failed SQLite driver close prevents opening another lease', async () => {
  const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
  const cleanup = new Error('Unable to release the failed lease');
  let opens = 0;
  const db = sqlite.initialize({
    schema, startupRetry: () => true,
    open() {
      opens++;
      return { execute() { throw busy; }, close() { throw cleanup; } };
    },
  });
  try {
    await expect(db.ready()).rejects.toMatchObject({ cause: busy, cleanup });
    await expect(db.retry()).rejects.toMatchObject({ cause: busy, cleanup });
    expect(opens).toBe(1);
  } finally { await db.close(); }
});

test('schema ownership and malformed selectors fail before invoking a storage opener', async () => {
  let opens = 0;
  const open = () => { opens++; throw new Error('Storage must not open'); };
  const other = defineSchema({ tasks: defineTable({ title: v.string() }) });
  const db = sqlite({ schema: other, open, functions: async () => declarations });
  try { await expect(db.ready()).rejects.toThrow('different schema'); }
  finally { await db.close(); }
  expect(() => sqlite({ schema, open, functions: [] } as never)).toThrow('functions');
  expect(opens).toBe(0);
});

test('operations authored during startup capture values and consumed writes cannot execute again', async () => {
  const loading = Promise.withResolvers<typeof declarations>();
  const db = sqlite.initialize({ schema, filename: ':memory:', functions: () => loading.promise });
  const input = { title: 'Captured before startup' };
  const insert = db.insert('tasks', input);
  const functionInput = { title: 'Function input before startup' };
  const create = db.functions.create(functionInput);
  class UnsupportedInput { title = 'Must not insert'; }
  const invalid = Promise.resolve(db.functions.create(new UnsupportedInput() as never)).catch(error => error);
  input.title = 'Later mutation';
  functionInput.title = 'Later function mutation';
  loading.resolve(declarations);
  try {
    const row = await insert;
    expect(row.title).toBe('Captured before startup');
    expect(await insert).toEqual(row);
    expect(() => insert.returning(['title'])).toThrow();
    const created = await create;
    expect(await invalid).toBeInstanceOf(TypeError);
    expect(created.title).toBe('Function input before startup');
    const rows = await db.select('tasks');
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual(row);
    expect(rows).toContainEqual(created);
  } finally { await db.close(); }
});

test('SQLite readers keep a committed WAL snapshot while another connection holds the write lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hulla-wal-reads-'));
  const filename = join(directory, 'tasks.sqlite');
  const writer = new NativeSQLite(filename);
  writer.exec('PRAGMA journal_mode = WAL');
  const reader = sqlite.initialize({ filename, schema, functions: declarations });
  try {
    await reader.ready();
    await reader.functions.create({ title: 'Committed' });
    writer.exec('BEGIN IMMEDIATE');
    expect((await reader.functions.list()).map(row => row.title)).toEqual(['Committed']);
    expect((await reader.select('tasks')).map(row => row.title)).toEqual(['Committed']);
  } finally {
    writer.close();
    await reader.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('SQLite watches refresh for committed dependencies, including cascades and explicit callbacks', async () => {
  const local = defineSchema({
    parents: defineTable({ name: v.string() }),
    children: defineTable({ parent: v.id('parents', { onDelete: 'cascade' }), label: v.string() }),
    unrelated: defineTable({ value: v.string() }),
  });
  let reads = 0;
  let externalValue = 'before callback';
  const list = local.query(async ({ db }) => {
    reads++;
    const rows = await db.select('children', ['label']).orderBy('label');
    return { labels: rows.map(row => row.label), externalValue };
  });
  const barrier = local.query(() => true);
  const unrelated = local.mutation(({ db }) => db.insert('unrelated', { value: 'named write' }));
  const deleteParents = local.mutation(({ db }) => db.delete('parents').where(true).affectedRows());
  const rollback = local.mutation(async ({ db }) => {
    await db.delete('children').where(true).affectedRows();
    throw new Error('rollback');
  });
  const db = sqlite.initialize({ filename: ':memory:', schema: local, functions: { list, barrier, unrelated, deleteParents, rollback } });
  type Snapshot = { readonly labels: readonly string[]; readonly externalValue: string };
  let next = Promise.withResolvers<Snapshot>();
  const stop = db.functions.list.subscribe(state => {
    if (state.status === 'success') next.resolve(state.data);
    if (state.status === 'error') next.reject(state.error);
  });
  try {
    expect((await next.promise).labels).toEqual([]);
    const parent = await db.insert('parents', { name: 'parent' });
    await db.insert('unrelated', { value: 'direct write' });
    await db.functions.unrelated();
    await db.functions.barrier();
    expect(reads).toBe(1);

    next = Promise.withResolvers<Snapshot>();
    await db.insert('children', { parent: parent.id, label: 'child' });
    expect((await next.promise).labels).toEqual(['child']);
    await expect(Promise.resolve(db.functions.rollback())).rejects.toThrow('rollback');
    await db.functions.unrelated();
    await db.functions.barrier();
    expect(reads).toBe(2);

    next = Promise.withResolvers<Snapshot>();
    expect(await db.functions.deleteParents()).toBe(1);
    expect((await next.promise).labels).toEqual([]);

    next = Promise.withResolvers<Snapshot>();
    await db.transaction(() => { externalValue = 'after callback'; });
    expect(await next.promise).toEqual({ labels: [], externalValue: 'after callback' });
    expect(reads).toBe(4);
  } finally { stop(); await db.close(); }
});

test('a live SQLite query observes another instance’s commit and excludes its rolled-back mutation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hulla-live-sqlite-'));
  const filename = join(directory, 'tasks.sqlite');
  let inTransaction = false;
  const pollTransactions: boolean[] = [];
  const reader = sqlite.initialize({ schema, functions: declarations, async open() {
    const driver = await bunSQLiteDriver(filename);
    return {
      execute(sql, parameters) {
        if (sql === 'PRAGMA data_version') pollTransactions.push(inTransaction);
        if (sql.startsWith('BEGIN')) inTransaction = true;
        if (sql === 'COMMIT' || sql === 'ROLLBACK') inTransaction = false;
        return driver.execute(sql, parameters);
      },
      close: () => driver.close(),
    };
  } });
  let writer: typeof reader | undefined;
  let stop: (() => void) | undefined;
  try {
    await reader.ready();
    writer = sqlite({ filename, schema, functions: declarations });
    await writer.ready();
    const observer = createQueryObserver(reader.functions.list);
    const snapshots: string[][] = [];
    const initial = Promise.withResolvers<void>();
    const committed = Promise.withResolvers<void>();
    stop = observer.subscribe(() => {
      const state = observer.getSnapshot();
      if (state.status !== 'success') return;
      snapshots.push(state.data.map(row => row.title));
      if (state.data.length) committed.resolve();
      else initial.resolve();
    });
    await initial.promise;
    await expect(Promise.resolve(writer.functions.invalidOutput())).rejects.toThrow();
    await writer.functions.create({ title: 'From another connection' });
    await committed.promise;
    expect(snapshots.at(-1)).toEqual(['From another connection']);
    expect(pollTransactions.length).toBeGreaterThanOrEqual(2);
    expect(pollTransactions).not.toContain(true);
  } finally {
    stop?.();
    await writer?.close();
    await reader.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('statement mode rejects interactive handlers before a write and keeps observers current', async () => {
  const interactive = schema.mutation(async ({ db }) => {
    await db.insert('tasks', { title: 'must never commit' });
  });
  const nonUnique = schema.mutation(({ db }) => db.batch(q => [
    q.insert('tasks', { title: 'second' }),
    q.select('tasks').unique(),
  ]));
  const db = sqlite.initialize({
    schema, filename: ':memory:', functions: { ...tasks, interactive, nonUnique },
    // @ts-expect-error Async handlers cannot use statement mode. Exercise untyped callers too.
    execution: 'statement',
  });
  const observed = Promise.withResolvers<string>();
  const refreshed = Promise.withResolvers<void>();
  const stop = db.functions.list.subscribe(state => {
    if (state.status === 'success' && state.data[0]) observed.resolve(state.data[0].title);
    if (state.status === 'success' && state.data.some(row => row.title === 'second')) refreshed.resolve();
  });
  try {
    await expect(Promise.resolve(db.functions.interactive())).rejects.toThrow('Return one statement');
    expect(await db.functions.list()).toEqual([]);
    await db.functions.create({ title: 'committed' });
    expect(await observed.promise).toBe('committed');
    await expect(Promise.resolve(db.insert('tasks', { title: 'rollback' }).expectRows(0))).rejects.toThrow();
    expect((await db.functions.list()).map(row => row.title)).toEqual(['committed']);
    // The SQL committed before unique() decoded its result. Observers still need the insert.
    await expect(Promise.resolve(db.functions.nonUnique())).rejects.toMatchObject({ code: 'not_unique' });
    await refreshed.promise;
  } finally { stop(); await db.close(); }
});

const statementUrl = process.env.HULLADB_STATEMENT_TEST_URL;
test(`single-statement declarations work on ${statementUrl ? 'PostgreSQL' : 'SQLite'}`, async () => {
  const db = statementUrl
    ? postgres.initialize({ schema, url: statementUrl, namespace: 'statement_test_' + crypto.randomUUID().replaceAll('-', ''), functions: tasks, execution: "statement" })
    : sqlite.initialize({ schema, filename: ':memory:', functions: tasks, execution: "statement" });
  try {
    await db.ready();
    expect(await exercise(db.functions)).toEqual({
      created: 'before', titles: ['before'], updated: [{ title: 'after' }], removed: 1,
    });
  } finally { await db.close(); }
});

test('single-statement declarations preserve nullable predicates, ordering and stale write counts', async () => {
  const options = { schema: inventory, functions: stock, execution: "statement" } as const;
  const db = statementUrl
    ? postgres.initialize({ ...options, url: statementUrl, namespace: 'stock_' + crypto.randomUUID().replaceAll('-', '') })
    : sqlite.initialize({ ...options, filename: ':memory:' });
  try {
    expect(await exerciseStock(db.functions)).toEqual({
      changed: 1, stale: 0, missing: { sku: "b" },
      available: [{ sku: "a", version: 2 }, { sku: "b", version: 1 }, { sku: "c", version: 1 }],
    });
  } finally { await db.close(); }
});

for (const execution of ["statement", "transaction"] as const) {
  test(`ordered batches preserve projections and roll back every write in ${execution} mode`, async () => {
    const options = { schema: inventory, functions: batches, execution };
    const db = statementUrl
      ? postgres.initialize({ ...options, url: statementUrl, namespace: 'batches_' + crypto.randomUUID().replaceAll('-', '') })
      : sqlite.initialize({ ...options, filename: ':memory:' });
    try {
      expect(await db.functions.receive()).toEqual([{ sku: "a" }, 1, [{ tag: "sold" }], { version: 2 }, 0]);
      await expect(Promise.resolve(db.functions.duplicate())).rejects.toThrow();
      expect(await db.functions.inspect()).toEqual([[{ sku: "a", tag: "sold" }], { total: 1 }]);
      const keys: string[] = [];
      const removeKeys = () => db.batch(q => keys.map(sku => q.delete("stock").where({ sku }).affectedRows()));
      expect(await removeKeys()).toEqual([]);
      keys.push("missing", "other");
      expect(await removeKeys()).toEqual([0, 0]);
      const remove = db.batch(q => [q.delete("stock").where(true).affectedRows(), q.select("stock")]);
      expect(await remove).toEqual([1, []]);
      expect(await remove).toEqual([1, []]);
      await expect(db.transaction(async tx => {
        await tx.batch(q => [q.insert("stock", { sku: "c", version: 1, tag: null })]);
        throw new Error("cancel");
      })).rejects.toThrow("cancel");
      expect(await db.select("stock")).toEqual([]);
      await db.insert("stock", { sku: "edge", version: Number.MAX_SAFE_INTEGER, tag: null });
      await expect(Promise.resolve(db.update("stock", row => ({ version: row.version.add(1) }))
        .where({ sku: "edge" }).affectedRows())).rejects.toThrow();
      expect((await db.select("stock").unique())?.version).toBe(Number.MAX_SAFE_INTEGER);
    } finally { await db.close(); }
  });
}
