import { randomUUID } from 'node:crypto';
import type { SqlExecutor, SqlTransaction } from '../postgres/executor';
import type { SchemaSnapshotInfo, TableInfo, UserTypeInfo } from '../postgres/introspect';
import { introspectSchema } from '../postgres/introspect';
import { isExactNumericArray, isExactNumericColumn } from '../postgres/column-types';
import type { SnapshotArtifact, SnapshotTableData } from './snapshot';
import { dataInsertSql } from './snapshot';
import { qualifiedName } from '../../core/util/identifiers';
import type { ChangeRecord, SandboxExecutionResult } from '../../core/changes/types';
import { stableStringify, toJsonSafe } from '../../core/util/json';
import type { JsonSafe } from '../../core/util/json';

export interface SandboxLimits {
  readonly statementTimeoutMs: number;
  readonly maxRows: number;
  readonly maxResultBytes: number;
  readonly maxChangeRecords: number;
  readonly maxChangeBytes: number;
}

export const DEFAULT_SANDBOX_LIMITS: SandboxLimits = {
  statementTimeoutMs: 30_000,
  maxRows: 1000,
  maxResultBytes: 5 * 1024 * 1024,
  maxChangeRecords: 5000,
  // Bounds the captured before/after images as well as the record count. With
  // the default result limit this keeps a normal mutation reply well under the
  // 16 MiB IPC cap; a caller can raise it up to the protocol ceiling when it
  // really needs a wider change set.
  maxChangeBytes: 5 * 1024 * 1024,
};

export interface SandboxStatement {
  readonly contextId: string;
  readonly sql: string;
  readonly params?: readonly unknown[];
  readonly statementType: string;
  readonly readOnly: boolean;
  readonly schemaMutation: boolean;
  readonly limits?: Partial<SandboxLimits>;
}

interface AuditRow {
  id: string;
  change_set_id: string;
  captured_at: Date | string;
  schema_name: string;
  table_name: string;
  operation: string;
  old_primary_key: Record<string, unknown> | null;
  new_primary_key: Record<string, unknown> | null;
  before_row: Record<string, unknown> | null;
  after_row: Record<string, unknown> | null;
}

interface ColumnsRow {
  name: string;
}

export class SandboxDatabase {
  readonly artifact: SnapshotArtifact;
  readonly sandboxFingerprint: string;
  readonly schemaMatchesSource: boolean;
  readonly tables: readonly TableInfo[];
  readonly warnings: readonly string[];
  readonly serverVersion: string;
  private readonly userTypes: readonly UserTypeInfo[];
  private closed = false;

  private constructor(
    private readonly executor: SqlExecutor,
    artifact: SnapshotArtifact,
    schema: SchemaSnapshotInfo,
    serverVersion: string,
  ) {
    this.artifact = artifact;
    this.sandboxFingerprint = schema.fingerprint;
    this.schemaMatchesSource = schema.fingerprint === artifact.source.fingerprint;
    this.tables = schema.tables;
    this.userTypes = schema.userTypes;
    this.serverVersion = serverVersion;
    this.warnings = [
      ...artifact.warnings,
      ...(this.schemaMatchesSource
        ? []
        : [
            'The sandbox schema differs from the source snapshot. Sandbox previews remain available, but promotion is disabled until this is resolved.',
          ]),
    ];
  }

  static async provision(
    executor: SqlExecutor,
    artifact: SnapshotArtifact,
  ): Promise<SandboxDatabase> {
    const serverVersion = await readServerVersion(executor);
    await applySnapshot(executor, artifact);
    const schema = await introspectSchema(executor, { ignoreSequelFlowCapture: true });
    await installChangeCapture(executor, schema.tables);
    const finalSchema = await introspectSchema(executor, { ignoreSequelFlowCapture: true });
    return new SandboxDatabase(executor, artifact, finalSchema, serverVersion);
  }

  get schemaFingerprint(): string {
    return this.sandboxFingerprint;
  }

