import type { StorageRequest, FilteredWrite } from "./storage-operation.ts";
import type { Page, PageOptions } from "./page.ts";
import {
  compileSchema, prepareInsert, type CompiledTable,
  type SchemaDefinition, type Row, type StorageRow, type StorageIdentity, type Insert, type Patch, type TableFields, type TableShape,
} from "./schema.ts";
import { tableBindings } from "./database-metadata.ts";
import { selectionResults } from "./selection-metadata.ts";
import type { BoundTableShape, BoundName, ReplicaTable } from "./table-binding.ts";
import { tableName, fieldPath, type TableReference, type FieldReference } from "./fields.ts";
import { predicateParser, type Expressions, type Predicate, type Field, type FieldValue, type Paths } from "./filters.ts";
import { DatabaseError } from "./error.ts";
import { writeCompiler, rowExpectation, type RowExpectation, type ConflictSelector, type ConflictPolicy, type ConflictTargets, type UpdateInput } from "./write-expression.ts";
export type { RowExpectation, ConflictSelector, ConflictPolicy, ConflictTargets, UpdateInput, WriteReferences, WriteReference, WriteValue, WritePatch } from "./write-expression.ts";
import { batchOperation, type Plan, insertion, selection, write, type StatementScope } from "./database-builder.ts";
import { parseProjection, type Projection, type Projected, type ValidProjection } from "./projection.ts";
import { aggregatePlan, type Aggregates, type AggregateSelection, type AggregateRequirement, type AggregateResult, type GroupedQuery, type GroupKey } from "./aggregate.ts";
export type { Aggregates, AggregateValue, AggregateResult, GroupedQuery, GroupedAggregate } from "./aggregate.ts";

type Tables<S extends SchemaDefinition> = Extract<keyof S["tables"], string>;
type WritableTables<S extends SchemaDefinition> = { [T in Tables<S>]: S["tables"][T] extends ReplicaTable<TableShape> ? never : T }[Tables<S>];
declare const requirement: unique symbol;
export type Requires<C> = { readonly [requirement]?: C };
export type StatementOperation<C = never> = DatabaseOperation<unknown> & Requires<C>;

export interface DatabaseOperation<T> extends PromiseLike<T> {
  catch<TResult = never>(onRejected: (reason: unknown) => TResult | PromiseLike<TResult>): Promise<T | TResult>;
  finally(onFinally: () => void): Promise<T>;
}
type TableInput<S extends SchemaDefinition, T extends Tables<S>> = T | TableReference<S, T> | BoundTableShape<S, T>;
type BoundRow<S extends SchemaDefinition, B extends BoundTableShape<S> & TableShape> = Pick<Row<S, Extract<BoundName<B>, keyof S["tables"]>>, Extract<keyof TableFields<B>, keyof Row<S, Extract<BoundName<B>, keyof S["tables"]>>>>;
type LiteralTextOperator =
  | "contains" | "not contains" | "startsWith" | "not startsWith"
  | "endsWith" | "not endsWith";
type TextOperator = LiteralTextOperator | "like" | "not like" | "ilike" | "not ilike";
type Operator<V> =
  | "=" | "!=" | "in" | "not in" | "is" | "is not" | "exists" | "not exists"
  | (NonNullable<V> extends readonly unknown[] ? "contains" | "not contains" | "containsAny" | "not containsAny" | "containsAll" | "not containsAll" | "containedBy" | "not containedBy" : never)
  | (NonNullable<V> extends string | number | bigint | Date ? ">" | ">=" | "<" | "<=" | "between" | "not between" : never)
  | (NonNullable<V> extends string ? TextOperator : never);
