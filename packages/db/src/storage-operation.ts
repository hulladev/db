import type { AggregateDescriptor } from "./aggregate.ts";
import type { Predicate } from "./filters.ts";
import type { CompiledConflict, WriteExpression } from "./write-expression.ts";

export type Sort = { field: string; direction: "asc" | "desc" };
type Projection = { projection?: readonly string[] };
type Filtered = { table: string; filters: Predicate[] };
type Ordered = Filtered & { order: Sort[] };
type Returning = (Projection & { countOnly?: false }) | { countOnly: true; projection?: never };
type RecordValues = Record<string, unknown>;

/** Encoded, driver-independent operations. Keep the wire shape in sync with
 * the native PostgreSQL Operation enum. No SQL, closures or driver objects. */
export type ReadOperation =
  | (Ordered & Projection & { method: "select"; limit: number | null; offset?: number })
  | (Ordered & Projection & { method: "paginate"; limit: number; cursor: string | null })
  | (Ordered & {
      method: "aggregate"; groupBy: string[]; aggregates: Record<string, AggregateDescriptor>;
      having: Predicate[]; limit: number | null;
    });
export type FilteredWrite = Filtered & Returning & (
  | { method: "update"; values: Readonly<Record<string, WriteExpression>> }
  | { method: "delete" }
);
export type WriteOperation = FilteredWrite
  | (Projection & {
      method: "insert"; table: string; values: RecordValues | RecordValues[];
      conflict?: CompiledConflict; countOnly?: never;
    });
export type StorageOperation = ReadOperation | WriteOperation;

export function isWrite(operation: StorageOperation): operation is WriteOperation {
  return operation.method === "insert" || operation.method === "update" || operation.method === "delete";
}

export type StorageRequest = StorageOperation | { method: "batch"; operations: readonly StorageOperation[] };

export function writesData(request: StorageRequest): boolean {
  return request.method === "batch" ? request.operations.some(isWrite) : isWrite(request);
}

/** Execute inside an existing transaction on drivers with a single operation API. */
export async function executeInOrder(request: StorageRequest, run: (operation: StorageOperation) => Promise<unknown>) {
  if (request.method !== "batch") return run(request);
  const results: unknown[] = [];
  for (const operation of request.operations) results.push(await run(operation));
  return results;
}
