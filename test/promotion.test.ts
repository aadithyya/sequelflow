import { afterEach, describe, expect, it } from 'vitest';
import { PGliteExecutor } from '../src/agent/postgres/pglite-executor';
import { introspectSchema } from '../src/agent/postgres/introspect';
import { buildSnapshot } from '../src/agent/sandbox/snapshot';
import { SandboxDatabase } from '../src/agent/sandbox/sandbox-database';
import type { ChangeRecord } from '../src/core/changes/types';
import { buildPromotionPlan } from '../src/agent/promotion/plan';
import { applyPromotion, PromotionError } from '../src/agent/promotion/apply';

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const close = cleanup.pop();
    if (close) await close();
  }
});

interface Fixture {
  sandbox: SandboxDatabase;
  target: PGliteExecutor;
  targetFingerprint: string;
  sourceFingerprint: string;
  tables: Awaited<ReturnType<typeof introspectSchema>>['tables'];
  sequences: Awaited<ReturnType<typeof introspectSchema>>['sequences'];
  userTypes: Awaited<ReturnType<typeof introspectSchema>>['userTypes'];
  execute: (sql: string) => ReturnType<SandboxDatabase['execute']>;
}

const DEFAULT_SEED = `
    CREATE SCHEMA app;
    CREATE TABLE app.users (
      id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      name text NOT NULL,
      email text UNIQUE
    );
    CREATE TABLE app.orders (
      id serial PRIMARY KEY,
      user_id integer NOT NULL REFERENCES app.users(id),
      total numeric(12,2) NOT NULL CHECK (total >= 0)
    );
    CREATE TABLE app.profiles (
      id serial PRIMARY KEY,
      user_id integer NOT NULL UNIQUE REFERENCES app.users(id) ON DELETE CASCADE,
      bio text
    );
    INSERT INTO app.users(name,email) VALUES ('Ada','ada@example.com'), ('Grace','grace@example.com');
    INSERT INTO app.orders(user_id,total) VALUES (1,19.99),(2,42.00);
    INSERT INTO app.profiles(user_id,bio) VALUES (1,'first'),(2,'second');
  `;

async function fixture(seed = DEFAULT_SEED): Promise<Fixture> {
  const source = await PGliteExecutor.create();
  cleanup.push(() => source.close());
  await source.exec(seed);
  const snapshot = await buildSnapshot(
    source,
    { dataMode: 'all', acknowledgeFullData: true },
    {
      database: 'source',
      version: 'test',
    },
  );
  const sandboxExecutor = await PGliteExecutor.create();
  const sandbox = await SandboxDatabase.provision(sandboxExecutor, snapshot);
  cleanup.push(() => sandbox.close());

  const target = await PGliteExecutor.create();
  const targetSandbox = await SandboxDatabase.provision(target, snapshot);
  cleanup.push(() => targetSandbox.close());
  const info = await introspectSchema(target);

  return {
    sandbox,
    target,
    targetFingerprint: info.fingerprint,
    sourceFingerprint: snapshot.source.fingerprint,
    tables: info.tables,
    sequences: info.sequences,
    userTypes: info.userTypes,
    execute: (sql: string) =>
      sandbox.execute({
        contextId: 'ctx',
        sql,
        statementType: /^\s*(insert|update|delete)/i.exec(sql)?.[1]
          ? `${/^\s*(insert|update|delete)/i.exec(sql)?.[1]?.toLowerCase()}Stmt`
          : 'SelectStmt',
        readOnly: !/^\s*(insert|update|delete)/i.test(sql),
        schemaMutation: false,
      }),
  };
}

function planFor(
  fx: Fixture,
  changes: readonly ChangeRecord[],
  overrides: Partial<Parameters<typeof buildPromotionPlan>[0]> = {},
) {
  return buildPromotionPlan({
    sandboxId: 'sbx_test',
    sourceFingerprint: fx.sourceFingerprint,
    targetFingerprint: fx.targetFingerprint,
    tables: fx.tables,
    sequences: fx.sequences,
    userTypes: fx.userTypes,
    changes,
    changeSetTruncated: false,
    schemaChanged: false,
    executionPromotable: true,
    ...overrides,
  });
}

