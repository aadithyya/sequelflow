import type { ChangeRecord } from '../../core/changes/types';
import type { SequenceInfo, TableInfo, UserTypeInfo } from '../postgres/introspect';
import { isExactNumericArray, isJsonColumn, resolveColumnType } from '../postgres/column-types';
import { newId, sha256 } from '../../core/util/json';
import { qualifiedName, quoteIdent, typeReferenceName } from '../../core/util/identifiers';
import { stableStringify } from '../../core/util/json';
import type {
  PromotionPlan,
  PromotionPlanInput,
  PromotionStep,
  PromotionStepPhase,
  PromotionSummary,
} from './types';

interface TableContext {
  readonly table: TableInfo;
  readonly columns: Map<string, TableInfo['columns'][number]>;
  readonly candidateKeys: Set<string>;
  readonly foreignKeyColumns: Set<string>;
  readonly ownedSequences: Map<string, SequenceInfo>;
}

const DEFAULT_PLAN_TTL_MS = 15 * 60 * 1000;

export function buildPromotionPlan(input: PromotionPlanInput): PromotionPlan {
  const blockers = new Set<string>();
  const warnings = new Set<string>();
  const tables = new Map<string, TableContext>();
  for (const table of input.tables) {
    const ownedSequences = new Map<string, SequenceInfo>();
    for (const sequence of input.sequences ?? []) {
      if (
        sequence.ownedBySchema === table.schema &&
        sequence.ownedByTable === table.name &&
        sequence.ownedByColumn
      ) {
        ownedSequences.set(sequence.ownedByColumn, sequence);
      }
    }
    tables.set(`${table.schema}.${table.name}`, {
      table,
      columns: new Map(table.columns.map((column) => [column.name, column])),
      candidateKeys: new Set(
        table.constraints
          .filter((constraint) => constraint.kind === 'primary-key' || constraint.kind === 'unique')
          .flatMap((constraint) => constraint.columns),
      ),
      foreignKeyColumns: new Set(
        table.constraints
          .filter((constraint) => constraint.kind === 'foreign-key')
          .flatMap((constraint) => constraint.columns),
      ),
      ownedSequences,
    });
  }

  if (input.sourceFingerprint !== input.targetFingerprint) {
    blockers.add(
      'The target schema does not match the schema the sandbox was created from. Nothing can be promoted until the schema drift is resolved.',
    );
  }
  if (input.changeSetTruncated) {
    blockers.add(
      'The captured change set was truncated, so the sandbox does not contain a complete row-level diff.',
    );
  }
  if (input.schemaChanged) {
    blockers.add(
      'A statement in this change set altered the sandbox schema. Schema changes cannot be promoted in this release.',
    );
  }
  if (!input.executionPromotable) {
    blockers.add(
      'At least one statement in this change set is not eligible for promotion under the SQL policy.',
    );
  }
  if (input.changes.length === 0) {
    blockers.add('The change set contains no row changes.');
  }
  for (const reason of input.coverageBlockers ?? []) blockers.add(reason);
  if (input.sandboxPartial) {
    warnings.add(
      'The sandbox snapshot stopped at a data limit and is partial. Promotion is allowed only when the coverage check proves that each statement still affects exactly the reviewed rows on the target.',
    );
  }

  const seenRows = new Map<string, ChangeRecord>();
  const steps: PromotionStep[] = [];
  const userTypes = input.userTypes ?? [];
  const nonScalarTypes = nonScalarTypeKeys(userTypes);

  for (const change of input.changes) {
    const key = `${change.schema}.${change.table}`;
    const context = tables.get(key);
    if (!context) {
      blockers.add(
        `Table ${key} is not part of the captured sandbox schema, so its changes cannot be verified.`,
      );
      continue;
    }
    const { table } = context;
    if (table.primaryKey.length === 0) {
      blockers.add(
        `Table ${key} has no primary key. Row identity cannot be verified, so promotion is disabled.`,
      );
      continue;
    }
    if (table.userTriggerCount > 0) {
      blockers.add(
        `Table ${key} has user-defined triggers. Their effects are not represented in the captured row diff.`,
      );
      continue;
    }
    if (table.userRuleCount > 0) {
      blockers.add(
        `Table ${key} has rewrite rules. Their effects are not represented in the captured row diff.`,
      );
      continue;
    }
    if (table.rowSecurityEnabled || table.rowSecurityForced) {
      blockers.add(
        `Table ${key} uses row-level security. The sandbox does not reproduce the target's visibility rules.`,
      );
      continue;
    }
    if (table.isPartition || table.parentTables.length > 0) {
      blockers.add(
        `Table ${key} is a partition or inheritance child. The sandbox does not reproduce partition routing or inherited constraints.`,
      );
      continue;
    }

    const jsonColumns = table.columns.filter((column) =>
      isJsonColumn(column.dataType, column.dataTypeSchema, userTypes),
    );
    if (jsonColumns.length > 0) {
      const unsafe = jsonColumns.filter((column) =>
        [change.before, change.after, change.oldPrimaryKey, change.newPrimaryKey].some((row) =>
          hasUnsafeJsonNumber(row?.[column.name]),
        ),
      );
      if (unsafe.length > 0) {
        blockers.add(
          `Change ${change.id} on ${key} contains a json/jsonb number that the capture JSON parser had to round (${unsafe
            .map((column) => column.name)
            .join(
              ', ',
            )}). Promotion is blocked because the exact digits are unknown; store the number as text or numeric, or split it out of the JSON document.`,
        );
        continue;
      }
      warnings.add(
        `Table ${key} contains json/jsonb column(s) (${jsonColumns
          .map((column) => column.name)
          .join(
            ', ',
          )}). Captured JSON is compared after JSON.parse, so decimals with more than 17 significant digits may be rounded without detection.`,
      );
    }

    const compositeColumns = table.columns.filter((column) =>
      nonScalarTypes.has(columnTypeKey(column) ?? ''),
    );
    if (compositeColumns.length > 0) {
      blockers.add(
        `Table ${key} contains composite column(s) (${compositeColumns
          .map((column) => column.name)
          .join(
            ', ',
          )}). Promotion of composite values is not supported in this release because captured JSON and driver text forms differ.`,
      );
      continue;
    }

    const exactArrayColumns = table.columns.filter((column) =>
      isExactNumericArray(column.dataType, column.dataTypeSchema, userTypes),
    );
    if (exactArrayColumns.length > 0) {
      // Arrays are captured as exact element text only for a one-dimensional
      // numeric array. A multidimensional value surfaces as element text such
      // as `[1.5, 2.5]`, which cannot be bound back as a numeric; the element
      // check below blocks it instead of writing a malformed value.
      const unrepaired = exactArrayColumns.filter((column) =>
        [change.before, change.after, change.oldPrimaryKey, change.newPrimaryKey].some((row) =>
          hasUnrepairedExactArray(row?.[column.name]),
        ),
      );
      if (unrepaired.length > 0) {
        blockers.add(
          `Change ${change.id} on ${key} contains a bigint/numeric array column that is not a one-dimensional decimal array (${unrepaired
            .map((column) => column.name)
            .join(
              ', ',
            )}). Promotion is blocked because the captured elements cannot be bound back exactly.`,
        );
        continue;
      }
    }

    const identity = change.operation === 'INSERT' ? change.newPrimaryKey : change.oldPrimaryKey;
    const identityFromRow = change.operation === 'INSERT' ? change.after : change.before;
    const primaryKey = identity ?? primaryKeyFromRow(table, identityFromRow);
    if (!primaryKey) {
      blockers.add(
        `Change ${change.id} on ${key} has no complete primary key, so its target row cannot be identified.`,
      );
      continue;
    }

    const rowKey = `${key}|${stableStringify(primaryKey)}`;
    const previous = seenRows.get(rowKey);
    if (previous) {
      blockers.add(
        `The change set contains more than one change to the same row of ${key}. Promotion requires one change per row; split or re-run the sandbox work.`,
      );
      continue;
    }
    seenRows.set(rowKey, change);

    if (change.operation === 'DELETE') {
      if (hasHiddenDeleteEffects(table)) {
        blockers.add(
          `Deleting from ${key} triggers a cascading or nulling action in another table. Those implicit changes are not captured, so this delete cannot be promoted.`,
        );
        continue;
      }
      const step = deleteStep(change, context, primaryKey, userTypes);
      if (step) steps.push(step);
    } else if (change.operation === 'UPDATE') {
      const step = updateStep(change, context, primaryKey, blockers, warnings, userTypes);
      if (step) steps.push(step);
    } else {
      const step = insertStep(change, context, primaryKey, blockers, userTypes);
      if (step) steps.push(step);
    }
  }

  const ordered = orderSteps(steps, tables, blockers, warnings);
  const summary = summarize(ordered);
  const blockerList = [...blockers];
  const createdAt = new Date();
  const ttlMs = input.ttlMs ?? DEFAULT_PLAN_TTL_MS;
  const base = {
    version: 1 as const,
    id: newId('promotion'),
    sandboxId: input.sandboxId,
    createdAt: createdAt.toISOString(),
    expiresAt: new Date(createdAt.getTime() + ttlMs).toISOString(),
    sourceFingerprint: input.sourceFingerprint,
    targetFingerprint: input.targetFingerprint,
    targetIdentity: input.targetIdentity ?? 'unbound',
    steps: ordered,
    coverage: input.coverage ?? [],
    blockers: blockerList,
    warnings: [...warnings],
    summary,
    eligible: blockerList.length === 0 && ordered.length > 0,
  };
  return { ...base, digest: computePlanDigest(base) };
}

