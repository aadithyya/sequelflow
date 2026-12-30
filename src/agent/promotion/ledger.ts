import { mkdir, open, readFile, stat, truncate } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import type { SqlExecutor } from '../postgres/executor';
import type { PromotionSummary } from './types';
import { FileLock } from '../../core/util/file-lock';

/**
 * The durable record of promotion attempts. It deliberately lives outside the
 * target database: writing bookkeeping tables into a user's schema would change
 * the schema fingerprint the plan is bound to, and would require DDL privileges
 * a promotion should not need. The ledger stores only identifiers, hashes and
 * counts; it never stores SQL, parameter values, or credentials.
 *
 * The file is append-only JSON Lines. Each line is a complete snapshot of one
 * entry, so a crash can only tear the last line, and the previous snapshot for
 * that plan is still valid. Every append is fsynced. The ledger is capped by
 * size: when it is full, new promotions are refused rather than silently
 * losing audit history.
 */
export type PromotionLedgerStatus = 'pending' | 'committed' | 'aborted' | 'unknown';

/**
 * What `promotion.status` reports. `resolved-committed`/`resolved-aborted` mean
 * the target's own transaction log answered; plain `committed`/`aborted` means
 * only this agent's record did.
 */
export type PromotionStatusValue =
  | 'pending'
  | 'committed'
  | 'aborted'
  | 'unknown'
  | 'resolved-committed'
  | 'resolved-aborted'
  | 'not-found';

export interface PromotionLedgerEntry {
  readonly planId: string;
  readonly planDigest: string;
  readonly targetIdentity: string;
  readonly sandboxId: string;
  readonly summary: PromotionSummary;
  readonly coverageExecutions: number;
  readonly status: PromotionLedgerStatus;
  /** How many times this exact plan id has been attempted. */
  readonly attempts: number;
  /** Target transaction id (`pg_current_xact_id()`), captured before any write. */
  readonly xid?: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly finishedAt?: string;
  readonly resolvedAt?: string;
  /** True only when the target transaction log confirmed the outcome. */
  readonly resolvedAgainstTarget: boolean;
  readonly errorCode?: string;
}

export interface BeginPromotionInput {
  readonly planId: string;
  readonly planDigest: string;
  readonly targetIdentity: string;
  readonly sandboxId: string;
  readonly summary: PromotionSummary;
  readonly coverageExecutions: number;
}

export type PromotionLedgerErrorCode = 'LEDGER_UNAVAILABLE' | 'PLAN_ALREADY_ATTEMPTED';

export class PromotionLedgerError extends Error {
  constructor(
    readonly code: PromotionLedgerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PromotionLedgerError';
  }
}

export interface FilePromotionLedgerOptions {
  readonly path: string;
  readonly maxBytes?: number;
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const MAX_LINE_BYTES = 16 * 1024;

export class FilePromotionLedger {
  private readonly path: string;
  private readonly maxBytes: number;
  private readonly lock: FileLock;
  private readonly entries = new Map<string, PromotionLedgerEntry>();
  private bytes = 0;
  private loaded = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: FilePromotionLedgerOptions) {
    this.path = options.path;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.lock = new FileLock(this.path);
  }

  async get(planId: string): Promise<PromotionLedgerEntry | undefined> {
    await this.read();
    return this.entries.get(planId);
  }

  /** Every recorded attempt, in the order it was first recorded. */
  async list(): Promise<PromotionLedgerEntry[]> {
    await this.read();
    return [...this.entries.values()];
  }

