import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  HistoryLog,
  planAppliedEvent,
  planBlockedEvent,
  planCreatedEvent,
  statementExecutedEvent,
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
