import { afterEach, describe, expect, it } from 'vitest';
import { PGliteExecutor } from '../src/agent/postgres/pglite-executor';
import { buildSnapshot, dataInsertSql } from '../src/agent/sandbox/snapshot';
import { SandboxDatabase } from '../src/agent/sandbox/sandbox-database';

const open: PGliteExecutor[] = [];

async function source(): Promise<PGliteExecutor> {
  const executor = await PGliteExecutor.create();
  open.push(executor);
  await executor.exec(`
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
    CREATE INDEX orders_user_idx ON app.orders(user_id);
    INSERT INTO app.users(name,email) VALUES ('Ada','ada@example.com'), ('Grace','grace@example.com');
    INSERT INTO app.orders(user_id,total) VALUES (1,19.99),(2,42.00);
  `);
  return executor;
}

afterEach(async () => {
  await Promise.all(open.splice(0).map((executor) => executor.close()));
});

describe('snapshot SQL generation', () => {
  it('numbers batch placeholders across every row', () => {
    const statements = dataInsertSql({
      schema: 'app',
      table: 't',
      columns: ['a', 'b'],
      rows: [
        [1, 'x'],
        [2, 'y'],
        [3, 'z'],
      ],
      hasIdentity: false,
    });
    expect(statements).toHaveLength(1);
    expect(statements[0]?.sql).toContain('VALUES ($1, $2), ($3, $4), ($5, $6);');
    expect(statements[0]?.params).toEqual([1, 'x', 2, 'y', 3, 'z']);
  });

  it('builds keys before foreign keys and copies data', async () => {
    const src = await source();
    const snapshot = await buildSnapshot(
      src,
      { dataMode: 'all', acknowledgeFullData: true },
      {
        database: 'source',
        version: 'test',
      },
    );
    const fkIndex = snapshot.postDataSql.findIndex((sql) => sql.includes('FOREIGN KEY'));
    const pkIndex = snapshot.postDataSql.findIndex((sql) => sql.includes('PRIMARY KEY'));
    expect(pkIndex).toBeGreaterThanOrEqual(0);
    expect(fkIndex).toBeGreaterThan(pkIndex);
    expect(snapshot.rowCount).toBe(4);
  });

  it('requires explicit consent before copying every row', async () => {
    const src = await source();
    await expect(
      buildSnapshot(src, { dataMode: 'all' }, { database: 'source', version: 'test' }),
    ).rejects.toThrow(/explicit consent/i);
  });

  it('omits a foreign key when its referenced table is excluded', async () => {
    const src = await source();
    const snapshot = await buildSnapshot(
      src,
      { dataMode: 'selected', tables: ['app.orders'] },
      { database: 'source', version: 'test' },
    );
    expect(snapshot.postDataSql.some((sql) => sql.includes('FOREIGN KEY'))).toBe(false);
    expect(snapshot.warnings.some((warning) => warning.includes('was omitted'))).toBe(true);
  });

  it('recreates enum, domain, and composite types before dependent tables', async () => {
    const executor = await PGliteExecutor.create();
    open.push(executor);
    await executor.exec(`
      CREATE SCHEMA app;
      CREATE TYPE app.status AS ENUM ('new', 'done', 'it''s');
      CREATE DOMAIN app.positive AS integer DEFAULT 1 NOT NULL CONSTRAINT positive_check CHECK (VALUE > 0);
      CREATE DOMAIN app.label AS text COLLATE "C" CHECK (length(VALUE) > 0);
      CREATE TYPE app.item AS (id integer, state app.status, note app.label);
      CREATE TABLE app.t (
        id integer PRIMARY KEY,
        state app.status NOT NULL,
        score app.positive,
        item app.item,
        label app.label,
        states app.status[]
      );
      INSERT INTO app.t VALUES
        (1, 'done', 5, ROW(2, 'new', 'hi'), 'ok', ARRAY['new', 'done']::app.status[]);
    `);
    const snapshot = await buildSnapshot(
      executor,
      { dataMode: 'all', acknowledgeFullData: true },
      { database: 'source', version: 'test' },
    );
    expect(
      snapshot.warnings.some((warning) =>
        warning.includes('enum, domain, and composite types are not created'),
      ),
    ).toBe(false);

    const itemSql = snapshot.preDataSql.findIndex((sql) =>
      sql.includes('CREATE TYPE "app"."item"'),
    );
    const statusSql = snapshot.preDataSql.findIndex((sql) =>
      sql.includes('CREATE TYPE "app"."status"'),
    );
    const labelSql = snapshot.preDataSql.findIndex((sql) =>
      sql.includes('CREATE DOMAIN "app"."label"'),
    );
    expect(itemSql).toBeGreaterThan(statusSql);
    expect(itemSql).toBeGreaterThan(labelSql);

    const target = await PGliteExecutor.create();
    open.push(target);
    const sandbox = await SandboxDatabase.provision(target, snapshot);
    expect(sandbox.schemaMatchesSource).toBe(true);

    const read = await sandbox.execute({
      contextId: 'ctx',
      sql: 'select state, score, item, label, states from app.t order by id',
      statementType: 'SelectStmt',
      readOnly: true,
      schemaMutation: false,
    });
    const row = read.rows[0] as Record<string, unknown>;
    expect(row.state).toBe('done');
    expect(Number(row.score)).toBe(5);
    expect(String(row.item)).toContain('new');
    expect(row.label).toBe('ok');
    expect(String(row.states)).toContain('done');
    await sandbox.close();
  });

  it('fails before provisioning when a table uses a range type it cannot recreate', async () => {
    const executor = await PGliteExecutor.create();
    open.push(executor);
    await executor.exec(`
      CREATE SCHEMA app;
      CREATE TYPE app.span_range AS RANGE (subtype = numeric);
      CREATE TABLE app.spans (id integer PRIMARY KEY, span app.span_range);
    `);
    await expect(
      buildSnapshot(executor, { dataMode: 'none' }, { database: 'source', version: 'test' }),
    ).rejects.toThrow(/cannot recreate/i);
  });
});

