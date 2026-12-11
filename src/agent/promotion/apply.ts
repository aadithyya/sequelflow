import type { SqlExecutor, SqlTransaction } from '../postgres/executor';
import { CommitOutcomeUnknownError } from '../postgres/executor';
import type { SchemaSnapshotInfo, SequenceInfo, TableInfo } from '../postgres/introspect';
import { introspectSchema } from '../postgres/introspect';
import { qualifiedName, quoteIdent } from '../../core/util/identifiers';
import { toJsonSafe } from '../../core/util/json';
import type { JsonSafe } from '../../core/util/json';
import type {
  PromotionApplyOptions,
  PromotionApplyResult,
  PromotionPlan,
  PromotionStep,
  SequenceAdjustment,
} from './types';
import { computePlanDigest } from './plan';
import { verifyCoverage } from './coverage';
import { bindValue, canonicalValue } from './values';

export type PromotionErrorCode =
  | 'PLAN_BLOCKED'
  | 'PLAN_CORRUPT'
  | 'PLAN_EXPIRED'
  | 'PLAN_TARGET_MISMATCH'
  | 'INVALID_CONFIRMATION'
  | 'TARGET_DRIFT'
  | 'PLAN_COVERAGE_MISMATCH'
  | 'STALE_ROW'
  | 'ROW_COUNT'
  | 'DUPLICATE_KEY'
  | 'SEQUENCE_UNSAFE'
  | 'COMMIT_OUTCOME_UNKNOWN'
  | 'LEDGER_UNAVAILABLE'
  | 'PLAN_ALREADY_ATTEMPTED'
  | 'UNKNOWN_TABLE';

export class PromotionError extends Error {
  constructor(
    readonly code: PromotionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PromotionError';
  }
}

export interface PromotionApplyContext {
  readonly statementTimeoutMs?: number;
  readonly lockTimeoutMs?: number;
  /** Identity of the endpoint the caller intends to modify. */
  readonly targetIdentity?: string;
  /**
   * Called once the plan is known usable and before the target transaction
   * starts. A durable attempt record must exist before any write, so a failure
   * here stops the promotion with nothing applied.
   */
  readonly onAttempt?: () => Promise<void>;
  /**
   * Called inside the apply transaction as soon as its transaction id is known,
   * before any row change. If this cannot be recorded durably, the transaction
   * is rolled back so an unknown outcome can still be resolved later.
   */
  readonly onTransactionId?: (xid: string) => Promise<void>;
}

