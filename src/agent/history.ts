import { mkdir, open, readFile, rename, stat, truncate } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { newId, sha256, type JsonSafe } from '../core/util/json';
import { FileLock } from '../core/util/file-lock';

/**
 * The review history is an append-only audit journal of what SequelFlow
 * observed and did: sandboxes created, statements executed, plans built or
 * blocked, and plans applied, rejected or expired.
 *
 * It is deliberately separate from the promotion ledger. The ledger answers a
 * correctness question ("did this promotion commit, and may I retry it?") and is
 * never age-pruned, because deleting an unresolved attempt would destroy the
 * only record of an uncertain commit. The history answers an audit question
 * ("what happened in this review?") and follows a retention policy.
 *
 * Privacy defaults: row values are never written unless the operator opts in,
 * and even then only for statements whose captured images fit a fixed budget.
 * SQL text is recorded (it is the audit trail); see LIMITATIONS for the caveat
 * that user SQL can contain literals.
 */
export type HistoryEventKind =
  | 'sandbox.created'
  | 'sandbox.reset'
  | 'sandbox.destroyed'
  | 'sandbox.failed'
  | 'connection.opened'
  | 'connection.failed'
  | 'connection.closed'
  | 'statement.executed'
  | 'statement.rejected'
  | 'statement.failed'
  | 'plan.created'
  | 'plan.blocked'
  | 'plan.applied'
  | 'plan.rejected'
  | 'plan.expired';

/**
 * Schema version of an event envelope.
 *
 * Version 1 is the Milestone 15 envelope (no `v` field). Version 2 adds the
 * field and the lifecycle event kinds. Legacy lines are read as version 1 and
 * are never reinterpreted; re-serializing them records the version they were
 * understood as.
 */
export const HISTORY_SCHEMA_VERSION = 2;

export interface HistoryEvent {
  readonly id: string;
  readonly kind: HistoryEventKind;
  readonly at: string;
  /** Envelope schema version. Missing means version 1 (Milestone 15). */
  readonly v?: number;
  readonly sandboxId?: string;
  readonly planId?: string;
  readonly executionId?: string;
  /** Sandbox execution context the event belongs to, when there is one. */
  readonly contextId?: string;
  readonly targetIdentity?: string;
  /** Kind-specific fields. Identifiers, hashes and counts only by default. */
  readonly data: Record<string, JsonSafe>;
}

export const HISTORY_EVENT_KINDS: readonly HistoryEventKind[] = [
  'sandbox.created',
  'sandbox.reset',
  'sandbox.destroyed',
  'sandbox.failed',
  'connection.opened',
  'connection.failed',
  'connection.closed',
  'statement.executed',
  'statement.rejected',
  'statement.failed',
  'plan.created',
  'plan.blocked',
  'plan.applied',
  'plan.rejected',
  'plan.expired',
];

const MAX_SQL_CHARS = 16 * 1024;
const MAX_BLOCKERS = 20;
const MAX_BLOCKER_CHARS = 500;
const MAX_CODES = 20;
const MAX_CODE_CHARS = 100;
const MAX_LABEL_CHARS = 200;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const MAX_LINE_BYTES = 128 * 1024;
const IMAGE_BUDGET_BYTES = 64 * 1024;
const DEFAULT_EXPORT_BYTES = 8 * 1024 * 1024;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MAX_CURSOR_CHARS = 512;

export interface HistoryDiagnostics {
  /** Events that could not be persisted (disk error, oversized line). */
  readonly droppedEvents: number;
  /** Files rotated aside because they could not be parsed. */
  readonly corruptArchives: number;
  /** Events removed by the retention policy or the size backstop. */
  readonly prunedEvents: number;
  readonly lastError?: string;
}

export interface HistoryExport {
  readonly exportedAt: string;
  readonly retentionDays: number;
  readonly storeImages: boolean;
  readonly totalEvents: number;
  readonly events: HistoryEvent[];
  readonly truncated: boolean;
  readonly diagnostics: HistoryDiagnostics;
}

export interface HistoryLogOptions {
  readonly path: string;
  /** Days of history to keep. 0 disables age-based pruning. */
  readonly retentionDays?: number;
  readonly storeImages?: boolean;
  readonly maxBytes?: number;
  readonly now?: () => Date;
}

/** A history read that the caller can fix by correcting its request. */
export class HistoryQueryError extends Error {
  constructor(
    readonly code: 'HISTORY_CURSOR_INVALID' | 'HISTORY_FILTER_INVALID',
    message: string,
  ) {
    super(message);
    this.name = 'HistoryQueryError';
  }
}