type Operand<V, O, T extends string> =
  O extends "exists" | "not exists" ? boolean
  : O extends "contains" | "not contains" ? NonNullable<V> extends readonly (infer E)[] ? E : string
  : O extends "containsAny" | "not containsAny" | "containsAll" | "not containsAll" | "containedBy" | "not containedBy" ? NonNullable<V> extends readonly (infer E)[] ? readonly E[] : never
  : O extends "is" | "is not" ? null
  : O extends "in" | "not in" ? readonly (V | null)[]
  : O extends "between" | "not between" ? readonly [NonNullable<V>, NonNullable<V>]
  : O extends TextOperator ? string
  : O extends "=" | "!=" ? Exclude<V, undefined> | null | FieldReference<V | null, T>
  : NonNullable<V> | FieldReference<V | null, T>;

export interface Where<R, Result, T extends string = string, B = R, Pattern = Result> {
  where(filter: Partial<{ [P in Paths<B>]: Exclude<FieldValue<R, P>, undefined> | null }> | true | ((expressions: Expressions<R, T, B>) => Predicate)): Result;
  where(field: Field<R, T, B>, operator: "exists" | "not exists"): Result;
  where<F extends Field<R, T, B>, O extends Operator<F extends FieldReference<unknown, string, infer V> ? V : FieldValue<B, NoInfer<F>>>>(
    field: F,
    operator: O,
    value: Operand<FieldValue<R, NoInfer<F>>, NoInfer<O>, T>,
    options?: O extends LiteralTextOperator ? NonNullable<F extends FieldReference<unknown, string, infer V> ? V : FieldValue<B,F>> extends string ? { caseSensitive?: boolean } : never : never,
  ): O extends "like" | "ilike" | "not like" | "not ilike" ? Pattern : Result;
}
export interface SelectQuery<R, T extends string = string, O = R, B = R, I = unknown, C extends string = never>
  extends DatabaseOperation<O[]>, Requires<C>,
    Where<R, SelectQuery<R, T, O, B, I, C>, T, B, SelectQuery<R, T, O, B, I, "pattern">> {
  orderBy(field: Field<R, T, B>, direction?: "asc" | "desc"): SelectQuery<R, T, O, B, I, C>;
  limit(count: number, options?: { readonly offset?: number }): DatabaseOperation<O[]> & Requires<C>;
  unique(): DatabaseOperation<O | null> & Requires<C>;
  paginate(options: PageOptions): DatabaseOperation<Page<O>> & Requires<"pagination">;
  aggregate<A extends AggregateSelection>(select: (aggregates: Aggregates<R, T, B, I>) => A): DatabaseOperation<AggregateResult<A>> & Requires<C | AggregateRequirement<A>>;
  groupBy<const G extends readonly [GroupKey<B> & keyof R, ...(GroupKey<B> & keyof R)[]]>(...fields: G): GroupedQuery<R, G[number], T, B>;
}
export interface WriteQuery<R, T extends string = string, O = R, B = R, Interactive extends boolean = true, Checked extends boolean = false>
  extends Requires<true extends Checked ? "transaction" : never>, DatabaseOperation<O[]>, Where<R, WriteQuery<R, T, O, B, Interactive, Checked>, T, B> {
  returning<const P extends Projection<R>>(projection: P & ValidProjection<R, P>): WriteQuery<R, T, Projected<R, P>, B, Interactive, Checked>;
  readonly expectRows: (expectation: Interactive extends true ? RowExpectation : never) => WriteQuery<R, T, O, B, Interactive, true>;
  affectedRows(): DatabaseOperation<number> & Requires<true extends Checked ? "transaction" : never>;
}
export interface PendingWrite<R, T extends string = string, O = R, B = R, Interactive extends boolean = true, Checked extends boolean = false>
  extends Where<R, WriteQuery<R, T, O, B, Interactive, Checked>, T, B> {
  returning<const P extends Projection<R>>(projection: P & ValidProjection<R, P>): PendingWrite<R, T, Projected<R, P>, B, Interactive, Checked>;
  readonly expectRows: (expectation: Interactive extends true ? RowExpectation : never) => PendingWrite<R, T, O, B, Interactive, true>;
}
export interface InsertQuery<R, Bulk extends boolean = false, O = R, Targets extends readonly string[] = readonly string[], P = Partial<R>, Skip extends boolean = false, B = R, Stored = B, Interactive extends boolean = true, Checked extends boolean = Bulk> extends Requires<true extends Checked ? "transaction" : never>, DatabaseOperation<Bulk extends true ? O[] : Skip extends true ? O | null : O> {
  returning<const Selection extends Projection<R>>(projection: Selection & ValidProjection<R, Selection>): InsertQuery<R, Bulk, Projected<R, Selection>, Targets, P, Skip, B, Stored, Interactive, Checked>;
  onConflict<S extends boolean>(policy: Interactive extends true ? (selector: ConflictSelector<R, P, Targets, B, Stored>) => ConflictPolicy<S> : never): InsertQuery<R, Bulk, O, Targets, P, S, B, Stored, Interactive, true>;
  readonly expectRows: (expectation: Interactive extends true ? RowExpectation : never) => InsertQuery<R, Bulk, O, Targets, P, Skip, B, Stored, Interactive, true>;
}
/** Fixed tuples keep their positions. Dynamic arrays keep their element type.
 * Empty callback batches resolve locally without contacting storage. */
