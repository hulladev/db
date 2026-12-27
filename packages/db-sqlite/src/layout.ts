import { DatabaseError } from "@hulla/db/internal/engine";
import { compileSchema, type CompiledTable, type SchemaDefinition } from "@hulla/db/internal/engine";
import { schemaDescriptor } from "@hulla/db/internal/engine";
import type { SQLiteRecord, SQLiteValue } from "./driver.ts";

export type StoredRow = Record<string, unknown>;
export const sqliteFailure = (code: string, message: string) => new DatabaseError({ code, message });
export const quote = (value: string) => '"' + value.replaceAll('"', '""') + '"';
const literal = (value: SQLiteValue) => value === null ? "NULL" : typeof value === "number" ? String(value) : "'" + value.replaceAll("'", "''") + "'";
const checkLiteral = (value: string | number | bigint | boolean | null) => typeof value === "bigint" ? String(value) : typeof value === "boolean" ? String(Number(value)) : literal(value);
type TableLayout = {
  table: CompiledTable;
  physical: string;
  columns: Map<string, string>;
  fields: [string, CompiledTable["fields"][string]][];
  selection: string;
  selections: Map<string, string>;
  deleteActions: Map<string, "cascade" | "setNull">;
};

const layouts = new WeakMap<SchemaDefinition, {
  tables: readonly CompiledTable[];
  layout: Map<string, TableLayout>;
  contract: string;
}>();
function layoutFor(schema: SchemaDefinition) {
  const cached = layouts.get(schema);
  if (cached) return cached;
  const tables = compileSchema(schema);
  const layout = new Map<string, TableLayout>(tables.map((table, index) => {
    const fields = Object.entries(table.fields);
    const columns = new Map(fields.map(([name], index) => [name, quote(`c${index}`)]));
    const selections = new Map(fields.map(([name, field]) => {
      const column = columns.get(name)!;
      return [name, `${field.scalar === "int64" ? `CAST(${column} AS TEXT)` : column} AS ${quote(name)}`];
    }));
    const selection = [...selections.values()].join(", ");
    return [table.name, { table, physical: quote(`_hulla_t${index}`), columns, fields, selections, selection, deleteActions: new Map() }];
  }));
  for (const table of tables) for (const field of Object.values(table.fields)) {
    if (typeof field.target !== "string" || (field.onDelete !== "cascade" && field.onDelete !== "setNull")) continue;
    const actions = layout.get(field.target)!.deleteActions;
    if (actions.get(table.name) !== "cascade") actions.set(table.name, field.onDelete);
  }
  const contract = JSON.stringify(schemaDescriptor(schema));
  if (tables.some(table => typeof table.keyGeneration === "object"))
    throw new TypeError("SQLite custom key handlers are not supported; supply explicit keys with keyGeneration: 'none'");
  const compiled = { tables, layout, contract };
  layouts.set(schema, compiled);
  return compiled;
}

