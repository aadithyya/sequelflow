import { afterEach, describe, expect, it } from 'vitest';
import { PGliteExecutor } from '../src/agent/postgres/pglite-executor';
import { introspectSchema } from '../src/agent/postgres/introspect';
import { buildSnapshot } from '../src/agent/sandbox/snapshot';
import { SandboxDatabase } from '../src/agent/sandbox/sandbox-database';
import {
  deriveCoverage,
  normalizeStatement,
  verifyCoverage,
  type CapturedStatement,
  type CoverageEntry,
} from '../src/agent/promotion/coverage';
import { buildPromotionPlan } from '../src/agent/promotion/plan';
import { applyPromotion } from '../src/agent/promotion/apply';
import { PostgresSqlParser } from '../src/core/sql/parser';
import type { ChangeRecord } from '../src/core/changes/types';

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const close = cleanup.pop();
    if (close) await close();
  }
});

const SEED = `
  CREATE SCHEMA app;
  CREATE TABLE app.items (
    id integer PRIMARY KEY,
    value text NOT NULL
  );
  CREATE TABLE app.stage (
    id integer PRIMARY KEY,
    value text NOT NULL
  );
  INSERT INTO app.items VALUES (1, 'a'), (2, 'b'), (3, 'c');
  INSERT INTO app.stage VALUES (1, 's1'), (2, 's2');
`;

interface Fixture {
  sandbox: SandboxDatabase;
  target: PGliteExecutor;
  tables: Awaited<ReturnType<typeof introspectSchema>>['tables'];
  sequences: Awaited<ReturnType<typeof introspectSchema>>['sequences'];
  userTypes: Awaited<ReturnType<typeof introspectSchema>>['userTypes'];
  sourceFingerprint: string;
  targetFingerprint: string;
  partial: boolean;
  execute: (sql: string, explicitRun?: boolean) => Promise<readonly ChangeRecord[]>;
}

const parser = new PostgresSqlParser();

async function parseStatement(sql: string): Promise<CapturedStatement> {
  const parsed = await parser.parse(sql);
  if (!parsed.ok) throw new Error(parsed.issue.message);
  const statement = parsed.statements[0];
  if (!statement) throw new Error('no parsed statement');
  return {
    sql,
    normalizedSql: normalizeStatement(statement.ast, statement.text),
    ast: statement.ast,
  };
}

async function fixture(options: { partial?: boolean } = {}): Promise<Fixture> {
  const source = await PGliteExecutor.create();
  cleanup.push(() => source.close());
  await source.exec(SEED);

  const full = await buildSnapshot(
    source,
    { dataMode: 'all', acknowledgeFullData: true },
    { database: 'source', version: 'test' },
  );
  let artifact = full;
  if (options.partial) {
    // Copy only the first two rows of every table, leaving the target with a
    // superset. This is the drift a silently truncated snapshot used to hide.
    artifact = await buildSnapshot(
      source,
      { dataMode: 'all', acknowledgeFullData: true, maxRows: 2 },
      { database: 'source', version: 'test' },
    );
  }

  const sandboxExecutor = await PGliteExecutor.create();
  const sandbox = await SandboxDatabase.provision(sandboxExecutor, artifact);
  cleanup.push(() => sandbox.close());

  const target = await PGliteExecutor.create();
  const targetSandbox = await SandboxDatabase.provision(target, full);
  cleanup.push(() => targetSandbox.close());
  const info = await introspectSchema(target);

  return {
    sandbox,
    target,
    tables: info.tables,
    sequences: info.sequences,
    userTypes: info.userTypes,
    sourceFingerprint: full.source.fingerprint,
    targetFingerprint: info.fingerprint,
    partial: artifact.partial,
    execute: async (sql: string) => {
      const statement = await parseStatement(sql);
      const result = await sandbox.execute({
        contextId: 'ctx',
        sql,
        statementType: Object.keys(statement.ast as Record<string, unknown>)[0] ?? 'UnknownStmt',
        readOnly: false,
        schemaMutation: false,
      });
      return result.changes;
    },
  };
}

async function coverageFor(
  fx: Fixture,
  sql: string,
  changes: readonly ChangeRecord[],
): Promise<CoverageEntry> {
  const statement = await parseStatement(sql);
  const derived = deriveCoverage({
    executionId: 'exec_1',
    statement,
    changes,
    tables: fx.tables,
    userTypes: fx.userTypes,
  });
  if (!derived.ok) throw new Error(derived.reason);
  return derived.entry;
}

function planFor(
  fx: Fixture,
  changes: readonly ChangeRecord[],
  coverage: readonly CoverageEntry[],
  coverageBlockers: readonly string[] = [],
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
    coverage,
    coverageBlockers,
    sandboxPartial: fx.partial,
  });
}