export function computePlanDigest(plan: Omit<PromotionPlan, 'digest'>): string {
  return sha256(
    stableStringify({
      version: plan.version,
      id: plan.id,
      sandboxId: plan.sandboxId,
      createdAt: plan.createdAt,
      expiresAt: plan.expiresAt,
      sourceFingerprint: plan.sourceFingerprint,
      targetFingerprint: plan.targetFingerprint,
      targetIdentity: plan.targetIdentity,
      steps: plan.steps,
      coverage: plan.coverage,
      blockers: plan.blockers,
      warnings: plan.warnings,
      summary: plan.summary,
      eligible: plan.eligible,
    }),
  );
}

function deleteStep(
  change: ChangeRecord,
  context: TableContext,
  primaryKey: Record<string, unknown>,
  userTypes: readonly UserTypeInfo[],
): PromotionStep | null {
  const { table } = context;
  const values = table.primaryKey.map((column) => primaryKey[column]);
  if (values.some((value) => value === undefined)) return null;
  const where = table.primaryKey
    .map((column, index) => `${quoteIdent(column)} IS NOT DISTINCT FROM $${index + 1}`)
    .join(' AND ');
  return {
    changeId: change.id,
    phase: 'delete',
    operation: 'DELETE',
    schema: table.schema,
    table: table.name,
    sql: `DELETE FROM ${qualifiedName(table.schema, table.name)} WHERE ${where}`,
    values: values as PromotionStep['values'],
    valueTypes: table.primaryKey.map((column) =>
      bindingType(context.columns.get(column), userTypes),
    ),
    primaryKey: primaryKey as PromotionStep['primaryKey'],
    expectedBefore: change.before,
    changedColumns: [],
  };
}