export async function applyPromotion(
  executor: SqlExecutor,
  plan: PromotionPlan,
  options: PromotionApplyOptions,
  context: PromotionApplyContext = {},
): Promise<PromotionApplyResult> {
  assertPlanUsable(plan, options, context);
  // The durable attempt record is written before the transaction begins. If it
  // cannot be written, no target work happens at all.
  await context.onAttempt?.();
  const started = Date.now();
  try {
    return await executor.transaction(async (tx) => {
      await tx.query('SELECT set_config($1, $2, true)', [
        'statement_timeout',
        `${context.statementTimeoutMs ?? 30_000}ms`,
      ]);
      await tx.query('SELECT set_config($1, $2, true)', [
        'lock_timeout',
        `${context.lockTimeoutMs ?? 5_000}ms`,
      ]);
      await tx.query('SELECT set_config($1, $2, true)', [
        'idle_in_transaction_session_timeout',
        '60000ms',
      ]);

      // Assign and record the transaction id before any lock or row write. If
      // the connection is lost during COMMIT, promotion.status can ask the
      // target's transaction log what happened to this exact transaction.
      const xid = await assignTransactionId(tx);
      if (context.onTransactionId) {
        try {
          await context.onTransactionId(xid);
        } catch {
          throw new PromotionError(
            'LEDGER_UNAVAILABLE',
            'SequelFlow could not record the target transaction id, so the transaction was rolled back before any row change.',
          );
        }
      }

      // Lock every affected relation in a deterministic order. SHARE ROW
      // EXCLUSIVE conflicts with concurrent INSERT/UPDATE/DELETE and with DDL,
      // closing the window between fingerprint verification and row changes.
      await lockAffectedTables(tx, plan);

      const before = await introspectSchema(tx);
      if (before.fingerprint !== plan.targetFingerprint) {
        throw new PromotionError(
          'TARGET_DRIFT',
          'The target schema changed after the promotion plan was generated. Nothing was applied.',
        );
      }
      if (plan.sourceFingerprint !== plan.targetFingerprint) {
        throw new PromotionError(
          'TARGET_DRIFT',
          'The promotion plan was generated against a different schema fingerprint. Nothing was applied.',
        );
      }

      const tables = new Map(
        before.tables.map((table) => [`${table.schema}.${table.name}`, table]),
      );
      // Coverage is verified after the locks and the fingerprint check, so the
      // target rows cannot change between the proof and the first write. This
      // is the authoritative check; promotion.plan also runs it read-only so a
      // mismatch is visible before the user confirms.
      let coverage;
      try {
        coverage = await verifyCoverage(tx, plan.coverage);
      } catch {
        throw new PromotionError(
          'PLAN_COVERAGE_MISMATCH',
          'The plan coverage query could not be completed on the target. Nothing was applied.',
        );
      }
      if (!coverage.ok) {
        const detail = coverage.mismatches
          .map(
            (mismatch) =>
              `${mismatch.executionId}: missing ${mismatch.missing}, extra ${mismatch.extra}`,
          )
          .join('; ');
        throw new PromotionError(
          'PLAN_COVERAGE_MISMATCH',
          `The target no longer matches the rows this plan would affect (${detail}). Nothing was applied.`,
        );
      }
      assertSequenceSafety(before, plan);
      for (const step of plan.steps) {
        await applyStep(tx, step, tables);
      }

      const after = await introspectSchema(tx);
      if (after.fingerprint !== before.fingerprint) {
        throw new PromotionError(
          'TARGET_DRIFT',
          'The target schema changed while the promotion was being applied. The transaction was rolled back.',
        );
      }

      // setval() is not transactional. Run it only after every verification
      // has passed so the only remaining step is COMMIT. If the transaction is
      // later rolled back or the commit outcome is unknown, the sequence can be
      // ahead of committed rows (a gap) but is never moved backwards.
      const sequenceAdjustments = await advanceSequences(tx, before, plan);
      const warnings = [...plan.warnings];
      if (sequenceAdjustments.length > 0) {
        warnings.push(
          'PostgreSQL sequence values are not transactional. The listed sequences were advanced and may remain advanced if this transaction is rolled back or its commit outcome is unknown; sequence gaps are safe, but sequence state is not part of the atomic row-change guarantee.',
        );
      }

      return {
        applied: plan.summary,
        targetFingerprintBefore: before.fingerprint,
        targetFingerprintAfter: after.fingerprint,
        durationMs: Date.now() - started,
        warnings,
        commitOutcome: 'committed' as const,
        xid,
        sequenceAdjustments,
      };
    });
  } catch (error) {
    if (error instanceof CommitOutcomeUnknownError) {
      throw new PromotionError('COMMIT_OUTCOME_UNKNOWN', error.message);
    }
    throw error;
  }
}

