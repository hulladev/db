import { assertStatement, executeStatement } from "./statement-functions.ts";
import { writesData } from "./storage-operation.ts";
import { mapCatalogue } from "./function-catalogue.ts";
import { openDatabase, sourceRuntime } from "@hulla/db/internal/connect";
import { databaseConfiguration, type DatabaseConfiguration } from "./database-configuration.ts";
import { replicaSources, functionDatabases, type DatabaseIdentity } from "./database-metadata.ts";
import { inheritClientStorage } from "./client-storage.ts";
import { executeDefinition, isFunctionDefinition, type FunctionDefinition } from "./declarations.ts";
import type { SchemaDefinition } from "./schema.ts";
import type { ConnectedDefinition, DatabaseEngine } from "./engine.ts";
import { namespaceObject, type FunctionSource } from "./function-source.ts";
import type { FunctionSignature, FunctionRuntime } from "./contracts.ts";
import { bindingInfo, queryBinding, mutationBinding, type QueryCallable, type MutationCallable } from "./callable.ts";
import { createRuntimeScope, type RuntimeScope } from "./runtime.ts";
import { deferredFunctions } from "./deferred.ts";
import { DatabaseError, failStorageStartup, StorageStartupCleanupError } from "./error.ts";
import { executeStorageOperation, observeStorageChanges, storageFootprint, type StorageFootprint } from "./storage-execution.ts";
import { transactionDatabase, type ReadDatabase } from "./database.ts";
import { captureInput } from "./function-input.ts";

export type DatabaseState =
  | { readonly status: "initializing" | "ready" | "closed" }
  | { readonly status: "error"; readonly error: unknown };
export type FunctionBindings<T> = T extends FunctionSignature & { readonly kind: "query" } ? QueryCallable<T>
  : T extends FunctionSignature & { readonly kind: "mutation" } ? MutationCallable<T>
  : T extends object ? { readonly [K in keyof T as T[K] extends object ? K : never]: FunctionBindings<T[K]> } : never;
export type SourceFunctions<F> = F extends () => PromiseLike<infer M> ? FunctionBindings<M> : F extends object ? FunctionBindings<F> : {};
export type BoundFunctions<T> = T extends FunctionSignature ? FunctionBindings<T>
  : T extends (...args: never[]) => unknown ? T
  : T extends object ? { readonly [K in keyof T]: BoundFunctions<T[K]> } : never;
declare const instanceType: unique symbol;
export type Database<S extends SchemaDefinition = SchemaDefinition, F extends FunctionSource | undefined = undefined> = Omit<ConnectedDefinition<S>, "readTransaction" | "watchExternalChanges"> & {
  readonly [instanceType]: true;
  readonly schema: S;
  readonly state: DatabaseState;
  readonly functions: SourceFunctions<F>;
  ready(): Promise<void>;
  /** Retry failed storage startup in place. Active startup is shared. */
  retry(): Promise<void>;
  subscribe(listener: (state: DatabaseState) => void): () => void;
  bind<T extends object>(reference: T): BoundFunctions<T>;
};
const instances = new WeakMap<object, DatabaseConfiguration>();
const factories = new WeakMap<Function, DatabaseEngine>();
export function registerDatabaseFactory(factory: Function, engine: DatabaseEngine): void { factories.set(factory, engine); }
export function factoryEngine(factory: unknown): DatabaseEngine {
  const engine = typeof factory === "function" ? factories.get(factory) : undefined;
  if (!engine) throw new TypeError("Expected a registered database adapter factory");
  return engine;
}
export function instanceConfiguration(value: unknown): DatabaseConfiguration | undefined {
  return typeof value === "object" && value !== null ? instances.get(value) : undefined;
}

/** Common instance implementation used by optional storage adapters. */
export function createDatabase<S extends SchemaDefinition, F extends FunctionSource | undefined>(
  engine: DatabaseEngine, options: { readonly schema: S; readonly functions?: F } & object, initialize = false,
): Database<S, F> {
  const configuration = databaseConfiguration(engine, options);
  return createInstance<S, F>(configuration, initialize);
}