function updateStep(
  change: ChangeRecord,
  context: TableContext,
  primaryKey: Record<string, unknown>,
  blockers: Set<string>,
  warnings: Set<string>,
  userTypes: readonly UserTypeInfo[],
): PromotionStep | null {
  const { table } = context;
  if (!change.before) {
    blockers.add(`Update ${change.id} on ${table.schema}.${table.name} has no before-image.`);
    return null;
  }
  const changed = change.changedColumns.filter((column) => {
    const metadata = context.columns.get(column);
    if (!metadata) {
      blockers.add(
        `Update ${change.id} on ${table.schema}.${table.name} reports an unknown column ${column}.`,
      );
      return false;
    }
    if (metadata.generated) return false;
    return true;
  });
  const keyChanges = changed.filter(
    (column) => context.candidateKeys.has(column) || context.foreignKeyColumns.has(column),
  );
  if (keyChanges.length > 0) {
    blockers.add(
      `Update ${change.id} on ${table.schema}.${table.name} changes key or foreign-key columns (${keyChanges.join(', ')}). Key changes are not promotable because dependent rows are not captured.`,
    );
    return null;
  }
  if (changed.length === 0) {
    warnings.add(
      `Update ${change.id} on ${table.schema}.${table.name} changed no promotable columns and was skipped.`,
    );
    return null;
  }
  const values: unknown[] = [];
  const valueTypes: string[] = [];
  const assignments = changed.map((column, index) => {
    values.push(change.after?.[column] ?? null);
    valueTypes.push(bindingType(context.columns.get(column), userTypes));
    return `${quoteIdent(column)} = $${index + 1}`;
  });
  let parameter = changed.length;
  const where = table.primaryKey
    .map((column) => {
      parameter += 1;
      values.push(primaryKey[column]);
      valueTypes.push(bindingType(context.columns.get(column), userTypes));
      return `${quoteIdent(column)} IS NOT DISTINCT FROM $${parameter}`;
    })
    .join(' AND ');
  return {
    changeId: change.id,
    phase: 'update',
    operation: 'UPDATE',
    schema: table.schema,
    table: table.name,
    sql: `UPDATE ${qualifiedName(table.schema, table.name)} SET ${assignments.join(
      ', ',
    )} WHERE ${where}`,
    values: values as PromotionStep['values'],
    valueTypes,
    primaryKey: primaryKey as PromotionStep['primaryKey'],
    expectedBefore: change.before,
    changedColumns: changed,
  };
}