function assertPlanUsable(
  plan: PromotionPlan,
  options: PromotionApplyOptions,
  context: PromotionApplyContext,
): void {
  if (!plan.eligible || plan.blockers.length > 0) {
    throw new PromotionError(
      'PLAN_BLOCKED',
      `This promotion plan is not executable: ${plan.blockers.join(' ')}`,
    );
  }
  if (options.confirmPlanId !== plan.id) {
    throw new PromotionError(
      'INVALID_CONFIRMATION',
      'The confirmation does not match the reviewed promotion plan. Re-open the review and confirm again.',
    );
  }
  if (computePlanDigest(plan) !== plan.digest) {
    throw new PromotionError(
      'PLAN_CORRUPT',
      'The promotion plan failed its integrity check. Generate a fresh review before applying.',
    );
  }
  const expiry = Date.parse(plan.expiresAt);
  if (!Number.isFinite(expiry) || expiry <= Date.now()) {
    throw new PromotionError(
      'PLAN_EXPIRED',
      'This promotion plan has expired. Generate a fresh review and confirm again.',
    );
  }
  if (
    context.targetIdentity !== undefined &&
    (plan.targetIdentity === 'unbound' || plan.targetIdentity !== context.targetIdentity)
  ) {
    throw new PromotionError(
      'PLAN_TARGET_MISMATCH',
      'This promotion plan was reviewed for a different target endpoint. Nothing was applied.',
    );
  }
  if (plan.sourceFingerprint !== plan.targetFingerprint) {
    throw new PromotionError(
      'TARGET_DRIFT',
      'The promotion plan was generated against a different schema fingerprint. Nothing was applied.',
    );
  }
}

async function assignTransactionId(tx: SqlTransaction): Promise<string> {
  try {
    const result = await tx.query<{ xid: string }>('SELECT pg_current_xact_id()::text AS xid');
    const xid = result.rows[0]?.xid;
    if (typeof xid === 'string' && /^\d{1,32}$/.test(xid)) return xid;
  } catch {
    // Fall through to the explicit failure below.
  }
  throw new PromotionError(
    'LEDGER_UNAVAILABLE',
    'The target did not provide a transaction id, so this promotion could not be recorded durably. Nothing was applied.',
  );
}

async function lockAffectedTables(tx: SqlTransaction, plan: PromotionPlan): Promise<void> {
  const tables = [
    ...new Set([
      ...plan.steps.map((step) => `${step.schema}.${step.table}`),
      ...plan.coverage.flatMap((entry) => entry.requirement?.lockTables ?? []),
    ]),
  ].sort();
  for (const key of tables) {
    const [schema, table] = key.split('.');
    if (!schema || !table) {
      throw new PromotionError(
        'UNKNOWN_TABLE',
        `Promotion step refers to an invalid table ${key}.`,
      );
    }
    await tx.query(`LOCK TABLE ${qualifiedName(schema, table)} IN SHARE ROW EXCLUSIVE MODE`);
  }
}

async function applyStep(
  tx: SqlTransaction,
  step: PromotionStep,
  tables: ReadonlyMap<string, TableInfo>,
): Promise<void> {
  const key = `${step.schema}.${step.table}`;
  const table = tables.get(key);
  if (!table) {
    throw new PromotionError('UNKNOWN_TABLE', `Target table ${key} does not exist.`);
  }
  if (table.primaryKey.length === 0) {
    throw new PromotionError('UNKNOWN_TABLE', `Target table ${key} has no primary key.`);
  }
  if (table.userTriggerCount > 0) {
    throw new PromotionError(
      'PLAN_BLOCKED',
      `Target table ${key} has user-defined triggers. Their effects are not represented in the captured row diff.`,
    );
  }
  if (table.userRuleCount > 0) {
    throw new PromotionError(
      'PLAN_BLOCKED',
      `Target table ${key} has rewrite rules. Their effects are not represented in the captured row diff.`,
    );
  }
  if (table.rowSecurityEnabled || table.rowSecurityForced) {
    throw new PromotionError(
      'PLAN_BLOCKED',
      `Target table ${key} uses row-level security. The sandbox cannot reproduce the target's visibility rules.`,
    );
  }

  if (step.operation === 'INSERT') {
    const existing = await selectRowByPrimaryKey(tx, table, step.primaryKey);
    if (existing) {
      throw new PromotionError(
        'DUPLICATE_KEY',
        `A row with the captured key already exists in ${key}. The sandbox change no longer applies cleanly.`,
      );
    }
  } else {
    const current = await selectRowByPrimaryKey(tx, table, step.primaryKey, true);
    if (!current) {
      throw new PromotionError(
        'STALE_ROW',
        `The target row for change ${step.changeId} in ${key} no longer exists.`,
      );
    }
    if (step.expectedBefore) assertBeforeImage(key, current, step, table);
  }

  const params = step.values.map((value, index) =>
    bindValue(step.valueTypes[index] ?? 'text', value),
  );
  const result = await tx.query(step.sql, params);
  if (result.rowCount !== 1) {
    throw new PromotionError(
      'ROW_COUNT',
      `Promotion step ${step.changeId} on ${key} affected ${result.rowCount} rows instead of exactly one. The transaction was rolled back.`,
    );
  }
}

