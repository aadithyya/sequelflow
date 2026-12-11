import { deparseSync } from 'pgsql-deparser';
import type { ChangeRecord } from '../../core/changes/types';
import { resolveColumnType } from '../postgres/column-types';
import type { SqlTransaction } from '../postgres/executor';
import type { TableInfo, UserTypeInfo } from '../postgres/introspect';
import { canonicalValue } from './values';

/**
 * The parsed statement retained with a captured execution. `ast` is the raw
 * libpg-query node (a single-key wrapper such as `{ UpdateStmt: ... }`). It is
 * kept in agent memory only and never sent over the protocol.
 */
export interface CapturedStatement {
  readonly sql: string;
  readonly normalizedSql: string;
  readonly ast: unknown;
}

export type CoverageKind = 'insert-values' | 'selector' | 'insert-select';

/**
 * A read-only query that must select exactly the rows the reviewed statement
 * affected on the target. `expectedKeys` and `expectedRows` are canonical,
 * type-aware strings produced at plan time; the target query is canonicalized
 * the same way, so driver shape differences do not create false mismatches.
 */
export interface CoverageRequirement {
  readonly executionId: string;
  readonly kind: 'selector' | 'insert-select';
  readonly sql: string;
  readonly schema: string;
  readonly table: string;
  /** Every relation the selector reads, to be locked for the whole apply. */
  readonly lockTables: readonly string[];
  readonly primaryKey: readonly string[];
  readonly primaryKeyTypes: readonly string[];
  readonly expectedKeys: readonly string[];
  /** INSERT ... SELECT only: insert target columns and their canonical types. */
  readonly columns: readonly string[];
  readonly columnTypes: readonly string[];
  readonly expectedRows: readonly string[];
}

export interface CoverageEntry {
  readonly executionId: string;
  readonly kind: CoverageKind;
  readonly requirement?: CoverageRequirement;
}

export interface DeriveCoverageInput {
  readonly executionId: string;
  readonly statement: CapturedStatement;
  readonly changes: readonly ChangeRecord[];
  readonly tables: readonly TableInfo[];
  readonly userTypes: readonly UserTypeInfo[];
}

export type DeriveCoverageResult =
  | { readonly ok: true; readonly entry: CoverageEntry }
  | { readonly ok: false; readonly reason: string };

export interface CoverageMismatch {
  readonly executionId: string;
  readonly kind: 'selector' | 'insert-select';
  readonly missing: number;
  readonly extra: number;
}

export interface CoverageCheckResult {
  readonly ok: boolean;
  readonly checked: number;
  readonly mismatches: readonly CoverageMismatch[];
}

type AstRecord = Record<string, unknown>;

/**
 * Derive the coverage query for one captured execution from its validated AST.
 * Everything that cannot be expressed as an exact read-only selector fails
 * closed with a reason, so the planner can name the blocker instead of
 * assuming the plan is complete.
 */
export function deriveCoverage(input: DeriveCoverageInput): DeriveCoverageResult {
  const top = unwrapTop(input.statement.ast);
  if (!top) {
    return {
      ok: false,
      reason: coverageReason(input, 'the retained statement AST is not usable.'),
    };
  }

  if (top.type === 'InsertStmt') {
    return deriveInsertCoverage(input, top.node);
  }
  if (top.type !== 'UpdateStmt' && top.type !== 'DeleteStmt') {
    return {
      ok: false,
      reason: coverageReason(
        input,
        `a ${top.type} statement cannot be reduced to a row-coverage selector.`,
      ),
    };
  }
  return deriveSelectorCoverage(input, top.type, top.node);
}