function insertStep(
  change: ChangeRecord,
  context: TableContext,
  primaryKey: Record<string, unknown>,
  blockers: Set<string>,
  userTypes: readonly UserTypeInfo[],
): PromotionStep | null {
  const { table } = context;
  if (!change.after) {
    blockers.add(`Insert ${change.id} on ${table.schema}.${table.name} has no after-image.`);
    return null;
  }
  const columns = table.columns.filter(
    (column) =>
      !column.generated && Object.prototype.hasOwnProperty.call(change.after, column.name),
  );
  for (const column of columns) {
    const sequence = context.ownedSequences.get(column.name);
    const usesNextval = column.defaultExpression?.toLowerCase().includes('nextval(') === true;
    if (!sequence && (column.identity !== 'none' || usesNextval)) {
      blockers.add(
        `Insert ${change.id} on ${table.schema}.${table.name} depends on a sequence that is not owned by ${column.name}. SequelFlow cannot verify that advancing it is safe.`,
      );
      continue;
    }
    if (sequence) {
      const increment = Number(sequence.increment);
      if (sequence.cycle) {
        blockers.add(
          `Insert ${change.id} on ${table.schema}.${table.name} uses cycling sequence ${sequence.schema}.${sequence.name}. Sequence wrap-around cannot be promoted safely.`,
        );
      } else if (!Number.isSafeInteger(increment) || increment <= 0) {
        blockers.add(
          `Insert ${change.id} on ${table.schema}.${table.name} uses sequence ${sequence.schema}.${sequence.name} with a non-increasing increment. Sequence advancement cannot be promoted safely.`,
        );
      }
      const value = change.after[column.name];
      if (!isIntegerLike(value)) {
        blockers.add(
          `Insert ${change.id} on ${table.schema}.${table.name} supplies a non-integer value for sequenced column ${column.name}. Sequence safety cannot be verified.`,
        );
      }
    }
  }
  const missing = table.columns.filter(
    (column) =>
      !column.generated &&
      !column.nullable &&
      !column.defaultExpression &&
      column.identity === 'none' &&
      !Object.prototype.hasOwnProperty.call(change.after, column.name),
  );
  if (missing.length > 0) {
    blockers.add(
      `Insert ${change.id} on ${table.schema}.${table.name} is missing captured values for ${missing
        .map((column) => column.name)
        .join(', ')}.`,
    );
    return null;
  }
  const values = columns.map((column) => change.after?.[column.name] ?? null);
  const override = table.columns.some((column) => column.identity === 'always')
    ? ' OVERRIDING SYSTEM VALUE'
    : '';
  return {
    changeId: change.id,
    phase: 'insert',
    operation: 'INSERT',
    schema: table.schema,
    table: table.name,
    sql: `INSERT INTO ${qualifiedName(table.schema, table.name)} (${columns
      .map((column) => quoteIdent(column.name))
      .join(', ')})${override} VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})`,
    values: values as PromotionStep['values'],
    valueTypes: columns.map((column) => bindingType(column, userTypes)),
    primaryKey: primaryKey as PromotionStep['primaryKey'],
    expectedBefore: null,
    changedColumns: columns.map((column) => column.name),
  };
}

