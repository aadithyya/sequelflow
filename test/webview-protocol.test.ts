import { describe, expect, it } from 'vitest';
import {
  historyEventKindSchema as agentHistoryKindSchema,
  methodSchemas,
  validateMethodResult,
} from '../src/protocol/agent';
import { historyKindSchema, webviewMessageSchema } from '../src/protocol/webview';

describe('webview request contract', () => {
  it('accepts a bounded history request with filters', () => {
    const parsed = webviewMessageSchema.safeParse({
      type: 'historyList',
      limit: 50,
      cursor: 'eyJhdCI6IjIwMjYtMDYtMDEiLCJpZCI6Imhpc3RfMSJ9',
      kinds: ['sandbox.created', 'statement.rejected'],
      from: '2026-06-01',
      to: '2026-06-02',
      contextId: 'ctx_1',
      planId: 'promo_1',
    });
    expect(parsed.success).toBe(true);
  });

  it('rejects an unbounded page, an oversized cursor, and an empty filter list', () => {
    expect(webviewMessageSchema.safeParse({ type: 'historyList', limit: 101 }).success).toBe(false);
    expect(webviewMessageSchema.safeParse({ type: 'historyList', limit: 0 }).success).toBe(false);
    expect(
      webviewMessageSchema.safeParse({ type: 'historyList', cursor: 'x'.repeat(513) }).success,
    ).toBe(false);
    expect(webviewMessageSchema.safeParse({ type: 'historyList', kinds: [] }).success).toBe(false);
  });

  it('rejects an unknown event kind and a malformed or inverted date range', () => {
    expect(
      webviewMessageSchema.safeParse({ type: 'historyList', kinds: ['future.kind'] }).success,
    ).toBe(false);
    expect(
      webviewMessageSchema.safeParse({ type: 'historyList', from: '06/01/2026' }).success,
    ).toBe(false);
    expect(
      webviewMessageSchema.safeParse({
        type: 'historyList',
        from: '2026-06-02',
        to: '2026-06-01',
      }).success,
    ).toBe(false);
  });

  it('rejects a webview-supplied path and any unknown field', () => {
    expect(
      webviewMessageSchema.safeParse({ type: 'historyList', path: '/tmp/history.jsonl' }).success,
    ).toBe(false);
    expect(
      webviewMessageSchema.safeParse({ type: 'exportHistory', path: '/tmp/export.json' }).success,
    ).toBe(false);
    expect(webviewMessageSchema.safeParse({ type: 'exportHistory' }).success).toBe(true);
  });

  it('treats promotion status as a lookup, not an action', () => {
    expect(
      webviewMessageSchema.safeParse({ type: 'promotionStatus', planId: 'promo_1' }).success,
    ).toBe(true);
    expect(webviewMessageSchema.safeParse({ type: 'promotionStatus' }).success).toBe(false);
    expect(
      webviewMessageSchema.safeParse({ type: 'promotionStatus', planId: 'promo_1', retry: true })
        .success,
    ).toBe(false);
  });

  it('keeps the webview kind list in sync with the agent protocol', () => {
    expect([...historyKindSchema.options].sort()).toEqual(
      [...agentHistoryKindSchema.options].sort(),
    );
  });
});

describe('history.list protocol contract', () => {
  const page = {
    events: [
      {
        id: 'hist_1',
        kind: 'statement.rejected',
        at: '2026-06-01T00:00:00.000Z',
        v: 2,
        sandboxId: 'sbx_1',
        contextId: 'ctx_1',
        data: { stage: 'policy', code: 'POLICY_BLOCKED', sqlFingerprint: 'a'.repeat(32) },
      },
    ],
    hasMore: false,
    staleCursor: false,
    totalEvents: 1,
    scanned: 1,
    retentionDays: 90,
    storeImages: false,
    oldestEventAt: '2026-06-01T00:00:00.000Z',
    newestEventAt: '2026-06-01T00:00:00.000Z',
    diagnostics: { droppedEvents: 0, corruptArchives: 0, prunedEvents: 0 },
  };

  it('validates a bounded page and stays forward-compatible with new fields', () => {
    expect(validateMethodResult('history.list', page).ok).toBe(true);
    expect(validateMethodResult('history.list', { ...page, futureField: true }).ok).toBe(true);
  });

  it('rejects a page that omits the cursor or retention contract', () => {
    const withoutStale: Record<string, unknown> = { ...page };
    delete withoutStale.staleCursor;
    expect(validateMethodResult('history.list', withoutStale).ok).toBe(false);
    const withoutRetention: Record<string, unknown> = { ...page };
    delete withoutRetention.retentionDays;
    expect(validateMethodResult('history.list', withoutRetention).ok).toBe(false);
  });

  it('rejects an event kind the protocol never declared', () => {
    const invalid = { ...page, events: [{ ...page.events[0], kind: 'sandbox.exec' }] };
    expect(validateMethodResult('history.list', invalid).ok).toBe(false);
  });

  it('rejects unbounded or malformed requests at the protocol boundary', () => {
    const schema = methodSchemas['history.list'];
    expect(schema.safeParse({ limit: 100 }).success).toBe(true);
    expect(schema.safeParse({ limit: 101 }).success).toBe(false);
    expect(schema.safeParse({ cursor: '' }).success).toBe(false);
    expect(schema.safeParse({ from: '2026-06-02', to: '2026-06-01' }).success).toBe(false);
    expect(schema.safeParse({ planId: 'promo_1', extra: true }).success).toBe(false);
  });
});
