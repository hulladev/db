import type { StatementOperation } from "./database.ts";
import { captureInput as copySubmitted } from "./function-input.ts";
import { validateLimits, type InvocationLimits } from "./config.ts";
import type { FunctionKind, FunctionSignature } from "./contracts.ts";
import { assertStandardSchema, validateSchema, type SchemaInput, type SchemaOutput, type StandardSchema } from "./validation.ts";
import type { TableShape } from "./schema.ts";
import type { BoundTableShape } from "./table-binding.ts";
import { tableBindings, replicaSources, functionDatabases } from "./database-metadata.ts";
import { selectionResults, type RowSelection } from "./selection-metadata.ts";
import { scopeDatabase } from "./database-scope.ts";
export type { StandardSchema } from "./validation.ts";

const definitionBrand = Symbol("Hulla function definition");
type Stage = { readonly input?: StandardSchema; readonly handler: (context: unknown, input: unknown) => unknown };

export interface FunctionDefinition<K extends FunctionKind, I, O, C> extends FunctionSignature {
  readonly kind: K;
  readonly $types?: { readonly input: I; readonly output: O; readonly context: C };
  readonly hasInput: boolean;
  readonly limits?: InvocationLimits;
  readonly stages: readonly Stage[];
  readonly input?: StandardSchema;
  readonly output?: StandardSchema;
  readonly handler: (context: unknown, input: unknown) => unknown;
  readonly replica?: BoundTableShape & TableShape;
  readonly [definitionBrand]: true;
}

/** A synchronous builder return can run on a statement-only adapter. The
 * adapter also verifies ownership and the returned plan at runtime. */
export const statementDiagnostics = {
  pattern: "Pattern matching is unavailable in this engine. Use contains, startsWith or endsWith for literal text.",
  pagination: "Cursor pagination is unavailable in this engine. Use a key boundary and limit().",
  grouping: "Grouped aggregates are unavailable in this engine. Filter a group with where() and use aggregate().",
  integerAverage: "Exact int64 averages are unavailable in this engine. For non-null values, select sum and count and divide with the required precision.",
} as const;
declare const statement: unique symbol;
type Diagnostic<C extends string> = C extends keyof typeof statementDiagnostics ? typeof statementDiagnostics[C] : C;
export type StatementMarker<Engine extends string> = { readonly [statement]: Diagnostic<Engine> };
export type StatementDefinition<Engine extends string = "portable"> =
  FunctionDefinition<FunctionKind, unknown, unknown, unknown> & StatementMarker<Engine>;
type StatementCapability<O, Extended extends boolean> = true extends Extended ? never
  : [Extract<O, Promise<unknown>>] extends [never]
    ? [O] extends [StatementOperation] ? "portable"
    : [O] extends [StatementOperation<infer C extends keyof typeof statementDiagnostics>] ? C : never
  : never;

export type InferredDefinition<K extends FunctionKind, I, O, C, Engine extends string> =
  FunctionDefinition<K, I, O, C> & ([Engine] extends [never] ? {} : StatementMarker<Engine>);

type Combine<A, B> = [A] extends [undefined] ? B : [B] extends [undefined] ? A : A & B;
type Reserved = "db" | "identity" | "__proto__" | "prototype" | "constructor";
type Collision<A, B> = Extract<keyof A, keyof B>;
type DisjointInputs<A, B> = [A] extends [undefined] ? unknown
  : A extends readonly unknown[] | ((...args: never[]) => unknown) ? { readonly combinedInputMustBeAnObject: never }
  : B extends readonly unknown[] | ((...args: never[]) => unknown) ? { readonly combinedInputMustBeAnObject: never }
  : A extends object ? B extends object ? Collision<A, B> extends never ? unknown : { readonly duplicateInputKeys: Collision<A, B> }
    : { readonly combinedInputMustBeAnObject: never }
  : { readonly combinedInputMustBeAnObject: never };
type ValidExtension<C, E> = [E] extends [void] ? unknown
  : E extends readonly unknown[] | ((...args: never[]) => unknown) ? { readonly extensionMustReturnContextProperties: never }
  : E extends object ? Extract<keyof E, keyof C | Reserved> extends never ? unknown : { readonly duplicateContextKeys: Extract<keyof E, keyof C | Reserved> }
  : { readonly extensionMustReturnContextProperties: never };
type AddedContext<E> = [E] extends [void] ? unknown : E;
type ReplicaRows<B> = B extends { readonly $inferSelect: infer R } ? R[] : never;
type ReplicaOptions<K, B> = K extends "query" ? { readonly replica: B; readonly output?: never; readonly limits?: InvocationLimits } : never;