/**
 * The type `bindValue` needs for a column. A domain hides its array base from
 * the declared spelling, so a domain over an array is handed the concrete
 * element array type and bound as a PostgreSQL array literal.
 */
function bindingType(
  column: TableInfo['columns'][number] | undefined,
  userTypes: readonly UserTypeInfo[],
): string {
  if (!column) return 'text';
  const resolved = resolveColumnType(column.dataType, column.dataTypeSchema, userTypes);
  if (resolved.isArray && !column.dataType.trim().endsWith('[]')) {
    return `${resolved.base}[]`;
  }
  return column.dataType;
}

function isIntegerLike(value: unknown): boolean {
  if (typeof value === 'number') return Number.isSafeInteger(value);
  if (typeof value === 'string') return /^-?\d+$/.test(value);
  return false;
}

function primaryKeyFromRow(
  table: TableInfo,
  row: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!row || table.primaryKey.length === 0) return null;
  const key: Record<string, unknown> = {};
  for (const column of table.primaryKey) {
    if (!Object.prototype.hasOwnProperty.call(row, column)) return null;
    key[column] = row[column];
  }
  return key;
}

function hasHiddenDeleteEffects(table: TableInfo): boolean {
  return table.incomingCascades.some(
    (cascade) =>
      cascade.onDelete === 'CASCADE' ||
      cascade.onDelete === 'SET NULL' ||
      cascade.onDelete === 'SET DEFAULT',
  );
}

/**
 * An exact numeric array captured from the sandbox is a list of decimal strings
 * and nulls. Anything else (a JS number, a nested array, a composite-looking
 * object) was not repaired: it is either a multidimensional array or a value the
 * capture text projection could not represent. Promotion blocks it rather than
 * binding malformed elements.
 */
function hasUnrepairedExactArray(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (!Array.isArray(value)) return true;
  return value.some((element) => {
    if (element === null) return false;
    return typeof element !== 'string' || !DECIMAL_TEXT.test(element);
  });
}

const DECIMAL_TEXT = /^[+-]?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$|^(NaN|[-+]?Infinity)$/;

/**
 * True when a captured json/jsonb value contains an integer-valued JSON number
 * outside the IEEE-754 safe range. Such a number was already rounded by
 * `JSON.parse`, so its original digits are unrecoverable and promotion would
 * write different data than the sandbox showed. Bounded traversal keeps a
 * pathological document from stalling planning; exceeding the bound is treated
 * as unsafe, which fails closed.
 */
function hasUnsafeJsonNumber(value: unknown): boolean {
  let visited = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    visited += 1;
    if (visited > 100_000) return true;
    const current = stack.pop();
    if (typeof current === 'number') {
      if (Number.isInteger(current) && !Number.isSafeInteger(current)) return true;
      continue;
    }
    if (Array.isArray(current)) {
      stack.push(...current);
      continue;
    }
    if (current && typeof current === 'object') {
      stack.push(...Object.values(current as Record<string, unknown>));
    }
  }
  return false;
}

function orderSteps(
  steps: readonly PromotionStep[],
  tables: Map<string, TableContext>,
  blockers: Set<string>,
  warnings: Set<string>,
): PromotionStep[] {
  const deletes = steps.filter((step) => step.phase === 'delete');
  const updates = steps.filter((step) => step.phase === 'update');
  const inserts = steps.filter((step) => step.phase === 'insert');

  const insertTables = new Set(inserts.map((step) => `${step.schema}.${step.table}`));
  const deleteTables = new Set(deletes.map((step) => `${step.schema}.${step.table}`));

  const insertOrder = topologicalOrder(insertTables, tables, 'parent-first');
  const deleteOrder = topologicalOrder(deleteTables, tables, 'child-first');
  if (!insertOrder || !deleteOrder) {
    blockers.add(
      'The changed tables contain a foreign-key cycle. Ordering row changes safely across that cycle is not supported in this release.',
    );
    return [...steps];
  }

  if (insertOrder.length < insertTables.size || deleteOrder.length < deleteTables.size) {
    warnings.add('Some changed tables could not be ordered deterministically.');
  }

  const insertRank = new Map(insertOrder.map((key, index) => [key, index]));
  const deleteRank = new Map(deleteOrder.map((key, index) => [key, index]));

  const byTableThenId = (list: readonly PromotionStep[]): PromotionStep[] =>
    [...list].sort((a, b) => {
      const aKey = `${a.schema}.${a.table}`;
      const bKey = `${b.schema}.${b.table}`;
      if (aKey !== bKey) return aKey.localeCompare(bKey);
      return a.changeId.localeCompare(b.changeId, undefined, { numeric: true });
    });

  const sortedDeletes = byTableThenId(deletes).sort(
    (a, b) =>
      (deleteRank.get(`${a.schema}.${a.table}`) ?? 0) -
      (deleteRank.get(`${b.schema}.${b.table}`) ?? 0),
  );
  const sortedInserts = byTableThenId(inserts).sort(
    (a, b) =>
      (insertRank.get(`${a.schema}.${a.table}`) ?? 0) -
      (insertRank.get(`${b.schema}.${b.table}`) ?? 0),
  );
  return [...sortedDeletes, ...byTableThenId(updates), ...sortedInserts];
}