export interface HistoryPageQuery {
  readonly limit?: number;
  /** Opaque cursor returned by a previous page. */
  readonly cursor?: string;
  readonly kinds?: readonly HistoryEventKind[];
  /** Inclusive lower bound, `YYYY-MM-DD` (UTC calendar day). */
  readonly from?: string;
  /** Inclusive upper bound, `YYYY-MM-DD` (UTC calendar day). */
  readonly to?: string;
  /** Matches the event's sandbox or sandbox execution context identifier. */
  readonly contextId?: string;
  readonly planId?: string;
}

export interface HistoryPage {
  readonly events: HistoryEvent[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
  /**
   * True when the cursor's anchor event is no longer in the journal (it was
   * pruned or the journal was archived), so the caller must restart from the
   * newest events instead of trusting an empty continuation.
   */
  readonly staleCursor: boolean;
  readonly totalEvents: number;
  readonly scanned: number;
  readonly retentionDays: number;
  readonly storeImages: boolean;
  readonly oldestEventAt?: string;
  readonly newestEventAt?: string;
  readonly diagnostics: HistoryDiagnostics;
}

export class HistoryLog {
  private readonly path: string;
  private readonly retentionDays: number;
  private readonly storeImages: boolean;
  private readonly maxBytes: number;
  private readonly now: () => Date;
  private events: HistoryEvent[] = [];
  /**
   * Lazily sorted ascending by `(at, id)`. The append order is not a total
   * order because a clock can repeat and ids are random, so pagination must
   * sort explicitly. Invalidated by every mutation.
   */
  private ordered: HistoryEvent[] | undefined;
  private bytes = 0;
  private loaded = false;
  private loading: Promise<void> | undefined;
  private queue: Promise<void> = Promise.resolve();
  private droppedEvents = 0;
  private corruptArchives = 0;
  private prunedEvents = 0;
  private lastError: string | undefined;

  private readonly lock: FileLock;

  constructor(options: HistoryLogOptions) {
    this.path = options.path;
    this.lock = new FileLock(this.path);
    this.retentionDays = Math.max(0, Math.floor(options.retentionDays ?? 90));
    this.storeImages = options.storeImages ?? false;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.now = options.now ?? (() => new Date());
  }

  get imagesEnabled(): boolean {
    return this.storeImages;
  }

  get retention(): number {
    return this.retentionDays;
  }