export class SQLiteLayout {
  readonly tables: readonly CompiledTable[];
  readonly contract: string;
  readonly #layout: Map<string, TableLayout>;
  constructor(schema: SchemaDefinition) {
    const compiled = layoutFor(schema);
    this.tables = compiled.tables;
    this.#layout = compiled.layout;
    this.contract = compiled.contract;
  }
  table(name: string) {
    const table = this.#layout.get(name)?.table;
    if (!table) throw new TypeError(`Unknown table ${name}`);
    return table;
  }
  /** Include indirect writes from deletions. A SET NULL action updates the child without deleting it. */
  markWritten(tables: Set<string>, name: string, deleting: boolean) {
    tables.add(name);
    if (!deleting) return;
    const deletions = new Set([name]);
    for (const parent of deletions) {
      for (const [child, action] of this.#layout.get(parent)!.deleteActions) {
        tables.add(child);
        if (action === "cascade") deletions.add(child);
      }
    }
  }
  physical(table: CompiledTable) { return this.#layout.get(table.name)!.physical; }
  column(table: CompiledTable, name: string) {
    const column = this.#layout.get(table.name)!.columns.get(name);
    if (column === undefined) throw new TypeError(`Unknown field ${table.name}.${name}`);
    return column;
  }
  bind(table: CompiledTable, name: string, value: unknown, parameters: SQLiteValue[]): string {
    const field = table.fields[name]!;
    if (value === null) parameters.push(null);
    else if (field.scalar === "json") parameters.push(JSON.stringify(value));
    else if (field.scalar === "boolean") parameters.push(value ? 1 : 0);
    else if (["string", "number"].includes(typeof value)) parameters.push(value as string | number);
    else throw new TypeError("Invalid SQLite wire value");
    return field.scalar === "int64" ? "CAST(? AS INTEGER)" : "?";
  }
  fields(table: CompiledTable, projection?: readonly string[]) {
    const layout = this.#layout.get(table.name)!;
    return projection ? projection.map(name => {
      const field = layout.selections.get(name);
      if (field === undefined) throw new TypeError(`Unknown field ${table.name}.${name}`);
      return field;
    }).join(", ") : layout.selection;
  }
  // Normalize driver values only. The shared operation decoder owns application
  // codecs on reads. Writes and replica storage may also need pre-commit validation.
  wireRow(table: CompiledTable, value: SQLiteRecord, projection?: readonly string[]): StoredRow {
    const fields = projection ? projection.map(name => [name, table.fields[name]!] as const) : this.#layout.get(table.name)!.fields;
    return Object.fromEntries(fields.map(([name, field]) => {
      let item: unknown = value[name];
      if (item !== null && field.scalar === "json") item = JSON.parse(item as string);
      if (item !== null && field.scalar === "boolean") item = item === 1;
      return [name, item];
    }));
  }
  decode(table: CompiledTable, value: SQLiteRecord, projection?: readonly string[]): StoredRow {
    const row = this.wireRow(table, value, projection);
    for (const [name, item] of Object.entries(row)) table.fields[name]!.decode(item);
    return row;
  }
  envelope(row: StoredRow, projection?: readonly string[]) {
    return { row: projection ? Object.fromEntries(projection.map(name => [name, row[name]])) : row, version: "1" };
  }
  *schemaStatements(): Iterable<string> {
    for (const table of this.tables) yield* this.createTable(table);
  }
  columnDefinition(table: CompiledTable, name: string) {
    const field = table.fields[name]!;
    const column = this.column(table, name);
    const type = field.scalar === "int64" || field.scalar === "boolean" ? "INTEGER" : field.scalar === "float64" ? "REAL" : "TEXT";
    const checks: string[] = [];
    if (field.scalar === "boolean") checks.push(`${column} IN (0, 1)`);
    if (field.scalar === "json") checks.push(`json_valid(${column})`);
    if (field.constraints?.min !== undefined) checks.push(`${field.scalar === "string" ? `length(${column})` : column} >= ${checkLiteral(field.constraints.min)}`);
    if (field.constraints?.max !== undefined) checks.push(`${field.scalar === "string" ? `length(${column})` : column} <= ${checkLiteral(field.constraints.max)}`);
    if (field.constraints?.oneOf) checks.push(`${column} IN (${field.constraints.oneOf.map(checkLiteral).join(", ")})`);
    let reference = "";
    if (field.target !== undefined) {
      const target = this.table(field.target as string);
      reference = ` REFERENCES ${this.physical(target)} (${this.column(target, target.primaryKey)}) ON DELETE ${{ restrict: "RESTRICT", cascade: "CASCADE", setNull: "SET NULL" }[field.onDelete ?? "restrict"]} DEFERRABLE INITIALLY DEFERRED`;
    }
    return `${column} ${type}${field.allowsNull ? "" : " NOT NULL"}${name === table.primaryKey ? " PRIMARY KEY" : ""}${reference}${checks.map(check => ` CHECK (${check})`).join("")}`;
  }
  *createTable(table: CompiledTable): Iterable<string> {
    const definitions = Object.keys(table.fields).map(name => this.columnDefinition(table, name));

    for (const check of table.checks) {
      let expression = check.parts[0]!;
      check.operands.forEach((operand, index) => {
        expression += ("field" in operand ? this.column(table, operand.field) : checkLiteral(operand.value)) + check.parts[index + 1]!;
      });
      definitions.push(`CONSTRAINT ${quote(check.name)} CHECK (${expression})`);
    }
    yield `CREATE TABLE ${this.physical(table)} (${definitions.join(", ")}) STRICT`;
    let index = 0;
    for (const unique of Object.values(table.unique)) {
      const fields = unique.fields.flatMap(name => {
        const column = this.column(table, name);
        return unique.nulls === "notDistinct" && table.fields[name]!.allowsNull ? [`(${column} IS NULL)`, `coalesce(${column}, '')`] : [column];
      });
      yield `CREATE UNIQUE INDEX ${quote(`_hulla_u${this.tables.indexOf(table)}_${index++}`)} ON ${this.physical(table)} (${fields.join(", ")})`;
    }
    for (const item of table.indexes) yield `CREATE INDEX ${quote(`_hulla_i${this.tables.indexOf(table)}_${index++}`)} ON ${this.physical(table)} (${item.fields.map(name => this.column(table, name)).join(", ")})`;
  }
}
