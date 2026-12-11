import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGliteExecutor } from '../src/agent/postgres/pglite-executor';
import type { SqlExecutor } from '../src/agent/postgres/executor';
import {
  FilePromotionLedger,
  PromotionLedgerError,
  resolveEntryStatus,
  resolveLedgerStatus,
  type PromotionLedgerEntry,
} from '../src/agent/promotion/ledger';

const cleanup: Array<() => Promise<void>> = [];
const pglite: PGliteExecutor[] = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const close = cleanup.pop();
    if (close) await close();
  }
  while (pglite.length > 0) {
    const executor = pglite.pop();
    if (executor) await executor.close();
  }
});

async function ledgerPath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sequelflow-ledger-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'promotion-ledger.jsonl');
}

const summary = { inserts: 0, updates: 2, deletes: 0, total: 2 };

function input(planId: string) {
  return {
    planId,
    planDigest: 'a'.repeat(64),
    targetIdentity: 'b'.repeat(64),
    sandboxId: 'sbx_1',
    summary,
    coverageExecutions: 1,
  };
}

function entry(overrides: Partial<PromotionLedgerEntry> = {}): PromotionLedgerEntry {
  const now = new Date().toISOString();
  return {
    ...input('plan_1'),
    status: 'pending',
    attempts: 1,
    startedAt: now,
    updatedAt: now,
    resolvedAgainstTarget: false,
    ...overrides,
  };
}

async function executor(): Promise<PGliteExecutor> {
  const created = await PGliteExecutor.create();
  pglite.push(created);
  return created;
}

async function committedXid(target: PGliteExecutor): Promise<string> {
  return target.transaction(async (tx) => {
    const result = await tx.query<{ xid: string }>('SELECT pg_current_xact_id()::text AS xid');
    return result.rows[0]?.xid ?? '';
  });
}

async function abortedXid(target: PGliteExecutor): Promise<string> {
  let xid = '';
  await expect(
    target.transaction(async (tx) => {
      const result = await tx.query<{ xid: string }>('SELECT pg_current_xact_id()::text AS xid');
      xid = result.rows[0]?.xid ?? '';
      throw new Error('roll back');
    }),
  ).rejects.toThrow('roll back');
  return xid;
}