// Context is needed while authoring a handler. Carrying its entire schema on
// every exported callable duplicates every table in downstream declarations.
export interface Declarer<K extends FunctionKind, C, I = undefined, P = undefined, Extended extends boolean = false> {
  <B extends BoundTableShape & TableShape, O extends ReplicaRows<B> | PromiseLike<ReplicaRows<B>>>(options: ReplicaOptions<K, B> & {
    readonly input?: undefined; readonly handler: (context: C, input: P) => O;
  }): FunctionDefinition<K, I, Awaited<O>, unknown>;
  <B extends BoundTableShape & TableShape, S extends StandardSchema, O extends ReplicaRows<B> | PromiseLike<ReplicaRows<B>>>(options: ReplicaOptions<K, B> & {
    readonly input: S; readonly handler: (context: C, input: Combine<P, SchemaOutput<S>>) => O;
  } & DisjointInputs<P, SchemaOutput<S>>): FunctionDefinition<K, Combine<I, SchemaInput<S>>, Awaited<O>, unknown>;
  <O>(handler: (context: C, input: P) => O): InferredDefinition<K, I, Awaited<O>, unknown, StatementCapability<O, Extended>>;
  <O>(options: { readonly limits?: undefined; readonly handler: (context: C, input: P) => O; readonly input?: undefined; readonly output?: undefined }): InferredDefinition<K, I, Awaited<O>, unknown, StatementCapability<O, Extended>>;
  <S extends StandardSchema, O>(options: { readonly limits?: undefined;
    readonly input: S; readonly output?: undefined;
    readonly handler: (context: C, input: Combine<P, SchemaOutput<S>>) => O;
  } & DisjointInputs<P, SchemaOutput<S>>): InferredDefinition<K, Combine<I, SchemaInput<S>>, Awaited<O>, unknown, StatementCapability<O, Extended>>;
  <O>(options: { readonly limits?: InvocationLimits; readonly handler: (context: C, input: P) => O; readonly input?: undefined; readonly output?: undefined }): FunctionDefinition<K, I, Awaited<O>, unknown>;
  <S extends StandardSchema, O>(options: { readonly limits?: InvocationLimits;
    readonly input: S; readonly output?: undefined;
    readonly handler: (context: C, input: Combine<P, SchemaOutput<S>>) => O;
  } & DisjointInputs<P, SchemaOutput<S>>): FunctionDefinition<K, Combine<I, SchemaInput<S>>, Awaited<O>, unknown>;
  <S extends StandardSchema, O extends StandardSchema>(options: { readonly limits?: InvocationLimits;
    readonly input: S; readonly output: O;
    readonly handler: (context: C, input: Combine<P, SchemaOutput<S>>) => SchemaInput<O> | Promise<SchemaInput<O>>;
  } & DisjointInputs<P, SchemaOutput<S>>): FunctionDefinition<K, Combine<I, SchemaInput<S>>, SchemaOutput<O>, unknown>;
  <O extends StandardSchema>(options: { readonly limits?: InvocationLimits;
    readonly input?: undefined; readonly output: O;
    readonly handler: (context: C, input: P) => SchemaInput<O> | Promise<SchemaInput<O>>;
  }): FunctionDefinition<K, I, SchemaOutput<O>, unknown>;

  extend<E>(handler: (context: C, input: P) => E & ValidExtension<C, Awaited<E>>): Declarer<K, C & AddedContext<Awaited<E>>, I, P, true>;
  extend<E>(options: {
    readonly input?: undefined; readonly handler: (context: C, input: P) => E & ValidExtension<C, Awaited<E>>;
  }): Declarer<K, C & AddedContext<Awaited<E>>, I, P, true>;
  extend<S extends StandardSchema, E>(options: {
    readonly input: S;
    readonly handler: (context: C, input: Combine<P, SchemaOutput<S>>) => E & ValidExtension<C, Awaited<E>>;
  } & DisjointInputs<P, SchemaOutput<S>>): Declarer<K, C & AddedContext<Awaited<E>>, Combine<I, SchemaInput<S>>, Combine<P, SchemaOutput<S>>, true>;
}

function declarationOptions(value: unknown, extension: boolean, kind?: FunctionKind): { input?: StandardSchema; output?: StandardSchema; limits?: InvocationLimits; replica?: BoundTableShape & TableShape; handler: (context: unknown, input: unknown) => unknown } {
  if (typeof value === "function") return { handler: value as (context: unknown, input: unknown) => unknown };
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("A function declaration needs an options object or handler");
  const allowed = extension ? ["input", "handler"] : ["input", "output", "handler", "limits", ...(kind === "query" ? ["replica"] : [])];
  if (Reflect.ownKeys(value).some(key => typeof key !== "string" || !allowed.includes(key))) throw new TypeError("Unknown function declaration option");
  const options = value as { input?: StandardSchema; output?: StandardSchema; limits?: InvocationLimits; replica?: BoundTableShape & TableShape; handler: (context: unknown, input: unknown) => unknown };
  if (typeof options.handler !== "function") throw new TypeError("A function declaration needs a handler");
  if (options.input !== undefined) assertStandardSchema(options.input);
  if (options.output !== undefined) assertStandardSchema(options.output);
  if (Object.hasOwn(options, "replica")) {
    const source = options.replica && tableBindings.get(options.replica);
    if (!source || replicaSources.has(source.definition)) throw new TypeError("Replica queries require an authoritative bound table or projection");
    if (options.output !== undefined) throw new TypeError("Replica query outputs are determined by their table projection");
  }
  return { ...(options.limits === undefined ? {} : { limits: validateLimits(options.limits) }), handler: options.handler, ...(options.input ? { input: options.input } : {}), ...(options.output ? { output: options.output } : {}), ...(options.replica ? { replica: options.replica } : {}) };
}

