import type { DatabaseOperation, InsertQuery, PendingWrite, SelectQuery, WriteQuery } from "./database.ts";

import type { CompiledConflict, RowExpectation } from "./write-expression.ts";
import type { Page, PageOptions } from "./page.ts";
import type { Predicate } from "./filters.ts";
import type { AggregatePlan, GroupedAggregate } from "./aggregate.ts";
import type { Sort as Order } from "./storage-operation.ts";
type Filter = Predicate;
type ParseFilter = (args: readonly unknown[]) => Filter[];
type ParseProjection = (input: unknown) => readonly string[];

/** Named statement handlers can construct a plan, but only their caller can run it. */
export type StatementScope = { roots: number; attempted: boolean };

/** Private memoized execution shared by all database builders. */
class Operation<T> implements DatabaseOperation<T> {
  #result: Promise<T> | undefined;
  readonly #execute: () => Promise<T>;
  readonly #scope: StatementScope | undefined;
  constructor(execute: () => Promise<T>, scope?: StatementScope) {
    this.#execute = execute;
    this.#scope = scope;
  }
  static run(scope: StatementScope, result: unknown): Promise<unknown> {
    if (!(result instanceof Operation) || result.#scope !== scope || scope.roots !== 1 || scope.attempted) {
      // An accidental async handler may still reject when it awaits its inert plan.
      if (result instanceof Promise) void result.catch(() => {});
      throw new TypeError("Return one statement directly from the supplied database without awaiting it");
    }
    return result.#execute();
  }
  static runBatch(scope: StatementScope, plans: unknown): Promise<unknown>[] {
    const batch = Array.isArray(plans) ? Array.from(plans) : [];
    if (!batch.length || scope.attempted || new Set(batch).size !== batch.length
      || !batch.every(plan => plan instanceof Operation && plan.#scope === scope)) {
      if (plans instanceof Promise) void plans.catch(() => {});
      throw new TypeError("Return distinct read operations from the supplied batch database");
    }
    return batch.map(plan => plan.#execute());
  }
  protected assertUnstarted() {
    if (this.#result) throw new TypeError("Cannot modify a database operation after execution starts");
  }
  private start(): Promise<T> {
    if (this.#scope) {
      this.#scope.attempted = true;
      throw new TypeError("Return the statement without awaiting or executing it");
    }
    if (!this.#result) {
      try { this.#result = Promise.resolve(this.#execute()); }
      catch (error) { this.#result = Promise.reject(error); }
    }
    return this.#result;
  }
  then<F = T, R = never>(fulfilled?: ((value: T) => F | PromiseLike<F>) | null, rejected?: ((reason: unknown) => R | PromiseLike<R>) | null): Promise<F | R> {
    return this.start().then(fulfilled, rejected);
  }
  catch<R = never>(rejected: (reason: unknown) => R | PromiseLike<R>): Promise<T | R> { return this.start().catch(rejected); }
  finally(finallyCallback: () => void): Promise<T> { return this.start().finally(finallyCallback); }
}

export const runStatement = Operation.run;
export const runBatch = Operation.runBatch;
export function operation<T>(execute: () => Promise<T>, scope?: StatementScope): DatabaseOperation<T> { return new Operation(execute, scope); }

type CheckRows = (result: unknown) => void;
type ParseExpectation = (input: RowExpectation) => CheckRows;
export function insertion<R, Bulk extends boolean>(
  parseProjection: ParseProjection,
  parseConflict: (input: unknown) => CompiledConflict,
  parseExpectation: ParseExpectation,
  execute: (projection?: readonly string[], conflict?: CompiledConflict, check?: CheckRows) => Promise<Bulk extends true ? R[] : R | null>,
  scope?: StatementScope,
): InsertQuery<R, Bulk> {
  class Insertion extends Operation<Bulk extends true ? R[] : R | null> {
    private readonly projection: readonly string[] | undefined;
    private readonly conflict: CompiledConflict | undefined;
    private readonly check: CheckRows | undefined;
    constructor(projection?: readonly string[], conflict?: CompiledConflict, check?: CheckRows) {
      super(() => execute(projection, conflict, check), scope);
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
  execute: (filters: Filter[], limit: number | null, unique: boolean, order: Order[], offset?: number) => Promise<R[] | R | null>,
  parseOrder: (field: unknown) => string,
  paginate: (filters: Filter[], order: Order[], options: Required<PageOptions>) => Promise<Page<R>>,
  prepareAggregate: (groups: readonly unknown[], select: unknown) => AggregatePlan,
  executeAggregate: (filters: Filter[], plan: AggregatePlan, having: Filter[], order: Order[], limit: number | null) => Promise<unknown>,
  scope?: StatementScope,
): SelectQuery<R> {
  function grouped(filters: Filter[], plan: AggregatePlan): GroupedAggregate<Record<string, unknown>> {
    class Grouped extends Operation<Record<string, unknown>[]> implements GroupedAggregate<Record<string, unknown>> {
      private readonly havingFilters: Filter[];
      private readonly order: Order[];
      constructor(havingFilters: Filter[] = [], order: Order[] = []) {
        super(async () => await executeAggregate(filters, plan, havingFilters, order, null) as Record<string, unknown>[], scope);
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
        return operation(async () => await executeAggregate(filters, plan, this.havingFilters, this.order, count) as Record<string, unknown>[], scope);
      }
    }
    return new Grouped();
  }
  class Selection extends Operation<R[]> implements SelectQuery<R> {
    private readonly filters: Filter[];
    private readonly order: Order[];
    constructor(filters: Filter[] = [], order: Order[] = []) {
      super(async () => await execute(filters, null, false, order) as R[], scope);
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
      return operation(async () => await execute(this.filters, count, false, this.order, offset) as R[], scope);
    }
    paginate(options: PageOptions): DatabaseOperation<Page<R>> {
      this.assertUnstarted();
      if (!options || !Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 1000) throw new TypeError("Page limit must be a positive safe integer at most 1000");
      if (options.cursor !== undefined && options.cursor !== null && typeof options.cursor !== "string") throw new TypeError("Page cursor must be a string or null");
      const parsed = { limit: options.limit, cursor: options.cursor ?? null };
      return operation(() => paginate(this.filters, this.order, parsed), scope);
    }
    unique(): DatabaseOperation<R | null> {
      this.assertUnstarted();
      return operation(async () => await execute(this.filters, 2, true, this.order) as R | null, scope);
    }
    private assertAggregate() {
      this.assertUnstarted();
      if (this.order.length) throw new TypeError("Apply ordering after grouped aggregate(), not to its input rows");
    }
    aggregate: SelectQuery<R>["aggregate"] = select => {
      this.assertAggregate();
      const plan = prepareAggregate([], select);
      return operation(() => executeAggregate(this.filters, plan, [], [], null), scope) as never;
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

export function write<R>(parse: ParseFilter, parseProjection: ParseProjection, parseExpectation: ParseExpectation, execute: (filters: Filter[], projection?: readonly string[], check?: CheckRows) => Promise<R[]>, count: (filters: Filter[], check?: CheckRows) => Promise<number>, scope?: StatementScope): PendingWrite<R> {
  class Write extends Operation<R[]> implements WriteQuery<R> {
    private readonly filters: Filter[];
    private readonly scoped: boolean;
    private readonly projection: readonly string[] | undefined;
    private readonly check: CheckRows | undefined;
    constructor(filters: Filter[] = [], scoped = false, projection?: readonly string[], check?: CheckRows) {
      super(async () => {
        if (!scoped) throw new TypeError("Update and delete require where(); use where(true) to select every row");
        return execute(filters, projection, check);
      }, scope);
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
      }, scope);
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