describe('durable promotion ledger', () => {
  it('persists an attempt across ledger instances', async () => {
    const file = await ledgerPath();
    const first = new FilePromotionLedger({ path: file });
    await first.begin(input('plan_1'));
    await first.setTransactionId('plan_1', '42');
    await first.finish('plan_1', 'committed');

    const second = new FilePromotionLedger({ path: file });
    const stored = await second.get('plan_1');
    expect(stored).toMatchObject({
      planId: 'plan_1',
      status: 'committed',
      xid: '42',
      attempts: 1,
      resolvedAgainstTarget: false,
    });
    expect(stored?.summary).toEqual(summary);
  });

  it('refuses to start an attempt twice unless the previous one aborted', async () => {
    const file = await ledgerPath();
    const ledger = new FilePromotionLedger({ path: file });
    await ledger.begin(input('plan_1'));
    await expect(ledger.begin(input('plan_1'))).rejects.toMatchObject({
      code: 'PLAN_ALREADY_ATTEMPTED',
    });

    await ledger.finish('plan_1', 'aborted', 'STALE_ROW');
    const retried = await ledger.begin(input('plan_1'));
    expect(retried.attempts).toBe(2);

    await ledger.finish('plan_1', 'committed');
    await expect(ledger.begin(input('plan_1'))).rejects.toMatchObject({
      code: 'PLAN_ALREADY_ATTEMPTED',
    });
  });

  it('does not let a torn final append poison later records', async () => {
    const file = await ledgerPath();
    const complete = JSON.stringify(entry({ planId: 'plan_1' }));
    await writeFile(file, `${complete}\n{"partial":`, 'utf8');

    const ledger = new FilePromotionLedger({ path: file });
    expect(await ledger.get('plan_1')).toMatchObject({ status: 'pending' });
    await ledger.begin(input('plan_2'));

    const text = await readFile(file, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    expect(JSON.parse(text.trim().split('\n').at(-1) ?? '{}')).toMatchObject({
      planId: 'plan_2',
    });
  });

  it('fails closed when the ledger is corrupt', async () => {
    const file = await ledgerPath();
    await writeFile(file, 'not-json\n', 'utf8');
    const ledger = new FilePromotionLedger({ path: file });
    await expect(ledger.get('plan_1')).rejects.toBeInstanceOf(PromotionLedgerError);
    await expect(ledger.begin(input('plan_1'))).rejects.toMatchObject({
      code: 'LEDGER_UNAVAILABLE',
    });
  });
});

describe('promotion status resolution', () => {
  it('confirms a committed target transaction from its xid', async () => {
    const target = await executor();
    const xid = await committedXid(target);
    const resolution = await resolveEntryStatus(entry({ xid }), {
      identity: 'b'.repeat(64),
      executor: target,
    });
    expect(resolution).toEqual({ status: 'resolved-committed', resolvedAgainstTarget: true });
    expect(await resolveLedgerStatus(target, xid)).toBe('committed');
  });

  it('confirms an aborted target transaction from its xid', async () => {
    const target = await executor();
    const xid = await abortedXid(target);
    const resolution = await resolveEntryStatus(entry({ xid }), {
      identity: 'b'.repeat(64),
      executor: target,
    });
    expect(resolution).toEqual({ status: 'resolved-aborted', resolvedAgainstTarget: true });
  });

  it('keeps a still-running target transaction pending, not aborted', async () => {
    const inProgress: SqlExecutor = {
      async query<T extends object>() {
        return {
          rows: [{ status: 'in progress' }] as T[],
          fields: [],
          rowCount: 1,
        };
      },
      async exec() {},
      async transaction(callback) {
        return callback(inProgress);
      },
      async close() {},
    };
    const resolution = await resolveEntryStatus(entry({ xid: '123' }), {
      identity: 'b'.repeat(64),
      executor: inProgress,
    });
    expect(resolution).toEqual({
      status: 'pending',
      resolvedAgainstTarget: false,
      reason: 'still-in-progress',
    });
  });

  it('reports a recorded outcome as unconfirmed until the target confirms it', async () => {
    expect(await resolveEntryStatus(entry({ status: 'committed' }))).toEqual({
      status: 'committed',
      resolvedAgainstTarget: false,
    });
    expect(await resolveEntryStatus(entry({ status: 'aborted' }))).toEqual({
      status: 'aborted',
      resolvedAgainstTarget: false,
    });
    expect(
      await resolveEntryStatus(
        entry({ status: 'committed', resolvedAgainstTarget: true }),
        undefined,
      ),
    ).toEqual({ status: 'resolved-committed', resolvedAgainstTarget: true });
  });

  it('treats an unknown or invalid xid as unknown, never as a rollback', async () => {
    const target = await executor();
    expect(await resolveLedgerStatus(target, '999999999')).toBe('unknown');
    expect(await resolveLedgerStatus(target, 'not-a-number')).toBe('unknown');
    const resolution = await resolveEntryStatus(entry({ xid: '999999999' }), {
      identity: 'b'.repeat(64),
      executor: target,
    });
    expect(resolution).toEqual({
      status: 'unknown',
      resolvedAgainstTarget: false,
      reason: 'target-could-not-confirm',
    });
  });

  it('never trusts a different target endpoint', async () => {
    const target = await executor();
    const xid = await committedXid(target);
    const resolution = await resolveEntryStatus(entry({ xid }), {
      identity: 'c'.repeat(64),
      executor: target,
    });
    expect(resolution).toEqual({
      status: 'unknown',
      resolvedAgainstTarget: false,
      reason: 'identity-mismatch',
    });
  });

  it('reports why an unknown entry cannot be resolved', async () => {
    const target = await executor();
    expect(await resolveEntryStatus(entry())).toEqual({
      status: 'unknown',
      resolvedAgainstTarget: false,
      reason: 'no-xid',
    });
    expect(await resolveEntryStatus(entry({ xid: '42' }), undefined)).toEqual({
      status: 'unknown',
      resolvedAgainstTarget: false,
      reason: 'no-target',
    });
    expect(
      await resolveEntryStatus(entry({ xid: '999999999' }), {
        identity: 'b'.repeat(64),
        executor: target,
      }).then((result) => result.status),
    ).toBe('unknown');
  });
});