describe('plan coverage verification', () => {
  it('proves an UPDATE affects exactly the captured rows and applies it', async () => {
    const fx = await fixture();
    const sql = "UPDATE app.items SET value = value || '!' WHERE id <= 2";
    const changes = await fx.execute(sql);
    expect(changes).toHaveLength(2);

    const entry = await coverageFor(fx, sql, changes);
    expect(entry.kind).toBe('selector');
    expect(entry.requirement?.expectedKeys).toHaveLength(2);

    const direct = await verifyCoverage(fx.target, [entry]);
    expect(direct).toEqual({ ok: true, checked: 1, mismatches: [] });

    const plan = planFor(fx, changes, [entry]);
    expect(plan.blockers).toEqual([]);
    expect(plan.coverage).toHaveLength(1);
    const applied = await applyPromotion(fx.target, plan, { confirmPlanId: plan.id });
    expect(applied.applied.updates).toBe(2);
    const rows = await fx.target.query<{ id: number; value: string }>(
      'SELECT id, value FROM app.items ORDER BY id',
    );
    expect(rows.rows.map((row) => row.value)).toEqual(['a!', 'b!', 'c']);
  });

  it('detects a row inserted on the target that the statement would now affect', async () => {
    const fx = await fixture();
    const sql = "UPDATE app.items SET value = 'x' WHERE value <> 'c'";
    const changes = await fx.execute(sql);
    const entry = await coverageFor(fx, sql, changes);
    const plan = planFor(fx, changes, [entry]);

    await fx.target.exec("INSERT INTO app.items VALUES (99, 'new')");
    const check = await verifyCoverage(fx.target, [entry]);
    expect(check.ok).toBe(false);
    expect(check.mismatches[0]).toMatchObject({ missing: 0, extra: 1 });

    await expect(applyPromotion(fx.target, plan, { confirmPlanId: plan.id })).rejects.toMatchObject(
      {
        code: 'PLAN_COVERAGE_MISMATCH',
        message: expect.stringMatching(/extra 1/),
      },
    );
    const rows = await fx.target.query<{ value: string }>(
      'SELECT value FROM app.items WHERE id IN (1,2) ORDER BY id',
    );
    expect(rows.rows.map((row) => row.value)).toEqual(['a', 'b']);
  });

  it('detects a captured row that no longer exists on the target', async () => {
    const fx = await fixture();
    const sql = 'DELETE FROM app.items WHERE id <> 1';
    const changes = await fx.execute(sql);
    const entry = await coverageFor(fx, sql, changes);
    const plan = planFor(fx, changes, [entry]);

    await fx.target.exec('DELETE FROM app.items WHERE id = 2');
    const check = await verifyCoverage(fx.target, [entry]);
    expect(check.ok).toBe(false);
    expect(check.mismatches[0]).toMatchObject({ missing: 1, extra: 0 });
    await expect(applyPromotion(fx.target, plan, { confirmPlanId: plan.id })).rejects.toMatchObject(
      {
        code: 'PLAN_COVERAGE_MISMATCH',
      },
    );
  });

  it('blocks promotion from a partial snapshot when the target has more matching rows', async () => {
    const fx = await fixture({ partial: true });
    expect(fx.partial).toBe(true);
    const sql = "UPDATE app.items SET value = 'partial'";
    const changes = await fx.execute(sql);
    // Only the rows copied into the sandbox were affected.
    expect(changes.length).toBeLessThan(4);
    const entry = await coverageFor(fx, sql, changes);

    const check = await verifyCoverage(fx.target, [entry]);
    expect(check.ok).toBe(false);
    expect(check.mismatches[0]?.extra).toBeGreaterThan(0);

    const plan = planFor(
      fx,
      changes,
      [entry],
      [
        `Execution exec_1: the target currently affects a different row set than the sandbox captured (missing 0, extra ${String(
          check.mismatches[0]?.extra ?? 0,
        )}).`,
      ],
    );
    expect(plan.eligible).toBe(false);
    expect(plan.blockers.join(' ')).toMatch(/different row set/);
    expect(plan.warnings.join(' ')).toMatch(/partial/i);
  });

  it('accepts literal INSERT rows without a selector', async () => {
    const fx = await fixture();
    const sql = "INSERT INTO app.items VALUES (10, 'ten')";
    const changes = await fx.execute(sql);
    const entry = await coverageFor(fx, sql, changes);
    expect(entry).toEqual({ executionId: 'exec_1', kind: 'insert-values' });
    const plan = planFor(fx, changes, [entry]);
    await applyPromotion(fx.target, plan, { confirmPlanId: plan.id });
    const rows = await fx.target.query<{ id: number }>('SELECT id FROM app.items WHERE id = 10');
    expect(rows.rows).toHaveLength(1);
  });

  it('replays INSERT ... SELECT and detects source drift after the plan', async () => {
    const fx = await fixture();
    const sql = 'INSERT INTO app.items (id, value) SELECT id + 100, value FROM app.stage';
    const changes = await fx.execute(sql);
    expect(changes).toHaveLength(2);
    const entry = await coverageFor(fx, sql, changes);
    expect(entry.kind).toBe('insert-select');
    expect(entry.requirement?.expectedRows).toHaveLength(2);
    expect(entry.requirement?.lockTables).toEqual(
      expect.arrayContaining(['app.items', 'app.stage']),
    );

    const plan = planFor(fx, changes, [entry]);
    expect(plan.blockers).toEqual([]);
    await fx.target.exec("INSERT INTO app.stage VALUES (3, 's3')");
    const check = await verifyCoverage(fx.target, [entry]);
    expect(check.ok).toBe(false);
    expect(check.mismatches[0]).toMatchObject({ missing: 0, extra: 1 });
    await expect(applyPromotion(fx.target, plan, { confirmPlanId: plan.id })).rejects.toMatchObject(
      {
        code: 'PLAN_COVERAGE_MISMATCH',
      },
    );
  });

  it('blocks ON CONFLICT because the inserted row set cannot be proven', async () => {
    const fx = await fixture();
    const sql =
      "INSERT INTO app.items VALUES (1, 'collision') ON CONFLICT (id) DO UPDATE SET value = excluded.value";
    // The statement matches an existing row, so it is an UPDATE under the hood;
    // deriving coverage from the INSERT statement must still fail closed.
    await fx.execute(sql);
    const statement = await parseStatement(sql);
    const derived = deriveCoverage({
      executionId: 'exec_1',
      statement,
      changes: [],
      tables: fx.tables,
      userTypes: fx.userTypes,
    });
    expect(derived.ok).toBe(false);
    if (!derived.ok) expect(derived.reason).toMatch(/ON CONFLICT/);
  });
});
