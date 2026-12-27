import type { Input, Output } from "./contracts.ts";
import { createDatabase, type RequestOperation } from "./database.ts";
import { runStatement } from "./database-builder.ts";
import { schemaIdentity } from "./database-metadata.ts";
import type { FunctionDefinition, StatementDefinition } from "./declarations.ts";
import { mapCatalogue } from "./function-catalogue.ts";
import { captureInput } from "./function-input.ts";
import { readonly as readonlyResult } from "./handles.ts";
import type { SchemaDefinition } from "./schema.ts";
import { validateSchema } from "./validation.ts";

export interface StatementCatalogue<Engine extends string = "portable"> {
  readonly [name: string]: StatementDefinition<Engine> | StatementCatalogue<Engine>;
}
export type StatementBindings<F> = F extends StatementDefinition
  ? (...args: [Input<F>] extends [undefined] ? [] : [input: Input<F>]) => Promise<Output<F>>
  : { readonly [K in keyof F]: StatementBindings<F[K]> };

type Definition = FunctionDefinition<"query" | "mutation", unknown, unknown, unknown>;

export function assertStatement(definition: Definition, path: string[]) {
  if (definition.stages.length || definition.output || definition.replica || definition.limits) {
    throw new TypeError(`Handler options on ${path.join(".")} are unavailable in statement mode. Use a synchronous handler with optional input validation or switch to transaction mode.`);
  }
}

/** Only an unconsumed plan from this invocation may reach the transport. */
export async function executeStatement(
  schema: SchemaDefinition, definition: Definition, submitted: unknown, identity: unknown, request: RequestOperation,
) {
  const input = definition.input ? await validateSchema(definition.input, submitted, "Input") : undefined;
  const scope = { roots: 0, attempted: false };
  const db = createDatabase(schema, definition.kind === "query" ? false : "statement", request, scope);
  const result = definition.handler(Object.freeze({ db, identity }), input);
  return runStatement(scope, result);
}

export function statementFunctions<S extends SchemaDefinition, F extends StatementCatalogue>(
  schema: S, functions: F, identity: unknown, request: RequestOperation,
): StatementBindings<F> {
  const principal = captureInput(identity);
  return mapCatalogue(functions, schemaIdentity(schema), (definition, path) => {
    assertStatement(definition, path);
    return async (...args: unknown[]) => {
      if (args.length !== (definition.hasInput ? 1 : 0)) throw new TypeError("Unexpected statement arguments");
      const value = await executeStatement(schema, definition, captureInput(args[0]), captureInput(principal), request);
      return definition.kind === "query" ? readonlyResult(value) : value;
    };
  }, true) as StatementBindings<F>;
}
