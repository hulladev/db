import { isWrite, type CompiledTable, type SchemaDefinition, type StorageOperation } from "@hulla/db/internal/engine";
import { SQLiteCompiler, uuid } from "./compiler.ts";
import { sqliteFailure, type StoredRow } from "./layout.ts";
import { executeRead } from "./statements.ts";
import type { SQLiteExecutor, SQLiteStatement, SQLiteValue } from "./driver.ts";

export class SQLiteEngine extends SQLiteCompiler {
  source = "";
  constructor(readonly driver: SQLiteExecutor, schema: SchemaDefinition, randomBytes?: (length: number) => Uint8Array) {
    super(schema, randomBytes);
  }
  execute(sql: string, parameters: readonly SQLiteValue[] = []) { return Promise.resolve(this.driver.execute(sql, parameters)); }
  private async configure() {
    await this.execute("PRAGMA foreign_keys = ON");
    const flags = await this.execute("PRAGMA foreign_keys");
    if (flags[0]?.foreign_keys !== 1) throw sqliteFailure("sqlite_configuration", "SQLite must enforce foreign keys");
    await this.execute("PRAGMA busy_timeout = 5000");
  }
  async verify() {
    await this.configure();
    const exists = await this.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_hulla_meta'");
    if (!exists.length) throw sqliteFailure("database_uninitialized", "Initialize SQLite explicitly before connecting");
    const meta = await this.execute("SELECT contract, source FROM _hulla_meta");
    if (meta.length !== 1 || meta[0]?.contract !== this.contract) throw sqliteFailure("schema_mismatch", "SQLite schema differs; migrate explicitly without resetting existing data");
    this.source = String(meta[0]!.source);
  }
  async initialize() {
    await this.configure();
    await this.execute("BEGIN IMMEDIATE");
    try {
      const existing = await this.execute("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'");
      if (existing.length) { await this.verify(); }
      else {
        this.source = uuid(true, this.randomBytes);
        await this.execute("CREATE TABLE _hulla_meta (contract TEXT NOT NULL, source TEXT NOT NULL) STRICT");
        await this.execute("CREATE TABLE _hulla_client (sequence INTEGER PRIMARY KEY AUTOINCREMENT, namespace TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, UNIQUE(namespace,kind,key)) STRICT");
        await this.execute("INSERT INTO _hulla_meta VALUES (?, ?)", [this.contract, this.source]);
        for (const statement of this.schemaStatements()) await this.execute(statement);
      }
      await this.execute("COMMIT");
    } catch (error) { await this.execute("ROLLBACK"); throw error; }
  }
  private async returning(table: CompiledTable, statement: SQLiteStatement, projection?: readonly string[]) {
    const { sql, parameters } = this.returningStatement(table, statement, projection);
    return (await this.execute(sql, parameters)).map(row => this.decode(table, row, projection));
  }
  private async affectedRows({ sql, parameters }: SQLiteStatement) {
    if (this.driver.executeChanges) return this.driver.executeChanges(sql, parameters);
    // The runtime serializes operations on this dedicated SQLite connection.
    // changes() counts direct changes, excluding cascades and trigger changes.
    await this.execute(sql, parameters);
    const count = (await this.execute("SELECT changes() AS count"))[0]?.count;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) throw new TypeError("Invalid SQLite change count");
    return count;
  }
  async operation(operation: StorageOperation): Promise<unknown> {
    if (!isWrite(operation)) return executeRead(this, operation, ({ sql, parameters }) => this.execute(sql, parameters));
    const table = this.table(operation.table);
    const { projection } = operation;
    if (operation.method !== "insert") {
      const statement = this.mutationStatement(table, operation);
      if (operation.countOnly) return this.affectedRows(statement);
      return (await this.returning(table, statement, projection)).map(row => this.envelope(row));
    }
    const { values, conflict } = operation;
    const bulk = Array.isArray(values);
    const inputs = bulk ? values : [values];
    const touched = new Set<string>();
    const result: StoredRow[] = [];
    for (const input of inputs) {
      const row = this.prepareRow(table, input);
      if (conflict) {
        const nullsDistinct = conflict.fields.some(name => row[name] === null) && Object.values(table.unique).some(unique => unique.nulls === "distinct" && unique.fields.length === conflict.fields.length && unique.fields.every(name => conflict.fields.includes(name)));
        const lookup = this.selectStatement(table, conflict.fields.map(name => ({ kind: "compare", field: name, operator: row[name] === null ? "is" : "=", operand: { kind: "value", value: row[name] } })), [], 1, 0, [table.primaryKey]);
        const matches = nullsDistinct ? [] : (await this.execute(lookup.sql, lookup.parameters)).map(row => this.decode(table, row, [table.primaryKey]));
        if (matches.length) {
          if (conflict.action.kind === "skip") continue;
          const key = String(matches[0]![table.primaryKey]);
          if (touched.has(key)) throw sqliteFailure("cardinality_violation", "A bulk conflict update cannot update the same row twice");
          touched.add(key);
          const statement = this.updateStatement(table, conflict.action.values, [{ kind: "compare", field: table.primaryKey, operator: "=", operand: { kind: "value", value: matches[0]![table.primaryKey] } }], row);
          result.push(...await this.returning(table, statement, projection));
          continue;
        }
      }
      const statement = this.insertStatement(table, row);
      await this.execute(statement.sql, statement.parameters);
      touched.add(String(row[table.primaryKey]));
      result.push(row);
    }
    return bulk ? result.map(row => this.envelope(row, projection)) : result.length ? this.envelope(result[0]!, projection) : null;
  }
}