async function selectRowByPrimaryKey(
  tx: SqlTransaction,
  table: TableInfo,
  primaryKey: Readonly<Record<string, JsonSafe>>,
  lock = false,
): Promise<Record<string, JsonSafe> | undefined> {
  const values: unknown[] = [];
  const where = table.primaryKey
    .map((column, index) => {
      values.push(primaryKey[column]);
      return `${quoteIdent(column)} IS NOT DISTINCT FROM $${index + 1}`;
    })
    .join(' AND ');
  const result = await tx.query(
    `SELECT ${table.columns
      .map((column) => quoteIdent(column.name))
      .join(', ')} FROM ${qualifiedName(table.schema, table.name)} WHERE ${where}${
      lock ? ' FOR UPDATE' : ''
    }`,
    values,
  );
  const row = result.rows[0];
  if (!row) return undefined;
  const safe: Record<string, JsonSafe> = {};
  for (const [key, value] of Object.entries(row)) safe[key] = toJsonSafe(value);
  return safe;
}

function assertSequenceSafety(schema: SchemaSnapshotInfo, plan: PromotionPlan): void {
  for (const step of plan.steps) {
    if (step.operation !== 'INSERT') continue;
    const table = schema.tables.find(
      (candidate) => candidate.schema === step.schema && candidate.name === step.table,
    );
    if (!table) continue;
    const columns = new Map(table.columns.map((column) => [column.name, column]));
    for (let index = 0; index < step.changedColumns.length; index += 1) {
      const columnName = step.changedColumns[index];
      if (!columnName) continue;
      const column = columns.get(columnName);
      if (!column) continue;
      const sequence = ownedSequence(schema.sequences, table, columnName);
      const usesNextval = column.defaultExpression?.toLowerCase().includes('nextval(') === true;
      if (!sequence && (column.identity !== 'none' || usesNextval)) {
        throw new PromotionError(
          'SEQUENCE_UNSAFE',
          `Insert ${step.changeId} on ${step.schema}.${step.table} uses a sequence that is not owned by ${columnName}. SequelFlow cannot verify that advancing it is safe.`,
        );
      }
      if (!sequence) continue;
      if (sequence.cycle) {
        throw new PromotionError(
          'SEQUENCE_UNSAFE',
          `Sequence ${sequence.schema}.${sequence.name} cycles. Wrap-around cannot be promoted safely.`,
        );
      }
      const increment = Number(sequence.increment);
      if (!Number.isSafeInteger(increment) || increment <= 0) {
        throw new PromotionError(
          'SEQUENCE_UNSAFE',
          `Sequence ${sequence.schema}.${sequence.name} does not have a positive increment. It cannot be advanced safely.`,
        );
      }
      if (!isIntegerLike(step.values[index])) {
        throw new PromotionError(
          'SEQUENCE_UNSAFE',
          `Insert ${step.changeId} on ${step.schema}.${step.table} supplies a non-integer value for sequenced column ${columnName}.`,
        );
      }
    }
  }
}

