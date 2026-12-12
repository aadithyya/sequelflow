import { mkdir, open, readFile, rename, stat, truncate } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { newId, type JsonSafe } from '../core/util/json';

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
  | 'statement.executed'
  | 'plan.created'
  | 'plan.blocked'
  | 'plan.applied'
  | 'plan.rejected'
  | 'plan.expired';

export interface HistoryEvent {
  readonly id: string;
  readonly kind: HistoryEventKind;
  readonly at: string;
  readonly sandboxId?: string;
  readonly planId?: string;
  readonly executionId?: string;
  readonly targetIdentity?: string;
  /** Kind-specific fields. Identifiers, hashes and counts only by default. */
  readonly data: Record<string, JsonSafe>;
}

export const HISTORY_EVENT_KINDS: readonly HistoryEventKind[] = [
  'sandbox.created',
  'statement.executed',
  'plan.created',
  'plan.blocked',
  'plan.applied',
  'plan.rejected',
  'plan.expired',
];

const MAX_SQL_CHARS = 16 * 1024;
const MAX_BLOCKERS = 20;
const MAX_BLOCKER_CHARS = 500;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const MAX_LINE_BYTES = 128 * 1024;
const IMAGE_BUDGET_BYTES = 64 * 1024;
const DEFAULT_EXPORT_BYTES = 8 * 1024 * 1024;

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

export class HistoryLog {
  private readonly path: string;
  private readonly retentionDays: number;
  private readonly storeImages: boolean;
  private readonly maxBytes: number;
  private readonly now: () => Date;
  private events: HistoryEvent[] = [];
  private bytes = 0;
  private loaded = false;
  private loading: Promise<void> | undefined;
  private queue: Promise<void> = Promise.resolve();
  private droppedEvents = 0;
  private corruptArchives = 0;
  private prunedEvents = 0;
  private lastError: string | undefined;

  constructor(options: HistoryLogOptions) {
    this.path = options.path;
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
    let line: string;
    try {
      line = `${JSON.stringify(event)}\n`;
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
      this.events.push(event);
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
  }

  diagnostics(): HistoryDiagnostics {
    return {
      droppedEvents: this.droppedEvents,
      corruptArchives: this.corruptArchives,
      prunedEvents: this.prunedEvents,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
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
    this.bytes = 0;
    this.corruptArchives += 1;
  }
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
  return {
    id: candidate.id,
    kind: candidate.kind as HistoryEventKind,
    at: candidate.at,
    ...(typeof candidate.sandboxId === 'string' ? { sandboxId: candidate.sandboxId } : {}),
    ...(typeof candidate.planId === 'string' ? { planId: candidate.planId } : {}),
    ...(typeof candidate.executionId === 'string' ? { executionId: candidate.executionId } : {}),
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
