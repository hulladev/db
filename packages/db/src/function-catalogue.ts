import { functionDatabases, type DatabaseIdentity } from "./database-metadata.ts";
import { isFunctionDefinition, type FunctionDefinition } from "./declarations.ts";
import { namespaceObject } from "./function-source.ts";

export function mapCatalogue(
  module: unknown, identity: DatabaseIdentity,
  bind: (definition: FunctionDefinition<"query" | "mutation", unknown, unknown, unknown>, path: string[]) => unknown,
  strict = false,
) {
  function buildCatalogue(module: unknown, prefix: string[] = [], seen = new Set<object>()): Record<string, unknown> {
    if (!module || typeof module !== "object" || Array.isArray(module)) throw new TypeError("The functions import must return a module catalogue");
    if (seen.has(module)) throw new TypeError("Circular function catalogue");
    const result: Record<string, unknown> = Object.create(null);
    for (const [name, value] of Object.entries(module)) {
      if (["__proto__", "prototype", "constructor"].includes(name) || name.includes('\0')) throw new TypeError("Invalid function export name");
      const path = [...prefix, name];
      if (isFunctionDefinition(value)) {
        if (functionDatabases.get(value) !== identity) throw new TypeError(`Function belongs to a different schema: ${path.join(".")}`);
        result[name] = bind(value, path);
      } else if (value && typeof value === "object" && namespaceObject(value)) {
        const nested = buildCatalogue(value, path, new Set(seen).add(module));
        if (Object.keys(nested).length) result[name] = nested;
      } else if (strict) {
        throw new TypeError(`Expected a statement definition at ${path.join(".")}`);
      }
    }
    return Object.freeze(result);
  }
  return buildCatalogue(module);
}