  async execute(statement: SandboxStatement): Promise<SandboxExecutionResult> {
    if (this.closed) throw new Error('The sandbox is closed.');
    const limits: SandboxLimits = { ...DEFAULT_SANDBOX_LIMITS, ...statement.limits };
    validateLimits(limits);
    if (limitParams(statement.params).length > 100) {
      throw new Error('A statement may have at most 100 parameters.');
    }

    const started = Date.now();
    const startedAt = new Date().toISOString();
    const changeSetId = `cs_${randomUUID()}`;
    let result: SandboxExecutionResult;

    if (statement.readOnly && statement.statementType !== 'SelectStmt') {
      result = await executeDirectRead(
        this.executor,
        statement,
        limits,
        started,
        startedAt,
        changeSetId,
      );
    } else if (statement.readOnly) {
      result = await executeCursorRead(
        this.executor,
        statement,
        limits,
        started,
        startedAt,
        changeSetId,
      );
    } else {
      result = await executeMutation(
        this.executor,
        statement,
        limits,
        started,
        startedAt,
        changeSetId,
        this.tables,
        this.userTypes,
      );
    }

    return result;
  }

  async refreshTableMetadata(): Promise<readonly TableInfo[]> {
    const schema = await introspectSchema(this.executor, { ignoreSequelFlowCapture: true });
    return schema.tables;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.executor.close();
  }
}

async function readServerVersion(executor: SqlExecutor): Promise<string> {
  const result = await executor.query<{ version: string }>('SELECT version() AS version');
  return result.rows[0]?.version ?? 'unknown';
}

async function applySnapshot(executor: SqlExecutor, artifact: SnapshotArtifact): Promise<void> {
  await executor.transaction(async (tx) => {
    for (const sql of artifact.preDataSql) await tx.exec(sql);
    for (const table of artifact.data) {
      for (const statement of dataInsertSql(table)) {
        await tx.query(statement.sql, statement.params);
      }
    }
    for (const sql of artifact.postDataSql) await tx.exec(sql);
    for (const sql of artifact.sequenceResetSql) await tx.query(sql);
  });
}

async function executeCursorRead(
  executor: SqlExecutor,
  statement: SandboxStatement,
  limits: SandboxLimits,
  started: number,
  _startedAt: string,
  _changeSetId: string,
): Promise<SandboxExecutionResult> {
  const params = limitParams(statement.params);
  return executor.transaction(async (tx) => {
    await configureTransaction(tx, limits, undefined);
    await tx.query(
      `DECLARE sequelflow_result_cursor NO SCROLL CURSOR FOR ${statement.sql}`,
      params,
    );
    try {
      const fetched = await tx.query(
        `FETCH FORWARD ${limits.maxRows + 1} FROM sequelflow_result_cursor`,
      );
      const limitReached = fetched.rows.length > limits.maxRows;
      const rows = limitReached ? fetched.rows.slice(0, limits.maxRows) : fetched.rows;
      const limited = limitRowsToBytes(rows, limits.maxResultBytes);
      await tx.exec('CLOSE sequelflow_result_cursor');
      return resultFromRows(
        statement,
        fetched.fields,
        limited.rows,
        fetched.rowCount,
        limitReached || limited.truncated,
        limitReached || limited.truncated,
        Date.now() - started,
        [],
        false,
        false,
        [],
      );
    } catch (error) {
      try {
        await tx.exec('CLOSE sequelflow_result_cursor');
      } catch {
        // The transaction is already unusable when PostgreSQL reports the error.
      }
      throw error;
    }
  });
}

async function executeDirectRead(
  executor: SqlExecutor,
  statement: SandboxStatement,
  limits: SandboxLimits,
  started: number,
  _startedAt: string,
  _changeSetId: string,
): Promise<SandboxExecutionResult> {
  const params = limitParams(statement.params);
  return executor.transaction(async (tx) => {
    await configureTransaction(tx, limits, undefined);
    const result = await tx.query(statement.sql, params);
    const limited = limitRowsToBytes(result.rows, limits.maxResultBytes);
    const truncated = result.rows.length > limits.maxRows || limited.truncated;
    const rows = limited.rows.slice(0, limits.maxRows);
    return resultFromRows(
      statement,
      result.fields,
      rows,
      result.rowCount,
      truncated,
      truncated,
      Date.now() - started,
      [],
      false,
      false,
      [],
    );
  });
}