function deriveInsertCoverage(input: DeriveCoverageInput, node: AstRecord): DeriveCoverageResult {
  if (record(node.onConflictClause)) {
    return {
      ok: false,
      reason: coverageReason(
        input,
        'ON CONFLICT changes which rows are inserted, so the captured change set cannot be proven complete.',
      ),
    };
  }
  const selected = record(node.selectStmt);
  if (!selected) {
    // INSERT ... DEFAULT VALUES: one literal row, no selector needed.
    return { ok: true, entry: { executionId: input.executionId, kind: 'insert-values' } };
  }
  const selectNode = record(selected.SelectStmt);
  if (!selectNode) {
    return {
      ok: false,
      reason: coverageReason(input, 'the INSERT source is not a SELECT the planner understands.'),
    };
  }
  if (hasValuesLists(selectNode)) {
    return { ok: true, entry: { executionId: input.executionId, kind: 'insert-values' } };
  }

  const table = resolveRelationTable(input.tables, node.relation);
  if (typeof table === 'string') {
    return { ok: false, reason: coverageReason(input, table) };
  }

  const columns = insertColumns(node, table);
  if (typeof columns === 'string') {
    return { ok: false, reason: coverageReason(input, columns) };
  }
  if (record(selectNode.intoClause)) {
    return {
      ok: false,
      reason: coverageReason(input, 'SELECT INTO inside INSERT ... SELECT is not supported.'),
    };
  }

  const lockTables = collectLockTables(selectNode, input.tables);
  if (typeof lockTables === 'string') {
    return { ok: false, reason: coverageReason(input, lockTables) };
  }

  const columnTypes = columns.map((column) => columnCanonicalType(table, column, input.userTypes));
  const expectedRows: string[] = [];
  for (const change of input.changes) {
    if (change.operation !== 'INSERT' || !change.after) {
      return {
        ok: false,
        reason: coverageReason(input, `change ${change.id} is not an INSERT with an after-image.`),
      };
    }
    const values: string[] = [];
    for (let index = 0; index < columns.length; index += 1) {
      const column = columns[index];
      if (!column || !Object.prototype.hasOwnProperty.call(change.after, column)) {
        return {
          ok: false,
          reason: coverageReason(
            input,
            `change ${change.id} does not include the inserted value for ${String(column)}.`,
          ),
        };
      }
      values.push(canonicalValue(columnTypes[index] ?? 'text', change.after[column]));
    }
    expectedRows.push(values.join('\u0001'));
  }
  expectedRows.sort();

  const sql = deparseInsertSelect(selectNode, columns);
  if (typeof sql === 'string' && sql.startsWith('ERROR:')) {
    return { ok: false, reason: coverageReason(input, sql.slice('ERROR:'.length)) };
  }

  return {
    ok: true,
    entry: {
      executionId: input.executionId,
      kind: 'insert-select',
      requirement: {
        executionId: input.executionId,
        kind: 'insert-select',
        sql,
        schema: table.schema,
        table: table.name,
        lockTables: [...new Set([`${table.schema}.${table.name}`, ...lockTables])].sort(),
        primaryKey: table.primaryKey,
        primaryKeyTypes: table.primaryKey.map((column) =>
          columnCanonicalType(table, column, input.userTypes),
        ),
        expectedKeys: [],
        columns,
        columnTypes,
        expectedRows,
      },
    },
  };
}

