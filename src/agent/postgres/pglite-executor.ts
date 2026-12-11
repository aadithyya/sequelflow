import type { Results, Transaction } from '@electric-sql/pglite';
import { PGlite } from '@electric-sql/pglite';
import type { QueryResult, SqlExecutor, SqlTransaction, TransactionOptions } from './executor';

export class PGliteExecutor implements SqlExecutor {
  private constructor(private readonly db: PGlite) {}

  static async create(dataDir?: string): Promise<PGliteExecutor> {
    const db = dataDir ? new PGlite(dataDir) : new PGlite();
    await db.waitReady;
    return new PGliteExecutor(db);
  }

  async query<T extends object = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<QueryResult<T>> {
    const result: Results = await this.db.query(sql, [...params]);
    return {
      rows: result.rows as T[],
      fields: result.fields.map((field) => ({
        name: field.name,
        dataTypeID: field.dataTypeID,
      })),
      rowCount: result.rowCount ?? result.affectedRows ?? result.rows.length,
      command: result.command,
    };
  }

  async exec(sql: string): Promise<void> {
    await this.db.exec(sql);
  }

  async transaction<T>(
    callback: (tx: SqlTransaction) => Promise<T>,
    options: TransactionOptions = {},
  ): Promise<T> {
    return this.db.transaction(async (tx: Transaction) => {
      const settings: string[] = [];
      if (options.isolation) {
        settings.push(`ISOLATION LEVEL ${options.isolation.toUpperCase()}`);
      }
      if (options.readOnly === true) settings.push('READ ONLY');
      if (settings.length > 0) {
        await tx.exec(`SET TRANSACTION ${settings.join(', ')}`);
      }
      const wrapped: SqlTransaction = {
        query: async <R extends object = Record<string, unknown>>(
          sql: string,
          params: readonly unknown[] = [],
        ): Promise<QueryResult<R>> => {
          const result: Results = await tx.query(sql, [...params]);
          return {
            rows: result.rows as R[],
            fields: result.fields.map((field) => ({
              name: field.name,
              dataTypeID: field.dataTypeID,
            })),
            rowCount: result.rowCount ?? result.affectedRows ?? result.rows.length,
            command: result.command,
          };
        },
        exec: async (sql: string): Promise<void> => {
          await tx.exec(sql);
        },
      };
      return callback(wrapped);
    });
  }

  async close(): Promise<void> {
    if (!this.db.closed) await this.db.close();
  }

  async version(): Promise<string> {
    const result = await this.query<{ version: string }>('SELECT version() AS version');
    return result.rows[0]?.version ?? 'unknown';
  }
}