  /**
   * Append one event durably. Audit failures never fail the operation that is
   * being audited: the problem is counted and returned so a caller can surface
   * it as a warning.
   */
  async record(event: HistoryEvent): Promise<string | undefined> {
    const stamped: HistoryEvent = { ...event, v: HISTORY_SCHEMA_VERSION };
    let line: string;
    try {
      line = `${JSON.stringify(stamped)}\n`;
    } catch {
      this.droppedEvents += 1;
      this.lastError = 'event-not-serializable';
      return 'SequelFlow could not record this step in the review history. The operation was not affected.';
    }
    const bytes = Buffer.byteLength(line, 'utf8');
    if (bytes > MAX_LINE_BYTES) {
      this.droppedEvents += 1;
      this.lastError = 'event-too-large';
      return 'SequelFlow could not record this step in the review history because it was too large. The operation was not affected.';
    }

    const operation = this.queue.then(async () => {
      await this.lock.withLock(async () => {
        await this.ensureLoaded();
        if (this.bytes + bytes > this.maxBytes) {
          // Retention is the primary bound; this is a size backstop so a busy
          // reviewer cannot fill the disk. Oldest events go first.
          const target = Math.floor(this.maxBytes * 0.75);
          const keep: string[] = [];
          let keptBytes = 0;
          for (const existing of [...this.events].reverse()) {
            const existingBytes = Buffer.byteLength(`${JSON.stringify(existing)}\n`, 'utf8');
            if (keptBytes + existingBytes > target) break;
            keep.unshift(`${JSON.stringify(existing)}\n`);
            keptBytes += existingBytes;
          }
          const removed = this.events.length - keep.length;
          await this.rewrite(keep, keptBytes);
          this.events = [...this.events].slice(removed);
          this.ordered = undefined;
          this.prunedEvents += removed;
        }
        const handle = await open(this.path, 'a', 0o600);
        try {
          await handle.writeFile(line, 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
        this.bytes += bytes;
        this.events.push(stamped);
        this.ordered = undefined;
      });
    });

    try {
      await operation;
      return undefined;
    } catch {
      this.droppedEvents += 1;
      this.lastError = 'write-failed';
      return 'SequelFlow could not append to the review history. The operation was not affected.';
    } finally {
      // Keep the queue alive after a failure so one bad append does not poison
      // every later event.
      this.queue = operation.then(
        () => undefined,
        () => undefined,
      );
    }
  }

  async export(
    options: { readonly limit?: number; readonly maxBytes?: number } = {},
  ): Promise<HistoryExport> {
    return this.lock.withLock(async () => {
      await this.queue;
      await this.ensureLoaded();
      const limit = Math.max(1, Math.min(options.limit ?? 20_000, 50_000));
      const budget = options.maxBytes ?? DEFAULT_EXPORT_BYTES;
      const events: HistoryEvent[] = [];
      let bytes = 0;
      for (const event of this.events) {
        if (events.length >= limit) break;
        const size = Buffer.byteLength(JSON.stringify(event), 'utf8');
        if (events.length > 0 && bytes + size > budget) break;
        events.push(event);
        bytes += size;
      }
      return {
        exportedAt: this.now().toISOString(),
        retentionDays: this.retentionDays,
        storeImages: this.storeImages,
        totalEvents: this.events.length,
        events,
        truncated: events.length < this.events.length,
        diagnostics: this.diagnostics(),
      };
    });
  }

  diagnostics(): HistoryDiagnostics {
    return {
      droppedEvents: this.droppedEvents,
      corruptArchives: this.corruptArchives,
      prunedEvents: this.prunedEvents,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  /**
   * One bounded page of the journal, newest first.
   *
   * Ordering is `(at, id)` descending. The cursor carries the last event of the
   * previous page, so a page continues strictly *older* than that point:
   * concurrent appends are always newer and can never appear again, and no
   * event can be skipped. This stays correct when retention trims the front of
   * the journal, because trimming only removes events that are older than the
   * anchor.
   *
   * Filtering is one in-memory scan of the already-parsed journal. The file is
   * parsed once at load and is bounded by the 64 MiB cap, so a page never
   * re-reads or re-parses the file.
   */
  async list(query: HistoryPageQuery = {}): Promise<HistoryPage> {
    return this.lock.withLock(async () => {
      const limit = Math.max(
        1,
        Math.min(Math.floor(query.limit ?? DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE),
      );
      if (query.from && query.to && query.from > query.to) {
        throw new HistoryQueryError(
          'HISTORY_FILTER_INVALID',
          'The start of the date range is after its end.',
        );
      }
      const anchor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
      await this.queue;
      try {
        await this.ensureLoaded();
      } catch {
        // An unreadable journal must not crash the webview: report the problem and
        // let the audit write path keep counting failures. There is nothing to show.
        this.lastError = 'read-failed';
        return {
          events: [],
          hasMore: false,
          staleCursor: false,
          totalEvents: 0,
          scanned: 0,
          retentionDays: this.retentionDays,
          storeImages: this.storeImages,
          diagnostics: this.diagnostics(),
        };
      }

      const kinds = query.kinds && query.kinds.length > 0 ? new Set(query.kinds) : undefined;
      const from = query.from;
      const to = query.to;
      const contextId = query.contextId;
      const planId = query.planId;

      const events: HistoryEvent[] = [];
      let hasMore = false;
      let scanned = 0;
      const ordered = this.sorted();
      for (let index = ordered.length - 1; index >= 0; index -= 1) {
        const event = ordered[index];
        if (!event) continue;
        scanned += 1;
        if (kinds && !kinds.has(event.kind)) continue;
        // Event timestamps are ISO-8601 UTC, so a calendar-day comparison is a
        // string comparison. A line with a malformed timestamp stays visible
        // only when no date filter is applied.
        if (from || to) {
          const day = event.at.slice(0, 10);
          if (from && day < from) continue;
          if (to && day > to) continue;
        }
        if (contextId && event.sandboxId !== contextId && event.contextId !== contextId) continue;
        if (planId && event.planId !== planId) continue;
        if (anchor && !isOlderThan(event, anchor)) continue;
        if (events.length >= limit) {
          hasMore = true;
          break;
        }
        events.push(event);
      }

      const last = events[events.length - 1];
      const staleCursor =
        anchor !== undefined &&
        events.length === 0 &&
        !this.events.some((event) => event.id === anchor.id);
      const oldest = ordered[0];
      const newest = ordered[ordered.length - 1];
      return {
        events,
        hasMore,
        ...(hasMore && last ? { nextCursor: encodeCursor(last) } : {}),
        staleCursor,
        totalEvents: this.events.length,
        scanned,
        retentionDays: this.retentionDays,
        storeImages: this.storeImages,
        ...(oldest ? { oldestEventAt: oldest.at } : {}),
        ...(newest ? { newestEventAt: newest.at } : {}),
        diagnostics: this.diagnostics(),
      };
    });
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    // Concurrent callers (an export racing an append) must share one load, or
    // the second would archive or rewrite a file the first already moved.
    this.loading ??= this.load();
    await this.loading;
  }

  private async load(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    let info;
    try {
      info = await stat(this.path);
    } catch (error) {
      if (isNotFound(error)) {
        this.loaded = true;
        return;
      }
      throw error;
    }
    if (info.size > this.maxBytes) {
      // The file is larger than the configured bound (for example after the
      // operator lowered it). Keep it as evidence and start a fresh journal.
      await this.archive('oversize');
      this.loaded = true;
      return;
    }

    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch {
      throw new Error('The review history could not be read.');
    }

    // A crash can tear the append in flight. Drop the incomplete tail before a
    // later append is merged into it.
    if (text.length > 0 && !text.endsWith('\n')) {
      const lastNewline = text.lastIndexOf('\n');
      try {
        await truncate(this.path, Buffer.byteLength(text.slice(0, lastNewline + 1), 'utf8'));
      } catch {
        throw new Error('The review history has an incomplete record that could not be repaired.');
      }
      text = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : '';
    }

    const parsed: HistoryEvent[] = [];
    for (const line of text.split('\n')) {
      if (line.trim().length === 0) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        // History is not a correctness record: preserve the unreadable file as
        // evidence and continue with a fresh journal instead of blocking work.
        await this.archive('corrupt');
        this.loaded = true;
        return;
      }
      const event = parseEvent(value);
      if (!event) {
        await this.archive('corrupt');
        this.loaded = true;
        return;
      }
      parsed.push(event);
    }

    const cutoff =
      this.retentionDays > 0
        ? this.now().getTime() - this.retentionDays * 24 * 60 * 60 * 1000
        : undefined;
    const kept =
      cutoff === undefined
        ? parsed
        : parsed.filter((event) => {
            const at = Date.parse(event.at);
            return !Number.isFinite(at) || at >= cutoff;
          });
    const removed = parsed.length - kept.length;
    if (removed > 0) {
      const lines = kept.map((event) => `${JSON.stringify(event)}\n`);
      const bytes = lines.reduce((total, line) => total + Buffer.byteLength(line, 'utf8'), 0);
      await this.rewrite(lines, bytes);
      this.prunedEvents += removed;
    } else {
      this.bytes = Buffer.byteLength(text, 'utf8');
    }
    this.events = kept;
    this.ordered = undefined;
    this.loaded = true;
  }

  private async rewrite(lines: readonly string[], bytes: number): Promise<void> {
    const temporary = `${this.path}.tmp-${process.pid}-${Date.now()}`;
    const handle = await open(temporary, 'w', 0o600);
    try {
      await handle.writeFile(lines.join(''), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, this.path);
    this.bytes = bytes;
  }

  private async archive(reason: 'corrupt' | 'oversize'): Promise<void> {
    const stamp = this.now().toISOString().replace(/[:.]/g, '-');
    const destination = `${this.path}.${reason}-${stamp}`;
    try {
      await rename(this.path, destination);
    } catch {
      // If the file cannot be moved aside, refuse to overwrite it. The next
      // append will fail, be counted, and leave the evidence intact.
      throw new Error('The review history could not be archived.');
    }
    this.events = [];
    this.ordered = undefined;
    this.bytes = 0;
    this.corruptArchives += 1;
  }

  private sorted(): HistoryEvent[] {
    this.ordered ??= [...this.events].sort(compareOrder);
    return this.ordered;
  }
}

/** Ascending `(at, id)` order; deterministic when timestamps collide. */
function compareOrder(a: HistoryEvent, b: HistoryEvent): number {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

export interface SandboxCreatedInput {
  readonly sandboxId: string;
  readonly provider: {
    readonly kind: string;
    readonly engine?: string;
    readonly serverVersion?: string | null;
  };
  readonly fingerprint: string;
  readonly sourceFingerprint: string;
  readonly partial: boolean;
  readonly partialReasons: readonly string[];
  readonly rowCount: number;
  readonly tableCount: number;
  readonly dataMode: string;
}

export function sandboxCreatedEvent(input: SandboxCreatedInput, at = new Date()): HistoryEvent {
  return {
    id: newId('hist'),
    kind: 'sandbox.created',
    at: at.toISOString(),
    sandboxId: input.sandboxId,
    data: {
      provider: input.provider.kind,
      engine: input.provider.engine ?? input.provider.kind,
      serverVersion: input.provider.serverVersion ?? null,
      fingerprint: input.fingerprint,
      sourceFingerprint: input.sourceFingerprint,
      partial: input.partial,
      partialReasons: [...input.partialReasons],
      rows: input.rowCount,
      tables: input.tableCount,
      dataMode: input.dataMode,
    },
  };
}

export interface StatementExecutedInput {
  readonly sandboxId: string;
  readonly executionId: string;
  readonly sql: string;
  readonly statementType: string;
  readonly risk: string;
  readonly category: string;
  readonly readOnly: boolean;
  readonly changeCount: number;
  readonly truncated: boolean;
  readonly schemaChanged: boolean;
  readonly retained: boolean;
  readonly durationMs: number;
  /** Before/after images, supplied only when the ledger-images setting is on. */
  readonly images?: readonly unknown[];
}

export function statementExecutedEvent(
  input: StatementExecutedInput,
  options: { readonly storeImages: boolean },
  at = new Date(),
): HistoryEvent {
  const sqlTruncated = input.sql.length > MAX_SQL_CHARS;
  const data: Record<string, JsonSafe> = {
    sql: sqlTruncated ? input.sql.slice(0, MAX_SQL_CHARS) : input.sql,
    sqlTruncated,
    statementType: input.statementType,
    risk: input.risk,
    category: input.category,
    readOnly: input.readOnly,
    changes: input.changeCount,
    truncated: input.truncated,
    schemaChanged: input.schemaChanged,
    retained: input.retained,
    durationMs: input.durationMs,
  };
  if (options.storeImages && input.changeCount > 0) {
    const images = input.images ?? [];
    let serialized: string;
    try {
      serialized = JSON.stringify(images);
    } catch {
      serialized = '';
    }
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (serialized.length > 0 && bytes <= IMAGE_BUDGET_BYTES) {
      data.images = images as JsonSafe[];
      data.imagesBytes = bytes;
    } else {
      data.imagesOmitted = 'over-budget';
      data.imagesBytes = bytes;
    }
  }
  return {
    id: newId('hist'),
    kind: 'statement.executed',
    at: at.toISOString(),
    sandboxId: input.sandboxId,
    executionId: input.executionId,
    data,
  };
}

export interface PlanHistoryInput {
  readonly planId: string;
  readonly sandboxId: string;
  readonly digest: string;
  readonly targetIdentity: string;
  readonly expiresAt: string;
  readonly steps: { readonly inserts: number; readonly updates: number; readonly deletes: number };
  readonly coverage: number;
  readonly blockers: readonly string[];
  readonly warnings: number;
}

export function planCreatedEvent(input: PlanHistoryInput, at = new Date()): HistoryEvent {
  return {
    id: newId('hist'),
    kind: 'plan.created',
    at: at.toISOString(),
    sandboxId: input.sandboxId,
    planId: input.planId,
    targetIdentity: input.targetIdentity,
    data: {
      digest: input.digest,
      expiresAt: input.expiresAt,
      steps: input.steps,
      coverage: input.coverage,
      warnings: input.warnings,
    },
  };
}

export function planBlockedEvent(input: PlanHistoryInput, at = new Date()): HistoryEvent {
  return {
    id: newId('hist'),
    kind: 'plan.blocked',
    at: at.toISOString(),
    sandboxId: input.sandboxId,
    planId: input.planId,
    targetIdentity: input.targetIdentity,
    data: {
      digest: input.digest,
      expiresAt: input.expiresAt,
      steps: input.steps,
      coverage: input.coverage,
      warnings: input.warnings,
      blockers: input.blockers
        .slice(0, MAX_BLOCKERS)
        .map((reason) => reason.slice(0, MAX_BLOCKER_CHARS)),
      ...(input.blockers.length > MAX_BLOCKERS ? { blockersTruncated: true } : {}),
    },
  };
}

export interface PlanAppliedInput {
  readonly planId: string;
  readonly sandboxId: string;
  readonly targetIdentity: string;
  readonly xid: string;
  readonly durationMs: number;
  readonly beforeFingerprint: string;
  readonly afterFingerprint: string;
  readonly ledgerRecorded: boolean;
  readonly steps: { readonly inserts: number; readonly updates: number; readonly deletes: number };
}

export function planAppliedEvent(input: PlanAppliedInput, at = new Date()): HistoryEvent {
  return {
    id: newId('hist'),
    kind: 'plan.applied',
    at: at.toISOString(),
    sandboxId: input.sandboxId,
    planId: input.planId,
    targetIdentity: input.targetIdentity,
    data: {
      xid: input.xid,
      durationMs: input.durationMs,
      fingerprintBefore: input.beforeFingerprint,
      fingerprintAfter: input.afterFingerprint,
      ledgerRecorded: input.ledgerRecorded,
      steps: input.steps,
    },
  };
}

export function planRejectedEvent(
  input: {
    readonly planId: string;
    readonly sandboxId?: string;
    readonly code: string;
    readonly reason: string;
    readonly targetIdentity?: string;
  },
  at = new Date(),
): HistoryEvent {
  return {
    id: newId('hist'),
    kind: 'plan.rejected',
    at: at.toISOString(),
    ...(input.sandboxId ? { sandboxId: input.sandboxId } : {}),
    planId: input.planId,
    ...(input.targetIdentity ? { targetIdentity: input.targetIdentity } : {}),
    data: { code: input.code, reason: input.reason.slice(0, 2_000) },
  };
}

export function planExpiredEvent(
  input: {
    readonly planId: string;
    readonly sandboxId: string;
    readonly digest: string;
    readonly expiresAt: string;
    readonly targetIdentity: string;
  },
  at = new Date(),
): HistoryEvent {
  return {
    id: newId('hist'),
    kind: 'plan.expired',
    at: at.toISOString(),
    sandboxId: input.sandboxId,
    planId: input.planId,
    targetIdentity: input.targetIdentity,
    data: { digest: input.digest, expiresAt: input.expiresAt },
  };
}

export interface ConnectionOpenedInput {
  readonly connectionId: string;
  readonly purpose: string;
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly serverVersion?: string | null;
  readonly readOnly: boolean;
  readonly tlsInUse?: boolean;
}

/**
 * A connection lifecycle event. Only endpoint metadata that the UI already
 * shows is recorded; passwords, connection URIs, TLS material and raw driver
 * errors never reach the journal.
 */
export function connectionOpenedEvent(input: ConnectionOpenedInput, at = new Date()): HistoryEvent {
  return {
    id: newId('hist'),
    kind: 'connection.opened',
    at: at.toISOString(),
    data: {
      connectionId: input.connectionId.slice(0, MAX_LABEL_CHARS),
      purpose: input.purpose,
      host: input.host.slice(0, MAX_LABEL_CHARS),
      port: input.port,
      database: input.database.slice(0, MAX_LABEL_CHARS),
      serverVersion: input.serverVersion ? input.serverVersion.slice(0, MAX_LABEL_CHARS) : null,
      readOnly: input.readOnly,
      tlsInUse: input.tlsInUse ?? false,
    },
  };
}

export interface ConnectionFailedInput {
  /** Omitted for a pre-flight test, which has no open session. */
  readonly connectionId?: string;
  readonly purpose: string;
  readonly host: string;
  readonly port: number;
  readonly database: string;
  /** Which operation failed. `test` is a pre-flight check, not an open. */
  readonly stage: 'open' | 'test' | 'close';
  readonly code: string;
  readonly durationMs: number;
}

export function connectionFailedEvent(input: ConnectionFailedInput, at = new Date()): HistoryEvent {
  return {
    id: newId('hist'),
    kind: 'connection.failed',
    at: at.toISOString(),
    data: {
      ...(input.connectionId ? { connectionId: input.connectionId.slice(0, MAX_LABEL_CHARS) } : {}),
      purpose: input.purpose,
      host: input.host.slice(0, MAX_LABEL_CHARS),
      port: input.port,
      database: input.database.slice(0, MAX_LABEL_CHARS),
      stage: input.stage,
      code: input.code.slice(0, MAX_CODE_CHARS),
      durationMs: input.durationMs,
    },
  };
}

export interface ConnectionClosedInput {
  readonly connectionId: string;
  readonly purpose: string;
  readonly host: string;
  readonly database: string;
  readonly durationMs: number;
}

export function connectionClosedEvent(input: ConnectionClosedInput, at = new Date()): HistoryEvent {
  return {
    id: newId('hist'),
    kind: 'connection.closed',
    at: at.toISOString(),
    data: {
      connectionId: input.connectionId.slice(0, MAX_LABEL_CHARS),
      purpose: input.purpose,
      host: input.host.slice(0, MAX_LABEL_CHARS),
      database: input.database.slice(0, MAX_LABEL_CHARS),
      durationMs: input.durationMs,
    },
  };
}

export interface SandboxLifecycleInput {
  readonly sandboxId: string;
  readonly provider: string;
  readonly engine?: string;
  readonly outcome: 'ok' | 'failed';
  readonly code?: string;
  readonly fingerprint?: string;
  readonly durationMs?: number;
}

export function sandboxResetEvent(input: SandboxLifecycleInput, at = new Date()): HistoryEvent {
  return {
    id: newId('hist'),
    kind: 'sandbox.reset',
    at: at.toISOString(),
    sandboxId: input.sandboxId,
    data: {
      provider: input.provider,
      engine: input.engine ?? input.provider,
      outcome: input.outcome,
      ...(input.code ? { code: input.code.slice(0, MAX_CODE_CHARS) } : {}),
      ...(input.fingerprint ? { fingerprint: input.fingerprint } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    },
  };
}

export function sandboxDestroyedEvent(input: SandboxLifecycleInput, at = new Date()): HistoryEvent {
  return {
    id: newId('hist'),
    kind: 'sandbox.destroyed',
    at: at.toISOString(),
    sandboxId: input.sandboxId,
    data: {
      provider: input.provider,
      engine: input.engine ?? input.provider,
      outcome: input.outcome,
      ...(input.code ? { code: input.code.slice(0, MAX_CODE_CHARS) } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    },
  };
}

export interface SandboxFailedInput {
  readonly sandboxId: string;
  readonly provider: string;
  readonly engine?: string;
  readonly stage: 'snapshot' | 'provision';
  readonly dataMode: string;
  readonly code: string;
  readonly durationMs: number;
}

export function sandboxFailedEvent(input: SandboxFailedInput, at = new Date()): HistoryEvent {
  return {
    id: newId('hist'),
    kind: 'sandbox.failed',
    at: at.toISOString(),
    sandboxId: input.sandboxId,
    data: {
      provider: input.provider,
      engine: input.engine ?? input.provider,
      stage: input.stage,
      dataMode: input.dataMode,
      code: input.code.slice(0, MAX_CODE_CHARS),
      durationMs: input.durationMs,
    },
  };
}

export interface StatementOutcomeInput {
  readonly sandboxId: string;
  readonly contextId: string;
  readonly sql: string;
  readonly statementType?: string;
  readonly risk?: string;
  readonly category?: string;
  readonly codes?: readonly string[];
  /** Where execution stopped. Never includes SQL text or parameter values. */
  readonly stage: 'parse' | 'policy' | 'database' | 'limit' | 'cancelled' | 'sandbox';
  readonly code: string;
  readonly durationMs?: number;
  readonly executionId?: string;
}

/**
 * A statement that did not run. The SQL itself is **not** stored: only a stable
 * fingerprint, its length, the stage that stopped it and bounded reason codes.
 * `statement.executed` is the only kind that stores statement text.
 */
export function statementRejectedEvent(
  input: StatementOutcomeInput,
  at = new Date(),
): HistoryEvent {
  return statementOutcomeEvent('statement.rejected', input, at);
}

export function statementFailedEvent(input: StatementOutcomeInput, at = new Date()): HistoryEvent {
  return statementOutcomeEvent('statement.failed', input, at);
}

function statementOutcomeEvent(
  kind: 'statement.rejected' | 'statement.failed',
  input: StatementOutcomeInput,
  at: Date,
): HistoryEvent {
  const codes = (input.codes ?? [])
    .slice(0, MAX_CODES)
    .map((code) => code.slice(0, MAX_CODE_CHARS));
  return {
    id: newId('hist'),
    kind,
    at: at.toISOString(),
    sandboxId: input.sandboxId,
    ...(input.executionId ? { executionId: input.executionId } : {}),
    contextId: input.contextId.slice(0, MAX_LABEL_CHARS),
    data: {
      sqlFingerprint: sqlFingerprint(input.sql),
      sqlLength: input.sql.length,
      stage: input.stage,
      code: input.code.slice(0, MAX_CODE_CHARS),
      ...(input.statementType ? { statementType: input.statementType } : {}),
      ...(input.risk ? { risk: input.risk } : {}),
      ...(input.category ? { category: input.category } : {}),
      ...(codes.length > 0 ? { codes } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    },
  };
}

/** Stable identifier for a statement that is never written to the journal. */
export function sqlFingerprint(sql: string): string {
  return sha256(sql).slice(0, 32);
}

/**
 * Where the history lives. If the ledger path was overridden (extension storage
 * or a test directory), the history follows it so the two records stay
 * together; SEQUELFLOW_HISTORY_PATH overrides both.
 */
export function defaultHistoryPath(ledgerPath: string): string {
  const explicit = process.env.SEQUELFLOW_HISTORY_PATH?.trim();
  if (explicit) return explicit;
  return join(dirname(ledgerPath), 'review-history.jsonl');
}

interface CursorAnchor {
  readonly at: string;
  readonly id: string;
}

function encodeCursor(event: HistoryEvent): string {
  return Buffer.from(JSON.stringify({ at: event.at, id: event.id }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): CursorAnchor {
  if (cursor.length === 0 || cursor.length > MAX_CURSOR_CHARS) {
    throw new HistoryQueryError('HISTORY_CURSOR_INVALID', 'The history cursor is not valid.');
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new HistoryQueryError('HISTORY_CURSOR_INVALID', 'The history cursor is not valid.');
  }
  if (typeof value !== 'object' || value === null) {
    throw new HistoryQueryError('HISTORY_CURSOR_INVALID', 'The history cursor is not valid.');
  }
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.at !== 'string' ||
    candidate.at.length === 0 ||
    candidate.at.length > MAX_LABEL_CHARS ||
    typeof candidate.id !== 'string' ||
    candidate.id.length === 0 ||
    candidate.id.length > MAX_LABEL_CHARS
  ) {
    throw new HistoryQueryError('HISTORY_CURSOR_INVALID', 'The history cursor is not valid.');
  }
  return { at: candidate.at, id: candidate.id };
}

/** True when `event` sorts strictly before `anchor` in newest-first order. */
function isOlderThan(event: HistoryEvent, anchor: CursorAnchor): boolean {
  if (event.at !== anchor.at) return event.at < anchor.at;
  return event.id < anchor.id;
}

export function historyRetentionDaysFromEnv(fallback = 90): number {
  return parseEnvInteger('SEQUELFLOW_HISTORY_RETENTION_DAYS', 0, 3_650) ?? fallback;
}

export function historyStoreImagesFromEnv(fallback = false): boolean {
  const value = process.env.SEQUELFLOW_HISTORY_STORE_IMAGES?.trim().toLowerCase();
  if (!value) return fallback;
  return value === '1' || value === 'true' || value === 'yes';
}

function parseEnvInteger(name: string, minimum: number, maximum: number): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) return undefined;
  return value;
}

function parseEvent(value: unknown): HistoryEvent | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.id !== 'string' ||
    candidate.id.length === 0 ||
    typeof candidate.kind !== 'string' ||
    !(HISTORY_EVENT_KINDS as readonly string[]).includes(candidate.kind) ||
    typeof candidate.at !== 'string' ||
    typeof candidate.data !== 'object' ||
    candidate.data === null ||
    Array.isArray(candidate.data)
  ) {
    return undefined;
  }
  const version = candidate.v === undefined ? 1 : candidate.v;
  if (version !== 1 && version !== HISTORY_SCHEMA_VERSION) return undefined;
  return {
    id: candidate.id,
    kind: candidate.kind as HistoryEventKind,
    at: candidate.at,
    v: version,
    ...(typeof candidate.sandboxId === 'string' ? { sandboxId: candidate.sandboxId } : {}),
    ...(typeof candidate.planId === 'string' ? { planId: candidate.planId } : {}),
    ...(typeof candidate.executionId === 'string' ? { executionId: candidate.executionId } : {}),
    ...(typeof candidate.contextId === 'string' ? { contextId: candidate.contextId } : {}),
    ...(typeof candidate.targetIdentity === 'string'
      ? { targetIdentity: candidate.targetIdentity }
      : {}),
    data: candidate.data as Record<string, JsonSafe>,
  };
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
  );
}
