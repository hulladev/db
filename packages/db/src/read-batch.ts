import { createDatabase, type ReadDatabase, type StatementOperation } from "./database.ts";
import { runBatch } from "./database-builder.ts";
import type { SchemaDefinition } from "./schema.ts";
import { isWrite, type ReadOperation } from "./storage-operation.ts";

/** Reuse each builder's normal result decoder. Dispatch only once every
 * returned plan has supplied its single read, in tuple order. */
export async function readBatch<S extends SchemaDefinition, const T extends readonly StatementOperation[]>(
  schema: S, build: (db: ReadDatabase<S>) => T,
  execute: (operations: readonly ReadOperation[]) => Promise<readonly unknown[]>,
): Promise<{ [I in keyof T]: Awaited<T[I]> }> {
  const scope = { roots: 0, attempted: false };
  const reads: ReadOperation[] = [];
  let dispatch!: (results: Promise<readonly unknown[]>) => void;
  const results = new Promise<readonly unknown[]>(resolve => { dispatch = resolve; });
  const db = createDatabase(schema, false, async operation => {
    if (isWrite(operation)) throw new TypeError("Expected a read operation");
    const index = reads.push(operation) - 1;
    return (await results)[index];
  }, scope);
  const jobs = runBatch(scope, build(db));
  // Builder execution submits its request synchronously before awaiting rows.
  // Never send a partial batch if a plan fails before submitting a request.
  if (reads.length !== jobs.length) {
    void Promise.all(jobs).catch(() => {});
    throw new TypeError("Each batch item must submit one read");
  }
  dispatch(execute(reads));
  return Promise.all(jobs) as Promise<{ [I in keyof T]: Awaited<T[I]> }>;
}
