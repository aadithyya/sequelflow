import type { ConnectionConfig } from '../../core/connection/types';
import type { SandboxProviderDescriptor } from '../../protocol/agent';
import type { SqlExecutor } from '../postgres/executor';
import { PgExecutor } from '../postgres/pg-executor';
import type { SandboxProvider, SandboxSession } from './provider';
import { SandboxProviderError } from './provider';
import { SessionSandboxProvider } from './session-provider';
import type { SandboxLimits } from './sandbox-database';
import type { SnapshotArtifact } from './snapshot';

/** A native sandbox is only accepted in a database with this name prefix. */
export const NATIVE_SANDBOX_DATABASE_PREFIX = 'sequelflow_sandbox_';

const NATIVE_GAPS = [
  'The native sandbox requires an empty, dedicated database whose name starts with sequelflow_sandbox_.',
  'The native provider is experimental and is not exposed through the extension UI or the agent protocol.',
  'Snapshot DDL does not install extensions, roles and grants, publications, subscriptions, or server processes.',
  'statement_timeout is enforced by PostgreSQL; sequence advancement against concurrent writers remains unverified.',
] as const;

/**
 * Lists user objects that make a database unsuitable as a native sandbox. The
 * `public` schema itself is allowed; anything else non-system is not.
 */
export const NATIVE_EMPTY_DATABASE_CHECK_SQL = `
  SELECT n.nspname AS schema_name, c.relname AS object_name, 'relation' AS kind
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname <> 'information_schema'
     AND n.nspname NOT LIKE 'pg_%'
     AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S', 'c')
  UNION ALL
  SELECT n.nspname AS schema_name, p.proname AS object_name, 'routine' AS kind
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname <> 'information_schema'
     AND n.nspname NOT LIKE 'pg_%'
  UNION ALL
  SELECT n.nspname AS schema_name, t.typname AS object_name, 'type' AS kind
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
   WHERE n.nspname <> 'information_schema'
     AND n.nspname NOT LIKE 'pg_%'
     AND t.typtype IN ('e', 'd')
  UNION ALL
  SELECT n.nspname AS schema_name, n.nspname AS object_name, 'schema' AS kind
    FROM pg_namespace n
   WHERE n.nspname <> 'information_schema'
     AND n.nspname NOT LIKE 'pg_%'
     AND n.nspname <> 'public'
   ORDER BY 1, 2
   LIMIT 10
`;

export interface NativeSandboxProviderOptions {
  readonly config: ConnectionConfig;
  readonly password: string;
}

export interface NativeSandboxIdentity {
  readonly database: string;
  readonly user: string;
  readonly serverVersion: string;
}

export function nativeSandboxDescriptor(): SandboxProviderDescriptor {
  return {
    kind: 'native-postgres',
    engine: 'postgres',
    serverVersion: null,
    isolation: 'database-session',
    fidelity: {
      nativeServer: true,
      timeoutEnforcement: 'postgres',
      catalog: 'full',
      wireProtocol: 'postgres',
      gaps: [...NATIVE_GAPS],
    },
  };
}

/**
 * Experimental native PostgreSQL sandbox provider.
 *
 * It is intentionally not wired into `AgentServer`: a native sandbox requires a
 * separately provisioned, empty database and has not been exercised against a
 * native server in this environment. The conformance harness can opt in with
 * `SEQUELFLOW_NATIVE_PG_URL`.
 */
export class NativeSandboxProvider implements SandboxProvider {
  private readonly delegate: SessionSandboxProvider;

  constructor(private readonly options: NativeSandboxProviderOptions) {
    this.delegate = new SessionSandboxProvider({
      descriptor: nativeSandboxDescriptor(),
      createExecutor: () => this.createExecutor(),
    });
  }

  describe(): SandboxProviderDescriptor {
    return nativeSandboxDescriptor();
  }

  provision(artifact: SnapshotArtifact, limits?: Partial<SandboxLimits>): Promise<SandboxSession> {
    return this.delegate.provision(artifact, limits);
  }

  private async createExecutor(): Promise<PgExecutor> {
    const executor = await PgExecutor.connect(this.options.config, this.options.password);
    try {
      await assertDedicatedSandboxDatabase(executor, this.options.config.database);
      return executor;
    } catch (error) {
      await executor.close();
      throw error;
    }
  }
}

/**
 * Fail closed unless the endpoint is a writable, empty native database carrying
 * the sandbox prefix. This prevents a misconfigured URL from installing
 * snapshot DDL and capture triggers over an application database.
 */
export async function assertDedicatedSandboxDatabase(
  executor: SqlExecutor,
  expectedDatabase: string,
): Promise<NativeSandboxIdentity> {
  const info = await executor.query<{
    database: string;
    user: string;
    version: string;
    in_recovery: boolean;
  }>(
    `SELECT current_database() AS database,
            current_user AS "user",
            version() AS version,
            pg_is_in_recovery() AS in_recovery`,
  );
  const row = info.rows[0];
  if (!row) {
    throw new SandboxProviderError(
      'NATIVE_SANDBOX_UNVERIFIED',
      'The server did not return identity information for the native sandbox database.',
    );
  }
  if (row.database !== expectedDatabase) {
    throw new SandboxProviderError(
      'NATIVE_SANDBOX_DATABASE_MISMATCH',
      `The connection reached database "${row.database}", not the configured sandbox database "${expectedDatabase}".`,
    );
  }
  if (/PGlite/i.test(row.version)) {
    throw new SandboxProviderError(
      'NATIVE_SANDBOX_NOT_NATIVE',
      'The configured endpoint reports PGlite, not a native PostgreSQL server.',
    );
  }
  if (!row.database.startsWith(NATIVE_SANDBOX_DATABASE_PREFIX)) {
    throw new SandboxProviderError(
      'NATIVE_SANDBOX_NAME',
      `The native sandbox database must be named with the "${NATIVE_SANDBOX_DATABASE_PREFIX}" prefix.`,
    );
  }
  if (row.in_recovery) {
    throw new SandboxProviderError(
      'NATIVE_SANDBOX_NOT_WRITABLE',
      'The configured endpoint is a read-only standby and cannot host a sandbox.',
    );
  }

  const objects = await executor.query<{
    schema_name: string;
    object_name: string;
    kind: string;
  }>(NATIVE_EMPTY_DATABASE_CHECK_SQL);
  if (objects.rows.length > 0) {
    const sample = objects.rows
      .map((object) => `${object.schema_name}.${object.object_name} (${object.kind})`)
      .join(', ');
    throw new SandboxProviderError(
      'NATIVE_SANDBOX_NOT_EMPTY',
      `The native sandbox database already contains objects: ${sample}. Use a freshly created empty database.`,
    );
  }

  const privileges = await executor.query<{
    can_create_schema: boolean;
    can_create_public: boolean;
  }>(
    `SELECT has_database_privilege(current_database(), 'CREATE') AS can_create_schema,
            has_schema_privilege('public', 'CREATE') AS can_create_public`,
  );
  const privilegeRow = privileges.rows[0];
  if (privilegeRow?.can_create_schema !== true || privilegeRow.can_create_public !== true) {
    throw new SandboxProviderError(
      'NATIVE_SANDBOX_PRIVILEGES',
      'The sandbox role needs CREATE on the database and on the public schema.',
    );
  }

  return { database: row.database, user: row.user, serverVersion: row.version };
}