async function executeMutation(
  executor: SqlExecutor,
  statement: SandboxStatement,
  limits: SandboxLimits,
  started: number,
  _startedAt: string,
  changeSetId: string,
  tablesBefore: readonly TableInfo[],
  userTypes: readonly UserTypeInfo[],
): Promise<SandboxExecutionResult> {
  const params = limitParams(statement.params);
  const warnings: string[] = [];
  return executor.transaction(async (tx) => {
    let schemaBefore: SchemaSnapshotInfo | undefined;
    if (statement.schemaMutation) {
      schemaBefore = await introspectSchema(tx, { ignoreSequelFlowCapture: true });
    }
    await configureTransaction(tx, limits, changeSetId);
    const result = await tx.query(statement.sql, params);
    const limited = limitRowsToBytes(result.rows, limits.maxResultBytes);
    const rows = limited.rows.slice(0, limits.maxRows);
    const truncated = result.rows.length > limits.maxRows || limited.truncated;

    let schemaAfter: SchemaSnapshotInfo | undefined;
    if (statement.schemaMutation) {
      schemaAfter = await introspectSchema(tx, { ignoreSequelFlowCapture: true });
      await installChangeCapture(tx, schemaAfter.tables);
      if (schemaBefore && schemaAfter.fingerprint !== schemaBefore.fingerprint) {
        warnings.push('The schema fingerprint changed during this execution.');
      }
    }

    const audit = await readChanges(
      tx,
      changeSetId,
      limits.maxChangeRecords,
      limits.maxChangeBytes,
      tablesBefore,
      userTypes,
    );
    if (audit.truncated) {
      warnings.push(
        audit.truncatedBy === 'bytes'
          ? `The captured change set exceeded the ${limits.maxChangeBytes}-byte change limit. Promotion is disabled for this change set.`
          : audit.truncatedBy === 'records'
            ? `Only the first ${limits.maxChangeRecords} changed rows are shown. Promotion is disabled for this change set.`
            : 'The captured change set is incomplete. Promotion is disabled for this change set.',
      );
    }
    if (schemaAfter && tablesBefore.length !== schemaAfter.tables.length) {
      // Only informational; the schema fingerprint is authoritative.
      warnings.push('The sandbox table set changed. Refresh the schema view before promotion.');
    }

    return resultFromRows(
      statement,
      result.fields,
      rows,
      result.rowCount,
      truncated,
      truncated,
      Date.now() - started,
      audit.changes,
      audit.truncated,
      Boolean(schemaBefore && schemaAfter && schemaBefore.fingerprint !== schemaAfter.fingerprint),
      warnings,
      schemaBefore?.fingerprint,
      schemaAfter?.fingerprint,
    );
  });
}

function resultFromRows(
  statement: SandboxStatement,
  fields: readonly { name: string; dataTypeID?: number }[],
  rows: readonly Record<string, unknown>[],
  rowCount: number,
  truncated: boolean,
  limitReached: boolean,
  durationMs: number,
  changes: readonly ChangeRecord[],
  changesTruncated: boolean,
  schemaChanged: boolean,
  warnings: readonly string[],
  schemaFingerprintBefore?: string,
  schemaFingerprintAfter?: string,
): SandboxExecutionResult {
  const safeRows = rows.map((row) => safeRow(row)) as Record<string, JsonSafe>[];
  const summary = summarizeChanges(changes, changesTruncated);
  return {
    id: `exec_${randomUUID()}`,
    contextId: statement.contextId,
    statementType: statement.statementType,
    columns: fields.map((field) => ({
      name: field.name,
      dataTypeID: field.dataTypeID,
    })),
    rows: safeRows,
    rowCount,
    durationMs,
    truncated,
    limitReached,
    changeSetId: changes.length > 0 ? changes[0]?.changeSetId : undefined,
    changes,
    changeSummary: summary,
    changesTruncated,
    schemaFingerprintBefore,
    schemaFingerprintAfter,
    schemaChanged,
    warnings,
  };
}