  async begin(input: BeginPromotionInput): Promise<PromotionLedgerEntry> {
    return this.mutate(() => {
      const previous = this.entries.get(input.planId);
      if (previous) {
        if (previous.planDigest !== input.planDigest) {
          throw new PromotionLedgerError(
            'PLAN_ALREADY_ATTEMPTED',
            'A different promotion with this plan id is already recorded. Generate a fresh review.',
          );
        }
        if (previous.status !== 'aborted') {
          throw new PromotionLedgerError(
            'PLAN_ALREADY_ATTEMPTED',
            previous.status === 'committed'
              ? 'This promotion plan is already recorded as committed and cannot be applied again.'
              : previous.status === 'unknown'
                ? 'This promotion plan has an unresolved outcome recorded. Confirm it with promotion.status before doing anything else.'
                : 'This promotion plan is already being applied or was interrupted. Confirm its status before doing anything else.',
          );
        }
      }
      const now = new Date().toISOString();
      return {
        planId: input.planId,
        planDigest: input.planDigest,
        targetIdentity: input.targetIdentity,
        sandboxId: input.sandboxId,
        summary: input.summary,
        coverageExecutions: input.coverageExecutions,
        status: 'pending',
        attempts: (previous?.attempts ?? 0) + 1,
        startedAt: now,
        updatedAt: now,
        resolvedAgainstTarget: false,
      };
    });
  }

  async setTransactionId(planId: string, xid: string): Promise<void> {
    await this.mutate(() => {
      const entry = this.entries.get(planId);
      if (!entry || entry.status !== 'pending') {
        throw new PromotionLedgerError(
          'LEDGER_UNAVAILABLE',
          'The promotion attempt is no longer recorded as active. The transaction was rolled back.',
        );
      }
      if (!/^\d{1,32}$/.test(xid)) {
        throw new PromotionLedgerError(
          'LEDGER_UNAVAILABLE',
          'The target returned an invalid transaction id. The transaction was rolled back before any row change.',
        );
      }
      return { ...entry, xid, updatedAt: new Date().toISOString() };
    });
  }

  async finish(
    planId: string,
    status: 'committed' | 'aborted' | 'unknown',
    errorCode?: string,
  ): Promise<void> {
    await this.mutate(() => {
      const entry = this.entries.get(planId);
      if (!entry) {
        throw new PromotionLedgerError(
          'LEDGER_UNAVAILABLE',
          'The promotion attempt is missing from the ledger.',
        );
      }
      const now = new Date().toISOString();
      return {
        ...entry,
        status,
        errorCode: status === 'committed' ? undefined : errorCode,
        finishedAt: now,
        updatedAt: now,
      };
    });
  }

  async resolve(planId: string, status: 'committed' | 'aborted'): Promise<void> {
    await this.mutate(() => {
      const entry = this.entries.get(planId);
      if (!entry) {
        throw new PromotionLedgerError(
          'LEDGER_UNAVAILABLE',
          'The promotion attempt is missing from the ledger.',
        );
      }
      const now = new Date().toISOString();
      return {
        ...entry,
        status,
        resolvedAgainstTarget: true,
        resolvedAt: now,
        updatedAt: now,
      };
    });
  }

  private async read(): Promise<void> {
    await this.queue;
    if (this.loaded) return;
    await this.lock.withLock(async () => {
      await this.load();
    });
  }