export type BatchItems = readonly StatementOperation[];
export type BatchResult<T extends BatchItems> = { [I in keyof T]: Awaited<T[I]> };
export type BatchStatements<S extends SchemaDefinition> = Omit<StatementDatabase<S>, "batch">;

export interface ReadDatabase<S extends SchemaDefinition> {
  batch<const T extends BatchItems>(build: (db: Pick<ReadDatabase<S>, "select">) => T): DatabaseOperation<BatchResult<T>>;
  select<B extends BoundTableShape<S> & TableShape>(table: B): SelectQuery<Row<S, Extract<BoundName<B>, keyof S["tables"]>>, Extract<BoundName<B>, string>, BoundRow<S, B>, StorageRow<S, Extract<BoundName<B>, keyof S["tables"]>>, StorageIdentity<S, Extract<BoundName<B>, keyof S["tables"]>>>;
  select<T extends Tables<S>>(table: TableInput<S, T>): SelectQuery<Row<S, T>, T, Row<S, T>, StorageRow<S, T>, StorageIdentity<S, T>>;
  select<T extends Tables<S>, const P extends Projection<Row<S, NoInfer<T>>>>(
    table: TableInput<S, T>, projection: P & ValidProjection<Row<S, NoInfer<T>>, P>,
  ): SelectQuery<Row<S, T>, T, Projected<Row<S, T>, P>, StorageRow<S, T>, StorageIdentity<S, T>>;
}
/** Single-statement subset shared by transactions and request-scoped SQL adapters. */
export type StatementDatabase<S extends SchemaDefinition> = WriteDatabase<S, false>;
export interface WriteDatabase<S extends SchemaDefinition, Interactive extends boolean = true> extends ReadDatabase<S> {
  batch<const T extends BatchItems>(build: (db: BatchStatements<S>) => T): DatabaseOperation<BatchResult<T>>;
  insert<T extends WritableTables<S>>(
    table: TableInput<S, T>, input: Insert<S, NoInfer<T>>,
  ): InsertQuery<Row<S, T>, false, Row<S, T>, ConflictTargets<S["tables"][T]>, Patch<S, T>, false, StorageRow<S, T>, StorageIdentity<S, T>, Interactive>;
  insert<T extends WritableTables<S>>(
    table: TableInput<S, T>, input: Interactive extends true ? readonly Insert<S, NoInfer<T>>[] : never,
  ): InsertQuery<Row<S, T>, true, Row<S, T>, ConflictTargets<S["tables"][T]>, Patch<S, T>, false, StorageRow<S, T>, StorageIdentity<S, T>, Interactive>;
  update<T extends WritableTables<S>>(
    table: TableInput<S, T>, patch: UpdateInput<Row<S, NoInfer<T>>, Patch<S, NoInfer<T>>, StorageRow<S, NoInfer<T>>, StorageIdentity<S, NoInfer<T>>>,
  ): PendingWrite<Row<S, T>, T, Row<S, T>, StorageRow<S, T>, Interactive>;
  delete<T extends WritableTables<S>>(table: TableInput<S, T>): PendingWrite<Row<S, T>, T, Row<S, T>, StorageRow<S, T>, Interactive>;
}
export interface QueryContext<S extends SchemaDefinition, I = unknown> {
  readonly db: ReadDatabase<S>;
  readonly identity: I;
}
export interface MutationContext<S extends SchemaDefinition, I = unknown> {
  readonly db: WriteDatabase<S>;
  readonly identity: I;
}