async function configureTransaction(
  tx: SqlTransaction,
  limits: SandboxLimits,
  changeSetId: string | undefined,
): Promise<void> {
  await tx.query('SELECT set_config($1, $2, true)', [
    'statement_timeout',
    `${limits.statementTimeoutMs}ms`,
  ]);
  await tx.query('SELECT set_config($1, $2, true)', ['lock_timeout', '5000ms']);
  await tx.query('SELECT set_config($1, $2, true)', [
    'idle_in_transaction_session_timeout',
    '60000ms',
  ]);
  if (changeSetId) {
    await tx.query('SELECT set_config($1, $2, true)', ['sequelflow.change_set_id', changeSetId]);
    await tx.query('SELECT set_config($1, $2, true)', [
      'sequelflow.max_change_records',
      String(limits.maxChangeRecords),
    ]);
    await tx.query('SELECT set_config($1, $2, true)', [
      'sequelflow.max_change_bytes',
      String(limits.maxChangeBytes),
    ]);
  }
}

type ChangeTruncation = 'records' | 'bytes' | undefined;

async function readChanges(
  tx: SqlTransaction,
  changeSetId: string,
  maxRecords: number,
  maxBytes: number,
  tables: readonly TableInfo[],
  userTypes: readonly UserTypeInfo[],
): Promise<{ changes: ChangeRecord[]; truncated: boolean; truncatedBy: ChangeTruncation }> {
  const state = await tx.query<{
    change_count: string;
    change_bytes: string;
    truncated: boolean;
  }>(
    `SELECT change_count::text AS change_count,
            change_bytes::text AS change_bytes,
            truncated
     FROM sequelflow_internal.change_set_state
     WHERE change_set_id = $1`,
    [changeSetId],
  );
  const result = await tx.query<AuditRow>(
    `SELECT id::text AS id, change_set_id, captured_at, schema_name, table_name, operation,
            old_primary_key, new_primary_key, before_row, after_row
     FROM sequelflow_internal.change_log
     WHERE change_set_id = $1
     ORDER BY id
     LIMIT $2`,
    [changeSetId, maxRecords],
  );
  const stateRow = state.rows[0];
  const capturedCount = Number(stateRow?.change_count ?? result.rows.length);
  const capturedBytes = Number(stateRow?.change_bytes ?? 0);
  // The database-side capture function stops inserting once either cap is
  // reached and marks the change set. A counter mismatch also means the set is
  // incomplete, so every condition must block promotion.
  const missingState = !stateRow;
  const recordLimitHit =
    !missingState &&
    (!Number.isSafeInteger(capturedCount) ||
      capturedCount > maxRecords ||
      result.rows.length > maxRecords);
  const byteLimitHit =
    !missingState && (!Number.isSafeInteger(capturedBytes) || capturedBytes > maxBytes);
  const rows = result.rows;

  // `to_jsonb` renders bigint/numeric as JSON numbers, and the JSON.parse in the
  // driver rounds anything beyond 2^53. Read those columns again as exact text
  // (scalars) or exact element text (arrays) so a promoted value and a
  // before-image comparison never lose digits.
  const exact = exactNumericCapture(tables, userTypes);
  const exactNames = [
    ...new Set([...[...exact.scalars.values()].flat(), ...[...exact.arrays.values()].flat()]),
  ];
  const exactIndex = new Map(exactNames.map((name, index) => [name, index]));
  const exactById = new Map<string, Record<string, string | string[] | null>>();
  if (exactNames.length > 0) {
    const sides = [
      { prefix: 'b', column: 'before_row' },
      { prefix: 'a', column: 'after_row' },
      { prefix: 'o', column: 'old_primary_key' },
      { prefix: 'n', column: 'new_primary_key' },
    ] as const;
    const projections = exactNames.flatMap((_, index) => {
      const parameter = index + 2;
      return sides.flatMap(({ prefix, column }) => [
        `(${column} ->> $${parameter}) AS ${prefix}s${index}`,
        // A JSON null or a scalar column yields SQL NULL here; a real array
        // yields one text element per entry, preserving every numeric digit.
        `CASE WHEN jsonb_typeof(${column} -> $${parameter}) = 'array'
           THEN (SELECT array_agg(element ORDER BY ord)
                   FROM jsonb_array_elements_text(${column} -> $${parameter})
                        WITH ORDINALITY AS x(element, ord))
         END AS ${prefix}x${index}`,
      ]);
    });
    const captured = await tx.query<{ id: string } & Record<string, string | string[] | null>>(
      `SELECT id::text AS id, ${projections.join(', ')}
       FROM sequelflow_internal.change_log
       WHERE change_set_id = $1`,
      [changeSetId, ...exactNames],
    );
    for (const row of captured.rows) exactById.set(row.id, row);
  }

  // Change records are returned to the agent and retained there for review.
  // The sandbox audit tables are only a transaction-local collection area:
  // clearing them prevents unbounded growth across many executions.
  await tx.query('DELETE FROM sequelflow_internal.change_log WHERE change_set_id = $1', [
    changeSetId,
  ]);
  await tx.query('DELETE FROM sequelflow_internal.change_set_state WHERE change_set_id = $1', [
    changeSetId,
  ]);
  // Second line of defense: stop assembling records at the byte budget even if
  // a stale trigger or a slightly different size estimate let the database
  // store a little more. This bounds what the agent retains and returns.
  const changes: ChangeRecord[] = [];
  let usedBytes = 0;
  let assembledTruncated = false;
  for (const row of rows) {
    const before = row.before_row ? safeRow(row.before_row) : null;
    const after = row.after_row ? safeRow(row.after_row) : null;
    const oldPrimaryKey = row.old_primary_key ? safeRow(row.old_primary_key) : null;
    const newPrimaryKey = row.new_primary_key ? safeRow(row.new_primary_key) : null;
    applyExactNumericText(exactById.get(row.id), exactIndex, rowsFor(exact, row), {
      before,
      after,
      oldPrimaryKey,
      newPrimaryKey,
    });
    const change: ChangeRecord = {
      id: row.id,
      changeSetId: row.change_set_id,
      schema: row.schema_name,
      table: row.table_name,
      operation: normalizeOperation(row.operation),
      oldPrimaryKey,
      newPrimaryKey,
      before,
      after,
      changedColumns: changedColumns(before, after),
      capturedAt:
        row.captured_at instanceof Date ? row.captured_at.toISOString() : String(row.captured_at),
    };
    const size = Buffer.byteLength(JSON.stringify(change), 'utf8');
    if (usedBytes + size > maxBytes) {
      assembledTruncated = true;
      break;
    }
    usedBytes += size;
    changes.push(change);
  }
  const truncated =
    missingState ||
    stateRow?.truncated === true ||
    recordLimitHit ||
    byteLimitHit ||
    assembledTruncated;
  const truncatedBy: ChangeTruncation =
    byteLimitHit || assembledTruncated ? 'bytes' : recordLimitHit ? 'records' : undefined;
  return { changes, truncated, truncatedBy };
}