describe('promotion planning and application', () => {
  it('orders and applies row changes transactionally', async () => {
    const fx = await fixture();
    const changes: ChangeRecord[] = [];
    changes.push(
      ...(await fx.execute("update app.users set name = 'Augusta' where id = 1")).changes,
    );
    changes.push(...(await fx.execute('delete from app.orders where id = 2')).changes);
    changes.push(
      ...(await fx.execute("insert into app.users(name,email) values ('Hedy','hedy@example.com')"))
        .changes,
    );
    const hedy = await fx.sandbox.execute({
      contextId: 'ctx',
      sql: 'select id from app.users order by id desc limit 1',
      statementType: 'SelectStmt',
      readOnly: true,
      schemaMutation: false,
    });
    const hedyId = hedy.rows[0]?.id;
    changes.push(
      ...(await fx.execute(`insert into app.orders(user_id,total) values (${hedyId}, 5.00)`))
        .changes,
    );

    const plan = planFor(fx, changes);
    expect(plan.blockers).toEqual([]);
    expect(plan.summary).toMatchObject({ inserts: 2, updates: 1, deletes: 1, total: 4 });
    const phases = plan.steps.map((step) => step.phase);
    expect(phases[0]).toBe('delete');
    expect(phases[1]).toBe('update');
    expect(phases[2]).toBe('insert');
    expect(plan.steps[2]).toMatchObject({ table: 'users' });
    expect(plan.steps[3]).toMatchObject({ table: 'orders' });

    await applyPromotion(fx.target, plan, { confirmPlanId: plan.id });

    const targetUsers = await fx.target.query('select id, name, email from app.users order by id');
    expect(targetUsers.rows).toEqual([
      { id: 1, name: 'Augusta', email: 'ada@example.com' },
      { id: 2, name: 'Grace', email: 'grace@example.com' },
      { id: 3, name: 'Hedy', email: 'hedy@example.com' },
    ]);
    const targetOrders = await fx.target.query(
      'select id, user_id, total from app.orders order by id',
    );
    expect(targetOrders.rows.map((row) => row.id)).toEqual([1, 3]);

    // The identity sequence must continue after an explicitly promoted key.
    const next = await fx.target.query(
      "insert into app.users(name,email) values ('Next','next@example.com') returning id",
    );
    expect(next.rows[0]?.id).toBe(4);
  });

  it('refuses to apply against a stale target row', async () => {
    const fx = await fixture();
    const update = await fx.execute("update app.users set name = 'Augusta' where id = 1");
    const plan = planFor(fx, update.changes);
    expect(plan.eligible).toBe(true);

    await fx.target.query("update app.users set name = 'Changed outside SequelFlow' where id = 1");
    await expect(applyPromotion(fx.target, plan, { confirmPlanId: plan.id })).rejects.toMatchObject(
      { code: 'STALE_ROW' },
    );
    const row = await fx.target.query('select name from app.users where id = 1');
    expect(row.rows[0]?.name).toBe('Changed outside SequelFlow');
  });

  it('blocks key changes and cascading deletes before touching the target', async () => {
    const fx = await fixture();
    const keyChange = await fx.execute(
      "update app.users set email = 'moved@example.com' where id = 1",
    );
    const keyPlan = planFor(fx, keyChange.changes);
    expect(keyPlan.eligible).toBe(false);
    expect(keyPlan.blockers.join(' ')).toMatch(/key or foreign-key columns/i);
    await expect(
      applyPromotion(fx.target, keyPlan, { confirmPlanId: keyPlan.id }),
    ).rejects.toMatchObject({ code: 'PLAN_BLOCKED' });

    await fx.execute('delete from app.orders where user_id = 2');
    const cascadingDelete = await fx.execute('delete from app.users where id = 2');
    const deletePlan = planFor(fx, cascadingDelete.changes);
    expect(deletePlan.eligible).toBe(false);
    expect(deletePlan.blockers.join(' ')).toMatch(/cascading or nulling action/i);
  });

  it('detects target schema drift and confirmation mismatches', async () => {
    const fx = await fixture();
    const update = await fx.execute("update app.users set name = 'Augusta' where id = 1");
    const plan = planFor(fx, update.changes);
    await expect(
      applyPromotion(fx.target, plan, { confirmPlanId: 'promotion_wrong' }),
    ).rejects.toBeInstanceOf(PromotionError);

    await fx.target.exec('alter table app.users add column extra integer');
    await expect(applyPromotion(fx.target, plan, { confirmPlanId: plan.id })).rejects.toMatchObject(
      { code: 'TARGET_DRIFT' },
    );
  });

  it('preserves bigint and numeric digits beyond the IEEE-754 range', async () => {
    const fx = await fixture(EXTREME_SEED);
    const initial = await fx.execute(
      'select id, balance from app.ledger where id = 9007199254740993',
    );
    // Reading a bigint column must not crash or round (PGlite returns BigInt).
    expect(initial.rows).toEqual([
      { id: '9007199254740993', balance: '123456789012345678901234567890.123456789' },
    ]);
    const update = await fx.execute(
      `update app.ledger
          set balance = 987654321098765432109876543210.987654321,
              reserved = 123456789012.123456789012
        where id = 9007199254740993`,
    );
    expect(update.changes).toHaveLength(1);
    expect(update.changes[0]?.changedColumns).toEqual(['balance', 'reserved']);
    // A captured bigint/numeric is decimal text, never a rounded JS number.
    expect(update.changes[0]?.oldPrimaryKey?.id).toBe('9007199254740993');
    expect(update.changes[0]?.newPrimaryKey?.id).toBe('9007199254740993');
    expect(update.changes[0]?.after?.balance).toBe('987654321098765432109876543210.987654321');
    expect(update.changes[0]?.after?.reserved).toBe('123456789012.123456789012');

    const plan = planFor(fx, update.changes);
    expect(plan.blockers).toEqual([]);
    await applyPromotion(fx.target, plan, { confirmPlanId: plan.id });

    const row = await fx.target.query<{ id: string; balance: string; reserved: string }>(
      `select id::text as id, balance::text as balance, reserved::text as reserved
         from app.ledger where id = 9007199254740993`,
    );
    expect(row.rows[0]).toEqual({
      id: '9007199254740993',
      balance: '987654321098765432109876543210.987654321',
      reserved: '123456789012.123456789012',
    });
  });

  it('inserts a key and value beyond 2^53 without rounding', async () => {
    const fx = await fixture(EXTREME_SEED);
    const insert = await fx.execute(
      `insert into app.ledger(id, balance, reserved)
       values (9007199254740995, 1.000000000000000000000000000001, 2.5)`,
    );
    expect(insert.changes[0]?.newPrimaryKey?.id).toBe('9007199254740995');
    expect(insert.changes[0]?.after?.balance).toBe('1.000000000000000000000000000001');

    const plan = planFor(fx, insert.changes);
    expect(plan.blockers).toEqual([]);
    await applyPromotion(fx.target, plan, { confirmPlanId: plan.id });

    const row = await fx.target.query<{ id: string; balance: string }>(
      `select id::text as id, balance::text as balance from app.ledger where id = 9007199254740995`,
    );
    expect(row.rows[0]).toEqual({
      id: '9007199254740995',
      balance: '1.000000000000000000000000000001',
    });
  });

  it('blocks a json value the capture parser had to round', async () => {
    const fx = await fixture(JSON_SEED);
    const insert = await fx.execute(
      `insert into app.documents(id, payload)
       values (2, '{"n": 123456789012345678901234567890, "ok": 1}'::jsonb)`,
    );
    const plan = planFor(fx, insert.changes);
    expect(plan.eligible).toBe(false);
    expect(plan.blockers.join(' ')).toMatch(/had to round/i);
  });

  it('promotes json values that survive the capture parser exactly', async () => {
    const fx = await fixture(JSON_SEED);
    const update = await fx.execute(
      `update app.documents set payload = '{"n": 42, "list": [1, 2.5]}'::jsonb where id = 1`,
    );
    const plan = planFor(fx, update.changes);
    expect(plan.blockers).toEqual([]);
    expect(plan.warnings.join(' ')).toMatch(/json\/jsonb column/i);
    await applyPromotion(fx.target, plan, { confirmPlanId: plan.id });

    const row = await fx.target.query<{ payload: unknown }>(
      'select payload from app.documents where id = 1',
    );
    expect(row.rows[0]?.payload).toEqual({ n: 42, list: [1, 2.5] });
  });

  it('captures and promotes numeric/bigint array elements exactly', async () => {
    const fx = await fixture(ARRAY_SEED);
    const update = await fx.execute(
      `update app.buckets
          set ids = ARRAY['123456789012345678901234567890.123456789', NULL, '2.50']::numeric[],
              big_ids = ARRAY[9007199254740993, 1]::bigint[]
        where id = 1`,
    );
    expect(update.changes).toHaveLength(1);
    const change = update.changes[0];
    expect(change?.changedColumns).toEqual(['big_ids', 'ids']);
    // Array elements are decimal text, never rounded numbers.
    expect(change?.after?.ids).toEqual(['123456789012345678901234567890.123456789', null, '2.50']);
    expect(change?.after?.big_ids).toEqual(['9007199254740993', '1']);
    expect(change?.before?.ids).toEqual([]);

    const plan = planFor(fx, update.changes);
    expect(plan.blockers).toEqual([]);
    await applyPromotion(fx.target, plan, { confirmPlanId: plan.id });

    const row = await fx.target.query<{ ids: unknown; big_ids: string }>(
      'select ids, big_ids::text as big_ids, amounts from app.buckets where id = 1',
    );
    expect(row.rows[0]?.ids).toEqual(['123456789012345678901234567890.123456789', null, '2.50']);
    expect(row.rows[0]?.big_ids).toBe('{9007199254740993,1}');
  });

  it('captures and promotes a domain over a numeric array exactly', async () => {
    const fx = await fixture(ARRAY_SEED);
    const update = await fx.execute(
      `update app.buckets
          set amounts = ARRAY['1.000000000000000000000000000001']::numeric[]
        where id = 1`,
    );
    expect(update.changes[0]?.after?.amounts).toEqual(['1.000000000000000000000000000001']);
    const plan = planFor(fx, update.changes);
    expect(plan.blockers).toEqual([]);
    await applyPromotion(fx.target, plan, { confirmPlanId: plan.id });

    const row = await fx.target.query<{ amounts: unknown }>(
      'select amounts from app.buckets where id = 1',
    );
    expect(row.rows[0]?.amounts).toEqual(['1.000000000000000000000000000001']);
  });

  it('blocks a multidimensional numeric array instead of writing malformed elements', async () => {
    const fx = await fixture(ARRAY_SEED);
    const update = await fx.execute(
      'update app.buckets set ids = ARRAY[[1.5, 2.5], [3.5, 4.5]]::numeric[] where id = 1',
    );
    const plan = planFor(fx, update.changes);
    expect(plan.eligible).toBe(false);
    expect(plan.blockers.join(' ')).toMatch(/one-dimensional decimal array/i);
  });

  it('keeps empty and NULL numeric arrays promotable', async () => {
    const fx = await fixture(ARRAY_SEED);
    const update = await fx.execute(
      `update app.buckets set ids = ARRAY[1.5]::numeric[], amounts = NULL where id = 1`,
    );
    expect(update.changes[0]?.after?.ids).toEqual(['1.5']);
    expect(update.changes[0]?.after?.amounts).toBeNull();
    const plan = planFor(fx, update.changes);
    expect(plan.blockers).toEqual([]);
    await applyPromotion(fx.target, plan, { confirmPlanId: plan.id });

    const cleared = await fx.execute(
      'update app.buckets set ids = ARRAY[]::numeric[] where id = 1',
    );
    const clearedPlan = planFor(fx, cleared.changes);
    expect(clearedPlan.blockers).toEqual([]);
    await applyPromotion(fx.target, clearedPlan, { confirmPlanId: clearedPlan.id });

    const row = await fx.target.query<{ ids: unknown; amounts: unknown }>(
      'select ids, amounts from app.buckets where id = 1',
    );
    expect(row.rows[0]?.ids).toEqual([]);
    expect(row.rows[0]?.amounts).toBeNull();
  });
});

const JSON_SEED = `
  CREATE SCHEMA app;
  CREATE TABLE app.documents (
    id integer PRIMARY KEY,
    payload jsonb NOT NULL DEFAULT '{}'::jsonb
  );
  INSERT INTO app.documents(id, payload) VALUES (1, '{"n": 1}'::jsonb);
`;

const EXTREME_SEED = `
  CREATE SCHEMA app;
  CREATE DOMAIN app.ledger_amount AS numeric(40, 12);
  CREATE TABLE app.ledger (
    id bigint PRIMARY KEY,
    balance numeric,
    reserved app.ledger_amount NOT NULL DEFAULT 0
  );
  INSERT INTO app.ledger(id, balance, reserved)
  VALUES (9007199254740993, 123456789012345678901234567890.123456789, 0);
`;

const ARRAY_SEED = `
  CREATE SCHEMA app;
  CREATE DOMAIN app.amount_list AS numeric[];
  CREATE TABLE app.buckets (
    id integer PRIMARY KEY,
    ids numeric[] NOT NULL DEFAULT '{}',
    big_ids bigint[] NOT NULL DEFAULT '{}',
    amounts app.amount_list
  );
  INSERT INTO app.buckets(id) VALUES (1);
`;
