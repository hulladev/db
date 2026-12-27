import { statementDiagnostics } from "@hulla/db/internal/engine";
import type { CompiledTable, Predicate, ReadOperation, SchemaDefinition, Sort, WriteExpression, WriteOperation } from "@hulla/db/internal/engine";
import { SQLiteLayout, quote, sqliteFailure, type StoredRow } from "./layout.ts";
import type { SQLiteStatement, SQLiteValue } from "./driver.ts";

/** SQL and bound parameters only. No driver, transaction or storage state. */
export class SQLiteCompiler extends SQLiteLayout {
  readonly randomBytes: (length: number) => Uint8Array;
  constructor(schema: SchemaDefinition, randomBytes: (length: number) => Uint8Array = length => {
    if (!globalThis.crypto?.getRandomValues) throw new TypeError("Supply randomBytes using a cryptographically secure platform RNG");
    return globalThis.crypto.getRandomValues(new Uint8Array(length));
  }) {
    super(schema);
    this.randomBytes = randomBytes;
  }
  private predicate(table: CompiledTable, predicate: Predicate, parameters: SQLiteValue[]): string {
    if (predicate.kind === "constant") return predicate.value ? "1" : "0";
    if (predicate.kind === "and" || predicate.kind === "or") return predicate.predicates.length ? `(${predicate.predicates.map(item => this.predicate(table, item, parameters)).join(predicate.kind === "and" ? " AND " : " OR ")})` : predicate.kind === "and" ? "1" : "0";
    if (predicate.kind === "not") return `(NOT (${this.predicate(table, predicate.predicate, parameters)}))`;
    if (predicate.kind !== "compare") throw new TypeError("Invalid predicate");
    const path = typeof predicate.field === "string" ? [predicate.field] : predicate.field;
    const name = path[0]!;
    if (path.length !== 1 || predicate.transform)
      throw sqliteFailure("unsupported_query", "JSON filters are unavailable in this engine. Store searchable values in scalar columns.");
    const column = this.column(table, name);
    let operator = predicate.operator;
    if (operator === "is" || operator === "is not") return `${column} ${operator.toUpperCase()} NULL`;
    if (operator === "exists") return predicate.operand.kind === "value" && predicate.operand.value === true ? "1" : "0";
    if (table.fields[name]!.scalar === "json") throw sqliteFailure("unsupported_query", "JSON filters are unavailable in this engine. Store searchable values in scalar columns.");
    if (predicate.operand.kind === "field") {
      const other = typeof predicate.operand.field === "string" ? [predicate.operand.field] : predicate.operand.field;
      if (other.length !== 1 || predicate.operand.transform) throw sqliteFailure("unsupported_query", "JSON filters are unavailable in this engine. Store searchable values in scalar columns.");
      return `${column} ${operator} ${this.column(table, other[0]!)}`;
    }
    const value = predicate.operand.value;
    const bind = (value: unknown) => this.bind(table, name, value, parameters);
    if (operator === "in" || operator === "not in") {
      const values = value as unknown[];
      const nonNull = values.filter(item => item !== null);
      const matches: string[] = [];
      if (nonNull.length) matches.push(`${column} IN (${nonNull.map(bind).join(", ")})`);
      if (values.includes(null)) matches.push(`${column} IS NULL`);
      const result = matches.length ? `(${matches.join(" OR ")})` : "0";
      return operator === "not in" ? `(NOT ${result})` : result;
    }
    if (operator === "between" || operator === "not between") return `${column} ${operator.toUpperCase()} ${bind((value as unknown[])[0])} AND ${bind((value as unknown[])[1])}`;
    const negated = operator.startsWith("not ");
    if (negated) operator = operator.slice(4);
    if (["contains", "startsWith", "endsWith", "like", "ilike"].includes(operator)) {
      if (operator === "like" || operator === "ilike") {
        // SQLite LIKE is ASCII-insensitive by default. Require a deliberate supported operation.
        throw sqliteFailure("unsupported_query", statementDiagnostics.pattern);
      }
      const text = String(value), expression = column;
      if (predicate.caseSensitive === false) throw sqliteFailure("unsupported_query", "Case-insensitive matching is unavailable in this engine. Query a normalized text column instead.");
      parameters.push(text);
      const comparison = operator === "contains" ? `instr(${expression}, ?) > 0` : operator === "startsWith" ? `substr(${expression}, 1, length(?)) = ${bindText(text, parameters)}` : `substr(${expression}, length(${expression}) - length(?) + 1) = ${bindText(text, parameters)}`;
      return negated ? `(NOT (${comparison}))` : `(${comparison})`;
    }
    return `${column} ${operator} ${bind(value)}`;
  }
  where(table: CompiledTable, filters: Predicate[], parameters: SQLiteValue[]) {
    return filters.length ? filters.map(item => `(${this.predicate(table, item, parameters)})`).join(" AND ") : "1";
  }
  private order(table: CompiledTable, order: Sort[]) {
    const items = [...order];
    if (!items.some(item => item.field === table.primaryKey)) items.push({ field: table.primaryKey, direction: items.at(-1)?.direction ?? "asc" });
    return items;
  }
  selectStatement(table: CompiledTable, filters: Predicate[], order: Sort[] = [], limit: number | null = null, offset = 0, projection?: readonly string[]): SQLiteStatement {
    const parameters: SQLiteValue[] = [];
    const where = this.where(table, filters, parameters);
    const sort = this.order(table, order).map(item => `${this.column(table, item.field)} ${item.direction.toUpperCase()} NULLS ${item.direction === "asc" ? "LAST" : "FIRST"}`).join(", ");
    let sql = `SELECT ${this.fields(table, projection)} FROM ${this.physical(table)} WHERE ${where} ORDER BY ${sort}`;
    if (limit !== null || offset) {
      sql += " LIMIT ?";
      parameters.push(limit ?? -1);
    }
    if (offset) {
      sql += " OFFSET ?";
      parameters.push(offset);
    }
    return { sql, parameters };
  }
  private expression(table: CompiledTable, name: string, node: WriteExpression, parameters: SQLiteValue[], incoming?: StoredRow): string {
    if (node.kind === "value") return this.bind(table, name, node.value, parameters);
    if (node.kind === "field") return node.source === "current" ? this.column(table, node.field) : this.bind(table, node.field, incoming![node.field], parameters);
    return `(${this.expression(table, name, node.left, parameters, incoming)} + ${this.expression(table, name, node.right, parameters, incoming)})`;
  }
  protected updateStatement(table: CompiledTable, values: Readonly<Record<string, WriteExpression>>, filters: Predicate[], incoming?: StoredRow): SQLiteStatement {
    const parameters: SQLiteValue[] = [];
    const assignments = Object.entries(values).map(([name, node]) => `${this.column(table, name)} = ${this.expression(table, name, node, parameters, incoming)}`);
    if (!assignments.length) assignments.push(`${this.column(table, table.primaryKey)} = ${this.column(table, table.primaryKey)}`);
    const where = this.where(table, filters, parameters);
    return { sql: `UPDATE ${this.physical(table)} SET ${assignments.join(", ")} WHERE ${where}`, parameters };
  }
  prepareRow(table: CompiledTable, input: StoredRow): StoredRow {
    const row: StoredRow = { ...input };
    for (const [name, field] of Object.entries(table.fields)) {
      if (Object.hasOwn(row, name)) continue;
      if (field.hasDefault) { const value = field.encode(field.defaultValue); row[name] = typeof value === "bigint" ? String(value) : value; }
      else if (name === table.primaryKey) row[name] = uuid(table.keyGeneration === "uuidV4", this.randomBytes);
    }
    for (const [name, field] of Object.entries(table.fields)) field.decode(row[name]);
    return row;
  }

