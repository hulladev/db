export { databaseEntry, exportedDatabase, exportedSchema } from "../database-entry.ts";
export { databaseConfiguration, type DatabaseConfiguration } from "../database-configuration.ts";
export { factoryEngine } from "../database-instance.ts";
export { functionDatabases, tableBindings } from "../database-metadata.ts";
export type { JsonShape } from "../json-value.ts";
export type { ValueShape } from "../codec.ts";

import { basename, dirname, extname, resolve } from "node:path";

/** The conventional server entry owns the default targets. Other entrypoints
 * get a namespace inside each target. Generation and hosting use the same paths. */
export function generatedDirectories(entrypoint: string) {
  const name = basename(entrypoint, extname(entrypoint));
  if (!name || name === "." || name === "..") throw new TypeError("Invalid database entrypoint name");
  const namespace = name === "server" ? "" : name;
  const root = resolve(dirname(entrypoint), "_generated");
  const target = (kind: string) => resolve(root, kind, namespace);
  return { root, client: target("client"), server: target("server"), shared: target("shared") };
}