function deriveSelectorCoverage(
  input: DeriveCoverageInput,
  type: 'UpdateStmt' | 'DeleteStmt',
  node: AstRecord,
): DeriveCoverageResult {
  if (containsCurrentOf(node)) {
    return {
      ok: false,
      reason: coverageReason(
        input,
        'WHERE CURRENT OF depends on a cursor position and cannot be replayed as a selector.',
      ),
    };
  }
  const table = resolveRelationTable(input.tables, node.relation);
  if (typeof table === 'string') {
    return { ok: false, reason: coverageReason(input, table) };
  }
  if (table.primaryKey.length === 0) {
    return {
      ok: false,
      reason: coverageReason(input, `${table.schema}.${table.name} has no primary key.`),
    };
  }

  const relation = record(node.relation);
  if (!relation || typeof relation.relname !== 'string') {
    return { ok: false, reason: coverageReason(input, 'the mutation target relation is missing.') };
  }
  const alias = rangeVarName(relation);
  const fromClause = type === 'UpdateStmt' ? asArray(node.fromClause) : asArray(node.usingClause);

  const lockTables = collectLockTables(
    { fromClause, whereClause: node.whereClause, withClause: node.withClause },
    input.tables,
  );
  if (typeof lockTables === 'string') {
    return { ok: false, reason: coverageReason(input, lockTables) };
  }

  const selectAst: AstRecord = {
    SelectStmt: {
      withClause: node.withClause,
      targetList: table.primaryKey.map((column) => ({
        ResTarget: {
          val: {
            ColumnRef: {
              fields: [{ String: { sval: alias } }, { String: { sval: column } }],
              location: -1,
            },
          },
          location: -1,
        },
      })),
      fromClause: [{ RangeVar: { ...relation } }, ...fromClause],
      whereClause: node.whereClause,
    },
  };

  let sql: string;
  try {
    sql = deparseSync(selectAst as Parameters<typeof deparseSync>[0]);
  } catch (error) {
    return {
      ok: false,
      reason: coverageReason(
        input,
        `the coverage selector could not be generated (${errorMessage(error)}).`,
      ),
    };
  }

  const primaryKeyTypes = table.primaryKey.map((column) =>
    columnCanonicalType(table, column, input.userTypes),
  );
  const expectedKeys = new Set<string>();
  for (const change of input.changes) {
    const key = primaryKeyRecord(change, table);
    if (typeof key === 'string') {
      return { ok: false, reason: coverageReason(input, key) };
    }
    expectedKeys.add(canonicalKey(table, primaryKeyTypes, key));
  }

  return {
    ok: true,
    entry: {
      executionId: input.executionId,
      kind: 'selector',
      requirement: {
        executionId: input.executionId,
        kind: 'selector',
        sql,
        schema: table.schema,
        table: table.name,
        lockTables: [...new Set([`${table.schema}.${table.name}`, ...lockTables])].sort(),
        primaryKey: table.primaryKey,
        primaryKeyTypes,
        expectedKeys: [...expectedKeys].sort(),
        columns: [],
        columnTypes: [],
        expectedRows: [],
      },
    },
  };
}

/**
 * Run every coverage requirement on the target and compare it with the plan.
 * Only counts are returned; row values never leave this function.
 */
export async function verifyCoverage(
  executor: SqlTransaction,
  entries: readonly CoverageEntry[],
): Promise<CoverageCheckResult> {
  const mismatches: CoverageMismatch[] = [];
  let checked = 0;
  for (const entry of entries) {
    const requirement = entry.requirement;
    if (!requirement) continue;
    checked += 1;
    const expectedCount =
      requirement.kind === 'selector'
        ? requirement.expectedKeys.length
        : requirement.expectedRows.length;
    const limit = Math.max(1, expectedCount + 1);
    const result = await executor.query<Record<string, unknown>>(
      `${requirement.sql}\nLIMIT ${limit}`,
    );
    const mismatch =
      requirement.kind === 'selector'
        ? compareSelector(requirement, result.rows)
        : compareInsertSelect(requirement, result.rows);
    if (mismatch.missing > 0 || mismatch.extra > 0) {
      mismatches.push({
        executionId: requirement.executionId,
        kind: requirement.kind,
        missing: mismatch.missing,
        extra: mismatch.extra,
      });
    }
  }
  return { ok: mismatches.length === 0, checked, mismatches };
}

function compareSelector(
  requirement: CoverageRequirement,
  rows: readonly Record<string, unknown>[],
): { missing: number; extra: number } {
  const observed = new Set<string>();
  for (const row of rows) {
    const values = requirement.primaryKey.map((column, index) =>
      canonicalValue(requirement.primaryKeyTypes[index] ?? 'text', row[column]),
    );
    observed.add(values.join('\u0001'));
  }
  const expected = new Set(requirement.expectedKeys);
  let missing = 0;
  for (const key of expected) if (!observed.has(key)) missing += 1;
  let extra = 0;
  for (const key of observed) if (!expected.has(key)) extra += 1;
  return { missing, extra };
}