function declarer<K extends FunctionKind, C>(kind: K, stages: readonly Stage[] = []): Declarer<K, C> {
  const declare = (...args: unknown[]) => {
    if (args.length !== 1) throw new TypeError("A function declaration takes one options object or handler");
    const options = declarationOptions(args[0], false, kind);
    return Object.freeze({ kind, hasInput: options.input !== undefined || stages.some(stage => stage.input !== undefined), stages, ...options, [definitionBrand]: true });
  };
  const extend = (...args: unknown[]) => {
    if (args.length !== 1) throw new TypeError("An extension takes one options object or handler");
    const { input, handler } = declarationOptions(args[0], true);
    return declarer<K, C>(kind, Object.freeze([...stages, Object.freeze({ handler, ...(input ? { input } : {}) })]));
  };
  return Object.assign(declare, { extend }) as Declarer<K, C>;
}

/** Internal constructor used by generated schema-bound authoring modules. */
export function defineFunctions<QueryContext, MutationContext>() {
  return { query: declarer<"query", QueryContext>("query"), mutation: declarer<"mutation", MutationContext>("mutation") };
}

type UntypedDefinition = FunctionDefinition<FunctionKind, unknown, unknown, unknown>;
export function isFunctionDefinition(value: unknown): value is UntypedDefinition {
  return typeof value === "object" && value !== null && (value as UntypedDefinition)[definitionBrand] === true;
}

const unsafeKeys = new Set(["__proto__", "prototype", "constructor"]);
function entries(value: unknown, label: string): readonly [string, unknown][] {
  if (typeof value !== "object" || value === null || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new TypeError(`${label} must be a plain object`);
  }
  return Reflect.ownKeys(value).map(key => {
    if (typeof key !== "string" || unsafeKeys.has(key)) throw new TypeError(`Invalid ${label} key`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value")) throw new TypeError(`${label} properties must be ordinary values`);
    return [key, descriptor.value];
  });
}

/** Validate and execute stages inside the provider's snapshot/transaction; output finishes before commit. */
export async function executeDefinition(definition: UntypedDefinition, context: unknown, raw: unknown): Promise<unknown> {
  if (!definition.hasInput && raw !== undefined) throw new TypeError("This function takes no input");
  let currentContext: Record<string, unknown> = Object.create(null);
  for (const [key, value] of entries(context, "Context")) currentContext[key] = value;
  const owner = functionDatabases.get(definition);
  if (owner && currentContext.db && typeof currentContext.db === "object") currentContext.db = scopeDatabase(currentContext.db, owner);
  currentContext = Object.freeze(currentContext);
  const inputStages = definition.stages.filter(stage => stage.input).length + (definition.input ? 1 : 0);
  const submitted = definition.hasInput ? copySubmitted(raw) : undefined;
  let input: unknown;
  const parsedKeys = new Set<string>();
  const validateInput = async (schema?: StandardSchema) => {
    if (!schema) return;
    const parsed = await validateSchema(schema, copySubmitted(submitted), "Input");
    if (inputStages === 1) { input = parsed; return; }
    const merged: Record<string, unknown> = Object.assign(Object.create(null), input);
    for (const [key, value] of entries(parsed, "Parsed input")) {
      if (parsedKeys.has(key)) throw new TypeError(`Duplicate parsed input key: ${key}`);
      parsedKeys.add(key);
      merged[key] = value;
    }
    input = Object.freeze(merged);
  };
  for (const stage of definition.stages) {
    await validateInput(stage.input);
    const addition = await stage.handler(currentContext, input);
    if (addition === undefined) continue;
    const merged: Record<string, unknown> = Object.assign(Object.create(null), currentContext);
    for (const [key, value] of entries(addition, "Extension context")) {
      if (key === "db" || key === "identity" || Object.hasOwn(currentContext, key)) throw new TypeError(`Duplicate or reserved context key: ${key}`);
      merged[key] = value;
    }
    currentContext = Object.freeze(merged);
  }
  await validateInput(definition.input);
  const result = await definition.handler(currentContext, input);
  if (definition.replica) replicaSelection(definition, result);
  return definition.output ? validateSchema(definition.output, result, "Output") : result;
}

/** Server-side selection contract for a replica query. Never infer source rows from arbitrary output. */
export function replicaSelection(definition: UntypedDefinition, result: unknown): RowSelection {
  const source = definition.replica && tableBindings.get(definition.replica);
  const selection = result !== null && typeof result === "object" ? selectionResults.get(result) : undefined;
  if (!source || !selection || selection.schema !== source.database.schema || selection.table !== source.name
    || selection.columns.length !== source.columns.length || source.columns.some(name => !selection.columns.includes(name))) {
    throw new TypeError("Replica query must return a row selection matching its declared source and columns");
  }
  selection.validate();
  return selection;
}