export type RequestOperation = (operation: StorageRequest, validate?: (result: unknown) => void) => Promise<unknown>;

/** Private transaction transport. Applications receive typed databases, never this channel. */
export function transactionDatabase<S extends SchemaDefinition>(schema: S, writable: boolean, request: RequestOperation) {
  return createDatabase(schema, writable, request);
}

export function statementDatabase<S extends SchemaDefinition>(schema: S, request: RequestOperation): StatementDatabase<S> {
  return createDatabase(schema, "statement", request) as StatementDatabase<S>;
}

// Only immutable schema metadata is shared. Each invocation gets its own
// operation scope, request transport and authorization context.
const tableIndexes = new WeakMap<readonly CompiledTable[], ReadonlyMap<string, CompiledTable>>();
function tableIndex(schema: SchemaDefinition) {
  const compiled = compileSchema(schema);
  let index = tableIndexes.get(compiled);
  if (!index) {
    index = new Map(compiled.map(table => [table.name, table]));
    tableIndexes.set(compiled, index);
  }
  return index;
}

export function createDatabase<S extends SchemaDefinition>(
  schema: S, writable: boolean | "statement", request: RequestOperation, scope?: StatementScope,
): ReadDatabase<S> | WriteDatabase<S> {
  const tables = tableIndex(schema);
  const execution = { request, scope };
  function table(name: string) {
    const value = tables.get(name);
    if (!value) throw new TypeError(`Unknown table ${name}`);
    return value;
  }
  function encode(name: string, values: unknown) {
    const fields = table(name).fields;
    if (typeof values !== "object" || values === null || Array.isArray(values)) throw new TypeError("Expected record");
    return Object.fromEntries(Object.entries(values).map(([key, value]) => {
      const field = fields[key];
      if (!field) throw new TypeError(`Unknown field ${name}.${key}`);
      const parsed = field.encode(value);
      return [key, typeof parsed === "bigint" ? parsed.toString() : parsed];
    }));
  }
  function projection(name: string, input: unknown) {
    return parseProjection(table(name).fields, input);
  }
  function stored(name: string, value: unknown, selected?: readonly string[]): Row<S, Tables<S>> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("Invalid stored row");
    const envelope = value as { row: Record<string, unknown>; version: unknown };
    if (typeof envelope.version !== "string" || !/^[1-9][0-9]*$/.test(envelope.version) || BigInt(envelope.version) >= 1n << 63n) throw new TypeError("Invalid storage version");
    if (typeof envelope.row !== "object" || envelope.row === null || Array.isArray(envelope.row)) throw new TypeError("Invalid stored row");
    const fields = table(name).fields;
    const selectedFields = selected ?? Object.keys(fields);
    if (Object.keys(envelope.row).length !== selectedFields.length || selectedFields.some(key => !Object.hasOwn(envelope.row, key))) throw new TypeError("Stored row does not match requested projection");
    return Object.fromEntries(selectedFields.map(key => [key, fields[key]!.decode(envelope.row[key])])) as Row<S, Tables<S>>;
  }
  function rows(name: string, result: unknown, selected?: readonly string[]): Row<S, Tables<S>>[] {
    if (!Array.isArray(result)) throw new TypeError("Invalid database row result");
    return result.map(value => stored(name, value, selected));
  }
  function filter(name: string, args: readonly unknown[]): Predicate[] {
    return predicateParser(name, table(name).fields)(args);
  }
  function affectedRows(operation: FilteredWrite & { projection?: never; countOnly?: false }, check?: (result: unknown) => void): Plan<number> {
    function decode(result: unknown) {
      if (typeof result !== "number" || !Number.isSafeInteger(result) || result < 0) throw new TypeError("Invalid database affected row count");
      return result;
    }
    return { operation: { ...operation, countOnly: true }, decode, check: check && (count => check(decode(count))) };
  }
  const read: ReadDatabase<S> = {
    batch<const T extends BatchItems>(build: (db: Pick<ReadDatabase<S>, "select">) => T) {
      if (scope?.batch) throw new TypeError("Nested batches are not supported");
      if (scope) scope.roots++;
      const child = { roots: 0, attempted: false, batch: true };
      const db = createDatabase(schema, writable ? "statement" : false, request, child);
      return batchOperation(child, build(db), execution) as DatabaseOperation<BatchResult<T>>;
    },
    select(input: TableInput<S, Tables<S>>, inputProjection?: unknown) {
      if (scope) scope.roots++;
      const binding = typeof input === "object" ? tableBindings.get(input) : undefined;
      if (binding && binding.database.schema !== schema) throw new TypeError("Table belongs to a different database schema");
      const name = binding?.name ?? tableName(input);
      table(name);
      const selected = inputProjection === undefined ? binding?.columns : projection(name, inputProjection);
      if (binding && selected?.some(column => !binding.columns.includes(column))) throw new TypeError("Selection exceeds the bound table projection");
      const projected = selected ? { projection: selected } : {};
      return selection(args => filter(name, args), (filters, limit, unique, order, offset = 0) => ({
        operation: { method: "select", table: name, filters, limit, order, ...projected, ...(offset ? { offset } : {}) },
        decode(value) {
          const result = rows(name, value, selected);
          if (unique) {
            if (result.length > 1) throw new DatabaseError({ code: "not_unique", message: "Expected at most one matching row" });
            return result[0] ?? null;
          }
          // Only bound selections can supply replica rows. Ordinary name/reference
          // reads retain their existing decode-only behavior and cost.
          if (!binding) return result;
          const columns = Object.freeze([...(selected ?? Object.keys(table(name).fields))]);
          const signature = () => JSON.stringify(result.map(row => {
            if (!row || typeof row !== "object" || Object.keys(row).length !== columns.length || columns.some(column => !Object.hasOwn(row, column))) throw new TypeError("Replica query modified its selected rows");
            return columns.map(column => table(name).fields[column]!.encode((row as Record<string, unknown>)[column]));
          }), (_key, value: unknown) => typeof value === "bigint" ? { int64: value.toString() } : value);
          const original = signature();
          selectionResults.set(result, Object.freeze({ schema, table: name, columns, filters: Object.freeze([...filters]), order: Object.freeze([...order]), limit, offset,
            validate() { if (signature() !== original) throw new TypeError("Replica query modified its selected rows"); },
          }));
          return result;
        },
      }), field => {
        const pathValue = fieldPath(field, name);
        if (typeof pathValue !== "string" && pathValue.length !== 1) throw new TypeError("JSON path ordering is not supported");
        const nameValue = typeof pathValue === "string" ? pathValue : pathValue[0]!;
        if (table(name).fields[nameValue]?.scalar === "json") throw new TypeError("JSON ordering is not supported");
        if (!table(name).fields[nameValue]) throw new TypeError(`Unknown field ${name}.${nameValue}`);
        return nameValue;
      }, (filters, order, options) => ({
        operation: { method: "paginate", table: name, filters, order, ...options, ...projected },
        decode(result) {
          if (typeof result !== "object" || result === null || Array.isArray(result)) throw new TypeError("Invalid database page result");
          const page = result as { page: unknown; cursor: unknown; range: unknown };
          if ((page.cursor !== null && typeof page.cursor !== "string") || typeof page.range !== "string") throw new TypeError("Invalid database page result");
          return { page: rows(name, page.page, selected), cursor: page.cursor } as Page<Row<S, Tables<S>>>;
        },
      }), (groups, select) => {
        if (selected && (!binding || selected.length !== Object.keys(table(name).fields).length)) throw new TypeError("Aggregates select their own output; omit the row projection");
        return aggregatePlan(table(name), groups, select);
      }, (filters, plan, having, order, limit) => ({
        operation: { method: "aggregate", table: name, filters, groupBy: plan.groupBy,
          aggregates: plan.aggregates, having, order, limit },
        decode: result => plan.decode(result),
      }), execution) as never;
    },
  };
  if (!writable) return Object.freeze(read);
  // A single SQL statement cannot roll back after a JavaScript result check.
  // Reject unsupported chains even for callers without TypeScript.
  const expectation = writable === "statement"
    ? () => { throw new TypeError("expectRows is unavailable in statement mode. Use a conditional write with affectedRows() or an interactive transaction."); }
    : rowExpectation;
  return Object.freeze({
    ...read,
    insert(tableInput: TableInput<S, Tables<S>>, input: Insert<S, Tables<S>> | readonly Insert<S, Tables<S>>[]) {
      if (scope) scope.roots++;
      const name = resolveTable(tableInput) as Tables<S>;
      table(name);
      const bulk = Array.isArray(input);
      if (bulk && writable === "statement") throw new TypeError("Use a batch for multiple inserts");
      const inputs = bulk ? input : [input];
      const values = inputs.map(value => encode(name, prepareInsert(schema, name, value, false)));
      const compiler = writeCompiler(table(name));
      return insertion(input => projection(name, input), policy => {
        if (writable === "statement") throw new TypeError("Conflict callbacks are unavailable in statement mode. Use transaction mode or a prepared upsert.");
        return compiler.conflict(policy);
      }, expectation, (selected, conflict, check) => ({
        operation: { method: "insert", table: name, values: bulk ? values : values[0]!, ...(selected ? { projection: selected } : {}), ...(conflict ? { conflict } : {}) },
        check,
        decode: result => bulk ? rows(name, result, selected) : result === null && conflict?.action.kind === "skip" ? null : stored(name, result, selected),
      }), execution);
    },
    update(input: Tables<S> | TableReference<S, Tables<S>>, patch: unknown) {
      if (scope) scope.roots++;
      const name = resolveTable(input);
      const values = writeCompiler(table(name)).update(patch);
      return buildWrite(name, filters => ({ method: "update", table: name, filters, values }));
    },
    delete(input: Tables<S> | TableReference<S, Tables<S>>) {
      if (scope) scope.roots++;
      const name = resolveTable(input);
      table(name);
      return buildWrite(name, filters => ({ method: "delete", table: name, filters }));
    },
  }) as unknown as WriteDatabase<S>;

  function buildWrite(name: string, prepare: (filters: Predicate[]) => FilteredWrite & { projection?: never; countOnly?: false }) {
    return write(args => filter(name, args), input => projection(name, input), expectation, (filters, selected, check) => ({
      operation: { ...prepare(filters), ...(selected ? { projection: selected } : {}) },
      check,
      decode: result => rows(name, result, selected),
    }), (filters, check) => affectedRows(prepare(filters), check), execution);
  }

  function resolveTable(input: unknown): string {
    const binding = typeof input === "object" && input !== null ? tableBindings.get(input) : undefined;
    if (binding && binding.database.schema !== schema) throw new TypeError("Table belongs to a different database schema");
    return binding?.name ?? tableName(input);
  }
}