  private async mutate(update: () => PromotionLedgerEntry): Promise<PromotionLedgerEntry> {
    const operation = this.queue.then(async () => {
      return this.lock.withLock(async () => {
        if (!this.loaded) await this.load();
        const next = update();
        await this.append(next);
        this.entries.set(next.planId, next);
        return next;
      });
    });
    // Keep the chain alive after a failure so one bad attempt does not poison
    // every later ledger operation.
    this.queue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private async load(): Promise<void> {
    let info;
    try {
      info = await stat(this.path);
    } catch (error) {
      if (isNotFound(error)) {
        this.loaded = true;
        return;
      }
      throw new PromotionLedgerError(
        'LEDGER_UNAVAILABLE',
        'The promotion ledger could not be read. Nothing was applied.',
      );
    }
    if (info.size > this.maxBytes) {
      throw new PromotionLedgerError(
        'LEDGER_UNAVAILABLE',
        `The promotion ledger is larger than ${Math.floor(this.maxBytes / (1024 * 1024))} MiB. Archive or remove it before promoting more changes.`,
      );
    }

    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch {
      throw new PromotionLedgerError(
        'LEDGER_UNAVAILABLE',
        'The promotion ledger could not be read. Nothing was applied.',
      );
    }

    // A crash can only tear the append in flight. Drop that incomplete tail
    // before a later append is merged into it.
    if (text.length > 0 && !text.endsWith('\n')) {
      const lastNewline = text.lastIndexOf('\n');
      const keep = Buffer.byteLength(text.slice(0, lastNewline + 1), 'utf8');
      try {
        await truncate(this.path, keep);
      } catch {
        throw new PromotionLedgerError(
          'LEDGER_UNAVAILABLE',
          'The promotion ledger has an incomplete record that could not be repaired. Nothing was applied.',
        );
      }
      text = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : '';
    }

    const lines = text.split('\n');
    for (const [index, line] of lines.entries()) {
      if (line.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new PromotionLedgerError(
          'LEDGER_UNAVAILABLE',
          `The promotion ledger is corrupt (line ${String(index + 1)}). Repair or remove it before promoting changes.`,
        );
      }
      const entry = parseEntry(parsed);
      if (!entry) {
        throw new PromotionLedgerError(
          'LEDGER_UNAVAILABLE',
          `The promotion ledger is corrupt (line ${String(index + 1)}). Repair or remove it before promoting changes.`,
        );
      }
      this.entries.set(entry.planId, entry);
    }
    this.bytes = Buffer.byteLength(text, 'utf8');
    this.loaded = true;
  }

  private async append(entry: PromotionLedgerEntry): Promise<void> {
    const line = `${JSON.stringify(entry)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    if (bytes > MAX_LINE_BYTES) {
      throw new PromotionLedgerError(
        'LEDGER_UNAVAILABLE',
        'The promotion ledger record is too large to write. Nothing was applied.',
      );
    }
    if (this.bytes + bytes > this.maxBytes) {
      throw new PromotionLedgerError(
        'LEDGER_UNAVAILABLE',
        `The promotion ledger is full (${Math.floor(this.maxBytes / (1024 * 1024))} MiB). Archive or remove it before promoting more changes. Nothing was applied.`,
      );
    }
    try {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const handle = await open(this.path, 'a', 0o600);
      try {
        await handle.writeFile(line, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error instanceof PromotionLedgerError) throw error;
      throw new PromotionLedgerError(
        'LEDGER_UNAVAILABLE',
        'The promotion ledger could not be written durably. Nothing was applied.',
      );
    }
    this.bytes += bytes;
  }
}

function parseEntry(value: unknown): PromotionLedgerEntry | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  const status = candidate.status;
  if (
    typeof candidate.planId !== 'string' ||
    candidate.planId.length === 0 ||
    typeof candidate.planDigest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(candidate.planDigest) ||
    typeof candidate.targetIdentity !== 'string' ||
    candidate.targetIdentity.length === 0 ||
    typeof candidate.sandboxId !== 'string' ||
    typeof candidate.updatedAt !== 'string' ||
    typeof candidate.startedAt !== 'string' ||
    (status !== 'pending' &&
      status !== 'committed' &&
      status !== 'aborted' &&
      status !== 'unknown') ||
    !isSummary(candidate.summary) ||
    typeof candidate.coverageExecutions !== 'number' ||
    !Number.isSafeInteger(candidate.coverageExecutions) ||
    typeof candidate.attempts !== 'number' ||
    !Number.isSafeInteger(candidate.attempts) ||
    typeof candidate.resolvedAgainstTarget !== 'boolean'
  ) {
    return undefined;
  }
  return {
    planId: candidate.planId,
    planDigest: candidate.planDigest,
    targetIdentity: candidate.targetIdentity,
    sandboxId: candidate.sandboxId,
    summary: candidate.summary,
    coverageExecutions: candidate.coverageExecutions,
    status,
    attempts: candidate.attempts,
    ...(typeof candidate.xid === 'string' ? { xid: candidate.xid } : {}),
    startedAt: candidate.startedAt,
    updatedAt: candidate.updatedAt,
    ...(typeof candidate.finishedAt === 'string' ? { finishedAt: candidate.finishedAt } : {}),
    ...(typeof candidate.resolvedAt === 'string' ? { resolvedAt: candidate.resolvedAt } : {}),
    resolvedAgainstTarget: candidate.resolvedAgainstTarget,
    ...(typeof candidate.errorCode === 'string' ? { errorCode: candidate.errorCode } : {}),
  };
}

function isSummary(value: unknown): value is PromotionSummary {
  if (typeof value !== 'object' || value === null) return false;
  const summary = value as Record<string, unknown>;
  return (
    typeof summary.inserts === 'number' &&
    typeof summary.updates === 'number' &&
    typeof summary.deletes === 'number' &&
    typeof summary.total === 'number'
  );
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
  );
}

/**
 * Ask the target's transaction log whether a recorded transaction committed.
 * Any error (an xid in the future, an xid too old, a server without xid8) is
 * reported as `unknown`; it is never treated as an abort.
 */
export async function resolveLedgerStatus(
  executor: SqlExecutor,
  xid: string,
): Promise<'committed' | 'aborted' | 'in-progress' | 'unknown'> {
  if (!/^\d{1,32}$/.test(xid)) return 'unknown';
  try {
    const result = await executor.query<{ status: string | null }>(
      'SELECT pg_xact_status($1::xid8)::text AS status',
      [xid],
    );
    const status = result.rows[0]?.status;
    if (status === 'committed') return 'committed';
    if (status === 'aborted') return 'aborted';
    if (status === 'in progress') return 'in-progress';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export interface LedgerResolution {
  readonly status: PromotionStatusValue;
  readonly resolvedAgainstTarget: boolean;
  readonly reason?:
    'no-xid' | 'no-target' | 'identity-mismatch' | 'still-in-progress' | 'target-could-not-confirm';
}

/**
 * Combine what the ledger recorded with what the target's transaction log can
 * prove. A recorded commit/abort is authoritative for this agent; a `pending`
 * or `unknown` entry is only resolved by the target, and only when the
 * connection is the same endpoint the attempt was made against.
 */
export async function resolveEntryStatus(
  entry: PromotionLedgerEntry,
  target?: { readonly identity: string; readonly executor: SqlExecutor },
): Promise<LedgerResolution> {
  if (entry.status === 'committed' || entry.status === 'aborted') {
    const confirmed = entry.status === 'committed' ? 'resolved-committed' : 'resolved-aborted';
    return {
      status: entry.resolvedAgainstTarget ? confirmed : entry.status,
      resolvedAgainstTarget: entry.resolvedAgainstTarget,
    };
  }
  if (!entry.xid) {
    return { status: 'unknown', resolvedAgainstTarget: false, reason: 'no-xid' };
  }
  if (!target) {
    return { status: 'unknown', resolvedAgainstTarget: false, reason: 'no-target' };
  }
  if (target.identity !== entry.targetIdentity) {
    return { status: 'unknown', resolvedAgainstTarget: false, reason: 'identity-mismatch' };
  }
  const status = await resolveLedgerStatus(target.executor, entry.xid);
  if (status === 'committed') {
    return { status: 'resolved-committed', resolvedAgainstTarget: true };
  }
  if (status === 'aborted') {
    return { status: 'resolved-aborted', resolvedAgainstTarget: true };
  }
  if (status === 'in-progress') {
    return { status: 'pending', resolvedAgainstTarget: false, reason: 'still-in-progress' };
  }
  return {
    status: 'unknown',
    resolvedAgainstTarget: false,
    reason: 'target-could-not-confirm',
  };
}

/**
 * Where the ledger is stored. The extension supplies an explicit path under
 * its storage directory; the environment override exists for headless runs and
 * tests. The default is per-user so a crash does not lose the record.
 */
export function defaultLedgerPath(): string {
  const explicit = process.env.SEQUELFLOW_LEDGER_PATH?.trim();
  if (explicit) return explicit;
  const stateDir = process.env.SEQUELFLOW_STATE_DIR?.trim();
  const base = stateDir && stateDir.length > 0 ? stateDir : join(homedir(), '.sequelflow');
  return join(base, 'promotion-ledger.jsonl');
}
