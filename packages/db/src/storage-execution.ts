import type { StorageOperation } from "./storage-operation.ts";
/** Adapter-only transport. Application contexts expose typed operations, never this capability. */
export type StorageExecution = (
  operation: StorageOperation, validate?: (result: unknown) => void,
  committed?: (tables: ReadonlySet<string>) => void,
) => Promise<unknown>;
export type StorageFootprint = { readonly reads: ReadonlySet<string>; readonly writes: ReadonlySet<string> };
const footprints = new WeakMap<object, StorageFootprint>();
export function registerStorageFootprint(transaction: object, footprint: StorageFootprint): void { footprints.set(transaction, footprint); }
export function storageFootprint(transaction: object): StorageFootprint | undefined { return footprints.get(transaction); }
const executions = new WeakMap<object, StorageExecution>();
export type StorageChange = 'rows' | 'scope';
type Changes = (listener: (change: StorageChange) => void) => () => void;
const changes = new WeakMap<object, Changes>();
export function registerStorageChanges(database: object, subscribe: Changes): void { changes.set(database, subscribe); }
export function observeStorageChanges(database: object, listener: (change: StorageChange) => void): () => void { return changes.get(database)?.(listener) ?? (() => {}); }
export function registerStorageExecution(database: object, execute: StorageExecution): void { executions.set(database, execute); }
export function inheritStorageExecution(from: object, to: object): void {
  const footprint = footprints.get(from);
  if (footprint) footprints.set(to, footprint);
  const execute = executions.get(from);
  if (execute) executions.set(to, execute);
  const subscribe = changes.get(from);
  if (subscribe) changes.set(to, subscribe);
}
export function executeStorageOperation(database: object, operation: StorageOperation, validate?: (result: unknown) => void, committed?: (tables: ReadonlySet<string>) => void): Promise<unknown> {
  const execute = executions.get(database);
  if (!execute) throw new TypeError('This storage adapter has no instance execution capability');
  return execute(operation, validate, committed);
}
