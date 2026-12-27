/** Values crossing a SQLite driver boundary. Int64 columns are read as text. */
export type SQLiteValue = string | number | null;
export type SQLiteRecord = Record<string, SQLiteValue>;
export interface SQLiteStatement {
  readonly sql: string;
  readonly parameters?: readonly SQLiteValue[];
}

export interface SQLiteExecutor {
  /** Optional single-call DML with a direct row count, excluding triggers and cascades. */
  executeChanges?(sql: string, parameters?: readonly SQLiteValue[]): number | PromiseLike<number>;
  execute(sql: string, parameters?: readonly SQLiteValue[]): PromiseLike<readonly SQLiteRecord[]> | readonly SQLiteRecord[];
}

/** All statements commit together, in order, or none commit. */
export interface SQLiteBatchExecutor extends SQLiteExecutor {
  batch(statements: readonly SQLiteStatement[]): Promise<readonly (readonly SQLiteRecord[])[]>;
}

/** Dedicated connection owned by an embedded database instance. */
export interface SQLiteDriver extends SQLiteExecutor {
  close(): void | PromiseLike<void>;
}

export interface SQLiteWasmConnection {
  exec(options: { sql: string; bind: SQLiteValue[]; rowMode: "object"; resultRows: SQLiteRecord[] }): unknown;
  close(): unknown;
}
/** Wrap an official sqlite3.oo1.DB/OpfsDb in the thread which owns it (normally a worker). */
export function wasmSQLiteDriver(connection: SQLiteWasmConnection): SQLiteDriver {
  return {
    execute(sql, parameters = []) {
      const resultRows: SQLiteRecord[] = [];
      connection.exec({ sql, bind: [...parameters], rowMode: "object", resultRows });
      return resultRows;
    },
    close() { connection.close(); },
  };
}
