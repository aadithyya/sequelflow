import type { SandboxProviderDescriptor } from '../../protocol/agent';
import type { SqlExecutor } from '../postgres/executor';
import type { SandboxProvider, SandboxSession } from './provider';
import type { SandboxLimits, SandboxStatement } from './sandbox-database';
import type { SnapshotArtifact } from './snapshot';
import { buildSnapshot } from './snapshot';

/**
 * Canonical conformance fixture. The suite's assertions are written against
 * these two tables and their seed rows, so every provider is measured with the
 * same schema, identity columns, foreign key, and serial sequence.
 */
export const CONFORMANCE_SEED_SQL = `
  CREATE SCHEMA app;
  CREATE TYPE app.order_state AS ENUM ('new', 'paid');
  CREATE DOMAIN app.positive_total AS numeric(12,2)
    CONSTRAINT positive_total_check CHECK (VALUE >= 0);
  CREATE TYPE app.order_tag AS (state app.order_state, label text);
  CREATE TABLE app.users (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text NOT NULL,
    email text UNIQUE
  );
  CREATE TABLE app.orders (
    id serial PRIMARY KEY,
    user_id integer NOT NULL REFERENCES app.users(id),
    total app.positive_total NOT NULL,
    state app.order_state NOT NULL DEFAULT 'new',
    tag app.order_tag
  );
  CREATE TABLE app.ledger (
    id bigint PRIMARY KEY,
    balance numeric NOT NULL,
    amounts numeric[] NOT NULL DEFAULT '{}'
  );
  INSERT INTO app.users(name,email) VALUES ('Ada','ada@example.com'), ('Grace','grace@example.com');
  INSERT INTO app.orders(user_id,total,tag) VALUES
    (1,10.00,ROW('paid','first')),
    (2,20.00,NULL);
  INSERT INTO app.ledger(id,balance,amounts) VALUES
    (9007199254740993,123456789012345678901234567890.123456789,
     ARRAY['123456789012345678901234567890.123456789', NULL]::numeric[]);
`;

export const CONFORMANCE_TABLES = ['app.ledger', 'app.orders', 'app.users'] as const;

export type ConformanceStatus = 'PASS' | 'FAIL';

export interface ConformanceCheckResult {
  readonly id: string;
  readonly description: string;
  readonly status: ConformanceStatus;
  readonly detail?: string;
}

export interface SandboxConformanceReport {
  readonly provider: SandboxProviderDescriptor;
  readonly artifactFingerprint: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly checks: readonly ConformanceCheckResult[];
  readonly passed: boolean;
}

export interface ConformanceOptions {
  /** Schema-qualified tables expected after provisioning, sorted. */
  readonly expectedTables?: readonly string[];
  readonly limits?: Partial<SandboxLimits>;
}

/**
 * Seed a source executor and snapshot it into a conformance artifact. The
 * caller owns the executor and should pass a disposable database.
 */
export async function buildConformanceArtifact(source: SqlExecutor): Promise<SnapshotArtifact> {
  await source.exec(CONFORMANCE_SEED_SQL);
  const version = await source.query<{ version: string }>('SELECT version() AS version');
  return buildSnapshot(
    source,
    { dataMode: 'all', acknowledgeFullData: true },
    {
      database: 'conformance',
      version: version.rows[0]?.version ?? 'unknown',
    },
  );
}

/**
 * Run the provider-agnostic conformance suite. Every assertion executes real
 * SQL through the provider; failures report the observed value, not a guess.
 */
