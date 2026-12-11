import { afterEach, describe, expect, it } from 'vitest';
import { PGliteExecutor } from '../src/agent/postgres/pglite-executor';
import { introspectSchema } from '../src/agent/postgres/introspect';
import { buildSnapshot } from '../src/agent/sandbox/snapshot';
import { SandboxDatabase } from '../src/agent/sandbox/sandbox-database';
import { buildPromotionPlan } from '../src/agent/promotion/plan';
import { applyPromotion } from '../src/agent/promotion/apply';
import type { SqlExecutor, SqlTransaction } from '../src/agent/postgres/executor';
import { CommitOutcomeUnknownError } from '../src/agent/postgres/executor';
import { isDefinitelyRolledBack } from '../src/agent/postgres/pg-executor';
import type { ChangeRecord } from '../src/core/changes/types';

const open: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (open.length > 0) {
    const close = open.pop();
    if (close) await close();
  }
});

async function database(sql: string): Promise<PGliteExecutor> {
  const executor = await PGliteExecutor.create();
  open.push(() => executor.close());
  await executor.exec(sql);
  return executor;
}

async function sandboxFrom(
  source: PGliteExecutor,
  options: { dataMode?: 'none' | 'all'; tables?: string[] } = {},
): Promise<{ sandbox: SandboxDatabase; executor: PGliteExecutor; sourceFingerprint: string }> {
  const snapshot = await buildSnapshot(
    source,
    options.dataMode === 'all'
      ? { dataMode: 'all', acknowledgeFullData: true }
      : { dataMode: 'none', tables: options.tables },
    { database: 'source', version: 'test' },
  );
  const executor = await PGliteExecutor.create();
  open.push(() => executor.close());
  const sandbox = await SandboxDatabase.provision(executor, snapshot);
  open.push(() => sandbox.close());
  return { sandbox, executor, sourceFingerprint: snapshot.source.fingerprint };
}

describe('commit outcome classification', () => {
  it('does not treat Node socket errors as server-confirmed rollbacks', () => {
    expect(isDefinitelyRolledBack({ code: 'EPIPE', message: 'write EPIPE' })).toBe(false);
    expect(isDefinitelyRolledBack({ code: 'ECONNRESET', message: 'socket hang up' })).toBe(false);
  });

  it('classifies PostgreSQL server errors conservatively', () => {
    expect(
      isDefinitelyRolledBack({ code: '23505', severity: 'ERROR', message: 'duplicate key' }),
    ).toBe(true);
    expect(isDefinitelyRolledBack({ code: '08006', severity: 'ERROR' })).toBe(false);
    expect(isDefinitelyRolledBack({ code: '57P01', severity: 'FATAL' })).toBe(false);
    expect(isDefinitelyRolledBack({ code: 'XX000', message: 'no severity' })).toBe(false);
  });
});

describe('trigger identity and detection', () => {
  it('detects a user trigger named like a SequelFlow trigger', async () => {
    const source = await database(`
      CREATE SCHEMA app;
      CREATE TABLE app.items (id integer PRIMARY KEY, value text NOT NULL);
      CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER sequelflow_custom BEFORE INSERT ON app.items
        FOR EACH ROW EXECUTE FUNCTION app.touch();
    `);
    const info = await introspectSchema(source);
    const table = info.tables.find((candidate) => candidate.name === 'items');
    expect(table?.userTriggerCount).toBe(1);
    expect(table?.triggers[0]).toMatchObject({
      name: 'sequelflow_custom',
      functionSchema: 'app',
      functionName: 'touch',
      enabled: 'origin',
    });
  });

  it('does not count its own capture trigger as a user trigger', async () => {
    const source = await database(`
      CREATE SCHEMA app;
      CREATE TABLE app.items (id integer PRIMARY KEY, value text NOT NULL);
      INSERT INTO app.items VALUES (1, 'one');
    `);
    const { executor } = await sandboxFrom(source);
    const raw = await executor.query<{ count: string }>(`
      SELECT count(*)::text AS count
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'app' AND t.tgname = 'sequelflow_capture'
    `);
    expect(raw.rows[0]?.count).toBe('1');
    const info = await introspectSchema(executor);
    const table = info.tables.find((candidate) => candidate.name === 'items');
    expect(table?.userTriggerCount).toBe(0);
    expect(table?.triggers).toEqual([]);
  });
});