describe('sandbox database', () => {
  it('seeds bigint and numeric values beyond 2^53 without rounding', async () => {
    const src = await PGliteExecutor.create();
    open.push(src);
    await src.exec(`
      CREATE SCHEMA app;
      CREATE TABLE app.ledger (
        id bigint PRIMARY KEY,
        balance numeric NOT NULL,
        ids bigint[] NOT NULL DEFAULT '{}',
        amounts numeric[]
      );
      INSERT INTO app.ledger(id, balance, ids, amounts)
      VALUES (
        9007199254740993,
        123456789012345678901234567890.123456789,
        ARRAY[9007199254740993, 1]::bigint[],
        ARRAY['123456789012345678901234567890.123456789', NULL]::numeric[]
      );
    `);
    const snapshot = await buildSnapshot(
      src,
      { dataMode: 'all', acknowledgeFullData: true },
      { database: 'source', version: 'test' },
    );
    const target = await PGliteExecutor.create();
    open.push(target);
    const sandbox = await SandboxDatabase.provision(target, snapshot);
    expect(sandbox.schemaMatchesSource).toBe(true);

    const read = await sandbox.execute({
      contextId: 'ctx',
      sql: 'select id, balance, ids, amounts from app.ledger',
      statementType: 'SelectStmt',
      readOnly: true,
      schemaMutation: false,
    });
    expect(read.rows).toEqual([
      {
        id: '9007199254740993',
        balance: '123456789012345678901234567890.123456789',
        // PGlite returns a safe-range int8[] element as a number and a larger
        // one as BigInt; both are exact after the JSON-safe conversion.
        ids: ['9007199254740993', 1],
        amounts: ['123456789012345678901234567890.123456789', null],
      },
    ]);
    await sandbox.close();
  });

  it('provisions an equivalent schema and captures row changes', async () => {
    const src = await source();
    const snapshot = await buildSnapshot(
      src,
      { dataMode: 'all', acknowledgeFullData: true },
      {
        database: 'source',
        version: 'test',
      },
    );
    const target = await PGliteExecutor.create();
    open.push(target);
    const sandbox = await SandboxDatabase.provision(target, snapshot);
    expect(sandbox.schemaMatchesSource).toBe(true);

    const read = await sandbox.execute({
      contextId: 'ctx',
      sql: 'select id, name from app.users order by id',
      statementType: 'SelectStmt',
      readOnly: true,
      schemaMutation: false,
    });
    expect(read.rows).toEqual([
      { id: 1, name: 'Ada' },
      { id: 2, name: 'Grace' },
    ]);

    const update = await sandbox.execute({
      contextId: 'ctx',
      sql: "update app.users set name = 'Augusta' where id = 1",
      statementType: 'UpdateStmt',
      readOnly: false,
      schemaMutation: false,
    });
    expect(update.changeSetId).toMatch(/^cs_/);
    expect(update.changes).toHaveLength(1);
    expect(update.changes[0]).toMatchObject({
      operation: 'UPDATE',
      schema: 'app',
      table: 'users',
      changedColumns: ['name'],
      before: { name: 'Ada' },
      after: { name: 'Augusta' },
    });

    await sandbox.close();
  });

  it('rejects reads over the row limit without returning the overflow row', async () => {
    const src = await source();
    const snapshot = await buildSnapshot(
      src,
      { dataMode: 'all', acknowledgeFullData: true },
      {
        database: 'source',
        version: 'test',
      },
    );
    const target = await PGliteExecutor.create();
    open.push(target);
    const sandbox = await SandboxDatabase.provision(target, snapshot);
    const result = await sandbox.execute({
      contextId: 'ctx',
      sql: 'select id from app.users order by id',
      statementType: 'SelectStmt',
      readOnly: true,
      schemaMutation: false,
      limits: { maxRows: 1 },
    });
    expect(result.rows).toHaveLength(1);
    expect(result.limitReached).toBe(true);
    expect(result.truncated).toBe(true);
    await sandbox.close();
  });
});
