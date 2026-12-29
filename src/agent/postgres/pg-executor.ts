import { Client } from 'pg';
import type { ConnectionConfig, SslMode } from '../../core/connection/types';
import type { QueryResult, SqlExecutor, SqlTransaction, TransactionOptions } from './executor';
import { CommitOutcomeUnknownError } from './executor';
import { installExactNumericArrayParsers } from './pg-type-parsers';

// Do this before any client can parse a row. The driver's default int8[] and
// numeric[] parsers round elements past 2^53; SequelFlow keeps them as text.
installExactNumericArrayParsers();

interface PgQueryResult {
  readonly rows: Record<string, unknown>[];
  readonly fields: Array<{ name: string; dataTypeID?: number }>;
  readonly rowCount: number | null;
  readonly command?: string;
}

export class PgExecutor implements SqlExecutor {
  private readonly client: Client;
  readonly sslMode: SslMode;
  private connected = false;
  private closed = false;
  /**
   * node-postgres rejects concurrent queries on one client (and will remove
   * support in pg 9). The agent can introspect in parallel, so serialize every
   * operation and hold the lock for whole transactions.
   */
  private lock: Promise<void> = Promise.resolve();

  static async connect(config: ConnectionConfig, password: string): Promise<PgExecutor> {
    const executor = new PgExecutor(config, password);
    await executor.open();
    return executor;
  }

  private constructor(config: ConnectionConfig, password: string) {
    this.sslMode = config.sslMode;
    this.client = new Client({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password,
      ssl: sslConfig(config.sslMode),
      connectionTimeoutMillis: config.connectTimeoutMs ?? 10_000,
      application_name: config.applicationName ?? 'sequelflow-agent',
      keepAlive: true,
    });
    this.client.on('error', () => {
      // Pending/next queries reject through node-postgres. The agent reports
      // the failure; it never logs connection details.
      this.connected = false;
    });
  }

  private async open(): Promise<void> {
    await this.client.connect();
    this.connected = true;
  }

  async query<T extends object = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<QueryResult<T>> {
    return this.acquire(() => this.runQuery<T>(sql, params));
  }

  async exec(sql: string): Promise<void> {
    return this.acquire(() => this.runExec(sql));
  }

  async transaction<T>(
    callback: (tx: SqlTransaction) => Promise<T>,
    options: TransactionOptions = {},
  ): Promise<T> {
    return this.acquire(async () => {
      await this.runExec('BEGIN');
      let txLock: Promise<void> = Promise.resolve();
      const txAcquire = <R>(work: () => Promise<R>): Promise<R> => {
        const previous = txLock;
        let release!: () => void;
        txLock = new Promise<void>((resolve) => {
          release = resolve;
        });
        return previous.then(work).finally(release);
      };
      const tx: SqlTransaction = {
        query: (sql, params = []) => txAcquire(() => this.runQuery(sql, params)),
        exec: (sql) => txAcquire(() => this.runExec(sql)),
      };

      try {
        const settings: string[] = [];
        if (options.isolation) {
          settings.push(`ISOLATION LEVEL ${options.isolation.toUpperCase()}`);
        }
        if (options.readOnly === true) settings.push('READ ONLY');
        if (settings.length > 0) {
          await this.runExec(`SET TRANSACTION ${settings.join(', ')}`);
        }
      } catch (error) {
        await bestEffortRollback(this.client);
        throw error;
      }

      let result: T;
      try {
        result = await callback(tx);
      } catch (error) {
        await bestEffortRollback(this.client);
        throw error;
      }

      try {
        await this.runExec('COMMIT');
      } catch (error) {
        if (isDefinitelyRolledBack(error)) {
          await bestEffortRollback(this.client);
          throw error;
        }
        // A connection failure after COMMIT was sent has an unknown outcome.
        // Mark the connection unusable to force reconnection, then fail closed.
        await this.terminate();
        throw new CommitOutcomeUnknownError(
          'The connection was lost while committing. The transaction may or may not have been applied; do not retry automatically. Reconnect and verify the target state before taking further action.',
          { cause: error },
        );
      }
      return result;
    });
  }

  private async acquire<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.lock;
    let release!: () => void;
    this.lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }

  private async runQuery<T extends object = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[],
  ): Promise<QueryResult<T>> {
    if (this.closed) throw new Error('The database session is closed.');
    const result = (await this.client.query(sql, [...params])) as unknown as PgQueryResult;
    return {
      rows: result.rows as T[],
      fields: result.fields.map((field) => ({
        name: field.name,
        dataTypeID: field.dataTypeID,
      })),
      rowCount: result.rowCount ?? result.rows.length,
      command: result.command,
    };
  }

  private async runExec(sql: string): Promise<void> {
    if (this.closed) throw new Error('The database session is closed.');
    await this.client.query(sql);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.connected) {
      try {
        await this.client.end();
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  private async terminate(): Promise<void> {
    this.closed = true;
    this.connected = false;
    try {
      await this.client.end();
    } catch {
      // The connection is already unusable; cleanup is best effort.
    }
  }
}

async function bestEffortRollback(client: Client): Promise<void> {
  try {
    await client.query('ROLLBACK');
  } catch {
    // Preserve the original failure; the connection may already be gone.
  }
}

/**
 * Errors returned by the server while executing COMMIT normally mean the
 * transaction was aborted. Connection-level failures (SQLSTATE class 08 and a
 * terminated backend, 57P01-57P03) and Node socket errors are different: the
 * server may have committed before the client lost the response.
 */
const NETWORK_ERROR_CODES = new Set([
  'EPIPE',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

export function isDefinitelyRolledBack(error: unknown): boolean {
  const candidate = error as { code?: unknown; message?: unknown; severity?: unknown } | null;
  const code = typeof candidate?.code === 'string' ? candidate.code : '';
  // Node socket/network codes are not SQLSTATEs. EPIPE, for example, is five
  // uppercase characters and would otherwise match the SQLSTATE shape.
  if (NETWORK_ERROR_CODES.has(code)) return false;
  // PostgreSQL errors carry both a SQLSTATE and a severity. Requiring severity
  // prevents arbitrary five-character Node codes from being treated as
  // server-confirmed rollbacks.
  const hasSeverity = typeof candidate?.severity === 'string' && candidate.severity.length > 0;
  if (hasSeverity && /^[0-9A-Z]{5}$/.test(code)) {
    if (code.startsWith('08') || code === '57P01' || code === '57P02' || code === '57P03') {
      return false;
    }
    return true;
  }
  const message = typeof candidate?.message === 'string' ? candidate.message : '';
  if (
    /current transaction is aborted|constraint|could not serialize|deadlock detected/i.test(message)
  ) {
    return true;
  }
  return false;
}

function sslConfig(mode: SslMode): false | { rejectUnauthorized: boolean } {
  switch (mode) {
    case 'disable':
      return false;
    case 'require':
      return { rejectUnauthorized: false };
    case 'verify-ca':
    case 'verify-full':
      return { rejectUnauthorized: true };
  }
}