  insertStatement(table: CompiledTable, row: StoredRow, upsert = false): SQLiteStatement {
    const parameters: SQLiteValue[] = [];
    const names = Object.keys(table.fields);
    const values = names.map(name => this.bind(table, name, row[name], parameters));
    const columns = names.map(name => this.column(table, name));
    let sql = `INSERT INTO ${this.physical(table)} (${columns.join(", ")}) VALUES (${values.join(", ")})`;
    if (upsert) {
      const primary = this.column(table, table.primaryKey);
      const assignments = columns.filter(column => column !== primary).map(column => `${column} = excluded.${column}`);
      sql += ` ON CONFLICT (${primary}) ` + (assignments.length ? `DO UPDATE SET ${assignments.join(", ")}` : "DO NOTHING");
    }
    return { sql, parameters };
  }

  returningStatement(table: CompiledTable, statement: SQLiteStatement, projection?: readonly string[]): SQLiteStatement {
    return { ...statement, sql: `${statement.sql} RETURNING ${this.fields(table, projection)}` };
  }

  /** Compile a single write without opening a connection or reading rows first. */
  mutationStatement(table: CompiledTable, operation: WriteOperation): SQLiteStatement {
    if (operation.method === "update") return this.updateStatement(table, operation.values, operation.filters);
    if (operation.method === "delete") {
      const parameters: SQLiteValue[] = [];
      const where = this.where(table, operation.filters, parameters);
      return { sql: `DELETE FROM ${this.physical(table)} WHERE ${where}`, parameters };
    }
    if (operation.method === "insert" && !Array.isArray(operation.values) && !operation.conflict) {
      return this.insertStatement(table, this.prepareRow(table, operation.values));
    }
    throw new TypeError("Expected a single SQLite mutation");
  }

  readStatement(table: CompiledTable, operation: ReadOperation): SQLiteStatement {
    if (operation.method === "select") return this.selectStatement(table, operation.filters, operation.order, operation.limit, operation.offset, operation.projection);
    if (operation.method === "paginate") throw sqliteFailure("unsupported_query", statementDiagnostics.pagination);
    const { filters, groupBy: groups, aggregates, having } = operation;
    if (groups.length || having.length) throw sqliteFailure("unsupported_query", statementDiagnostics.grouping);
    const columns = Object.entries(aggregates).map(([alias, item]) => {
      if (item.op === "count") return `count(*) AS ${quote(alias)}`;
      const field = table.fields[item.field!]!;
      if (field.scalar === "int64" && item.op === "avg") throw sqliteFailure("unsupported_query", statementDiagnostics.integerAverage);
      const expression = `${item.op}(${this.column(table, item.field!)})`;
      return `${field.scalar === "int64" ? `CAST(${expression} AS TEXT)` : expression} AS ${quote(alias)}`;
    });
    const parameters: SQLiteValue[] = [];
    const where = this.where(table, filters, parameters);
    return { sql: `SELECT ${columns.join(", ")} FROM ${this.physical(table)} WHERE ${where}`, parameters };
  }
}

function bindText(text: string, parameters: SQLiteValue[]) { parameters.push(text); return "?"; }
export function uuid(v4: boolean, randomBytes: (length: number) => Uint8Array) {
  const bytes = new Uint8Array(randomBytes(16));
  if (bytes.length !== 16) throw new TypeError("randomBytes must return the requested number of bytes");
  let timestamp = BigInt(Date.now());
  if (!v4) for (let index = 5; index >= 0; index--) { bytes[index] = Number(timestamp & 255n); timestamp >>= 8n; }
  bytes[6] = (bytes[6]! & 15) | (v4 ? 64 : 112); bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
