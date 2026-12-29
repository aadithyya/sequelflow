import { afterAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { buildPromotionPlan } from '../src/agent/promotion/plan';
import { applyPromotion, PromotionError } from '../src/agent/promotion/apply';
import { FilePromotionLedger } from '../src/agent/promotion/ledger';
import type { PromotionPlan } from '../src/agent/promotion/types';
import { introspectSchema } from '../src/agent/postgres/introspect';
import { buildSnapshot } from '../src/agent/sandbox/snapshot';
import { assertDedicatedSandboxDatabase } from '../src/agent/sandbox/native-provider';
import { SandboxProviderError } from '../src/agent/sandbox/provider';
import type { ChangeRecord } from '../src/core/changes/types';
import {
  connectNative,
  dropNativeDatabase,
  nativeUrl,
  resetNativeDatabase,
} from './native-helpers';

const enabled = nativeUrl() !== undefined;

if (process.env.SEQUELFLOW_REQUIRE_NATIVE === '1' && !enabled) {
  throw new Error(
    'SEQUELFLOW_REQUIRE_NATIVE=1 requires SEQUELFLOW_NATIVE_PG_URL; the native suite would otherwise be skipped.',
  );
}

const created = new Set<string>();

async function fresh(name: string): Promise<void> {
  await resetNativeDatabase(name);
  created.add(name);
}

afterAll(async () => {
  for (const database of created) await dropNativeDatabase(database);
});

describe.skipIf(!enabled)('native PostgreSQL integration', () => {
  it('refuses a database that is not an empty, dedicated sandbox target', async () => {
    const database = 'sequelflow_sandbox_m17_guard';
    await fresh(database);
    const executor = await connectNative(database);
    try {
      // A different configured name is a mismatch even before object checks.
      await expect(
        assertDedicatedSandboxDatabase(executor, 'sequelflow_sandbox_m17_other'),
      ).rejects.toMatchObject({ code: 'NATIVE_SANDBOX_DATABASE_MISMATCH' });
      // The maintenance database cannot be used as a sandbox.
      const maintenance = await connectNative('postgres');
      try {
        await expect(assertDedicatedSandboxDatabase(maintenance, 'postgres')).rejects.toMatchObject(
          {
            code: 'NATIVE_SANDBOX_NAME',
          },
        );
      } finally {
        await maintenance.close();
      }
      await executor.exec('CREATE TABLE existing (id integer PRIMARY KEY)');
      await expect(assertDedicatedSandboxDatabase(executor, database)).rejects.toMatchObject({
        code: 'NATIVE_SANDBOX_NOT_EMPTY',
      });
    } finally {
      await executor.close();
    }
    expect(SandboxProviderError).toBeDefined();
  });

  it('introspects native PostgreSQL objects and reports what it cannot copy', async () => {
    const database = 'sequelflow_sandbox_m17_introspect';
    await fresh(database);
    const executor = await connectNative(database);
    try {
      await executor.exec(`
        CREATE SCHEMA app;
        CREATE TYPE app.state AS ENUM ('new', 'paid');
        CREATE DOMAIN app.positive AS numeric(12,2) CHECK (VALUE >= 0);
        CREATE TYPE app.tag AS (state app.state, label text);
        CREATE TABLE app.users (
          id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          email text UNIQUE,
          name text CONSTRAINT name_len CHECK (length(name) > 1)
        );
        CREATE TABLE app.orders (
          id serial PRIMARY KEY,
          user_id integer NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
          total app.positive NOT NULL DEFAULT 0,
          state app.state DEFAULT 'new',
          tag app.tag,
          doubled integer GENERATED ALWAYS AS (user_id * 2) STORED
        );
        CREATE INDEX orders_state_idx ON app.orders(state);
        CREATE VIEW app.user_totals AS
          SELECT user_id, sum(total) AS total FROM app.orders GROUP BY user_id;
        CREATE MATERIALIZED VIEW app.order_count AS SELECT count(*) AS n FROM app.orders;
        CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW.name := NEW.name; RETURN NEW; END $$;
        CREATE TRIGGER users_touch BEFORE UPDATE ON app.users
          FOR EACH ROW EXECUTE FUNCTION app.touch();
        CREATE TABLE app.audited (id integer PRIMARY KEY, note text);
        CREATE RULE audited_no_delete AS ON DELETE TO app.audited DO INSTEAD NOTHING;
        CREATE TABLE app.secret (id integer PRIMARY KEY, owner text);
        ALTER TABLE app.secret ENABLE ROW LEVEL SECURITY;
        ALTER TABLE app.secret FORCE ROW LEVEL SECURITY;
        CREATE POLICY secret_owner ON app.secret FOR SELECT USING (owner = current_user);
        CREATE TABLE app.parts (id integer, at date) PARTITION BY RANGE (at);
        CREATE TABLE app.parts_2026 PARTITION OF app.parts
          FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
        CREATE PROCEDURE app.noop() LANGUAGE sql AS $$ SELECT 1 $$;
      `);

      const schema = await introspectSchema(executor);
      expect(schema.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(schema.schemas).toContain('app');

      const users = schema.tables.find((table) => table.schema === 'app' && table.name === 'users');
      expect(users).toBeDefined();
      expect(users?.primaryKey).toEqual(['id']);
      expect(users?.columns.find((column) => column.name === 'id')?.identity).toBe('always');
      expect(users?.constraints.some((constraint) => constraint.kind === 'unique')).toBe(true);
      expect(users?.constraints.some((constraint) => constraint.kind === 'check')).toBe(true);
      expect(users?.userTriggerCount).toBe(1);
      expect(users?.triggers[0]?.functionName).toBe('touch');

      const orders = schema.tables.find(
        (table) => table.schema === 'app' && table.name === 'orders',
      );
      expect(orders?.constraints.some((constraint) => constraint.kind === 'foreign-key')).toBe(
        true,
      );
      expect(orders?.columns.find((column) => column.name === 'doubled')?.generated).toBe(true);
      expect(orders?.indexes.some((index) => index.name === 'orders_state_idx')).toBe(true);
      expect(
        schema.sequences.find(
          (sequence) =>
            sequence.ownedBySchema === 'app' &&
            sequence.ownedByTable === 'orders' &&
            sequence.ownedByColumn === 'id',
        ),
      ).toBeDefined();

      const secret = schema.tables.find(
        (table) => table.schema === 'app' && table.name === 'secret',
      );
      expect(secret?.rowSecurityEnabled).toBe(true);
      expect(secret?.rowSecurityForced).toBe(true);
      expect(secret?.policies[0]?.name).toBe('secret_owner');

      const audited = schema.tables.find(
        (table) => table.schema === 'app' && table.name === 'audited',
      );
      expect(audited?.userRuleCount).toBe(1);

      expect(schema.relations.map((relation) => `${relation.schema}.${relation.name}`)).toEqual(
        expect.arrayContaining(['app.user_totals', 'app.order_count', 'app.parts']),
      );
      expect(schema.userTypes.map((type) => `${type.schema}.${type.name}`)).toEqual(
        expect.arrayContaining(['app.state', 'app.positive', 'app.tag']),
      );
      expect(schema.functions.map((routine) => routine.name)).toEqual(
        expect.arrayContaining(['touch', 'noop']),
      );
      const parts = schema.tables.find((table) => table.name === 'parts_2026');
      expect(parts?.isPartition).toBe(true);
      expect(Array.isArray(schema.unsupported)).toBe(true);
    } finally {
      await executor.close();
    }
  });

  it('captures one repeatable-read snapshot while another session writes', async () => {
    const database = 'sequelflow_sandbox_m17_snapshot';
    await fresh(database);
    const source = await connectNative(database);
    const writer = await connectNative(database);
    try {
      await source.exec(`
        CREATE TABLE parents (id integer PRIMARY KEY);
        CREATE TABLE children (
          id integer PRIMARY KEY,
          parent_id integer NOT NULL REFERENCES parents(id)
        );
        INSERT INTO parents VALUES (1), (2), (3);
        INSERT INTO children VALUES (1,1), (2,2), (3,3);
      `);

      let writing = true;
      const writerLoop = (async () => {
        let id = 4;
        while (writing) {
          await writer.exec(
            `WITH p AS (INSERT INTO parents VALUES (${id}) RETURNING id)
             INSERT INTO children SELECT ${id}, id FROM p`,
          );
          id += 1;
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
      })();

      const version = await source.query<{ version: string }>('SELECT version() AS version');
      const artifact = await buildSnapshot(
        source,
        { dataMode: 'all', acknowledgeFullData: true },
        { database, version: version.rows[0]?.version ?? 'unknown' },
      );
      writing = false;
      await writerLoop;

      expect(artifact.consistency).toBe('repeatable-read-read-only');
      expect(artifact.partial).toBe(false);
      const parentRows = artifact.data.find((table) => table.table === 'parents')?.rows.length ?? 0;
      const childRows = artifact.data.find((table) => table.table === 'children')?.rows.length ?? 0;
      expect(parentRows).toBe(childRows);
      expect(parentRows).toBeGreaterThanOrEqual(3);

      const live = await source.query<{ parents: string; children: string }>(
        `SELECT (SELECT count(*) FROM parents) AS parents,
                (SELECT count(*) FROM children) AS children`,
      );
      expect(Number(live.rows[0]?.parents)).toBeGreaterThan(parentRows);
      expect(Number(live.rows[0]?.children)).toBe(Number(live.rows[0]?.parents));

      const schema = await introspectSchema(source);
      expect(artifact.source.fingerprint).toBe(schema.fingerprint);
    } finally {
      await source.close();
      await writer.close();
    }
  });

  it('applies INSERT, UPDATE, and DELETE against native PostgreSQL', async () => {
    const database = 'sequelflow_sandbox_m17_promotion';
    await fresh(database);
    const target = await connectNative(database);
    try {
      await target.exec(`
        CREATE TABLE items (
          id integer PRIMARY KEY,
          note text NOT NULL,
          qty integer NOT NULL DEFAULT 0
        );
        INSERT INTO items VALUES (1, 'alpha', 10), (2, 'beta', 20);
      `);
      const schema = await introspectSchema(target);

      const insert = change('INSERT', null, { id: 3, note: 'gamma', qty: 30 });
      const update = change(
        'UPDATE',
        { id: 1, note: 'alpha', qty: 10 },
        { id: 1, note: 'alpha-2', qty: 10 },
      );
      const remove = change('DELETE', { id: 2, note: 'beta', qty: 20 }, null);
      const plan = buildPlan(schema, [insert, update, remove]);
      expect(plan.eligible).toBe(true);

      const result = await applyPromotion(
        target,
        plan,
        { confirmPlanId: plan.id },
        {
          targetIdentity: plan.targetIdentity,
        },
      );
      expect(result.applied).toEqual({ inserts: 1, updates: 1, deletes: 1, total: 3 });
      expect(result.commitOutcome).toBe('committed');

      const rows = await target.query<{ id: number; note: string }>(
        'SELECT id, note FROM items ORDER BY id',
      );
      expect(rows.rows).toEqual([
        { id: 1, note: 'alpha-2' },
        { id: 3, note: 'gamma' },
      ]);
    } finally {
      await target.close();
    }
  });

  it('rolls back the whole transaction when one step violates a constraint', async () => {
    const database = 'sequelflow_sandbox_m17_rollback';
    await fresh(database);
    const target = await connectNative(database);
    try {
      await target.exec(`
        CREATE TABLE items (
          id integer PRIMARY KEY,
          note text NOT NULL,
          qty integer NOT NULL CHECK (qty >= 0)
        );
      `);
      const schema = await introspectSchema(target);
      const first = change('INSERT', null, { id: 1, note: 'ok', qty: 1 });
      const bad = change('INSERT', null, { id: 2, note: 'bad', qty: -1 });
      const plan = buildPlan(schema, [first, bad]);
      expect(plan.eligible).toBe(true);

      // The negative qty is only rejected by PostgreSQL itself, mid-transaction.
      await expect(
        applyPromotion(
          target,
          plan,
          { confirmPlanId: plan.id },
          {
            targetIdentity: plan.targetIdentity,
          },
        ),
      ).rejects.toThrow();
      const rows = await target.query<{ id: number }>('SELECT id FROM items');
      expect(rows.rows).toEqual([]);
    } finally {
      await target.close();
    }
  });

  it('blocks stale, duplicate, tampered, expired and policy-unsafe plans', async () => {
    const database = 'sequelflow_sandbox_m17_blocks';
    await fresh(database);
    const target = await connectNative(database);
    try {
      await target.exec(`
        CREATE TABLE items (
          id integer PRIMARY KEY,
          note text NOT NULL,
          qty integer NOT NULL DEFAULT 0
        );
        INSERT INTO items VALUES (1, 'alpha', 10);
      `);
      const schema = await introspectSchema(target);
      const before = { id: 1, note: 'alpha', qty: 10 };

      // Duplicate key: the row exists on the target.
      const duplicatePlan = buildPlan(schema, [change('INSERT', null, before)]);
      await expect(apply(duplicatePlan)).rejects.toMatchObject({ code: 'DUPLICATE_KEY' });

      // Stale row: another session changed it after the plan was built.
      const stalePlan = buildPlan(schema, [
        change('UPDATE', before, { ...before, note: 'alpha-2' }),
      ]);
      await target.exec("UPDATE items SET note = 'changed' WHERE id = 1");
      await expect(apply(stalePlan)).rejects.toMatchObject({ code: 'STALE_ROW' });
      await target.exec("UPDATE items SET note = 'alpha' WHERE id = 1");

      // Tampered digest.
      const original = buildPlan(schema, [change('UPDATE', before, { ...before, note: 'x' })]);
      const tampered: PromotionPlan = { ...original, digest: '0'.repeat(64) };
      await expect(apply(tampered)).rejects.toMatchObject({ code: 'PLAN_CORRUPT' });

      // Expired.
      const expired = buildPlan(schema, [change('UPDATE', before, { ...before, note: 'x' })], {
        ttlMs: -1,
      });
      await expect(apply(expired)).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });

      // Wrong target identity.
      const wrongTarget = buildPlan(schema, [change('UPDATE', before, { ...before, note: 'x' })]);
      await expect(
        applyPromotion(
          target,
          wrongTarget,
          { confirmPlanId: wrongTarget.id },
          {
            targetIdentity: 'a-different-target',
          },
        ),
      ).rejects.toMatchObject({ code: 'PLAN_TARGET_MISMATCH' });

      // Row-level security blocks the table before any write.
      await target.exec(`
        CREATE TABLE guarded (id integer PRIMARY KEY, note text);
        ALTER TABLE guarded ENABLE ROW LEVEL SECURITY;
        CREATE POLICY guard_all ON guarded USING (true);
      `);
      const guardedSchema = await introspectSchema(target);
      const rls = buildPromotionPlan({
        sandboxId: 'sbx',
        sourceFingerprint: guardedSchema.fingerprint,
        targetFingerprint: guardedSchema.fingerprint,
        targetIdentity: 'native-target',
        tables: guardedSchema.tables,
        sequences: guardedSchema.sequences,
        userTypes: guardedSchema.userTypes,
        changes: [change('INSERT', null, { id: 9, note: 'nope' }, 'guarded')],
        changeSetTruncated: false,
        schemaChanged: false,
        executionPromotable: true,
      });
      expect(rls.eligible).toBe(false);
      expect(rls.blockers.join(' ')).toMatch(/row-level security/i);

      async function apply(plan: PromotionPlan): Promise<unknown> {
        return applyPromotion(
          target,
          plan,
          { confirmPlanId: plan.id },
          {
            targetIdentity: plan.targetIdentity,
          },
        );
      }
    } finally {
      await target.close();
    }
  });

  it('records an attempt durably and refuses to apply the same plan twice', async () => {
    const database = 'sequelflow_sandbox_m17_ledger';
    await fresh(database);
    const target = await connectNative(database);
    const ledgerPath = path.join(
      process.cwd(),
      'test',
      '.tmp',
      'native-ledger',
      `${randomUUID()}.jsonl`,
    );
    await mkdir(path.dirname(ledgerPath), { recursive: true });
    try {
      await target.exec(`
        CREATE TABLE items (id integer PRIMARY KEY, note text NOT NULL);
      `);
      const schema = await introspectSchema(target);
      const plan = buildPlan(schema, [change('INSERT', null, { id: 1, note: 'one' })]);

      const first = await applyOnce(target, plan, ledgerPath);
      expect(first.commitOutcome).toBe('committed');

      await expect(applyOnce(target, plan, ledgerPath)).rejects.toMatchObject({
        code: 'PLAN_ALREADY_ATTEMPTED',
      });
      const ledger = new FilePromotionLedger({ path: ledgerPath });
      const entry = await ledger.get(plan.id);
      expect(entry?.status).toBe('committed');
      expect(entry?.attempts).toBe(1);

      const text = await readFile(ledgerPath, 'utf8');
      expect(text).not.toContain('one');
      expect(text).not.toContain('INSERT');
    } finally {
      await target.close();
    }
  });
});

function change(
  operation: ChangeRecord['operation'],
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  table = 'items',
): ChangeRecord {
  return {
    id: `chg_${randomUUID()}`,
    changeSetId: 'cs_native',
    schema: 'public',
    table,
    operation,
    oldPrimaryKey: before ? { id: before.id as never } : null,
    newPrimaryKey: after ? { id: after.id as never } : null,
    before: before as unknown as ChangeRecord['before'],
    after: after as unknown as ChangeRecord['after'],
    changedColumns: operation === 'UPDATE' ? ['note'] : [],
    capturedAt: new Date().toISOString(),
  };
}

function buildPlan(
  schema: Awaited<ReturnType<typeof introspectSchema>>,
  changes: readonly ChangeRecord[],
  options: { ttlMs?: number } = {},
): PromotionPlan {
  return buildPromotionPlan({
    sandboxId: 'sbx_native',
    sourceFingerprint: schema.fingerprint,
    targetFingerprint: schema.fingerprint,
    targetIdentity: 'native-target',
    tables: schema.tables,
    sequences: schema.sequences,
    userTypes: schema.userTypes,
    changes,
    changeSetTruncated: false,
    schemaChanged: false,
    executionPromotable: true,
    ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
  });
}

async function applyOnce(
  target: Awaited<ReturnType<typeof connectNative>>,
  plan: PromotionPlan,
  ledgerPath: string,
): Promise<{ commitOutcome: string }> {
  const ledger = new FilePromotionLedger({ path: ledgerPath });
  await ledger.begin({
    planId: plan.id,
    planDigest: plan.digest,
    targetIdentity: 'native-target',
    sandboxId: plan.sandboxId,
    summary: plan.summary,
    coverageExecutions: plan.coverage.length,
  });
  try {
    const result = await applyPromotion(
      target,
      plan,
      { confirmPlanId: plan.id },
      {
        targetIdentity: 'native-target',
        onTransactionId: (xid) => ledger.setTransactionId(plan.id, xid),
      },
    );
    await ledger.finish(plan.id, 'committed');
    return result;
  } catch (error) {
    const code = error instanceof PromotionError ? error.code : 'AGENT_FAILURE';
    await ledger.finish(plan.id, 'aborted', code);
    throw error;
  }
}