interface ExactCaptureTargets {
  readonly before: Record<string, JsonSafe> | null;
  readonly after: Record<string, JsonSafe> | null;
  readonly oldPrimaryKey: Record<string, JsonSafe> | null;
  readonly newPrimaryKey: Record<string, JsonSafe> | null;
}

interface ExactCaptureTable {
  readonly scalars: readonly string[];
  readonly arrays: readonly string[];
}

function exactNumericCapture(
  tables: readonly TableInfo[],
  userTypes: readonly UserTypeInfo[],
): { scalars: Map<string, string[]>; arrays: Map<string, string[]> } {
  const scalars = new Map<string, string[]>();
  const arrays = new Map<string, string[]>();
  for (const table of tables) {
    const key = `${table.schema}.${table.name}`;
    const scalarNames = table.columns
      .filter((column) => isExactNumericColumn(column.dataType, column.dataTypeSchema, userTypes))
      .map((column) => column.name);
    const arrayNames = table.columns
      .filter((column) => isExactNumericArray(column.dataType, column.dataTypeSchema, userTypes))
      .map((column) => column.name);
    if (scalarNames.length > 0) scalars.set(key, scalarNames);
    if (arrayNames.length > 0) arrays.set(key, arrayNames);
  }
  return { scalars, arrays };
}

function rowsFor(
  exact: { scalars: Map<string, string[]>; arrays: Map<string, string[]> },
  row: AuditRow,
): ExactCaptureTable {
  const key = `${row.schema_name}.${row.table_name}`;
  return {
    scalars: exact.scalars.get(key) ?? [],
    arrays: exact.arrays.get(key) ?? [],
  };
}

