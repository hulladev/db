import type { Input, Output } from "./contracts.ts";
import { createDatabase, type RequestOperation } from "./database.ts";
import { runStatement } from "./database-builder.ts";
import { schemaIdentity } from "./database-metadata.ts";
import type { StatementDefinition } from "./declarations.ts";
import { mapCatalogue } from "./function-catalogue.ts";
import { captureInput } from "./function-input.ts";
import { readonly as readonlyResult } from "./handles.ts";
import type { SchemaDefinition } from "./schema.ts";
import { validateSchema } from "./validation.ts";

export interface StatementCatalogue {
  readonly [name: string]: StatementDefinition | StatementCatalogue;
}
export type StatementBindings<F> = F extends StatementDefinition
  ? (...args: [Input<F>] extends [undefined] ? [] : [input: Input<F>]) => Promise<Output<F>>
  : { readonly [K in keyof F]: StatementBindings<F[K]> };

/** Bind only synchronous, single-statement definitions. Never pass a live
 * database handle to a handler whose return value has not yet been checked. */
export function statementFunctions<S extends SchemaDefinition, F extends StatementCatalogue>(
  schema: S, functions: F, identity: unknown, request: RequestOperation,
): StatementBindings<F> {
  const principal = captureInput(identity);
  return mapCatalogue(functions, schemaIdentity(schema), (definition, path) => {
    if (definition.stages.length || definition.output || definition.replica || definition.limits) {
      throw new TypeError(`Unsupported statement options on ${path.join(".")}`);
    }
    const query = definition.kind === "query";
    return async (...args: unknown[]) => {
      if (args.length !== (definition.hasInput ? 1 : 0)) throw new TypeError("Unexpected statement arguments");
      const input = definition.input ? await validateSchema(definition.input, captureInput(args[0]), "Input") : undefined;
      const scope = { roots: 0, attempted: false };
      const db = createDatabase(schema, query ? false : "statement", request, scope);
      const result = definition.handler(Object.freeze({ db, identity: captureInput(principal) }), input);
      const value = await runStatement(scope, result);
      return query ? readonlyResult(value) : value;
    };
  }, true) as StatementBindings<F>;
}