function topologicalOrder(
  nodes: ReadonlySet<string>,
  tables: Map<string, TableContext>,
  direction: 'parent-first' | 'child-first',
): string[] | null {
  if (nodes.size === 0) return [];
  const edges = new Map<string, Set<string>>();
  for (const node of nodes) edges.set(node, new Set());
  for (const node of nodes) {
    const context = tables.get(node);
    if (!context) continue;
    for (const constraint of context.table.constraints) {
      if (constraint.kind !== 'foreign-key') continue;
      if (!constraint.referencedSchema || !constraint.referencedTable) continue;
      const parent = `${constraint.referencedSchema}.${constraint.referencedTable}`;
      if (!nodes.has(parent)) continue;
      // parent-first: parent must come before child. child-first: reverse.
      const from = direction === 'parent-first' ? parent : node;
      const to = direction === 'parent-first' ? node : parent;
      edges.get(from)?.add(to);
    }
  }
  const indegree = new Map<string, number>();
  for (const node of nodes) indegree.set(node, 0);
  for (const targets of edges.values()) {
    for (const target of targets) {
      indegree.set(target, (indegree.get(target) ?? 0) + 1);
    }
  }
  const queue = [...indegree.entries()]
    .filter(([, degree]) => degree === 0)
    .map(([node]) => node)
    .sort();
  const order: string[] = [];
  while (queue.length > 0) {
    const node = queue.shift();
    if (node === undefined) break;
    order.push(node);
    for (const target of edges.get(node) ?? []) {
      const next = (indegree.get(target) ?? 0) - 1;
      indegree.set(target, next);
      if (next === 0) {
        queue.push(target);
        queue.sort();
      }
    }
  }
  return order.length === nodes.size ? order : null;
}

function nonScalarTypeKeys(types: readonly UserTypeInfo[]): Set<string> {
  const keys = new Set(
    types.filter((type) => type.kind === 'composite').map((type) => `${type.schema}.${type.name}`),
  );
  let changed = true;
  while (changed) {
    changed = false;
    for (const type of types) {
      if (type.kind !== 'domain' || !type.domainBase || !type.domainBaseSchema) continue;
      const key = `${type.schema}.${type.name}`;
      if (keys.has(key)) continue;
      const base = referenceTypeKey(type.domainBase, type.domainBaseSchema);
      if (base && keys.has(base)) {
        keys.add(key);
        changed = true;
      }
    }
  }
  return keys;
}

function columnTypeKey(column: TableInfo['columns'][number]): string | undefined {
  return referenceTypeKey(column.dataType, column.dataTypeSchema);
}

function referenceTypeKey(dataType: string, schema: string | undefined): string | undefined {
  if (!schema || schema === 'pg_catalog') return undefined;
  const base = dataType.endsWith('[]') ? dataType.slice(0, -2) : dataType;
  return `${schema}.${typeReferenceName(base)}`;
}

function summarize(steps: readonly PromotionStep[]): PromotionSummary {
  let inserts = 0;
  let updates = 0;
  let deletes = 0;
  for (const step of steps) {
    if (step.phase === 'insert') inserts += 1;
    else if (step.phase === 'update') updates += 1;
    else deletes += 1;
  }
  return { inserts, updates, deletes, total: steps.length };
}

export type { PromotionStepPhase };
