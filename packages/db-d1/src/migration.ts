import { fingerprint, installGuard, recordFingerprint } from "./schema-guard.ts";
import { replicaSources, schemaDescriptor, type SchemaDefinition } from "@hulla/db/internal/engine";
import { SQLiteLayout, type SQLiteStatement, type SQLiteValue } from "@hulla/db-sqlite/internal/statements";

export function authoritative(schema: SchemaDefinition) {
  if (Object.values(schema.tables).some(table => replicaSources.has(table))) throw new TypeError("D1 requires authoritative tables");
}

function literal(value: SQLiteValue) {
  if (value === null) return "NULL";
  if (typeof value === "number") return String(value);
  if (value.includes("\0")) throw new TypeError("A migration SQL literal cannot contain NUL");
  return "'" + value.replaceAll("'", "''") + "'";
}

export function initialStatements(layout: SQLiteLayout): SQLiteStatement[] {
  return [
    { sql: "CREATE TABLE _hulla_d1_meta (id INTEGER PRIMARY KEY CHECK(id = 1), contract TEXT NOT NULL, revision INTEGER NOT NULL) STRICT" },
    { sql: "INSERT INTO _hulla_d1_meta VALUES (1, ?, 0)", parameters: [layout.contract] },
    { sql: "CREATE TABLE _hulla_d1_receipts (request_id TEXT PRIMARY KEY, digest TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT" },
    { sql: "CREATE TABLE _hulla_d1_table_revisions (name TEXT PRIMARY KEY, revision INTEGER NOT NULL) STRICT" },
    ...installGuard,
    ...Array.from(layout.schemaStatements(), sql => ({ sql })),
  ];
}

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

function additions(previous: SchemaDefinition, schema: SchemaDefinition, layout: SQLiteLayout) {
  authoritative(previous);
  const old = schemaDescriptor(previous);
  const next = schemaDescriptor(schema);
  const before = new SQLiteLayout(previous);
  if (old.uuid_default !== next.uuid_default) throw new TypeError("Changing UUID generation requires a custom migration");
  for (const reference of old.references) {
    if (!next.references.some(candidate => same(candidate, reference))) throw new TypeError("Changing a reference requires a custom migration");
  }
  for (const ref of next.references) {
    if (before.tables.find(t => t.name === ref.table)?.fields[ref.field] && !old.references.some(r => same(r, ref))) {
      throw new TypeError("Adding a reference to an existing column requires a custom migration");
    }
  }
  if (before.contract === layout.contract) return [];
  // Fail the whole Wrangler migration if the installed contract is missing or different.
  const statements = [`INSERT INTO _hulla_d1_meta (id, contract, revision) SELECT 0, '', 0 WHERE NOT EXISTS (SELECT 1 FROM _hulla_d1_meta WHERE id=1 AND contract=${literal(before.contract)})`];
  statements.push(...installGuard.map(statement => statement.sql));
  // Resolve all existing column positions before installing new references to them.
  const columnsAndIndexes: string[] = [];
  for (const [i, source] of old.tables.entries()) {
    const target = next.tables[i];
    if (!target || target.name !== source.name) throw new TypeError("Existing tables must keep their names and order");
    const { fields, indexes, ...rules } = source;
    const { fields: targetFields, indexes: targetIndexes, ...targetRules } = target;
    if (!same(rules, targetRules) || !same(indexes, targetIndexes.slice(0, indexes.length))) throw new TypeError(`Changed table rules require a custom migration for ${source.name}`);
    const table = layout.table(target.name);
    const previousTable = before.table(source.name);
    const physical = layout.physical(table);
    const renames: string[] = [];
    for (const [index, field] of fields.entries()) {
      if (!same(field, targetFields.find(f => f.name === field.name))) throw new TypeError(`Changed field requires a custom migration: ${source.name}.${field.name}`);
      const from = before.column(previousTable, field.name);
      const to = layout.column(table, field.name);
      if (from === to) continue;
      const temporary = `"_hulla_old_${index}"`;
      statements.push(`ALTER TABLE ${physical} RENAME COLUMN ${from} TO ${temporary}`);
      renames.push(`ALTER TABLE ${physical} RENAME COLUMN ${temporary} TO ${to}`);
    }
    statements.push(...renames);
    for (const { name } of targetFields) {
      if (Object.hasOwn(previousTable.fields, name)) continue;
      const field = table.fields[name]!;
      if (!field.allowsNull && !field.hasDefault) throw new TypeError(`A new required field needs a default: ${target.name}.${name}`);
      let definition = layout.columnDefinition(table, name);
      if (field.hasDefault) {
        const value = field.encode(field.defaultValue);
        const parameters: SQLiteValue[] = [];
        layout.bind(table, name, typeof value === "bigint" ? String(value) : value, parameters);
        if (field.target && parameters[0] !== null) throw new TypeError("A new reference requires a null default");
        definition += ` DEFAULT ${literal(parameters[0]!)}`;
      }
      columnsAndIndexes.push(`ALTER TABLE ${physical} ADD COLUMN ${definition}`);
    }
    const extraIndexes = targetIndexes.length - indexes.length;
    if (extraIndexes) columnsAndIndexes.push(...[...layout.createTable(table)].slice(-extraIndexes));
  }
  for (const table of layout.tables.slice(old.tables.length)) statements.push(...layout.createTable(table));
  statements.push(...columnsAndIndexes);
  statements.push(`UPDATE _hulla_d1_meta SET contract=${literal(layout.contract)}, revision=revision+1 WHERE id=1`);
  return statements;
}

/** Generate the SQL for one Wrangler migration file, without opening a connection. */
export async function migration(schema: SchemaDefinition, previous?: SchemaDefinition): Promise<string> {
  authoritative(schema);
  const layout = new SQLiteLayout(schema);
  const statements = previous ? additions(previous, schema, layout) : [];
  const metadata = recordFingerprint(await fingerprint(schema, layout.contract), layout.contract);
  for (const { sql, parameters } of [...(previous ? [] : initialStatements(layout)), ...metadata]) {
    let index = 0;
    statements.push(parameters ? sql.replace(/\?/g, () => literal(parameters[index++]!)) : sql);
  }
  return statements.map(sql => sql + ";\n").join("");
}