function compareInsertSelect(
  requirement: CoverageRequirement,
  rows: readonly Record<string, unknown>[],
): { missing: number; extra: number } {
  const expected = countValues(requirement.expectedRows);
  const observed = new Map<string, number>();
  for (const row of rows) {
    const values = requirement.columns.map((column, index) =>
      canonicalValue(requirement.columnTypes[index] ?? 'text', row[column]),
    );
    const key = values.join('\u0001');
    observed.set(key, (observed.get(key) ?? 0) + 1);
  }
  let missing = 0;
  for (const [key, count] of expected) {
    const seen = observed.get(key) ?? 0;
    if (seen < count) missing += count - seen;
  }
  let extra = 0;
  for (const [key, count] of observed) {
    const wanted = expected.get(key) ?? 0;
    if (count > wanted) extra += count - wanted;
  }
  return { missing, extra };
}

function countValues(values: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

function primaryKeyRecord(
  change: ChangeRecord,
  table: TableInfo,
): Record<string, unknown> | string {
  const source = change.operation === 'INSERT' ? change.newPrimaryKey : change.oldPrimaryKey;
  if (source) {
    const missing = table.primaryKey.filter(
      (column) => !Object.prototype.hasOwnProperty.call(source, column),
    );
    if (missing.length > 0) {
      return `change ${change.id} has an incomplete primary key (${missing.join(', ')}).`;
    }
    return source;
  }
  const row = change.operation === 'INSERT' ? change.after : change.before;
  if (!row) return `change ${change.id} has no row image to take its primary key from.`;
  const key: Record<string, unknown> = {};
  for (const column of table.primaryKey) {
    if (!Object.prototype.hasOwnProperty.call(row, column)) {
      return `change ${change.id} has no value for primary-key column ${column}.`;
    }
    key[column] = row[column];
  }
  return key;
}

function canonicalKey(
  table: TableInfo,
  types: readonly string[],
  key: Record<string, unknown>,
): string {
  return table.primaryKey
    .map((column, index) => canonicalValue(types[index] ?? 'text', key[column]))
    .join('\u0001');
}

function insertColumns(node: AstRecord, table: TableInfo): string[] | string {
  const declared = asArray(node.cols)
    .map((column) => {
      const resTarget = record(record(column)?.ResTarget);
      return typeof resTarget?.name === 'string' ? resTarget.name : undefined;
    })
    .filter((name): name is string => typeof name === 'string');
  const columns =
    declared.length > 0
      ? declared
      : table.columns.filter((column) => !column.generated).map((column) => column.name);
  const known = new Set(table.columns.map((column) => column.name));
  const unknown = columns.filter((column) => !known.has(column));
  if (unknown.length > 0) {
    return `the INSERT target names unknown column(s): ${unknown.join(', ')}.`;
  }
  return columns;
}

function deparseInsertSelect(selectNode: AstRecord, columns: readonly string[]): string {
  const alias = 'sequelflow_cover';
  const columnAliases = columns.map((_, index) => ({ String: { sval: `c${index + 1}` } }));
  const outer = {
    SelectStmt: {
      targetList: columns.map((column, index) => ({
        ResTarget: {
          name: column,
          val: {
            ColumnRef: {
              fields: [{ String: { sval: alias } }, { String: { sval: `c${index + 1}` } }],
              location: -1,
            },
          },
          location: -1,
        },
      })),
      fromClause: [
        {
          RangeSubselect: {
            subquery: { SelectStmt: selectNode },
            alias: { aliasname: alias, colnames: columnAliases },
          },
        },
      ],
    },
  };
  try {
    return deparseSync(outer as Parameters<typeof deparseSync>[0]);
  } catch (error) {
    return `ERROR:the INSERT ... SELECT coverage query could not be generated (${errorMessage(
      error,
    )}).`;
  }
}

function collectLockTables(node: unknown, tables: readonly TableInfo[]): string[] | string {
  const collected = new Set<string>();
  const ctes = cteNames(node);
  const error = walkRangeVars(node, tables, ctes, collected);
  if (error) return error;
  return [...collected].sort();
}

function cteNames(node: unknown): Set<string> {
  const names = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const current = record(value);
    if (!current) return;
    for (const [key, child] of Object.entries(current)) {
      if (key === 'CommonTableExpr') {
        const cte = record(child);
        if (typeof cte?.ctename === 'string') names.add(cte.ctename);
      }
      visit(child);
    }
  };
  visit(node);
  return names;
}

