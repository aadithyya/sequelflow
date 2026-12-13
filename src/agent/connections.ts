import type {
  ConnectionConfig,
  ConnectionPurpose,
  ConnectionTestResult,
} from '../core/connection/types';
import { PgExecutor } from './postgres/pg-executor';
import { AgentError } from '../protocol/agent';
import { sha256, stableStringify } from '../core/util/json';

export interface OpenConnection {
  readonly id: string;
  readonly purpose: ConnectionPurpose;
  readonly config: ConnectionConfig;
  readonly executor: PgExecutor;
  readonly openedAt: string;
  readonly serverVersion: string;
}

export class ConnectionManager {
  private readonly connections = new Map<string, OpenConnection>();

  async test(config: ConnectionConfig, password: string): Promise<ConnectionTestResult> {
    let executor: PgExecutor | undefined;
    try {
      executor = await PgExecutor.connect(config, password);
      return await readConnectionInfo(executor);
    } catch (error) {
      throw new AgentError('CONNECTION_FAILED', connectionFailureMessage(error));
    } finally {
      await executor?.close();
    }
  }

  async open(
    id: string,
    purpose: ConnectionPurpose,
    config: ConnectionConfig,
    password: string,
  ): Promise<ConnectionTestResult & { readonly readOnly: boolean }> {
    if (this.connections.has(id)) {
      throw new AgentError('CONNECTION_EXISTS', 'That connection is already open.');
    }
    let executor: PgExecutor | undefined;
    try {
      executor = await PgExecutor.connect(config, password);
      if (purpose === 'source') {
        await executor.query('SET default_transaction_read_only = on');
      }
      const info = await readConnectionInfo(executor);
      this.connections.set(id, {
        id,
        purpose,
        config,
        executor,
        openedAt: new Date().toISOString(),
        serverVersion: info.serverVersion,
      });
      return { ...info, readOnly: purpose === 'source' };
    } catch (error) {
      await executor?.close();
      throw new AgentError('CONNECTION_FAILED', connectionFailureMessage(error));
    }
  }

  /** The open connection, or undefined when there is none. */
  find(id: string): OpenConnection | undefined {
    return this.connections.get(id);
  }

  get(id: string): OpenConnection {
    const connection = this.connections.get(id);
    if (!connection) {
      throw new AgentError(
        'CONNECTION_NOT_OPEN',
        'That connection is not open. Open it again before continuing.',
      );
    }
    return connection;
  }

  requirePurpose(id: string, purpose: ConnectionPurpose): OpenConnection {
    const connection = this.get(id);
    if (connection.purpose !== purpose) {
      throw new AgentError(
        'CONNECTION_PURPOSE',
        purpose === 'target'
          ? 'Promotion requires a connection profile marked as a target. Source profiles are read-only.'
          : 'A source connection is required for this operation.',
      );
    }
    return connection;
  }

  async close(id: string): Promise<void> {
    const connection = this.connections.get(id);
    if (!connection) return;
    this.connections.delete(id);
    await connection.executor.close();
  }

  async closeAll(): Promise<void> {
    const all = [...this.connections.values()];
    this.connections.clear();
    await Promise.allSettled(all.map((connection) => connection.executor.close()));
  }

  list(): readonly { id: string; purpose: ConnectionPurpose; openedAt: string }[] {
    return [...this.connections.values()].map((connection) => ({
      id: connection.id,
      purpose: connection.purpose,
      openedAt: connection.openedAt,
    }));
  }
}

/**
 * Stable identity for the endpoint a promotion is reviewed against. Passwords
 * are never included. A different host/port/database/user or server version
 * produces a different identity, so a reopened connection cannot silently
 * inherit a previously reviewed plan.
 */
export function connectionIdentity(connection: OpenConnection): string {
  return sha256(
    stableStringify({
      host: connection.config.host,
      port: connection.config.port,
      database: connection.config.database,
      user: connection.config.user,
      sslMode: connection.config.sslMode,
      serverVersion: connection.serverVersion,
    }),
  );
}

async function readConnectionInfo(executor: PgExecutor): Promise<ConnectionTestResult> {
  const result = await executor.query<{
    version: string;
    current_user: string;
    database: string;
    is_superuser: string;
  }>(
    `SELECT version() AS version,
            current_user AS current_user,
            current_database() AS database,
            current_setting('is_superuser') AS is_superuser`,
  );
  const row = result.rows[0];
  if (!row) throw new Error('The server did not return connection information.');
  let tlsStatus: ConnectionTestResult['tlsStatus'] = configSslModeIsDisabled(executor)
    ? 'disabled'
    : 'unknown';
  try {
    const ssl = await executor.query<{ ssl: boolean; ssl_version: string | null }>(
      `SELECT ssl, version AS ssl_version
       FROM pg_stat_ssl
       WHERE pid = pg_backend_pid()`,
    );
    const observed = ssl.rows[0];
    if (observed?.ssl === true) {
      tlsStatus =
        executor.sslMode === 'verify-ca' || executor.sslMode === 'verify-full'
          ? 'enabled-verified'
          : 'enabled-unverified';
    } else if (observed?.ssl === false) {
      tlsStatus = 'disabled';
    }
  } catch {
    // pg_stat_ssl is unavailable (for example behind a restrictive proxy).
    // Report unknown instead of falsely claiming TLS is disabled or verified.
    tlsStatus = 'unknown';
  }
  return {
    serverVersion: row.version,
    currentUser: row.current_user,
    database: row.database,
    isSuperuser: row.is_superuser === 'on' || row.is_superuser === 'true',
    sslInUse: tlsStatus === 'enabled-verified' || tlsStatus === 'enabled-unverified',
    tlsStatus,
  };
}

function configSslModeIsDisabled(executor: PgExecutor): boolean {
  return executor.sslMode === 'disable';
}

function connectionFailureMessage(error: unknown): string {
  if (error instanceof Error) {
    // Driver messages describe the endpoint, not credentials. Never include the
    // connection config or password here.
    return error.message.replace(/password=\S+/gi, 'password=***').slice(0, 500);
  }
  return 'The database connection failed.';
}