describe('canonical schema fingerprints', () => {
  it('changes when a trigger is added, altered, or disabled', async () => {
    const source = await database(`
      CREATE SCHEMA app;
      CREATE TABLE app.items (id integer PRIMARY KEY, value text);
      CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RETURN NEW;
      END;
      $$;
    `);
    const before = (await introspectSchema(source)).fingerprint;

    await source.exec(`
      CREATE TRIGGER sequelflow_custom BEFORE INSERT ON app.items
        FOR EACH ROW EXECUTE FUNCTION app.touch();
    `);
    const withTrigger = (await introspectSchema(source)).fingerprint;
    expect(withTrigger).not.toBe(before);

    await source.exec('ALTER TABLE app.items DISABLE TRIGGER sequelflow_custom');
    const disabled = (await introspectSchema(source)).fingerprint;
    expect(disabled).not.toBe(withTrigger);

    await source.exec(`
      CREATE OR REPLACE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RETURN OLD;
      END;
      $$;
    `);
    const replaced = (await introspectSchema(source)).fingerprint;
    expect(replaced).not.toBe(disabled);
  });

  it('changes when RLS, a policy, or a rule changes', async () => {
    const source = await database(`
      CREATE SCHEMA app;
      CREATE TABLE app.items (id integer PRIMARY KEY, value text);
    `);
    const base = (await introspectSchema(source)).fingerprint;

    await source.exec('ALTER TABLE app.items ENABLE ROW LEVEL SECURITY');
    const rls = (await introspectSchema(source)).fingerprint;
    expect(rls).not.toBe(base);

    await source.exec('CREATE POLICY item_read ON app.items FOR SELECT USING (true)');
    const policy = (await introspectSchema(source)).fingerprint;
    expect(policy).not.toBe(rls);

    await source.exec(`
      CREATE RULE item_no_delete AS ON DELETE TO app.items DO INSTEAD NOTHING;
    `);
    const rule = (await introspectSchema(source)).fingerprint;
    expect(rule).not.toBe(policy);
  });

  it('changes when a view or user function changes', async () => {
    const source = await database(`
      CREATE SCHEMA app;
      CREATE TABLE app.items (id integer PRIMARY KEY, value text);
    `);
    const base = (await introspectSchema(source)).fingerprint;

    await source.exec('CREATE VIEW app.item_view AS SELECT id, value FROM app.items');
    const view = (await introspectSchema(source)).fingerprint;
    expect(view).not.toBe(base);

    await source.exec(`CREATE FUNCTION app.answer() RETURNS integer LANGUAGE sql AS 'SELECT 1';`);
    const fn = (await introspectSchema(source)).fingerprint;
    expect(fn).not.toBe(view);

    await source.exec(
      `CREATE OR REPLACE FUNCTION app.answer() RETURNS integer LANGUAGE sql AS 'SELECT 2';`,
    );
    const replaced = (await introspectSchema(source)).fingerprint;
    expect(replaced).not.toBe(fn);
  });

  it('changes when a user-defined type changes', async () => {
    const source = await database(`
      CREATE SCHEMA app;
      CREATE TYPE app.status AS ENUM ('new');
      CREATE DOMAIN app.positive AS integer CHECK (VALUE > 0);
      CREATE TYPE app.item AS (id integer, state app.status);
      CREATE TABLE app.items (
        id integer PRIMARY KEY,
        state app.status,
        score app.positive,
        item app.item
      );
    `);
    const base = (await introspectSchema(source)).fingerprint;

    await source.exec(`ALTER TYPE app.status ADD VALUE 'done'`);
    const enumChanged = (await introspectSchema(source)).fingerprint;
    expect(enumChanged).not.toBe(base);

    await source.exec(`ALTER TYPE app.item ADD ATTRIBUTE note text`);
    const compositeChanged = (await introspectSchema(source)).fingerprint;
    expect(compositeChanged).not.toBe(enumChanged);

    await source.exec(`
      ALTER DOMAIN app.positive DROP CONSTRAINT positive_check;
      ALTER DOMAIN app.positive ADD CONSTRAINT positive_check CHECK (VALUE > 10);
    `);
    const domainChanged = (await introspectSchema(source)).fingerprint;
    expect(domainChanged).not.toBe(compositeChanged);
  });
});