function walkRangeVars(
  value: unknown,
  tables: readonly TableInfo[],
  ctes: ReadonlySet<string>,
  collected: Set<string>,
): string | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const error = walkRangeVars(item, tables, ctes, collected);
      if (error) return error;
    }
    return undefined;
  }
  const current = record(value);
  if (!current) return undefined;
  for (const [key, child] of Object.entries(current)) {
    if (key === 'RangeVar') {
      const relation = record(child);
      if (!relation || typeof relation.relname !== 'string') {
        return 'a coverage selector contains a relation without a name.';
      }
      if (ctes.has(relation.relname)) continue;
      const resolved = resolveRelationTable(tables, relation);
      if (typeof resolved === 'string') {
        // System catalogs are not lockable and are read consistently enough
        // for this check; every user relation must be resolvable.
        if (isSystemRelation(relation)) continue;
        return resolved;
      }
      collected.add(`${resolved.schema}.${resolved.name}`);
      continue;
    }
    const error = walkRangeVars(child, tables, ctes, collected);
    if (error) return error;
  }
  return undefined;
}

function isSystemRelation(relation: AstRecord): boolean {
  return (
    relation.schemaname === 'pg_catalog' ||
    (relation.schemaname === undefined &&
      typeof relation.relname === 'string' &&
      relation.relname.startsWith('pg_'))
  );
}

function resolveRelationTable(tables: readonly TableInfo[], value: unknown): TableInfo | string {
  const relation = record(value);
  if (!relation || typeof relation.relname !== 'string') {
    return 'the statement target relation is missing.';
  }
  const name = relation.relname;
  const schema = typeof relation.schemaname === 'string' ? relation.schemaname : undefined;
  if (schema) {
    const table = tables.find(
      (candidate) => candidate.schema === schema && candidate.name === name,
    );
    return table ?? `relation ${schema}.${name} is not part of the target schema.`;
  }
  const matches = tables.filter((candidate) => candidate.name === name);
  if (matches.length === 1) return matches[0] as TableInfo;
  if (matches.length === 0) {
    return `relation ${name} is not part of the target schema.`;
  }
  return `relation ${name} is ambiguous without a schema qualifier.`;
}

function columnCanonicalType(
  table: TableInfo,
  columnName: string,
  userTypes: readonly UserTypeInfo[],
): string {
  const column = table.columns.find((candidate) => candidate.name === columnName);
  if (!column) return 'text';
  const resolved = resolveColumnType(column.dataType, column.dataTypeSchema, userTypes);
  return resolved.isArray ? `${resolved.base}[]` : resolved.base;
}

function containsCurrentOf(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item) => containsCurrentOf(item));
  const current = record(value);
  if (!current) return false;
  if (record(current.CurrentOfExpr)) return true;
  return Object.values(current).some((child) => containsCurrentOf(child));
}

function hasValuesLists(selectNode: AstRecord): boolean {
  return Array.isArray(selectNode.valuesLists) && selectNode.valuesLists.length > 0;
}

function unwrapTop(ast: unknown): { type: string; node: AstRecord } | undefined {
  const current = record(ast);
  if (!current) return undefined;
  const entries = Object.entries(current).filter(([, value]) => record(value));
  if (entries.length !== 1) return undefined;
  const [type, node] = entries[0] as [string, AstRecord];
  return { type, node };
}

function rangeVarName(relation: AstRecord): string {
  const alias = record(relation.alias);
  if (typeof alias?.aliasname === 'string') return alias.aliasname;
  return typeof relation.relname === 'string' ? relation.relname : 'sequelflow_target';
}

function record(value: unknown): AstRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as AstRecord;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function coverageReason(input: DeriveCoverageInput, detail: string): string {
  return `Execution ${input.executionId}: ${detail} SequelFlow cannot prove the plan contains every affected row, so promotion is blocked.`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

/** Re-exported for callers that build a normalized statement during capture. */
export function normalizeStatement(ast: unknown, fallback: string): string {
  try {
    return deparseSync(ast as Parameters<typeof deparseSync>[0]);
  } catch {
    return fallback;
  }
}