function applyExactNumericText(
  exact: Record<string, string | string[] | null> | undefined,
  exactIndex: ReadonlyMap<string, number>,
  tableColumns: ExactCaptureTable,
  rows: ExactCaptureTargets,
): void {
  if (!exact) return;
  for (const column of tableColumns.scalars) {
    const index = exactIndex.get(column);
    if (index === undefined) continue;
    replaceWithExactText(rows.before, column, asScalarText(exact[`bs${index}`]));
    replaceWithExactText(rows.after, column, asScalarText(exact[`as${index}`]));
    replaceWithExactText(rows.oldPrimaryKey, column, asScalarText(exact[`os${index}`]));
    replaceWithExactText(rows.newPrimaryKey, column, asScalarText(exact[`ns${index}`]));
  }
  for (const column of tableColumns.arrays) {
    const index = exactIndex.get(column);
    if (index === undefined) continue;
    replaceWithExactArray(rows.before, column, asElementText(exact[`bx${index}`]));
    replaceWithExactArray(rows.after, column, asElementText(exact[`ax${index}`]));
    replaceWithExactArray(rows.oldPrimaryKey, column, asElementText(exact[`ox${index}`]));
    replaceWithExactArray(rows.newPrimaryKey, column, asElementText(exact[`nx${index}`]));
  }
}

function asElementText(value: string | string[] | null | undefined): string[] | null {
  return Array.isArray(value) ? value : null;
}

function asScalarText(value: string | string[] | null | undefined): string | null {
  return typeof value === 'string' ? value : null;
}

function replaceWithExactArray(
  target: Record<string, JsonSafe> | null,
  column: string,
  exact: readonly string[] | null,
): void {
  if (!target || exact === null) return;
  // An empty array aggregates to SQL NULL, and a JSON null is already
  // represented in the parsed row; both keep the value the parser produced.
  if (!(column in target) || target[column] === null) return;
  if (!Array.isArray(target[column])) return;
  target[column] = [...exact];
}

function replaceWithExactText(
  target: Record<string, JsonSafe> | null,
  column: string,
  exact: string | null,
): void {
  if (!target || exact === null) return;
  // `->>` also returns null for a JSON null, which the parsed row already
  // represents; only replace a real, non-null captured value.
  if (!(column in target) || target[column] === null) return;
  target[column] = exact;
}

function normalizeOperation(operation: string): ChangeRecord['operation'] {
  if (operation === 'INSERT' || operation === 'UPDATE' || operation === 'DELETE') {
    return operation;
  }
  throw new Error(`Unexpected change operation: ${operation}`);
}

function changedColumns(
  before: Record<string, JsonSafe> | null,
  after: Record<string, JsonSafe> | null,
): string[] {
  if (!before && !after) return [];
  if (!before) return Object.keys(after ?? {}).sort();
  if (!after) return Object.keys(before).sort();
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys]
    .filter((key) => stableStringify(before[key]) !== stableStringify(after[key]))
    .sort();
}

function summarizeChanges(changes: readonly ChangeRecord[], truncated: boolean) {
  return {
    inserts: changes.filter((change) => change.operation === 'INSERT').length,
    updates: changes.filter((change) => change.operation === 'UPDATE').length,
    deletes: changes.filter((change) => change.operation === 'DELETE').length,
    total: changes.length,
    truncated,
  };
}

function safeRow(row: Record<string, unknown>): Record<string, JsonSafe> {
  const result: Record<string, JsonSafe> = {};
  for (const [key, value] of Object.entries(row)) result[key] = toJsonSafe(value);
  return result;
}

function limitRowsToBytes<T extends Record<string, unknown>>(
  rows: readonly T[],
  maxBytes: number,
): { rows: Record<string, JsonSafe>[]; truncated: boolean } {
  const output: Record<string, JsonSafe>[] = [];
  let bytes = 0;
  for (const row of rows) {
    // Normalize before measuring: PGlite returns int8 as BigInt, which
    // JSON.stringify cannot serialize, and the protocol boundary requires
    // JsonSafe values anyway.
    const safe = safeRow(row);
    const rowBytes = Buffer.byteLength(JSON.stringify(safe), 'utf8');
    if (output.length === 0 && rowBytes > maxBytes) {
      throw new Error(
        `A single result row exceeds the ${maxBytes} byte result limit. Narrow the selected columns.`,
      );
    }
    if (bytes + rowBytes > maxBytes) return { rows: output, truncated: true };
    output.push(safe);
    bytes += rowBytes;
  }
  return { rows: output, truncated: false };
}

