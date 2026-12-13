import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  HistoryLog,
  HistoryQueryError,
  connectionClosedEvent,
  connectionFailedEvent,
  connectionOpenedEvent,
  planAppliedEvent,
  planBlockedEvent,
  planCreatedEvent,
  sandboxDestroyedEvent,
  sandboxFailedEvent,
  sandboxResetEvent,
  statementExecutedEvent,
  statementFailedEvent,
  statementRejectedEvent,
  type HistoryEvent,
} from '../src/agent/history';

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const close = cleanup.pop();
    if (close) await close();
  }
});

async function workspace(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sequelflow-history-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const statement = {
  sandboxId: 'sbx_1',
  executionId: 'exec_1',
  sql: "update app.users set name = name || '!'",
  statementType: 'UpdateStmt',
  risk: 'medium',
  category: 'row-mutation',
  readOnly: false,
  changeCount: 2,
  truncated: false,
  schemaChanged: false,
  retained: true,
  durationMs: 12,
  images: [
    {
      id: 'chg_1',
      schema: 'app',
      table: 'users',
      operation: 'UPDATE',
      before: { id: 1, name: 'Ada' },
      after: { id: 1, name: 'Ada!' },
    },
  ],
};

const plan = {
  planId: 'promo_1',
  sandboxId: 'sbx_1',
  digest: 'a'.repeat(64),
  targetIdentity: 'b'.repeat(64),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  steps: { inserts: 0, updates: 2, deletes: 0 },
  coverage: 1,
  blockers: [],
  warnings: 0,
};

function eventAt(at: string): HistoryEvent {
  return { ...statementExecutedEvent(statement, { storeImages: false }), at };
}

describe('review history', () => {
  it('persists events and reads them back in order', async () => {
    const dir = await workspace();
    const file = path.join(dir, 'review-history.jsonl');
    const first = new HistoryLog({ path: file });
    expect(
      await first.record(statementExecutedEvent(statement, { storeImages: false })),
    ).toBeUndefined();
    await first.record(planCreatedEvent(plan));
    await first.record(
      planAppliedEvent({
        planId: plan.planId,
        sandboxId: plan.sandboxId,
        targetIdentity: plan.targetIdentity,
        xid: '42',
        durationMs: 30,
        beforeFingerprint: 'c'.repeat(64),
        afterFingerprint: 'd'.repeat(64),
        ledgerRecorded: true,
        steps: plan.steps,
      }),
    );

    const second = new HistoryLog({ path: file });
    const exported = await second.export();
    expect(exported.events.map((event) => event.kind)).toEqual([
      'statement.executed',
      'plan.created',
      'plan.applied',
    ]);
    expect(exported.events[2]?.data).toMatchObject({ xid: '42', ledgerRecorded: true });
    expect(exported.diagnostics).toMatchObject({ droppedEvents: 0, prunedEvents: 0 });
  });

  it('records no row values unless images are enabled', async () => {
    const dir = await workspace();
    const file = path.join(dir, 'review-history.jsonl');
    const plain = new HistoryLog({ path: file });
    await plain.record(statementExecutedEvent(statement, { storeImages: false }));
    expect(await readFile(file, 'utf8')).not.toContain('Ada');

    const imagesFile = path.join(dir, 'review-history-images.jsonl');
    const images = new HistoryLog({ path: imagesFile, storeImages: true });
    await images.record(statementExecutedEvent(statement, { storeImages: true }));
    expect(await readFile(imagesFile, 'utf8')).toContain('Ada');
    const exported = await images.export();
    expect(exported.events[0]?.data.images).toBeDefined();
  });

  it('omits oversized images with a reason instead of writing them', async () => {
    const dir = await workspace();
    const file = path.join(dir, 'review-history.jsonl');
    const history = new HistoryLog({ path: file, storeImages: true });
    const huge = {
      ...statement,
      images: [{ huge: 'x'.repeat(200_000) }],
    };
    await history.record(statementExecutedEvent(huge, { storeImages: true }));
    const exported = await history.export();
    expect(exported.events[0]?.data).toMatchObject({ imagesOmitted: 'over-budget' });
    expect(exported.events[0]?.data.images).toBeUndefined();
  });

  it('prunes events older than the retention window and keeps newer ones', async () => {
    const dir = await workspace();
    const file = path.join(dir, 'review-history.jsonl');
    const now = new Date('2026-06-01T00:00:00.000Z');
    const old = new Date(now.getTime() - 120 * 24 * 60 * 60 * 1000).toISOString();
    const recent = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(file, `${JSON.stringify(eventAt(old))}\n${JSON.stringify(eventAt(recent))}\n`);

    const history = new HistoryLog({ path: file, retentionDays: 90, now: () => now });
    const exported = await history.export();
    expect(exported.events).toHaveLength(1);
    expect(exported.events[0]?.at).toBe(recent);
    expect(exported.diagnostics.prunedEvents).toBe(1);
    const text = await readFile(file, 'utf8');
    expect(text.trim().split('\n')).toHaveLength(1);
  });

  it('keeps everything when retention is disabled', async () => {
    const dir = await workspace();
    const file = path.join(dir, 'review-history.jsonl');
    const old = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(file, `${JSON.stringify(eventAt(old))}\n`);
    const history = new HistoryLog({ path: file, retentionDays: 0 });
    const exported = await history.export();
    expect(exported.events).toHaveLength(1);
    expect(exported.retentionDays).toBe(0);
  });

  it('archives a corrupt journal as evidence and continues', async () => {
    const dir = await workspace();
    const file = path.join(dir, 'review-history.jsonl');
    await writeFile(file, 'not-json\n');
    const history = new HistoryLog({ path: file });
    expect(await history.record(planBlockedEvent(plan))).toBeUndefined();
    const exported = await history.export();
    expect(exported.events).toHaveLength(1);
    expect(exported.diagnostics.corruptArchives).toBe(1);
    const files = await readdir(dir);
    expect(files.some((name) => name.includes('.corrupt-'))).toBe(true);
  });

  it('loads a corrupt journal once when reads and writes race', async () => {
    const dir = await workspace();
    const file = path.join(dir, 'review-history.jsonl');
    await writeFile(file, 'not-json\n');
    const history = new HistoryLog({ path: file });
    const results = await Promise.all([
      history.export(),
      history.export(),
      history.record(planCreatedEvent(plan)),
    ]);
    expect(results).toHaveLength(3);
    const archives = (await readdir(dir)).filter((name) => name.includes('.corrupt-'));
    expect(archives).toHaveLength(1);
    const exported = await history.export();
    expect(exported.diagnostics.corruptArchives).toBe(1);
    expect(exported.events.map((event) => event.kind)).toEqual(['plan.created']);
  });

  it('repairs a torn final append', async () => {
    const dir = await workspace();
    const file = path.join(dir, 'review-history.jsonl');
    const complete = JSON.stringify(planCreatedEvent(plan));
    await writeFile(file, `${complete}\n{"partial":`, 'utf8');
    const history = new HistoryLog({ path: file });
    await history.record(planBlockedEvent(plan));
    const exported = await history.export();
    expect(exported.events.map((event) => event.kind)).toEqual(['plan.created', 'plan.blocked']);
    expect((await readFile(file, 'utf8')).endsWith('\n')).toBe(true);
  });

  it('never throws when the journal cannot be written', async () => {
    const dir = await workspace();
    const blocker = path.join(dir, 'blocker');
    await writeFile(blocker, 'not a directory', 'utf8');
    const history = new HistoryLog({ path: path.join(blocker, 'review-history.jsonl') });
    const warning = await history.record(planCreatedEvent(plan));
    expect(warning).toContain('review history');
    expect(history.diagnostics().droppedEvents).toBe(1);
    expect(history.diagnostics().lastError).toBe('write-failed');
  });

  it('bounds an export by count and reports truncation', async () => {
    const dir = await workspace();
    const file = path.join(dir, 'review-history.jsonl');
    const history = new HistoryLog({ path: file });
    for (let index = 0; index < 5; index += 1) {
      await history.record(planCreatedEvent({ ...plan, planId: `promo_${String(index)}` }));
    }
    const exported = await history.export({ limit: 2 });
    expect(exported.events).toHaveLength(2);
    expect(exported.totalEvents).toBe(5);
    expect(exported.truncated).toBe(true);
  });
});

const connection = {
  connectionId: 'conn_1',
  purpose: 'source',
  host: 'db.internal',
  port: 5432,
  database: 'app',
  serverVersion: '16.4',
  readOnly: true,
};

describe('review history event schema', () => {
  it('serializes the lifecycle event kinds with the v2 envelope', async () => {
    const dir = await workspace();
    const file = path.join(dir, 'review-history.jsonl');
    const history = new HistoryLog({ path: file });
    await history.record(connectionOpenedEvent(connection));
    await history.record(
      connectionFailedEvent({
        ...connection,
        stage: 'open',
        code: 'CONNECTION_FAILED',
        durationMs: 5,
      }),
    );
    await history.record(
      connectionClosedEvent({
        connectionId: connection.connectionId,
        purpose: connection.purpose,
        host: connection.host,
        database: connection.database,
        durationMs: 10,
      }),
    );
    await history.record(
      sandboxResetEvent({ sandboxId: 'sbx_1', provider: 'pglite', outcome: 'ok' }),
    );
    await history.record(
      sandboxDestroyedEvent({
        sandboxId: 'sbx_1',
        provider: 'pglite',
        outcome: 'failed',
        code: 'X',
      }),
    );
    await history.record(
      sandboxFailedEvent({
        sandboxId: 'sbx_1',
        provider: 'pglite',
        stage: 'snapshot',
        dataMode: 'none',
        code: 'SNAPSHOT_FAILED',
        durationMs: 3,
      }),
    );
    await history.record(
      statementRejectedEvent({
        sandboxId: 'sbx_1',
        contextId: 'ctx_1',
        sql: 'drop table secrets',
        stage: 'policy',
        code: 'POLICY_BLOCKED',
        codes: ['DROP_TABLE'],
      }),
    );
    await history.record(
      statementFailedEvent({
        sandboxId: 'sbx_1',
        contextId: 'ctx_2',
        sql: 'select 1/0',
        stage: 'database',
        code: 'SANDBOX_EXECUTION_FAILED',
      }),
    );

    const exported = await history.export();
    expect(exported.events.map((event) => event.kind)).toEqual([
      'connection.opened',
      'connection.failed',
      'connection.closed',
      'sandbox.reset',
      'sandbox.destroyed',
      'sandbox.failed',
      'statement.rejected',
      'statement.failed',
    ]);
    expect(exported.events.every((event) => event.v === 2)).toBe(true);
    const text = await readFile(file, 'utf8');
    expect(text).not.toContain('docker');
  });

  it('reads legacy Milestone 15 lines as version 1 without rewriting them', async () => {
    const dir = await workspace();
    const file = path.join(dir, 'review-history.jsonl');
    const legacy = planCreatedEvent(plan);
    const legacyLine = JSON.stringify({
      id: legacy.id,
      kind: legacy.kind,
      at: legacy.at,
      sandboxId: legacy.sandboxId,
      planId: legacy.planId,
      data: legacy.data,
    });
    await writeFile(file, `${legacyLine}\n`);

    const history = new HistoryLog({ path: file, retentionDays: 0 });
    const page = await history.list();
    expect(page.events).toHaveLength(1);
    expect(page.events[0]?.v).toBe(1);
    expect(page.events[0]?.kind).toBe('plan.created');
    expect(await readFile(file, 'utf8')).toBe(`${legacyLine}\n`);
  });

  it('never stores SQL text for rejected or failed statements', () => {
    const secret = "delete from app.users where token = 'super-secret'";
    const rejected = statementRejectedEvent({
      sandboxId: 'sbx_1',
      contextId: 'ctx_1',
      sql: secret,
      stage: 'policy',
      code: 'POLICY_BLOCKED',
    });
    const failed = statementFailedEvent({
      sandboxId: 'sbx_1',
      contextId: 'ctx_1',
      sql: secret,
      stage: 'database',
      code: 'SANDBOX_EXECUTION_FAILED',
    });
    for (const event of [rejected, failed]) {
      const line = JSON.stringify(event);
      expect(line).not.toContain('super-secret');
      expect(line).not.toContain('app.users');
      expect(event.data.sql).toBeUndefined();
      expect(String(event.data.sqlFingerprint)).toMatch(/^[a-f0-9]{32}$/);
      expect(event.data.sqlLength).toBe(secret.length);
    }
  });

  it('bounds reason codes and never records credentials or row values in lifecycle events', () => {
    const event = connectionOpenedEvent({
      ...connection,
      host: 'h'.repeat(1_000),
      database: 'd'.repeat(1_000),
    });
    expect(String(event.data.host).length).toBeLessThanOrEqual(200);
    expect(String(event.data.database).length).toBeLessThanOrEqual(200);
    expect(JSON.stringify(event)).not.toContain('password');

    const rejected = statementRejectedEvent({
      sandboxId: 'sbx_1',
      contextId: 'ctx_1',
      sql: 'select 1',
      stage: 'policy',
      code: 'POLICY_BLOCKED',
      codes: Array.from({ length: 50 }, (_, index) => `code_${String(index)}`),
    });
    expect(rejected.data.codes).toHaveLength(20);
  });

  it('preserves the size backstop for new event kinds', async () => {
    const dir = await workspace();
    const file = path.join(dir, 'review-history.jsonl');
    const history = new HistoryLog({ path: file, maxBytes: 2_000 });
    for (let index = 0; index < 20; index += 1) {
      await history.record(
        sandboxResetEvent({ sandboxId: `sbx_${String(index)}`, provider: 'pglite', outcome: 'ok' }),
      );
    }
    const exported = await history.export();
    expect(exported.events.length).toBeLessThan(20);
    expect(exported.diagnostics.prunedEvents).toBeGreaterThan(0);
    expect((await readFile(file, 'utf8')).length).toBeLessThanOrEqual(2_000);
  });
});

function pageEvent(index: number, at: Date): HistoryEvent {
  return planCreatedEvent({ ...plan, planId: `promo_${String(index)}` }, at);
}

describe('history.list pagination', () => {
  it('returns an empty page for a missing journal', async () => {
    const dir = await workspace();
    const history = new HistoryLog({ path: path.join(dir, 'review-history.jsonl') });
    const page = await history.list();
    expect(page.events).toEqual([]);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeUndefined();
    expect(page.totalEvents).toBe(0);
  });

  it('returns newest first and pages with a stable cursor', async () => {
    const dir = await workspace();
    const history = new HistoryLog({ path: path.join(dir, 'review-history.jsonl') });
    const base = new Date('2026-06-01T00:00:00.000Z').getTime();
    for (let index = 0; index < 5; index += 1) {
      await history.record(pageEvent(index, new Date(base + index * 1_000)));
    }

    const first = await history.list({ limit: 2 });
    expect(first.events.map((event) => event.planId)).toEqual(['promo_4', 'promo_3']);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBeDefined();

    const second = await history.list({ limit: 2, cursor: first.nextCursor });
    expect(second.events.map((event) => event.planId)).toEqual(['promo_2', 'promo_1']);
    const third = await history.list({ limit: 2, cursor: second.nextCursor });
    expect(third.events.map((event) => event.planId)).toEqual(['promo_0']);
    expect(third.hasMore).toBe(false);
  });

  it('does not duplicate or skip events when the journal gains a newer event between pages', async () => {
    const dir = await workspace();
    const history = new HistoryLog({ path: path.join(dir, 'review-history.jsonl') });
    const base = new Date('2026-06-01T00:00:00.000Z').getTime();
    for (let index = 0; index < 4; index += 1) {
      await history.record(pageEvent(index, new Date(base + index * 1_000)));
    }
    const first = await history.list({ limit: 2 });
    await history.record(pageEvent(99, new Date(base + 99_000)));
    const second = await history.list({ limit: 10, cursor: first.nextCursor });
    expect(second.events.map((event) => event.planId)).toEqual(['promo_1', 'promo_0']);
    expect(second.events.some((event) => event.planId === 'promo_99')).toBe(false);
  });

  it('orders by timestamp even when events are appended out of order', async () => {
    const dir = await workspace();
    const history = new HistoryLog({ path: path.join(dir, 'review-history.jsonl') });
    await history.record(pageEvent(2, new Date('2026-06-03T00:00:00.000Z')));
    await history.record(pageEvent(0, new Date('2026-06-01T00:00:00.000Z')));
    await history.record(pageEvent(1, new Date('2026-06-02T00:00:00.000Z')));

    const page = await history.list({ limit: 10 });
    expect(page.events.map((event) => event.planId)).toEqual(['promo_2', 'promo_1', 'promo_0']);
  });

  it('breaks timestamp ties by event id', async () => {
    const dir = await workspace();
    const file = path.join(dir, 'review-history.jsonl');
    const at = '2026-06-01T00:00:00.000Z';
    const low = { ...pageEvent(1, new Date(at)), id: 'hist_a' };
    const high = { ...pageEvent(2, new Date(at)), id: 'hist_b' };
    await writeFile(file, `${JSON.stringify(low)}\n${JSON.stringify(high)}\n`);
    const history = new HistoryLog({ path: file, retentionDays: 0 });
    const first = await history.list({ limit: 1 });
    expect(first.events[0]?.id).toBe('hist_b');
    const second = await history.list({ limit: 1, cursor: first.nextCursor });
    expect(second.events[0]?.id).toBe('hist_a');
  });

  it('reports a stale cursor when retention removed its anchor', async () => {
    const dir = await workspace();
    const file = path.join(dir, 'review-history.jsonl');
    const now = new Date('2026-06-01T00:00:00.000Z');
    const day = 24 * 60 * 60 * 1000;
    const oldest = new Date(now.getTime() - 130 * day);
    const old = new Date(now.getTime() - 120 * day);
    const recent = new Date(now.getTime() - 2 * day);
    const lines = [pageEvent(0, oldest), pageEvent(1, old), pageEvent(2, recent)]
      .map((event) => JSON.stringify(event))
      .join('\n');
    await writeFile(file, `${lines}\n`);

    const before = new HistoryLog({ path: file, retentionDays: 0, now: () => now });
    const page = await before.list({ limit: 2 });
    expect(page.hasMore).toBe(true);
    const cursor = page.nextCursor;
    expect(cursor).toBeDefined();

    const after = new HistoryLog({ path: file, retentionDays: 90, now: () => now });
    const stale = await after.list({ cursor });
    expect(stale.events).toEqual([]);
    expect(stale.staleCursor).toBe(true);
  });

  it('filters by kind, date, context and plan', async () => {
    const dir = await workspace();
    const history = new HistoryLog({ path: path.join(dir, 'review-history.jsonl') });
    await history.record(pageEvent(1, new Date('2026-06-01T00:00:00.000Z')));
    await history.record(pageEvent(2, new Date('2026-06-02T00:00:00.000Z')));
    await history.record(
      statementRejectedEvent({
        sandboxId: 'sbx_9',
        contextId: 'ctx_9',
        sql: 'drop table x',
        stage: 'policy',
        code: 'POLICY_BLOCKED',
      }),
    );

    const kinds = await history.list({ kinds: ['plan.created'] });
    expect(kinds.events.every((event) => event.kind === 'plan.created')).toBe(true);
    expect(kinds.events).toHaveLength(2);

    const dated = await history.list({ from: '2026-06-02', to: '2026-06-02' });
    expect(dated.events.map((event) => event.planId)).toEqual(['promo_2']);

    const byContext = await history.list({ contextId: 'sbx_9' });
    expect(byContext.events.map((event) => event.kind)).toEqual(['statement.rejected']);

    const byPlan = await history.list({ planId: 'promo_1' });
    expect(byPlan.events.map((event) => event.planId)).toEqual(['promo_1']);
  });

  it('caps the page size at 100 and bounds the response', async () => {
    const dir = await workspace();
    const history = new HistoryLog({ path: path.join(dir, 'review-history.jsonl') });
    const base = new Date('2026-06-01T00:00:00.000Z').getTime();
    for (let index = 0; index < 150; index += 1) {
      await history.record(pageEvent(index, new Date(base + index * 1_000)));
    }
    const page = await history.list({ limit: 10_000 });
    expect(page.events).toHaveLength(100);
    expect(page.hasMore).toBe(true);
    expect(page.totalEvents).toBe(150);
  });

  it('rejects malformed cursors and inverted date ranges', async () => {
    const dir = await workspace();
    const history = new HistoryLog({ path: path.join(dir, 'review-history.jsonl') });
    await expect(history.list({ cursor: '%%%' })).rejects.toBeInstanceOf(HistoryQueryError);
    await expect(history.list({ cursor: '%%%' })).rejects.toMatchObject({
      code: 'HISTORY_CURSOR_INVALID',
    });
    await expect(history.list({ from: '2026-06-02', to: '2026-06-01' })).rejects.toMatchObject({
      code: 'HISTORY_FILTER_INVALID',
    });
  });
});