function createInstance<S extends SchemaDefinition, F extends FunctionSource | undefined>(configuration: DatabaseConfiguration<S>, initialize: boolean): Database<S, F> {
  const { schema, functions, identity } = configuration;
  let state: DatabaseState = Object.freeze({ status: "initializing" });
  let closed = false;
  let local: ConnectedDefinition<S> | undefined;
  let catalogue: Record<string, unknown> | undefined;
  let result!: Record<string, unknown>;
  const listeners = new Set<(state: DatabaseState) => void>();
  const invalidations = new Set<(tables?: ReadonlySet<string>) => void>();
  const scopes = new Map<DatabaseIdentity, RuntimeScope>();
  const requiredSources = new Set(Object.values(schema.tables).flatMap(table => {
    const source = replicaSources.get(table)?.database;
    return source ? [source] : [];
  }));
  type SourceLifetime = { epoch: object; controller: AbortController; remoteSignal?: AbortSignal; stop?: () => void };
  const epochs = new Map<DatabaseIdentity, SourceLifetime>();
  const bound = new WeakMap<object, unknown>();
  const definitions = new Map<string, FunctionDefinition<"query" | "mutation", unknown, unknown, unknown>>();
  const localNames = new WeakMap<object, string>();
  const localBindings = new WeakMap<object, unknown>();
  let localReferences = 0;
  const managed = new Set<Promise<unknown>>();
  let functionTail: Promise<unknown> = Promise.resolve();
  let publicTransactions = 0;
  const lifetime = new AbortController();
  let localEpoch = {}, localView = new AbortController();
  let stopChanges: (() => void) | undefined;
  const assertOpen = () => { if (closed) throw new DatabaseError({ code: "disposed", message: "The database instance is closed" }); };
  const publish = (next: DatabaseState) => {
    state = Object.freeze(next);
    for (const listener of [...listeners]) { try { listener(state); } catch { /* Observers do not control lifetime. */ } }
  };
  let stopExternal: (() => void) | undefined;
  const syncExternalWatch = () => {
    if (!closed && invalidations.size) {
      stopExternal ??= local?.watchExternalChanges?.(changed);
    } else {
      stopExternal?.();
      stopExternal = undefined;
    }
  };
  const changed = (tables?: ReadonlySet<string>) => { for (const listener of [...invalidations]) listener(tables); };
  async function callLocal(operation: Parameters<FunctionRuntime["call"]>[0], options: Parameters<FunctionRuntime["call"]>[1], observed?: (tables?: ReadonlySet<string>) => void) {
    assertOpen();
    operation = { ...operation, input: captureInput(operation.input) };
    await opening;
    assertOpen();
    options.signal?.throwIfAborted();
    if (options.offline) throw new DatabaseError({ code: "offline_unavailable", message: "Local functions execute directly; offline queuing is for remote server mutations" });
    const definition = definitions.get(operation.name);
    if (!definition || definition.kind !== operation.kind) throw new TypeError("This function is not registered on the database instance");
    if (managed.size >= 64) throw new DatabaseError({ code: 'capacity', message: 'The local function queue is full' });
    let footprint: StorageFootprint | undefined;
    const run = (tx: ReadDatabase<S>) => {
      footprint = storageFootprint(tx);
      return executeDefinition(definition, { db: tx, identity: null }, operation.input);
    };
    const execute = () => {
      assertOpen();
      if (configuration.execution === "statement") {
        return executeStatement(schema, definition, operation.input, null, (plan, validate) => {
          assertOpen();
          options.signal?.throwIfAborted();
          const reads = new Set(plan.method === "batch" ? plan.operations.map(op => op.table) : [plan.table]);
          footprint = { reads, writes: new Set<string>() };
          const result = executeStorageOperation(local!, plan, validate, writes => { footprint = { reads, writes }; });
          if (!writesData(plan)) return result;
          // Standalone SQL committed before JS decoding. Even a failed unique()
          // in a later batch item must refresh observers of the earlier writes.
          return result.then(value => {
            changed(footprint?.writes.size ? footprint.writes : undefined);
            return value;
          });
        });
      }
      if (definition.kind === "query" && local!.readTransaction) return local!.readTransaction(run);
      return local!.transaction(tx => {
        if (definition.kind === "query") {
          const reader: ReadDatabase<S> = {
            select: tx.select.bind(tx),
            batch: build => tx.batch(inner => build(Object.freeze({ select: inner.select.bind(inner) }))),
          };
          return run(Object.freeze(reader));
        }
        return run(tx);
      });
    };
    const execution = configuration.engine.serialTransactions ? functionTail.then(execute) : execute();
    if (configuration.engine.serialTransactions) functionTail = execution.catch(() => {});
    managed.add(execution);
    let result: unknown;
    try { result = await execution; } finally { managed.delete(execution); }
    assertOpen();
    if (definition.kind === "mutation" && configuration.execution !== "statement") changed(footprint?.writes.size ? footprint.writes : undefined);
    observed?.(footprint?.reads.size ? footprint.reads : undefined);
    return result;
  }
  const runtime: FunctionRuntime = {
    get identityEpoch() { return localEpoch; },
    get identitySignal() { return localView.signal; },
    call: (operation, options) => callLocal(operation, options),
    watch(operation, observer, options) {
      assertOpen();
      operation = { ...operation, input: captureInput(operation.input) };
      let active = true, running = false, dirty = true;
      let dependencies: ReadonlySet<string> | undefined;
      const update = async () => {
        dirty = true;
        if (running || !active) return;
        running = true;
        while (dirty && active) {
          dirty = false;
          try {
            const data = await callLocal(operation, options, tables => { dependencies = tables; });
            if (active) observer({ status: "success", data, isStale: false, isOptimistic: false });
          } catch (error) {
            dependencies = undefined;
            if (active) observer({ status: "error", error });
          }
        }
        running = false;
      };
      const invalidate = (tables?: ReadonlySet<string>) => {
        // While a query is running, the previous dependency set may be obsolete.
        const current = dependencies;
        if (!running && tables && current && ![...tables].some(table => current.has(table))) return;
        void update();
      };
      const stop = () => { active = false; invalidations.delete(invalidate); syncExternalWatch(); options.signal?.removeEventListener("abort", stop); lifetime.signal.removeEventListener("abort", terminate); };
      const terminate = () => { if (active) observer({ status: "error", error: lifetime.signal.reason }); stop(); };
      invalidations.add(invalidate);
      syncExternalWatch();
      options.signal?.addEventListener("abort", stop, { once: true });
      lifetime.signal.addEventListener("abort", terminate, { once: true });
      if (options.signal?.aborted) stop(); else invalidate();
      return stop;
    },
  };
  const localScope = createRuntimeScope();
  localScope.configure(() => { assertOpen(); return runtime; });
  const catalogueLoading = (async () => {
    // Validate the selected handlers before a driver acquires storage.
    if (typeof functions === "string") throw new TypeError("Function globs require the @hulla/db-cli/build integration, or managed-service generation");
    const selected = typeof functions === "function" ? await functions() : functions ?? {};
    assertOpen();
    catalogue = mapCatalogue(selected, identity, (value, path) => {
      if (configuration.execution === "statement") assertStatement(value, path);
      const key = localNames.get(value) ?? path.join('.');
      if (definitions.has(key) && definitions.get(key) !== value) throw new TypeError(`Ambiguous function namespace: ${path.join('.')}`);
      definitions.set(key, value);
      localNames.set(value, key);
      let callable = localBindings.get(value);
      if (!callable) {
        callable = value.kind === "query" ? queryBinding(localScope, key, value.hasInput) : mutationBinding(localScope, key, value.hasInput);
        localBindings.set(value, callable);
      }
      return callable;
    }, configuration.execution === "statement");
    return catalogue;
  })();
  async function openStorage(retrying = false) {
    try {
      await catalogueLoading;
      assertOpen();
      const storage = await openDatabase(configuration, configuration.connection, initialize, lifetime.signal);
      if (!closed) {
        try {
          inheritClientStorage(storage, result);
          stopChanges = observeStorageChanges(storage, change => {
            if (closed) return;
            if (change === 'scope') {
              const previous = localView;
              localEpoch = {}; localView = new AbortController();
              previous.abort(new DatabaseError({ code: 'context_changed', message: 'A replica authorization scope changed' }));
              localScope.refresh();
            }
            changed();
          });
        } catch (error) { await failStorageStartup(error, () => storage.close()); }
      }
      local = storage;
      syncExternalWatch();
      if (closed) return;
      publish({ status: "ready" });
      for (const scope of scopes.values()) scope.refresh();
      if (retrying) changed();
    } catch (error) { if (!closed) publish({ status: "error", error }); throw error; }
  }
  let opening = openStorage();
  void opening.catch(() => {});
  const getLocal = async () => { assertOpen(); await opening; assertOpen(); return local!; };
  const deferred = deferredFunctions(async () => { const selected = await catalogueLoading; assertOpen(); return selected; });
  let closing: Promise<void> | undefined;
  const closeInstance = () => {
    if (publicTransactions) return Promise.reject(new DatabaseError({ code: 'transaction_scope', message: 'Close the database after its explicit transaction completes' }));
    if (!closing) {
      closed = true;
      syncExternalWatch();
      // Install before notifying observers: close() can be called reentrantly.
      closing = opening.then(async () => { await Promise.allSettled([...managed]); await local?.close(); }, () => undefined);
      lifetime.abort(new DatabaseError({ code: 'disposed', message: 'The database instance is closed' }));
      localView.abort(lifetime.signal.reason);
      stopChanges?.();
      for (const value of epochs.values()) { value.controller.abort(lifetime.signal.reason); value.stop?.(); }
      for (const scope of scopes.values()) scope.refresh();
      publish({ status: 'closed' });
      listeners.clear();
    }
    return closing;
  };
  const operations = transactionDatabase(schema, true, async (operation, validate) => {
    const db = await getLocal();
    let tables: ReadonlySet<string> | undefined;
    const value = await executeStorageOperation(db, operation, validate, affected => { tables = affected; });
    if (writesData(operation)) changed(tables);
    return value;
  });
  result = {
    ...operations,
    schema,
    get state() { return state; },
    get functions() { return catalogue ?? deferred; },
    async ready() { await getLocal(); },
    async retry() {
      assertOpen();
      if (state.status === "error" && catalogue && !(state.error instanceof StorageStartupCleanupError)) {
        opening = openStorage(true);
        void opening.catch(() => {});
        publish({ status: "initializing" });
      }
      await getLocal();
    },
    subscribe(listener: (state: DatabaseState) => void) {
      if (typeof listener !== "function") throw new TypeError("A state subscription requires a callback");
      if (!closed) listeners.add(listener);
      try { listener(state); } catch { /* Match subsequent notifications. */ }
      return () => { listeners.delete(listener); };
    },
    bind(reference: unknown): unknown {
      assertOpen();
      if (!reference || (typeof reference !== "object" && typeof reference !== "function")) throw new TypeError("Expected generated function references");
      const cached = bound.get(reference);
      if (cached) return cached;
      if (isFunctionDefinition(reference)) {
        if (functionDatabases.get(reference) !== identity) throw new TypeError('Function belongs to a different schema');
        const existing = localBindings.get(reference);
        if (existing) return existing;
        if (catalogue) throw new TypeError('This function is not registered on the database instance');
        const name = `\0local:${localReferences++}`;
        localNames.set(reference, name);
        const callable = reference.kind === 'query' ? queryBinding(localScope, name, reference.hasInput) : mutationBinding(localScope, name, reference.hasInput);
        localBindings.set(reference, callable);
        return callable;
      }
      if (typeof reference === "function") {
        const info = bindingInfo(reference);
        const source = info.scope.databaseIdentity;
        if (!source) throw new TypeError("This reference has no declared source");
        if (!requiredSources.has(source)) throw new TypeError("The function source is not declared by this instance's replica schema");
        let scope = scopes.get(source);
        if (!scope) {
          const epoch: SourceLifetime = { epoch: {}, controller: new AbortController() };
          epochs.set(source, epoch);
          scope = createRuntimeScope(undefined, source);
          const remoteFor = (db: ConnectedDefinition<S>) => {
            const remote = sourceRuntime(db, source);
            const follow = () => {
              const signal = remote.identitySignal;
              if (closed || signal === epoch.remoteSignal) return;
              epoch.stop?.(); epoch.remoteSignal = signal;
              const retired = () => {
                if (closed || epoch.remoteSignal !== signal) return;
                const previous = epoch.controller;
                epoch.epoch = {}; epoch.controller = new AbortController();
                follow();
                previous.abort(signal.reason);
              };
              signal.addEventListener("abort", retired, { once: true });
              epoch.stop = () => signal.removeEventListener("abort", retired);
            };
            follow();
            return remote;
          };
          const gateway: FunctionRuntime = {
            get clientAuth() { return local ? remoteFor(local).clientAuth : { key: null, pending: true }; },
            async call(operation, options, onStatus) { const db = await getLocal(); return remoteFor(db).call(operation, options, onStatus); },
            watch(operation, observer, options) {
              let cancelled = false, stop: (() => void) | undefined;
              void getLocal().then(db => { if (!cancelled) stop = remoteFor(db).watch(operation, observer, options); }).catch(error => { if (!cancelled) observer({ status: "error", error }); });
              return () => { cancelled = true; stop?.(); };
            },
            registerOfflineResolver(name, resolve) {
              if (local && state.status === 'ready') remoteFor(local).registerOfflineResolver(name, resolve);
              else void getLocal().then(db => remoteFor(db).registerOfflineResolver(name, resolve)).catch(() => {});
            },
            get identityEpoch() { return epoch.epoch; },
            get identitySignal() { return epoch.controller.signal; },
          };
          // Observers waiting on startup need a new runtime identity when the
          // instance becomes ready; invocation epochs themselves stay stable.
          const initializingGateway = Object.create(gateway) as FunctionRuntime;
          scope.configure(() => { assertOpen(); return state.status === "ready" ? gateway : initializingGateway; });
          scopes.set(source, scope);
        }
        const callable = info.rebind(scope);
        bound.set(reference, callable);
        return callable;
      }
      if (!namespaceObject(reference)) throw new TypeError('Expected a namespace of generated function references');
      const namespace: Record<string, unknown> = Object.create(null);
      bound.set(reference, namespace);
      try {
        for (const [name, value] of Object.entries(reference)) namespace[name] = (result.bind as (value: unknown) => unknown)(value);
        return Object.freeze(namespace);
      } catch (error) { bound.delete(reference); throw error; }
    },
    async transaction(handler: (tx: unknown) => unknown, options?: unknown) {
      const db = await getLocal();
      assertOpen(); publicTransactions++;
      let value: unknown;
      try {
        value = await Reflect.apply(db.transaction, db, [handler, options]);
      } finally { publicTransactions--; }
      changed();
      return value;
    },
    close: () => closeInstance(),
  };
  for (const method of ["pendingMutations", "resolveConflict", "acknowledgeMutation", "flush", "forgetQuery"]) result[method] = (...args: unknown[]) => {
    if (closed) return Promise.reject(new DatabaseError({ code: 'disposed', message: 'The database instance is closed' }));
    const apply = (db: ConnectedDefinition<S>) => {
      const operation = Reflect.get(db, method);
      if (typeof operation !== "function") throw new TypeError("This database has no replica sources");
      return Reflect.apply(operation, db, args);
    };
    return local && state.status === 'ready' ? apply(local) : getLocal().then(apply);
  };
  result.setAuth = (source: DatabaseIdentity, auth: unknown) => {
    assertOpen();
    const apply = (db: ConnectedDefinition<S>) => {
      const method = Reflect.get(db, "setAuth");
      if (typeof method !== "function") throw new TypeError("This database has no replica sources");
      const update = Reflect.apply(method, db, [source, auth]);
      scopes.get(source)?.refresh();
      if (update) {
        const settled = Promise.resolve(update).finally(() => scopes.get(source)?.refresh());
        void settled.catch(() => {});
        return settled;
      }
    };
    return local && state.status === "ready" ? apply(local) : getLocal().then(apply);
  };
  Object.freeze(result);
  instances.set(result, configuration);
  return result as Database<S, F>;
}