export async function runSandboxConformance(
  provider: SandboxProvider,
  artifact: SnapshotArtifact,
  options: ConformanceOptions = {},
): Promise<SandboxConformanceReport> {
  const startedAt = new Date().toISOString();
  const checks: ConformanceCheckResult[] = [];
  let session: SandboxSession | undefined;

  const record = async (
    id: string,
    description: string,
    work: () => Promise<string | undefined>,
  ): Promise<void> => {
    try {
      const detail = await work();
      checks.push({ id, description, status: 'PASS', ...(detail ? { detail } : {}) });
    } catch (error) {
      checks.push({ id, description, status: 'FAIL', detail: errorMessage(error) });
    }
  };

  await record(
    'provision',
    'Provision the canonical artifact and match the source schema fingerprint',
    async () => {
      session = await provider.provision(artifact, options.limits);
      ensure(
        session.fingerprint === artifact.source.fingerprint,
        `sandbox fingerprint ${session.fingerprint} does not equal source ${artifact.source.fingerprint}`,
      );
      ensure(session.schemaMatchesSource, 'the provider reported a schema mismatch');
      ensure(
        session.descriptor.kind === provider.describe().kind,
        `session kind ${session.descriptor.kind} differs from provider ${provider.describe().kind}`,
      );
      ensure(
        typeof session.descriptor.serverVersion === 'string' &&
          session.descriptor.serverVersion.length > 0,
        'the provider did not report a server version',
      );
      const expected = [...(options.expectedTables ?? CONFORMANCE_TABLES)].sort();
      const actual = session.tables.map((table) => `${table.schema}.${table.name}`).sort();
      ensure(
        JSON.stringify(actual) === JSON.stringify(expected),
        `tables ${JSON.stringify(actual)} do not equal ${JSON.stringify(expected)}`,
      );
      return `${session.descriptor.engine}: ${session.descriptor.serverVersion}`;
    },
  );

  if (session) {
    const active = session;

    await record('read', 'Read seeded rows through a bounded cursor', async () => {
      const result = await active.execute(
        readStatement('SELECT id, name FROM app.users ORDER BY id'),
      );
      ensure(result.rowCount === 2, `expected 2 rows, received ${result.rowCount}`);
      ensure(
        result.rows.length === 2,
        `expected 2 materialized rows, received ${result.rows.length}`,
      );
      const names = result.rows.map((row) => String(row.name));
      ensure(
        names.length === 2 && names[0] === 'Ada' && names[1] === 'Grace',
        `unexpected rows ${JSON.stringify(names)}`,
      );
      return `rows=${JSON.stringify(names)}`;
    });

    await record('read-limit', 'Enforce the row limit and report truncation', async () => {
      const result = await active.execute(
        readStatement('SELECT id, name FROM app.users ORDER BY id', { maxRows: 1 }),
      );
      ensure(
        result.rows.length === 1,
        `expected 1 materialized row, received ${result.rows.length}`,
      );
      ensure(result.truncated, 'the result was not marked truncated');
      ensure(result.limitReached, 'the result did not report that its limit was reached');
      return `rows=1; fetched=${result.rowCount}`;
    });

    await record(
      'user-types',
      'Recreate enum, domain, and composite types and enforce a domain check',
      async () => {
        const result = await active.execute(
          readStatement(
            `SELECT 'paid'::app.order_state::text AS state,
                    (25.50)::app.positive_total::text AS total,
                    ROW('paid'::app.order_state, 'ok')::app.order_tag::text AS tag`,
          ),
        );
        const row = result.rows[0];
        ensure(row?.state === 'paid', `enum value round-trip failed: ${String(row?.state)}`);
        ensure(
          Number(row?.total) === 25.5,
          `domain value round-trip failed: ${String(row?.total)}`,
        );
        ensure(
          String(row?.tag).includes('paid') && String(row?.tag).includes('ok'),
          `composite value round-trip failed: ${String(row?.tag)}`,
        );
        await expectRejection(
          () => active.execute(readStatement('SELECT (-1)::app.positive_total')),
          'the recreated domain check did not reject a negative value',
        );
        return `state=paid; total=25.50; tag=${String(row?.tag)}`;
      },
    );

    await record(
      'exact-numeric',
      'Preserve bigint and numeric digits beyond 2^53 in reads and captures',
      async () => {
        const result = await active.execute(
          readStatement('SELECT id, balance, amounts FROM app.ledger WHERE id = 9007199254740993'),
        );
        ensure(result.rowCount === 1, `expected 1 ledger row, received ${result.rowCount}`);
        const row = result.rows[0];
        ensure(
          String(row?.id) === '9007199254740993',
          `bigint read was rounded: ${String(row?.id)}`,
        );
        ensure(
          String(row?.balance) === '123456789012345678901234567890.123456789',
          `numeric read was rounded: ${String(row?.balance)}`,
        );
        ensure(
          JSON.stringify(row?.amounts) ===
            JSON.stringify(['123456789012345678901234567890.123456789', null]),
          `numeric array read was rounded: ${JSON.stringify(row?.amounts)}`,
        );
        const update = await active.execute(
          mutationStatement(
            `UPDATE app.ledger
                SET balance = 1.000000000000000000000000000001,
                    amounts = ARRAY['9007199254740993.000000000000000001', NULL]::numeric[]
              WHERE id = 9007199254740993 RETURNING id`,
            'UpdateStmt',
          ),
        );
        const change = update.changes[0];
        ensure(
          String(change?.oldPrimaryKey?.id) === '9007199254740993',
          `oldPrimaryKey=${JSON.stringify(change?.oldPrimaryKey)}`,
        );
        ensure(
          String(change?.before?.balance) === '123456789012345678901234567890.123456789',
          `before-image was rounded: ${String(change?.before?.balance)}`,
        );
        ensure(
          String(change?.after?.balance) === '1.000000000000000000000000000001',
          `after-image was rounded: ${String(change?.after?.balance)}`,
        );
        ensure(
          JSON.stringify(change?.after?.amounts) ===
            JSON.stringify(['9007199254740993.000000000000000001', null]),
          `array after-image was rounded: ${JSON.stringify(change?.after?.amounts)}`,
        );
        return `id=${String(change?.oldPrimaryKey?.id)}; balance=${String(
          change?.after?.balance,
        )}; amounts=${JSON.stringify(change?.after?.amounts)}`;
      },
    );

    await record(
      'insert-capture',
      'Capture an inserted row and its generated identity',
      async () => {
        const result = await active.execute(
          mutationStatement(
            `INSERT INTO app.users (name, email)
           VALUES ('Conformance', 'conformance@example.test')
           RETURNING id, name`,
            'InsertStmt',
          ),
        );
        ensure(result.changeSummary.inserts === 1, 'exactly one INSERT change was not captured');
        const change = result.changes[0];
        ensure(change?.operation === 'INSERT', `expected INSERT, received ${change?.operation}`);
        ensure(
          change?.after?.name === 'Conformance',
          'the captured after-image is missing the row',
        );
        ensure(
          Number(change?.after?.id) === 3,
          `identity column did not advance to 3 (received ${String(change?.after?.id)})`,
        );
        return `id=${String(change?.after?.id)}; changeId=${change?.id ?? 'missing'}`;
      },
    );

    await record('update-capture', 'Capture a before-image and an after-image', async () => {
      const result = await active.execute(
        mutationStatement(
          `UPDATE app.users SET name = 'Conformance Updated'
           WHERE id = 3
           RETURNING id, name`,
          'UpdateStmt',
        ),
      );
      ensure(result.changeSummary.updates === 1, 'exactly one UPDATE change was not captured');
      const change = result.changes[0];
      ensure(change?.operation === 'UPDATE', `expected UPDATE, received ${change?.operation}`);
      ensure(change?.before?.name === 'Conformance', 'the before-image is missing or incorrect');
      ensure(
        change?.after?.name === 'Conformance Updated',
        'the after-image is missing or incorrect',
      );
      ensure(
        change?.changedColumns.includes('name') === true,
        `changedColumns=${JSON.stringify(change?.changedColumns)}`,
      );
      return `before=${String(change?.before?.name)}; after=${String(change?.after?.name)}`;
    });

    await record('delete-capture', 'Capture a deleted before-image and primary key', async () => {
      const result = await active.execute(
        mutationStatement(`DELETE FROM app.users WHERE id = 3 RETURNING id, name`, 'DeleteStmt'),
      );
      ensure(result.changeSummary.deletes === 1, 'exactly one DELETE change was not captured');
      const change = result.changes[0];
      ensure(change?.operation === 'DELETE', `expected DELETE, received ${change?.operation}`);
      ensure(change?.before?.name === 'Conformance Updated', 'the deleted before-image is missing');
      ensure(change?.after === null, 'a DELETE change unexpectedly carried an after-image');
      ensure(
        Number(change?.oldPrimaryKey?.id) === 3,
        `oldPrimaryKey=${JSON.stringify(change?.oldPrimaryKey)}`,
      );
      return `oldPrimaryKey=${JSON.stringify(change?.oldPrimaryKey)}`;
    });

    await record(
      'capture-limit',
      'Enforce the change-record cap inside the database trigger',
      async () => {
        const result = await active.execute(
          mutationStatement(
            `INSERT INTO app.users (name, email) VALUES
               ('Cap One', 'cap1@example.test'),
               ('Cap Two', 'cap2@example.test'),
               ('Cap Three', 'cap3@example.test')`,
            'InsertStmt',
            { maxChangeRecords: 1 },
          ),
        );
        ensure(result.rowCount === 3, `expected 3 affected rows, received ${result.rowCount}`);
        ensure(result.changesTruncated, 'the change set was not marked truncated');
        ensure(
          result.changes.length === 1,
          `expected exactly 1 captured change, received ${result.changes.length}`,
        );
        ensure(result.changeSummary.truncated, 'the change summary did not report truncation');
        ensure(
          result.warnings.some((warning) => warning.includes('first 1')),
          `warnings=${JSON.stringify(result.warnings)}`,
        );
        return `affected=3; captured=${result.changes.length}; truncated=true`;
      },
    );

    await record('sequence', 'Advance an owned serial sequence for a new row', async () => {
      const result = await active.execute(
        mutationStatement(
          `INSERT INTO app.orders (user_id, total)
           VALUES (1, 99.00)
           RETURNING id, total`,
          'InsertStmt',
        ),
      );
      ensure(result.changeSummary.inserts === 1, 'the order INSERT was not captured');
      const change = result.changes[0];
      ensure(
        Number(change?.after?.id) === 3,
        `serial sequence did not produce 3 (received ${String(change?.after?.id)})`,
      );
      ensure(
        Number(change?.after?.total) === 99,
        `unexpected total ${String(change?.after?.total)}`,
      );
      return `orders.id=${String(change?.after?.id)}`;
    });

    await record(
      'schema-mutation',
      'Detect a schema change and refresh table metadata',
      async () => {
        const result = await active.execute(
          mutationStatement(
            'CREATE TABLE app.conformance_extra (id integer PRIMARY KEY, note text)',
            'CreateStmt',
            undefined,
            true,
          ),
        );
        ensure(result.schemaChanged, 'the execution did not report a schema change');
        ensure(
          result.schemaFingerprintBefore !== result.schemaFingerprintAfter,
          'schema fingerprints before and after the DDL are identical',
        );
        const refreshed = await active.refresh();
        ensure(
          refreshed.tables.some(
            (table) => table.schema === 'app' && table.name === 'conformance_extra',
          ),
          'refresh did not report the new table',
        );
        return `fingerprint ${String(result.schemaFingerprintBefore).slice(0, 12)} -> ${String(
          result.schemaFingerprintAfter,
        ).slice(0, 12)}`;
      },
    );
  }

  await record('close', 'Close the session and reject further statements', async () => {
    if (!session) return 'No session was provisioned.';
    const active = session;
    await active.close();
    await expectRejection(
      () => active.execute(readStatement('SELECT 1')),
      'the closed session still executed a statement',
    );
    return 'closed; post-close statement rejected';
  });

  const finishedAt = new Date().toISOString();
  return {
    provider: session?.descriptor ?? provider.describe(),
    artifactFingerprint: artifact.source.fingerprint,
    startedAt,
    finishedAt,
    checks,
    passed: checks.every((check) => check.status === 'PASS'),
  };
}

function readStatement(sql: string, limits?: Partial<SandboxLimits>): SandboxStatement {
  return {
    contextId: 'conformance',
    sql,
    params: [],
    statementType: 'SelectStmt',
    readOnly: true,
    schemaMutation: false,
    ...(limits ? { limits } : {}),
  };
}

function mutationStatement(
  sql: string,
  statementType: string,
  limits?: Partial<SandboxLimits>,
  schemaMutation = false,
): SandboxStatement {
  return {
    contextId: 'conformance',
    sql,
    params: [],
    statementType,
    readOnly: false,
    schemaMutation,
    ...(limits ? { limits } : {}),
  };
}

async function expectRejection(work: () => Promise<unknown>, message: string): Promise<void> {
  let rejected = false;
  try {
    await work();
  } catch {
    rejected = true;
  }
  ensure(rejected, message);
}

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