describe('bounded snapshot retrieval', () => {
  it('streams with a cursor without a COUNT query or unbounded SELECT', async () => {
    const inner = await database(`
      CREATE SCHEMA app;
      CREATE TABLE app.items (id integer PRIMARY KEY, value text);
      INSERT INTO app.items VALUES (1, 'one'), (2, 'two'), (3, 'three');
    `);
    const statements: string[] = [];
    const recording: SqlExecutor = {
      query: (sql, params) => inner.query(sql, params),
      exec: (sql) => inner.exec(sql),
      transaction: <T>(
        callback: (tx: SqlTransaction) => Promise<T>,
        options?: Parameters<SqlExecutor['transaction']>[1],
      ) =>
        inner.transaction((tx) => {
          const wrapped: SqlTransaction = {
            query: (sql, params) => {
              statements.push(sql);
              return tx.query(sql, params);
            },
            exec: (sql) => tx.exec(sql),
          };
          return callback(wrapped);
        }, options),
      close: () => inner.close(),
    };

    const snapshot = await buildSnapshot(
      recording,
      { dataMode: 'all', acknowledgeFullData: true },
      { database: 'source', version: 'test' },
    );
    expect(snapshot.rowCount).toBe(3);
    expect(snapshot.consistency).toBe('repeatable-read-read-only');
    expect(statements.some((sql) => /count\s*\(/i.test(sql))).toBe(false);
    expect(statements.some((sql) => /FETCH FORWARD/i.test(sql))).toBe(true);
    expect(statements.some((sql) => /DECLARE sequelflow_snapshot_rows/i.test(sql))).toBe(true);
  });

  it('marks the snapshot partial instead of buffering more rows than the configured limit', async () => {
    const source = await database(`
      CREATE SCHEMA app;
      CREATE TABLE app.items (id integer PRIMARY KEY, value text);
      INSERT INTO app.items VALUES (1, 'one'), (2, 'two'), (3, 'three');
    `);
    const snapshot = await buildSnapshot(
      source,
      { dataMode: 'all', acknowledgeFullData: true, maxRows: 2 },
      { database: 'source', version: 'test' },
    );
    expect(snapshot.partial).toBe(true);
    expect(snapshot.rowCount).toBe(2);
    expect(snapshot.partialReasons.join(' ')).toMatch(/row limit/i);
    expect(snapshot.warnings.join(' ')).toMatch(/partial/i);
  });

  it('skips and flags individual rows over the per-row byte limit', async () => {
    const source = await database(`
      CREATE SCHEMA app;
      CREATE TABLE app.items (id integer PRIMARY KEY, value text);
      INSERT INTO app.items VALUES (1, repeat('x', 4096));
    `);
    const snapshot = await buildSnapshot(
      source,
      { dataMode: 'all', acknowledgeFullData: true, maxRowBytes: 1024 },
      { database: 'source', version: 'test' },
    );
    expect(snapshot.partial).toBe(true);
    expect(snapshot.rowCount).toBe(0);
    expect(snapshot.partialReasons.join(' ')).toMatch(/per-row limit/i);
  });
});

describe('change-capture limits', () => {
  it('enforces the limit inside the capture trigger and marks the set truncated', async () => {
    const source = await database(`
      CREATE SCHEMA app;
      CREATE TABLE app.items (id integer PRIMARY KEY, value text NOT NULL);
      INSERT INTO app.items VALUES (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd'), (5, 'e');
    `);
    const { sandbox, executor } = await sandboxFrom(source, { dataMode: 'all' });
    const result = await sandbox.execute({
      contextId: 'ctx',
      sql: "UPDATE app.items SET value = value || '!'",
      statementType: 'UpdateStmt',
      readOnly: false,
      schemaMutation: false,
      limits: { maxChangeRecords: 2 },
    });
    expect(result.changes).toHaveLength(2);
    expect(result.changesTruncated).toBe(true);
    expect(result.warnings.join(' ')).toMatch(/Promotion is disabled/i);

    const log = await executor.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM sequelflow_internal.change_log',
    );
    expect(log.rows[0]?.count).toBe('0');
  });

  it('increments the counter even when the audit table stays bounded', async () => {
    const source = await database(`
      CREATE SCHEMA app;
      CREATE TABLE app.items (id integer PRIMARY KEY, value text NOT NULL);
      INSERT INTO app.items VALUES (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd'), (5, 'e');
    `);
    const { sandbox, executor } = await sandboxFrom(source, { dataMode: 'all' });
    const result = await sandbox.execute({
      contextId: 'ctx',
      sql: 'DELETE FROM app.items WHERE id <= 5',
      statementType: 'DeleteStmt',
      readOnly: false,
      schemaMutation: false,
      limits: { maxChangeRecords: 3 },
    });
    expect(result.changes).toHaveLength(3);
    expect(result.changesTruncated).toBe(true);
    const log = await executor.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM sequelflow_internal.change_log',
    );
    expect(log.rows[0]?.count).toBe('0');
    expect(result.changes.every((change) => change.operation === 'DELETE')).toBe(true);
  });

  it('enforces the change byte budget inside the capture trigger', async () => {
    const source = await database(`
      CREATE SCHEMA app;
      CREATE TABLE app.docs (id integer PRIMARY KEY, body text NOT NULL);
    `);
    const { sandbox, executor } = await sandboxFrom(source, { dataMode: 'none' });
    const result = await sandbox.execute({
      contextId: 'ctx',
      sql: `INSERT INTO app.docs(id, body)
            SELECT g, repeat('x', 4000) FROM generate_series(1, 10) AS g`,
      statementType: 'InsertStmt',
      readOnly: false,
      schemaMutation: false,
      limits: { maxChangeBytes: 16 * 1024 },
    });
    expect(result.rowCount).toBe(10);
    expect(result.changesTruncated).toBe(true);
    // Each 4 KB after image plus its envelope exceeds a quarter of the budget,
    // so only the first few records can be captured before the trigger stops.
    expect(result.changes.length).toBeGreaterThan(0);
    expect(result.changes.length).toBeLessThan(10);
    expect(result.warnings.join(' ')).toMatch(/exceeded the 16384-byte change limit/i);
    const log = await executor.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM sequelflow_internal.change_log',
    );
    expect(log.rows[0]?.count).toBe('0');
  });

  it('stops recording inside the capture trigger once the byte budget is spent', async () => {
    const source = await database(`
      CREATE SCHEMA app;
      CREATE TABLE app.docs (id integer PRIMARY KEY, body text NOT NULL);
    `);
    const { executor } = await sandboxFrom(source, { dataMode: 'none' });

    // Drive the trigger directly so the audit table is still intact when it is
    // inspected. `sandbox.execute` deletes the transaction-local audit rows
    // before returning, which hides where the cap was applied.
    const probe = await executor.transaction(async (tx) => {
      await tx.query("SELECT set_config('sequelflow.change_set_id', 'cs_probe', true)");
      await tx.query("SELECT set_config('sequelflow.max_change_records', '5000', true)");
      await tx.query("SELECT set_config('sequelflow.max_change_bytes', '16384', true)");
      await tx.exec(`INSERT INTO app.docs(id, body)
        SELECT g, repeat('x', 4000) FROM generate_series(1, 10) AS g`);
      const counters = await tx.query<{
        change_count: string;
        change_bytes: string;
        truncated: boolean;
      }>(
        `SELECT change_count::text AS change_count,
                change_bytes::text AS change_bytes,
                truncated
         FROM sequelflow_internal.change_set_state
         WHERE change_set_id = 'cs_probe'`,
      );
      const recorded = await tx.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM sequelflow_internal.change_log
         WHERE change_set_id = 'cs_probe'`,
      );
      return { counters: counters.rows[0], recorded: Number(recorded.rows[0]?.count) };
    });

    expect(probe.counters?.truncated).toBe(true);
    expect(probe.recorded).toBeGreaterThan(0);
    expect(probe.recorded).toBeLessThan(10);
    // The record that crossed the budget is counted but not stored, and once
    // the set is truncated the trigger stops doing per-row counter work.
    expect(Number(probe.counters?.change_count)).toBe(probe.recorded + 1);
    expect(Number(probe.counters?.change_bytes)).toBeGreaterThan(16384);
  });
});

interface PromotionFixture {
  sandbox: SandboxDatabase;
  target: PGliteExecutor;
  sourceFingerprint: string;
  targetFingerprint: string;
  tables: Awaited<ReturnType<typeof introspectSchema>>['tables'];
  sequences: Awaited<ReturnType<typeof introspectSchema>>['sequences'];
  userTypes: Awaited<ReturnType<typeof introspectSchema>>['userTypes'];
}

async function promotionFixture(sql: string): Promise<PromotionFixture> {
  const source = await database(sql);
  const snapshot = await buildSnapshot(
    source,
    { dataMode: 'all', acknowledgeFullData: true },
    { database: 'source', version: 'test' },
  );
  const sandboxExecutor = await PGliteExecutor.create();
  open.push(() => sandboxExecutor.close());
  const sandbox = await SandboxDatabase.provision(sandboxExecutor, snapshot);
  open.push(() => sandbox.close());

  const target = await PGliteExecutor.create();
  open.push(() => target.close());
  const targetSandbox = await SandboxDatabase.provision(target, snapshot);
  open.push(() => targetSandbox.close());
  const info = await introspectSchema(target);
  return {
    sandbox,
    target,
    sourceFingerprint: snapshot.source.fingerprint,
    targetFingerprint: info.fingerprint,
    tables: info.tables,
    sequences: info.sequences,
    userTypes: info.userTypes,
  };
}

function plan(
  fixture: PromotionFixture,
  changes: readonly ChangeRecord[],
  overrides: Partial<Parameters<typeof buildPromotionPlan>[0]> = {},
) {
  return buildPromotionPlan({
    sandboxId: 'sbx_test',
    sourceFingerprint: fixture.sourceFingerprint,
    targetFingerprint: fixture.targetFingerprint,
    tables: fixture.tables,
    sequences: fixture.sequences,
    userTypes: fixture.userTypes,
    changes,
    changeSetTruncated: false,
    schemaChanged: false,
    executionPromotable: true,
    ...overrides,
  });
}

describe('promotion integrity', () => {
  it('rejects expired plans', async () => {
    const fixture = await promotionFixture(`
      CREATE SCHEMA app;
      CREATE TABLE app.items (id integer PRIMARY KEY, value text NOT NULL);
      INSERT INTO app.items VALUES (1, 'one');
    `);
    const change = await fixture.sandbox.execute({
      contextId: 'ctx',
      sql: "UPDATE app.items SET value = 'two' WHERE id = 1",
      statementType: 'UpdateStmt',
      readOnly: false,
      schemaMutation: false,
    });
    const expired = plan(fixture, change.changes, { ttlMs: -1_000 });
    await expect(
      applyPromotion(fixture.target, expired, { confirmPlanId: expired.id }),
    ).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });
  });

  it('rejects tampered plans', async () => {
    const fixture = await promotionFixture(`
      CREATE SCHEMA app;
      CREATE TABLE app.items (id integer PRIMARY KEY, value text NOT NULL);
      INSERT INTO app.items VALUES (1, 'one');
    `);
    const change = await fixture.sandbox.execute({
      contextId: 'ctx',
      sql: "UPDATE app.items SET value = 'two' WHERE id = 1",
      statementType: 'UpdateStmt',
      readOnly: false,
      schemaMutation: false,
    });
    const original = plan(fixture, change.changes);
    const tampered = {
      ...original,
      steps: original.steps.map((step) => ({ ...step, sql: `${step.sql} OR true` })),
    };
    await expect(
      applyPromotion(fixture.target, tampered, { confirmPlanId: tampered.id }),
    ).rejects.toMatchObject({ code: 'PLAN_CORRUPT' });
  });

  it('binds a plan to the reviewed target identity', async () => {
    const fixture = await promotionFixture(`
      CREATE SCHEMA app;
      CREATE TABLE app.items (id integer PRIMARY KEY, value text NOT NULL);
      INSERT INTO app.items VALUES (1, 'one');
    `);
    const change = await fixture.sandbox.execute({
      contextId: 'ctx',
      sql: "UPDATE app.items SET value = 'two' WHERE id = 1",
      statementType: 'UpdateStmt',
      readOnly: false,
      schemaMutation: false,
    });
    const bound = plan(fixture, change.changes, { targetIdentity: 'target-a' });
    await expect(
      applyPromotion(
        fixture.target,
        bound,
        { confirmPlanId: bound.id },
        { targetIdentity: 'target-b' },
      ),
    ).rejects.toMatchObject({ code: 'PLAN_TARGET_MISMATCH' });
  });

  it('surfaces an unknown commit outcome instead of reporting success', async () => {
    const fixture = await promotionFixture(`
      CREATE SCHEMA app;
      CREATE TABLE app.items (id integer PRIMARY KEY, value text NOT NULL);
      INSERT INTO app.items VALUES (1, 'one');
    `);
    const change = await fixture.sandbox.execute({
      contextId: 'ctx',
      sql: "UPDATE app.items SET value = 'two' WHERE id = 1",
      statementType: 'UpdateStmt',
      readOnly: false,
      schemaMutation: false,
    });
    const planned = plan(fixture, change.changes);
    const unknown: SqlExecutor = {
      query: (sql, params) => fixture.target.query(sql, params),
      exec: (sql) => fixture.target.exec(sql),
      transaction: async () => {
        throw new CommitOutcomeUnknownError('connection lost during COMMIT');
      },
      close: () => fixture.target.close(),
    };
    await expect(
      applyPromotion(unknown, planned, { confirmPlanId: planned.id }),
    ).rejects.toMatchObject({ code: 'COMMIT_OUTCOME_UNKNOWN' });
  });

  it('advances an uninitialized target sequence without reading last_value directly', async () => {
    const fixture = await promotionFixture(`
      CREATE SCHEMA app;
      CREATE SEQUENCE app.items_id_seq;
      CREATE TABLE app.items (id integer PRIMARY KEY DEFAULT nextval('app.items_id_seq'), value text NOT NULL);
      ALTER SEQUENCE app.items_id_seq OWNED BY app.items.id;
    `);
    const change = await fixture.sandbox.execute({
      contextId: 'ctx',
      sql: "INSERT INTO app.items(id, value) VALUES (5, 'five')",
      statementType: 'InsertStmt',
      readOnly: false,
      schemaMutation: false,
    });
    const planned = plan(fixture, change.changes);
    expect(planned.blockers).toEqual([]);
    await applyPromotion(fixture.target, planned, { confirmPlanId: planned.id });

    const rows = await fixture.target.query<{ value: string | null }>(
      `SELECT pg_sequence_last_value('app.items_id_seq'::regclass)::text AS value`,
    );
    expect(rows.rows[0]?.value).toBe('5');
  });

  it('blocks inserts into a cycling sequence', async () => {
    const fixture = await promotionFixture(`
      CREATE SCHEMA app;
      CREATE SEQUENCE app.items_id_seq CYCLE;
      CREATE TABLE app.items (id integer PRIMARY KEY DEFAULT nextval('app.items_id_seq'), value text);
      ALTER SEQUENCE app.items_id_seq OWNED BY app.items.id;
      INSERT INTO app.items(value) VALUES ('one');
    `);
    const change = await fixture.sandbox.execute({
      contextId: 'ctx',
      sql: "INSERT INTO app.items(value) VALUES ('two')",
      statementType: 'InsertStmt',
      readOnly: false,
      schemaMutation: false,
    });
    const planned = plan(fixture, change.changes);
    expect(planned.eligible).toBe(false);
    expect(planned.blockers.join(' ')).toMatch(/cycling sequence/i);
  });

  it('blocks inserts into an unowned sequence', async () => {
    const fixture = await promotionFixture(`
      CREATE SCHEMA app;
      CREATE SEQUENCE app.external_seq;
      CREATE TABLE app.items (id integer PRIMARY KEY DEFAULT nextval('app.external_seq'), value text);
      INSERT INTO app.items(value) VALUES ('one');
    `);
    const change = await fixture.sandbox.execute({
      contextId: 'ctx',
      sql: "INSERT INTO app.items(value) VALUES ('two')",
      statementType: 'InsertStmt',
      readOnly: false,
      schemaMutation: false,
    });
    const planned = plan(fixture, change.changes);
    expect(planned.eligible).toBe(false);
    expect(planned.blockers.join(' ')).toMatch(/not owned/i);
  });

  it('fails closed when sequence metadata is missing', async () => {
    const fixture = await promotionFixture(`
      CREATE SCHEMA app;
      CREATE SEQUENCE app.items_id_seq;
      CREATE TABLE app.items (id integer PRIMARY KEY DEFAULT nextval('app.items_id_seq'), value text NOT NULL);
      ALTER SEQUENCE app.items_id_seq OWNED BY app.items.id;
    `);
    const change = await fixture.sandbox.execute({
      contextId: 'ctx',
      sql: "INSERT INTO app.items(value) VALUES ('one')",
      statementType: 'InsertStmt',
      readOnly: false,
      schemaMutation: false,
    });
    const planned = plan(fixture, change.changes, {
      sequences: undefined as unknown as readonly [],
    });
    expect(planned.eligible).toBe(false);
    expect(planned.blockers.join(' ')).toMatch(/not owned/i);
  });

  it('fails closed when a table contains a composite column', async () => {
    const fixture = await promotionFixture(`
      CREATE SCHEMA app;
      CREATE TYPE app.contact AS (label text, address text);
      CREATE TABLE app.items (id integer PRIMARY KEY, value text, contact app.contact);
      INSERT INTO app.items VALUES (1, 'one', ROW('primary', 'one@example.test'));
    `);
    const change = await fixture.sandbox.execute({
      contextId: 'ctx',
      sql: "UPDATE app.items SET value = 'two' WHERE id = 1",
      statementType: 'UpdateStmt',
      readOnly: false,
      schemaMutation: false,
    });
    const planned = plan(fixture, change.changes);
    expect(planned.eligible).toBe(false);
    expect(planned.steps).toEqual([]);
    expect(planned.blockers.join(' ')).toMatch(/composite column/i);
  });
});