async function advanceSequences(
  tx: SqlTransaction,
  schema: SchemaSnapshotInfo,
  plan: PromotionPlan,
): Promise<SequenceAdjustment[]> {
  const inserted = new Map<string, { table: TableInfo; columns: Map<string, bigint> }>();
  for (const step of plan.steps) {
    if (step.operation !== 'INSERT') continue;
    const table = schema.tables.find(
      (candidate) => candidate.schema === step.schema && candidate.name === step.table,
    );
    if (!table) continue;
    const key = `${table.schema}.${table.name}`;
    const entry = inserted.get(key) ?? { table, columns: new Map<string, bigint>() };
    for (let index = 0; index < step.changedColumns.length; index += 1) {
      const column = step.changedColumns[index];
      if (!column) continue;
      const sequence = ownedSequence(schema.sequences, table, column);
      if (!sequence) continue;
      const value = step.values[index];
      if (!isIntegerLike(value)) continue;
      const numeric = BigInt(String(value));
      const previous = entry.columns.get(column);
      if (previous === undefined || numeric > previous) entry.columns.set(column, numeric);
    }
    inserted.set(key, entry);
  }

  const adjustments: SequenceAdjustment[] = [];
  for (const { table, columns } of inserted.values()) {
    for (const [column, maxInserted] of columns) {
      const sequence = ownedSequence(schema.sequences, table, column);
      if (!sequence) continue;
      const current =
        sequence.lastValue !== undefined && isIntegerLike(sequence.lastValue)
          ? BigInt(sequence.lastValue)
          : undefined;
      if (current !== undefined && maxInserted <= current) continue;
      // GREATEST(max inserted, current) only moves the sequence forward.
      // pg_sequence_last_value() returns NULL when the sequence has never been
      // called, unlike reading `last_value` directly, which errors on a fresh
      // sequence. Inside one transaction the value is stable enough to decide
      // the direction; a concurrent nextval() can still race (documented).
      await tx.query(
        `SELECT setval(
           ${sqlLiteral(`${quoteIdent(sequence.schema)}.${quoteIdent(sequence.name)}`)},
           GREATEST(
             $1::bigint,
             COALESCE(pg_sequence_last_value($2::regclass), $1::bigint)
           ),
           true
         )`,
        [maxInserted.toString(), `${quoteIdent(sequence.schema)}.${quoteIdent(sequence.name)}`],
      );
      adjustments.push({
        schema: sequence.schema,
        sequence: sequence.name,
        value: maxInserted.toString(),
      });
    }
  }
  return adjustments.sort((a, b) =>
    `${a.schema}.${a.sequence}`.localeCompare(`${b.schema}.${b.sequence}`),
  );
}

function ownedSequence(
  sequences: readonly SequenceInfo[],
  table: TableInfo,
  column: string,
): SequenceInfo | undefined {
  return sequences.find(
    (sequence) =>
      sequence.ownedBySchema === table.schema &&
      sequence.ownedByTable === table.name &&
      sequence.ownedByColumn === column,
  );
}

function isIntegerLike(value: unknown): boolean {
  if (typeof value === 'number') return Number.isSafeInteger(value);
  if (typeof value === 'string') return /^-?\d+$/.test(value);
  return false;
}

function assertBeforeImage(
  key: string,
  current: Readonly<Record<string, JsonSafe>>,
  step: PromotionStep,
  table: TableInfo,
): void {
  const columns = new Map(table.columns.map((column) => [column.name, column]));
  const changed: string[] = [];
  for (const [column, expected] of Object.entries(step.expectedBefore ?? {})) {
    const metadata = columns.get(column);
    if (!metadata) continue;
    const observed = current[column] ?? null;
    if (
      canonicalValue(metadata.dataType, observed) !== canonicalValue(metadata.dataType, expected)
    ) {
      changed.push(column);
    }
  }
  if (changed.length > 0) {
    throw new PromotionError(
      'STALE_ROW',
      `The target row for change ${step.changeId} in ${key} has changed since the sandbox snapshot (${changed.join(
        ', ',
      )}). Nothing was applied.`,
    );
  }
}

/** Re-exported so callers can show the fingerprint a target currently has. */
export async function targetFingerprint(executor: SqlExecutor | SqlTransaction): Promise<string> {
  const schema: SchemaSnapshotInfo = await introspectSchema(executor);
  return schema.fingerprint;
}

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
