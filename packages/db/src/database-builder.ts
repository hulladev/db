import type { DatabaseOperation, InsertQuery, PendingWrite, RequestOperation, SelectQuery, WriteQuery } from "./database.ts";

import type { CompiledConflict, RowExpectation } from "./write-expression.ts";
import type { Page, PageOptions } from "./page.ts";
import type { Predicate } from "./filters.ts";
import type { AggregatePlan, GroupedAggregate } from "./aggregate.ts";
import type { Sort as Order, StorageRequest, StorageOperation } from "./storage-operation.ts";
type Filter = Predicate;
type ParseFilter = (args: readonly unknown[]) => Filter[];
type ParseProjection = (input: unknown) => readonly string[];

/** Named statement handlers can construct a plan, but only their caller can run it. */
export type StatementScope = { roots: number; attempted: boolean; batch?: boolean };

type Execution = { readonly request: RequestOperation; readonly scope: StatementScope | undefined };
export type Plan<T> = {
  readonly operation: StorageRequest;
  readonly decode: (result: unknown) => T;
  readonly check?: CheckRows | undefined;
};

/** Private memoized execution shared by all database builders. */
class Operation<T> implements DatabaseOperation<T> {
  #result: Promise<T> | undefined;
  readonly #plan: () => Plan<T>;
  readonly #execution: Execution;
  constructor(plan: () => Plan<T>, execution: Execution) {
    this.#plan = plan;
    this.#execution = execution;
  }
  async #execute(): Promise<T> {
    const { operation, decode, check } = this.#plan();
    if (operation.method === "batch" && !operation.operations.length) return decode([]);
    if (operation.method === "insert" && Array.isArray(operation.values) && !operation.values.length && !check) return decode([]);
    return decode(await this.#execution.request(operation, check));
  }
  static run(scope: StatementScope, result: unknown): Promise<unknown> {
    if (!(result instanceof Operation) || result.#execution.scope !== scope || scope.roots !== 1 || scope.attempted) {
      // An accidental async handler may still reject when it awaits its inert plan.
      if (result instanceof Promise) void result.catch(() => {});
      throw new TypeError("Return one statement or batch directly from the supplied database without awaiting it");
    }
    return result.#execute();
  }
  static batch(scope: StatementScope, plans: unknown, execution: Execution): DatabaseOperation<unknown[]> {
    const batch = Array.isArray(plans) ? Array.from(plans) : [];
    if (!Array.isArray(plans) || scope.attempted || new Set(batch).size !== batch.length
      || !batch.every(plan => plan instanceof Operation && plan.#execution.scope === scope)) {
      for (const item of [plans, ...batch]) if (item instanceof Promise) void item.catch(() => {});
      throw new TypeError("Return an array of distinct operations built with the supplied batch callback parameter");
    }
    const operations: StorageOperation[] = [];
    const decoders = batch.map((item: Operation<unknown>) => {
      const { operation, decode, check } = item.#plan();
      if (check || operation.method === "batch" || operation.method === "paginate"
        || (operation.method === "aggregate" && operation.groupBy.length)
        || (operation.method === "insert" && (operation.conflict || Array.isArray(operation.values)))) {
        throw new TypeError("This operation is unavailable in batch mode. Return individual table statements or use an interactive transaction.");
      }
      operations.push(operation);
      return decode;
    });
    return new Operation(() => ({
      operation: { method: "batch", operations },
      decode(result) {
        if (!Array.isArray(result) || result.length !== operations.length) throw new TypeError("Invalid database batch result");
        return decoders.map((decode, index) => decode(result[index]));
      },
    }), execution);
  }
  protected assertUnstarted() {
    if (this.#result) throw new TypeError("Cannot modify a database operation after execution starts");
  }
  private start(): Promise<T> {
    if (this.#execution.scope) {
      this.#execution.scope.attempted = true;
      throw new TypeError("Return the statement without awaiting or executing it");
    }
    return this.#result ??= this.#execute();
  }
  then<F = T, R = never>(fulfilled?: ((value: T) => F | PromiseLike<F>) | null, rejected?: ((reason: unknown) => R | PromiseLike<R>) | null): Promise<F | R> {
    return this.start().then(fulfilled, rejected);
  }
  catch<R = never>(rejected: (reason: unknown) => R | PromiseLike<R>): Promise<T | R> { return this.start().catch(rejected); }
  finally(finallyCallback: () => void): Promise<T> { return this.start().finally(finallyCallback); }
}

export const runStatement = Operation.run;
export const batchOperation = Operation.batch;
function operation<T>(plan: () => Plan<T>, execution: Execution): DatabaseOperation<T> { return new Operation(plan, execution); }

type CheckRows = (result: unknown) => void;
type ParseExpectation = (input: RowExpectation) => CheckRows;
export function insertion<R, Bulk extends boolean>(
  parseProjection: ParseProjection,
  parseConflict: (input: unknown) => CompiledConflict,
  parseExpectation: ParseExpectation,
  prepare: (projection?: readonly string[], conflict?: CompiledConflict, check?: CheckRows) => Plan<Bulk extends true ? R[] : R | null>,
  execution: Execution,
): InsertQuery<R, Bulk> {
  class Insertion extends Operation<Bulk extends true ? R[] : R | null> {
    private readonly projection: readonly string[] | undefined;
    private readonly conflict: CompiledConflict | undefined;
    private readonly check: CheckRows | undefined;
    constructor(projection?: readonly string[], conflict?: CompiledConflict, check?: CheckRows) {
      super(() => prepare(projection, conflict, check), execution);
      this.projection = projection; this.conflict = conflict; this.check = check;
    }
    returning(input: unknown) {
      this.assertUnstarted();
      return new Insertion(parseProjection(input), this.conflict, this.check);
    }
    onConflict(input: unknown) {
      this.assertUnstarted();
      if (this.conflict) throw new TypeError("Only one conflict policy may be declared");
      return new Insertion(this.projection, parseConflict(input), this.check);
    }
    expectRows(input: RowExpectation) {
      this.assertUnstarted();
      if (this.check) throw new TypeError("Only one row expectation may be declared");
      return new Insertion(this.projection, this.conflict, parseExpectation(input));
    }
  }
  return new Insertion() as InsertQuery<R, Bulk>;
}

export function selection<R>(
  parse: ParseFilter,
  prepare: (filters: Filter[], limit: number | null, unique: boolean, order: Order[], offset?: number) => Plan<R[] | R | null>,
  parseOrder: (field: unknown) => string,
  paginate: (filters: Filter[], order: Order[], options: Required<PageOptions>) => Plan<Page<R>>,
  prepareAggregate: (groups: readonly unknown[], select: unknown) => AggregatePlan,
  planAggregate: (filters: Filter[], plan: AggregatePlan, having: Filter[], order: Order[], limit: number | null) => Plan<unknown>,
  execution: Execution,
): SelectQuery<R> {
  function grouped(filters: Filter[], plan: AggregatePlan): GroupedAggregate<Record<string, unknown>> {
    class Grouped extends Operation<Record<string, unknown>[]> implements GroupedAggregate<Record<string, unknown>> {
      private readonly havingFilters: Filter[];
      private readonly order: Order[];
      constructor(havingFilters: Filter[] = [], order: Order[] = []) {
        super(() => planAggregate(filters, plan, havingFilters, order, null) as Plan<Record<string, unknown>[]>, execution);
        this.havingFilters = havingFilters;
        this.order = order;
      }
      having: GroupedAggregate<Record<string, unknown>>["having"] = predicate => {
        this.assertUnstarted();
        if (typeof predicate !== "function") throw new TypeError("Having requires a predicate callback");
        return new Grouped([...this.havingFilters, ...plan.parseHaving([predicate])], this.order);
      };
      orderBy(field: string, direction: "asc" | "desc" = "asc"): GroupedAggregate<Record<string, unknown>> {
        this.assertUnstarted();
        if (direction !== "asc" && direction !== "desc") throw new TypeError("Invalid order direction");
        return new Grouped(this.havingFilters, [...this.order, { field: plan.parseOrder(field), direction }]);
      }
      limit(count: number): DatabaseOperation<Record<string, unknown>[]> {
        this.assertUnstarted();
        if (!Number.isSafeInteger(count) || count < 1) throw new TypeError("Group limit must be a positive safe integer");
        return operation(() => planAggregate(filters, plan, this.havingFilters, this.order, count) as Plan<Record<string, unknown>[]>, execution);
      }
    }
    return new Grouped();
  }
  class Selection extends Operation<R[]> implements SelectQuery<R> {
    private readonly filters: Filter[];
    private readonly order: Order[];
    constructor(filters: Filter[] = [], order: Order[] = []) {
      super(() => prepare(filters, null, false, order) as Plan<R[]>, execution);
      this.filters = filters;
      this.order = order;
    }
    where(...args: unknown[]): SelectQuery<R> {
      this.assertUnstarted();
      return new Selection([...this.filters, ...parse(args)], this.order);
    }
    orderBy(field: unknown, direction: "asc" | "desc" = "asc"): SelectQuery<R> {
      this.assertUnstarted();
      if (direction !== "asc" && direction !== "desc") throw new TypeError("Invalid order direction");
      return new Selection(this.filters, [...this.order, { field: parseOrder(field), direction }]);
    }
    limit(count: number, { offset = 0 }: { readonly offset?: number } = {}): DatabaseOperation<R[]> {
      this.assertUnstarted();
      if (!Number.isSafeInteger(count) || count < 1) throw new TypeError("Query limit must be a positive safe integer");
      if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError("Query offset must be a nonnegative safe integer");
      return operation(() => prepare(this.filters, count, false, this.order, offset) as Plan<R[]>, execution);
    }
    paginate(options: PageOptions): DatabaseOperation<Page<R>> {
      this.assertUnstarted();
      if (!options || !Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 1000) throw new TypeError("Page limit must be a positive safe integer at most 1000");
      if (options.cursor !== undefined && options.cursor !== null && typeof options.cursor !== "string") throw new TypeError("Page cursor must be a string or null");
      const parsed = { limit: options.limit, cursor: options.cursor ?? null };
      return operation(() => paginate(this.filters, this.order, parsed), execution);
    }
    unique(): DatabaseOperation<R | null> {
      this.assertUnstarted();
      return operation(() => prepare(this.filters, 2, true, this.order) as Plan<R | null>, execution);
    }
    private assertAggregate() {
      this.assertUnstarted();
      if (this.order.length) throw new TypeError("Apply ordering after grouped aggregate(), not to its input rows");
    }
    aggregate: SelectQuery<R>["aggregate"] = select => {
      this.assertAggregate();
      const plan = prepareAggregate([], select);
      return operation(() => planAggregate(this.filters, plan, [], [], null), execution) as never;
    };
    groupBy: SelectQuery<R>["groupBy"] = (...groups) => {
      this.assertAggregate();
      if (!groups.length) throw new TypeError("GroupBy requires at least one field");
      return Object.freeze({
        aggregate: (select: unknown) => {
          this.assertAggregate();
          return grouped(this.filters, prepareAggregate(groups, select));
        },
      }) as never;
    };
  }
  return new Selection();
}

export function write<R>(parse: ParseFilter, parseProjection: ParseProjection, parseExpectation: ParseExpectation, prepare: (filters: Filter[], projection?: readonly string[], check?: CheckRows) => Plan<R[]>, count: (filters: Filter[], check?: CheckRows) => Plan<number>, execution: Execution): PendingWrite<R> {
  class Write extends Operation<R[]> implements WriteQuery<R> {
    private readonly filters: Filter[];
    private readonly scoped: boolean;
    private readonly projection: readonly string[] | undefined;
    private readonly check: CheckRows | undefined;
    constructor(filters: Filter[] = [], scoped = false, projection?: readonly string[], check?: CheckRows) {
      super(() => {
        if (!scoped) throw new TypeError("Update and delete require where(); use where(true) to select every row");
        return prepare(filters, projection, check);
      }, execution);
      this.filters = filters;
      this.scoped = scoped;
      this.projection = projection;
      this.check = check;
    }
    where(...args: unknown[]): WriteQuery<R> {
      this.assertUnstarted();
      return new Write([...this.filters, ...parse(args)], true, this.projection, this.check);
    }
    affectedRows(): DatabaseOperation<number> {
      this.assertUnstarted();
      if (this.projection) throw new TypeError("Affected row counts cannot include a returning projection");
      return operation(() => {
        if (!this.scoped) throw new TypeError("Update and delete require where(); use where(true) to select every row");
        return count(this.filters, this.check);
      }, execution);
    }
    expectRows(input: RowExpectation): WriteQuery<R> {
      this.assertUnstarted();
      if (this.check) throw new TypeError("Only one row expectation may be declared");
      return new Write(this.filters, this.scoped, this.projection, parseExpectation(input));
    }
    returning: WriteQuery<R>["returning"] = input => {
      this.assertUnstarted();
      return new Write(this.filters, this.scoped, parseProjection(input), this.check) as never;
    };
  }
  return new Write() as unknown as PendingWrite<R>;
}