function validateLimits(limits: SandboxLimits): void {
  if (limits.statementTimeoutMs < 1 || limits.statementTimeoutMs > 600_000) {
    throw new Error('statementTimeoutMs is outside the supported range.');
  }
  if (limits.maxRows < 1 || limits.maxRows > 100_000) {
    throw new Error('maxRows is outside the supported range.');
  }
  if (limits.maxResultBytes < 1024 || limits.maxResultBytes > 50 * 1024 * 1024) {
    throw new Error('maxResultBytes is outside the supported range.');
  }
  if (limits.maxChangeRecords < 1 || limits.maxChangeRecords > 100_000) {
    throw new Error('maxChangeRecords is outside the supported range.');
  }
  if (limits.maxChangeBytes < 1024 || limits.maxChangeBytes > 12 * 1024 * 1024) {
    throw new Error('maxChangeBytes is outside the supported range.');
  }
}

function limitParams(params: readonly unknown[] | undefined): unknown[] {
  if (!params) return [];
  if (!Array.isArray(params)) throw new Error('Query parameters must be an array.');
  return params.slice(0, 100);
}

export async function installChangeCapture(
  executor: SqlExecutor | SqlTransaction,
  tables: readonly TableInfo[],
): Promise<void> {
  await executor.exec(`
    CREATE SCHEMA IF NOT EXISTS sequelflow_internal;
    CREATE TABLE IF NOT EXISTS sequelflow_internal.change_log (
      id bigserial PRIMARY KEY,
      change_set_id text NOT NULL,
      captured_at timestamptz NOT NULL DEFAULT now(),
      schema_name text NOT NULL,
      table_name text NOT NULL,
      operation text NOT NULL CHECK (operation IN ('INSERT', 'UPDATE', 'DELETE')),
      old_primary_key jsonb,
      new_primary_key jsonb,
      before_row jsonb,
      after_row jsonb
    );
    CREATE INDEX IF NOT EXISTS change_log_change_set_idx
      ON sequelflow_internal.change_log (change_set_id);
    CREATE TABLE IF NOT EXISTS sequelflow_internal.change_set_state (
      change_set_id text PRIMARY KEY,
      change_count bigint NOT NULL DEFAULT 0,
      change_bytes bigint NOT NULL DEFAULT 0,
      truncated boolean NOT NULL DEFAULT false
    );
  `);
  // Sandboxes provisioned by an older build lack the byte counter. The local
  // sandbox is disposable, but adding the column defensively keeps a schema
  // change from breaking capture against an existing audit table.
  await executor.exec(`
    ALTER TABLE sequelflow_internal.change_set_state
      ADD COLUMN IF NOT EXISTS change_bytes bigint NOT NULL DEFAULT 0;
  `);

  await executor.exec(`
    CREATE OR REPLACE FUNCTION sequelflow_internal.capture_change()
    RETURNS trigger
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog
    AS $sequelflow$
    DECLARE
      v_change_set text;
      v_max_records bigint;
      v_max_bytes bigint;
      v_count bigint;
      v_total_bytes bigint;
      v_bytes bigint;
      v_truncated text;
      old_row jsonb;
      new_row jsonb;
      old_pk jsonb;
      new_pk jsonb;
      column_name text;
    BEGIN
      v_change_set := nullif(current_setting('sequelflow.change_set_id', true), '');
      IF v_change_set IS NULL THEN
        RETURN NULL;
      END IF;
      v_max_records := coalesce(
        nullif(current_setting('sequelflow.max_change_records', true), '')::bigint,
        5000
      );
      v_max_bytes := coalesce(
        nullif(current_setting('sequelflow.max_change_bytes', true), '')::bigint,
        5242880
      );
      v_truncated := current_setting('sequelflow.change_set_truncated', true);
      IF v_truncated = 'true' THEN
        -- Once a change set is truncated, stop doing per-row counter work.
        RETURN NULL;
      END IF;

      IF TG_OP IN ('UPDATE', 'DELETE') THEN
        old_row := to_jsonb(OLD);
      END IF;
      IF TG_OP IN ('INSERT', 'UPDATE') THEN
        new_row := to_jsonb(NEW);
      END IF;

      old_pk := '{}'::jsonb;
      new_pk := '{}'::jsonb;
      FOREACH column_name IN ARRAY TG_ARGV LOOP
        IF old_row IS NOT NULL THEN
          old_pk := old_pk || jsonb_build_object(column_name, old_row -> column_name);
        END IF;
        IF new_row IS NOT NULL THEN
          new_pk := new_pk || jsonb_build_object(column_name, new_row -> column_name);
        END IF;
      END LOOP;

      -- Account for the record and its payload in one atomic upsert, so both
      -- caps are enforced where rows are recorded and the audit table cannot
      -- grow past either limit for a change set. The constant covers the
      -- per-record envelope the agent adds (ids, table names, timestamps).
      v_bytes := 256
        + octet_length(coalesce(old_row::text, ''))
        + octet_length(coalesce(new_row::text, ''))
        + octet_length(old_pk::text)
        + octet_length(new_pk::text);
      INSERT INTO sequelflow_internal.change_set_state AS state (
        change_set_id, change_count, change_bytes, truncated
      ) VALUES (v_change_set, 1, v_bytes, false)
      ON CONFLICT (change_set_id) DO UPDATE
        SET change_count = state.change_count + 1,
            change_bytes = state.change_bytes + v_bytes
      RETURNING change_count, change_bytes INTO v_count, v_total_bytes;

      IF v_count > v_max_records OR v_total_bytes > v_max_bytes THEN
        UPDATE sequelflow_internal.change_set_state
           SET truncated = true
         WHERE change_set_id = v_change_set;
        PERFORM set_config('sequelflow.change_set_truncated', 'true', true);
        RETURN NULL;
      END IF;

      INSERT INTO sequelflow_internal.change_log (
        change_set_id, schema_name, table_name, operation,
        old_primary_key, new_primary_key, before_row, after_row
      ) VALUES (
        v_change_set, TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP,
        nullif(old_pk, '{}'::jsonb), nullif(new_pk, '{}'::jsonb), old_row, new_row
      );
      RETURN NULL;
    END;
    $sequelflow$;
  `);

  for (const table of tables) {
    const target = qualifiedName(table.schema, table.name);
    const args = table.primaryKey.map((column) => `'${column.replaceAll("'", "''")}'`).join(', ');
    await executor.exec(`DROP TRIGGER IF EXISTS sequelflow_capture ON ${target};`);
    await executor.exec(
      `CREATE TRIGGER sequelflow_capture
       AFTER INSERT OR UPDATE OR DELETE ON ${target}
       FOR EACH ROW EXECUTE FUNCTION sequelflow_internal.capture_change(${args});`,
    );
    // Ownership metadata is additional evidence; detection still relies on the
    // trigger function identity, never on this comment or the trigger name.
    await executor.exec(
      `COMMENT ON TRIGGER sequelflow_capture ON ${target} IS 'sequelflow.capture:v1';`,
    );
  }
}

export async function listCapturedColumns(
  executor: SqlExecutor | SqlTransaction,
): Promise<string[]> {
  const result = await executor.query<ColumnsRow>(
    'SELECT column_name AS name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position',
    ['sequelflow_internal', 'change_log'],
  );
  return result.rows.map((row) => row.name);
}

export function changeSetHasPromotableShape(table: TableInfo): boolean {
  return table.primaryKey.length > 0 && table.userTriggerCount === 0 && !table.rowSecurityEnabled;
}

// Referenced to make the type-level contract explicit for future change-plan
// code without exposing internal metadata in the execution result.
export type SandboxChangeSet = {
  readonly changeSetId: string;
  readonly changes: readonly ChangeRecord[];
  readonly snapshotFingerprint: string;
  readonly schemaFingerprint: string;
};

export type { SnapshotTableData };
