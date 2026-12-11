import type {
  SchemaSnapshotInfo,
  SequenceInfo,
  SqlQuerier,
  TableInfo,
  UserTypeInfo,
} from '../postgres/introspect';
import { introspectSchema } from '../postgres/introspect';
import type { SqlExecutor, SqlTransaction } from '../postgres/executor';
import { newId, sha256, stableStringify } from '../../core/util/json';
import { qualifiedName, quoteIdent, typeReferenceName } from '../../core/util/identifiers';

export type SnapshotDataMode = 'none' | 'selected' | 'all';

export interface SnapshotOptions {
  readonly dataMode: SnapshotDataMode;
  readonly tables?: readonly string[];
  readonly acknowledgeFullData?: boolean;
  readonly maxRows?: number;
  readonly maxBytes?: number;
  /** Largest serialized row accepted while streaming table data. */
  readonly maxRowBytes?: number;
  /** Wall-clock budget for reading selected tables. */
  readonly maxDurationMs?: number;
}

export interface SnapshotLimits {
  readonly maxRows: number;
  readonly maxBytes: number;
  readonly maxRowBytes: number;
  readonly maxDurationMs: number;
  readonly batchRows: number;
}

export interface SnapshotTableData {
  readonly schema: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  readonly hasIdentity: boolean;
}

export interface SnapshotSource {
  readonly profileId?: string;
  readonly database: string;
  readonly version: string;
  readonly fingerprint: string;
}

export interface SnapshotArtifact {
  readonly version: 1;
  readonly id: string;
  readonly capturedAt: string;
  readonly dataMode: SnapshotDataMode;
  readonly source: SnapshotSource;
  readonly tables: readonly TableInfo[];
  readonly preDataSql: readonly string[];
  readonly data: readonly SnapshotTableData[];
  readonly postDataSql: readonly string[];
  readonly sequenceResetSql: readonly string[];
  readonly warnings: readonly string[];
  readonly includedDataTables: readonly string[];
  readonly rowCount: number;
  /** True when a data limit stopped the copy. Partial sandboxes are still usable for reads. */
  readonly partial: boolean;
  readonly partialReasons: readonly string[];
  readonly limits: SnapshotLimits;
  readonly consistency: 'repeatable-read-read-only';
  readonly fingerprint: string;
}

const DEFAULT_MAX_ROWS = 250_000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ROW_BYTES = 1024 * 1024;
const DEFAULT_MAX_DURATION_MS = 300_000;
const DATA_BATCH_ROWS = 100;

/**
 * Capture schema metadata, row data, and sequence state in one PostgreSQL
 * transaction. REPEATABLE READ guarantees every read observes the same
 * database snapshot; READ ONLY makes accidental writes impossible.
 */
export async function buildSnapshot(
  source: SqlExecutor,
  options: SnapshotOptions,
  sourceInfo: { readonly profileId?: string; readonly database: string; readonly version: string },
): Promise<SnapshotArtifact> {
  return source.transaction((tx) => buildSnapshotInTransaction(tx, options, sourceInfo), {
    isolation: 'repeatable read',
    readOnly: true,
  });
}

async function buildSnapshotInTransaction(
  source: SqlTransaction,
  options: SnapshotOptions,
  sourceInfo: { readonly profileId?: string; readonly database: string; readonly version: string },
): Promise<SnapshotArtifact> {
  const startedAtMs = Date.now();
  const info = await introspectSchema(source, { ignoreSequelFlowCapture: false });
  assertSupportedColumnTypes(info);
  validateDataOptions(info, options);

  const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRowBytes = options.maxRowBytes ?? DEFAULT_MAX_ROW_BYTES;
  const maxDurationMs = options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
  validateLimits({ maxRows, maxBytes, maxRowBytes, maxDurationMs });
  const includedTableKeys = selectDataTables(info, options);
  const includedSet = new Set(includedTableKeys);

  const warnings = [...info.unsupported];
  for (const table of info.tables) {
    if (table.primaryKey.length === 0) {
      warnings.push(
        `${table.schema}.${table.name} has no primary key. Its sandbox changes can be previewed but cannot be promoted.`,
      );
    }
    if (table.userTriggerCount > 0) {
      warnings.push(
        `${table.schema}.${table.name} has user-defined triggers that are not copied. Promotion for this table is disabled.`,
      );
    }
    if (table.rowSecurityEnabled) {
      warnings.push(
        `${table.schema}.${table.name} uses row-level security. The sandbox does not reproduce it and promotion is disabled.`,
      );
    }
  }

  const preDataSql = buildPreDataSql(info, options, includedSet, warnings);
  const data: SnapshotTableData[] = [];
  const partialReasons: string[] = [];
  let rowCount = 0;
  let byteCount = 0;

  if (options.dataMode !== 'none') {
    const deadline = startedAtMs + maxDurationMs;
    for (const table of info.tables) {
      const key = `${table.schema}.${table.name}`;
      if (!includedSet.has(key)) continue;

      const columns = table.columns
        .filter((column) => !column.generated)
        .map((column) => column.name);
      const orderBy =
        table.primaryKey.length > 0
          ? ` ORDER BY ${table.primaryKey.map((column) => quoteIdent(column)).join(', ')}`
          : ' ORDER BY ctid';
      const select = `SELECT ${columns
        .map((column) => quoteIdent(column))
        .join(', ')} FROM ${qualifiedName(table.schema, table.name)}${orderBy}`;

      const fetched = await fetchTableRows(source, select, columns, {
        remainingRows: maxRows - rowCount,
        remainingBytes: maxBytes - byteCount,
        maxRowBytes,
        deadline,
        key,
      });
      rowCount += fetched.rows.length;
      byteCount += fetched.bytes;
      if (fetched.partialReason) partialReasons.push(fetched.partialReason);
      data.push({
        schema: table.schema,
        table: table.name,
        columns,
        rows: fetched.rows,
        hasIdentity: table.columns.some((column) => column.identity !== 'none'),
      });
      if (fetched.stopAll) break;
    }
  }

  const partial = partialReasons.length > 0;
  for (const reason of partialReasons) {
    warnings.push(
      `Sandbox data is partial: ${reason} Promotion of a statement whose affected rows are incomplete is blocked by the coverage check.`,
    );
  }

  const postDataSql = buildPostDataSql(info, includedSet, warnings);
  const sequenceResetSql = await buildSequenceResetSql(source, info.sequences);

  const fingerprint = sha256(
    stableStringify({
      source: info.fingerprint,
      dataMode: options.dataMode,
      included: [...includedSet].sort(),
      preDataSql,
      postDataSql,
      partial,
      partialReasons,
      data: data.map((table) => ({
        table: `${table.schema}.${table.table}`,
        columns: table.columns,
        rows: table.rows.length,
      })),
    }),
  );

  return {
    version: 1,
    id: newId('snapshot'),
    capturedAt: new Date().toISOString(),
    dataMode: options.dataMode,
    source: {
      profileId: sourceInfo.profileId,
      database: sourceInfo.database,
      version: sourceInfo.version,
      fingerprint: info.fingerprint,
    },
    tables: info.tables,
    preDataSql,
    data,
    postDataSql,
    sequenceResetSql,
    warnings,
    includedDataTables: [...includedSet].sort(),
    rowCount,
    partial,
    partialReasons,
    limits: {
      maxRows,
      maxBytes,
      maxRowBytes,
      maxDurationMs,
      batchRows: DATA_BATCH_ROWS,
    },
    consistency: 'repeatable-read-read-only',
    fingerprint,
  };
}

async function fetchTableRows(
  source: SqlTransaction,
  select: string,
  columns: readonly string[],
  limits: {
    readonly remainingRows: number;
    readonly remainingBytes: number;
    readonly maxRowBytes: number;
    readonly deadline: number;
    readonly key: string;
  },
): Promise<{ rows: unknown[][]; bytes: number; partialReason?: string; stopAll?: boolean }> {
  if (limits.remainingRows <= 0) {
    return {
      rows: [],
      bytes: 0,
      partialReason: `the configured row limit was reached before reading ${limits.key}.`,
      stopAll: true,
    };
  }
  const rows: unknown[][] = [];
  let bytes = 0;
  await source.query('DECLARE sequelflow_snapshot_rows NO SCROLL CURSOR FOR ' + select);
  try {
    for (;;) {
      if (Date.now() > limits.deadline) {
        return {
          rows,
          bytes,
          partialReason: `reading ${limits.key} exceeded the configured duration limit.`,
          stopAll: true,
        };
      }
      const batch = await source.query<Record<string, unknown>>(
        `FETCH FORWARD ${DATA_BATCH_ROWS} FROM sequelflow_snapshot_rows`,
      );
      if (batch.rows.length === 0) break;
      for (const row of batch.rows) {
        const values = columns.map((column) => normalizeSnapshotValue(row[column] ?? null));
        const rowBytes = Buffer.byteLength(JSON.stringify(values), 'utf8');
        if (rowBytes > limits.maxRowBytes) {
          // Skip the row rather than storing a value that would be silently
          // truncated. The partial flag makes the omission visible, and the
          // coverage check blocks promotion if this table is affected.
          return {
            rows,
            bytes,
            partialReason: `a row in ${limits.key} exceeded the ${limits.maxRowBytes} byte per-row limit and was not copied.`,
          };
        }
        if (rows.length + 1 > limits.remainingRows) {
          return {
            rows,
            bytes,
            partialReason: `the configured row limit was reached while reading ${limits.key}.`,
            stopAll: true,
          };
        }
        if (bytes + rowBytes > limits.remainingBytes) {
          return {
            rows,
            bytes,
            partialReason: `the configured byte limit was reached while reading ${limits.key}.`,
            stopAll: true,
          };
        }
        rows.push(values);
        bytes += rowBytes;
      }
    }
  } finally {
    try {
      await source.query('CLOSE sequelflow_snapshot_rows');
    } catch {
      // The transaction is already unusable after a cursor error.
    }
  }
  return { rows, bytes };
}

/**
 * PGlite returns `int8` (and `int8[]`) as BigInt, which JSON cannot stringify.
 * A decimal string is exact, survives the snapshot artifact, and PostgreSQL
 * casts it back to `bigint` when the row is inserted.
 */
function normalizeSnapshotValue(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(normalizeSnapshotValue);
  return value;
}

function validateLimits(limits: {
  readonly maxRows: number;
  readonly maxBytes: number;
  readonly maxRowBytes: number;
  readonly maxDurationMs: number;
}): void {
  if (!Number.isSafeInteger(limits.maxRows) || limits.maxRows < 0) {
    throw new Error('Snapshot maxRows must be a non-negative integer.');
  }
  if (!Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 0) {
    throw new Error('Snapshot maxBytes must be a non-negative integer.');
  }
  if (!Number.isSafeInteger(limits.maxRowBytes) || limits.maxRowBytes < 1024) {
    throw new Error('Snapshot maxRowBytes must be at least 1024 bytes.');
  }
  if (!Number.isSafeInteger(limits.maxDurationMs) || limits.maxDurationMs < 1_000) {
    throw new Error('Snapshot maxDurationMs must be at least 1000 ms.');
  }
}

function validateDataOptions(info: SchemaSnapshotInfo, options: SnapshotOptions): void {
  if (options.dataMode === 'all' && !options.acknowledgeFullData) {
    throw new Error(
      'Copying every row requires explicit consent. Select schema-only or specific tables first.',
    );
  }
  if (options.dataMode === 'selected') {
    if (!options.tables || options.tables.length === 0) {
      throw new Error('Select at least one table when dataMode is "selected".');
    }
    const known = new Set(info.tables.map((table) => `${table.schema}.${table.name}`));
    for (const table of options.tables) {
      if (!known.has(table)) throw new Error(`Source table ${table} does not exist.`);
    }
  }
  if (options.dataMode === 'none' && options.tables && options.tables.length > 0) {
    throw new Error('Table data cannot be selected when dataMode is "none".');
  }
}

function selectDataTables(info: SchemaSnapshotInfo, options: SnapshotOptions): Set<string> {
  if (options.dataMode === 'none') return new Set();
  if (options.dataMode === 'all') {
    return new Set(info.tables.map((table) => `${table.schema}.${table.name}`));
  }
  return new Set(options.tables ?? []);
}

function buildPreDataSql(
  info: SchemaSnapshotInfo,
  options: SnapshotOptions,
  includedData: ReadonlySet<string>,
  warnings: string[],
): string[] {
  const sql: string[] = [];
  for (const schema of info.schemas) {
    sql.push(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)};`);
  }

  // Enum, domain, and composite types must exist before any table that uses
  // them. Types can depend on each other, so they are emitted in dependency
  // order rather than catalog order.
  for (const statement of userTypeSql(info.userTypes)) sql.push(statement);

  const identitySequences = new Set<string>();
  for (const table of info.tables) {
    for (const column of table.columns) {
      if (column.identity === 'none') continue;
      const sequence = info.sequences.find(
        (candidate) =>
          candidate.ownedBySchema === table.schema &&
          candidate.ownedByTable === table.name &&
          candidate.ownedByColumn === column.name,
      );
      if (sequence) identitySequences.add(`${sequence.schema}.${sequence.name}`);
    }
  }

  for (const sequence of info.sequences) {
    if (identitySequences.has(`${sequence.schema}.${sequence.name}`)) continue;
    sql.push(createSequenceSql(sequence));
  }

  for (const table of info.tables) {
    const columns = table.columns.map((column) => {
      const sequence = info.sequences.find(
        (candidate) =>
          candidate.ownedBySchema === table.schema &&
          candidate.ownedByTable === table.name &&
          candidate.ownedByColumn === column.name,
      );
      return columnDefinition(column, sequence);
    });
    sql.push(
      `CREATE TABLE ${qualifiedName(table.schema, table.name)} (\n  ${columns.join(',\n  ')}\n);`,
    );
  }

  // Data selection can exclude a referenced table. Keep the table usable by
  // omitting only the foreign key in that case; the omission is visible.
  for (const table of info.tables) {
    for (const constraint of table.constraints) {
      if (constraint.kind !== 'foreign-key') continue;
      const referenced =
        constraint.referencedSchema && constraint.referencedTable
          ? `${constraint.referencedSchema}.${constraint.referencedTable}`
          : undefined;
      if (options.dataMode !== 'none' && referenced && !includedData.has(referenced)) {
        warnings.push(
          `Foreign key ${table.schema}.${table.name}.${constraint.name} was omitted because ${referenced} was not selected for data.`,
        );
      }
    }
  }
  return sql;
}

function buildPostDataSql(
  info: SchemaSnapshotInfo,
  includedData: ReadonlySet<string>,
  warnings: string[],
): string[] {
  const sql: string[] = [];
  const dataMode = includedData.size > 0;

  // Primary keys, unique constraints, checks and indexes must exist before
  // foreign keys are added, otherwise a forward reference to a table that has
  // not received its key yet fails. Tables are processed alphabetically, so
  // phases matter more than per-table ordering.
  for (const table of info.tables) {
    for (const constraint of table.constraints) {
      if (constraint.kind === 'foreign-key') continue;
      sql.push(
        `ALTER TABLE ${qualifiedName(table.schema, table.name)} ADD CONSTRAINT ${quoteIdent(
          constraint.name,
        )} ${constraint.definition};`,
      );
    }
    for (const index of table.indexes) {
      sql.push(`${index.definition};`);
    }
  }

  for (const table of info.tables) {
    for (const constraint of table.constraints) {
      if (constraint.kind !== 'foreign-key') continue;
      if (dataMode) {
        const referenced =
          constraint.referencedSchema && constraint.referencedTable
            ? `${constraint.referencedSchema}.${constraint.referencedTable}`
            : undefined;
        if (referenced && !includedData.has(referenced)) continue;
      }
      sql.push(
        `ALTER TABLE ${qualifiedName(table.schema, table.name)} ADD CONSTRAINT ${quoteIdent(
          constraint.name,
        )} ${constraint.definition};`,
      );
    }
  }

  const identitySequences = new Set<string>();
  for (const table of info.tables) {
    for (const column of table.columns) {
      if (column.identity === 'none') continue;
      for (const sequence of info.sequences) {
        if (
          sequence.ownedBySchema === table.schema &&
          sequence.ownedByTable === table.name &&
          sequence.ownedByColumn === column.name
        ) {
          identitySequences.add(`${sequence.schema}.${sequence.name}`);
        }
      }
    }
  }

  for (const sequence of info.sequences) {
    if (!sequence.ownedBySchema || !sequence.ownedByTable || !sequence.ownedByColumn) continue;
    if (identitySequences.has(`${sequence.schema}.${sequence.name}`)) continue;
    const table = info.tables.find(
      (candidate) =>
        candidate.schema === sequence.ownedBySchema && candidate.name === sequence.ownedByTable,
    );
    if (!table) continue;
    sql.push(
      `ALTER SEQUENCE ${qualifiedName(sequence.schema, sequence.name)} OWNED BY ${qualifiedName(
        sequence.ownedBySchema,
        sequence.ownedByTable,
      )}.${quoteIdent(sequence.ownedByColumn)};`,
    );
  }

  if (info.tables.some((table) => table.userRuleCount > 0)) {
    warnings.push('User rewrite rules are not copied into the sandbox.');
  }
  return sql;
}

async function buildSequenceResetSql(
  source: SqlQuerier,
  sequences: readonly SequenceInfo[],
): Promise<string[]> {
  const sql: string[] = [];
  for (const sequence of sequences) {
    try {
      const result = await source.query<{ last_value: string; is_called: boolean }>(
        `SELECT last_value::text AS last_value, is_called FROM ${qualifiedName(
          sequence.schema,
          sequence.name,
        )}`,
      );
      const row = result.rows[0];
      if (!row || !/^-?\d+$/.test(row.last_value)) continue;
      sql.push(
        `SELECT setval(${sqlLiteral(
          `${quoteIdent(sequence.schema)}.${quoteIdent(sequence.name)}`,
        )}, ${row.last_value}, ${asBoolean(row.is_called) ? 'true' : 'false'});`,
      );
    } catch {
      // Sequence state is an optimization for generated values. The schema is
      // still usable when the current value cannot be read.
    }
  }
  return sql;
}

function asBoolean(value: unknown): boolean {
  return value === true || value === 't' || value === 'true' || value === 1 || value === '1';
}

function createSequenceSql(sequence: SequenceInfo): string {
  const parts = [
    `CREATE SEQUENCE ${qualifiedName(sequence.schema, sequence.name)}`,
    `AS ${sequence.dataType}`,
    `INCREMENT BY ${numeric(sequence.increment)}`,
    `MINVALUE ${numeric(sequence.minValue)}`,
    `MAXVALUE ${numeric(sequence.maxValue)}`,
    `START WITH ${numeric(sequence.start)}`,
    `CACHE ${numeric(sequence.cache)}`,
    sequence.cycle ? 'CYCLE' : 'NO CYCLE',
  ];
  return `${parts.join(' ')};`;
}

/**
 * Reject a snapshot before any DDL is attempted when a table column uses a
 * user-defined type SequelFlow cannot recreate. Silently emitting a warning and
 * failing later inside the sandbox would leave the user with a raw catalog
 * error.
 */
function assertSupportedColumnTypes(info: SchemaSnapshotInfo): void {
  const unsupported = new Set(
    info.userTypes.filter((type) => type.kind === 'range' || type.kind === 'other').map(typeKey),
  );
  if (unsupported.size === 0) return;
  for (const table of info.tables) {
    for (const column of table.columns) {
      const key = typeKeyFromReference(column.dataType, column.dataTypeSchema);
      if (key && unsupported.has(key)) {
        throw new Error(
          `Table ${table.schema}.${table.name} uses user-defined type ${key}, which the sandbox cannot recreate. Range and multirange types are not supported.`,
        );
      }
    }
  }
  for (const type of info.userTypes) {
    if (type.kind !== 'domain' && type.kind !== 'composite') continue;
    const references = [
      ...(type.domainBase
        ? [{ dataType: type.domainBase, dataTypeSchema: type.domainBaseSchema }]
        : []),
      ...type.compositeAttributes,
    ];
    for (const reference of references) {
      const key = typeKeyFromReference(reference.dataType, reference.dataTypeSchema);
      if (key && unsupported.has(key)) {
        throw new Error(
          `User-defined type ${typeKey(type)} depends on ${key}, which the sandbox cannot recreate. Range and multirange types are not supported.`,
        );
      }
    }
  }
}

function userTypeSql(types: readonly UserTypeInfo[]): string[] {
  const recreated = types.filter(
    (type) => type.kind === 'enum' || type.kind === 'domain' || type.kind === 'composite',
  );
  return orderUserTypes(recreated).map(createUserTypeSql);
}

function orderUserTypes(types: readonly UserTypeInfo[]): UserTypeInfo[] {
  const byKey = new Map(types.map((type) => [typeKey(type), type]));
  const state = new Map<string, 'visiting' | 'done'>();
  const ordered: UserTypeInfo[] = [];
  const visit = (key: string): void => {
    const current = state.get(key);
    if (current === 'done') return;
    if (current === 'visiting') {
      throw new Error(`Cyclic dependency between user-defined types involving ${key}.`);
    }
    state.set(key, 'visiting');
    const type = byKey.get(key);
    if (type) {
      for (const dependency of userTypeDependencies(type, byKey)) visit(dependency);
    }
    state.set(key, 'done');
    if (type) ordered.push(type);
  };
  for (const key of [...byKey.keys()].sort()) visit(key);
  return ordered;
}

function userTypeDependencies(
  type: UserTypeInfo,
  known: ReadonlyMap<string, UserTypeInfo>,
): string[] {
  const self = typeKey(type);
  const dependencies = new Set<string>();
  if (type.kind === 'domain' && type.domainBase) {
    const dependency = typeKeyFromReference(type.domainBase, type.domainBaseSchema);
    if (dependency && dependency !== self && known.has(dependency)) {
      dependencies.add(dependency);
    }
  }
  for (const attribute of type.compositeAttributes) {
    const dependency = typeKeyFromReference(attribute.dataType, attribute.dataTypeSchema);
    if (dependency && dependency !== self && known.has(dependency)) {
      dependencies.add(dependency);
    }
  }
  return [...dependencies].sort();
}

function createUserTypeSql(type: UserTypeInfo): string {
  const name = qualifiedName(type.schema, type.name);
  switch (type.kind) {
    case 'enum':
      return `CREATE TYPE ${name} AS ENUM (${type.enumLabels
        .map((label) => sqlLiteral(label))
        .join(', ')});`;
    case 'domain': {
      if (!type.domainBase) {
        throw new Error(`Domain ${type.schema}.${type.name} has no base type.`);
      }
      const parts = [
        `CREATE DOMAIN ${name} AS ${typeReference(type.domainBase, type.domainBaseSchema)}`,
      ];
      if (type.collationName) {
        parts.push(`COLLATE ${collationReference(type.collationSchema, type.collationName)}`);
      }
      if (type.defaultExpression) parts.push(`DEFAULT ${type.defaultExpression}`);
      for (const constraint of type.domainConstraints) {
        parts.push(`CONSTRAINT ${quoteIdent(constraint.name)} ${constraint.definition}`);
      }
      if (type.notNull) parts.push('NOT NULL');
      return `${parts.join(' ')};`;
    }
    case 'composite': {
      const attributes = type.compositeAttributes.map((attribute) => {
        const parts = [
          quoteIdent(attribute.name),
          typeReference(attribute.dataType, attribute.dataTypeSchema),
        ];
        if (attribute.collationName) {
          parts.push(
            `COLLATE ${collationReference(attribute.collationSchema, attribute.collationName)}`,
          );
        }
        return parts.join(' ');
      });
      return `CREATE TYPE ${name} AS (${attributes.join(', ')});`;
    }
    default:
      throw new Error(
        `User-defined type ${type.schema}.${type.name} cannot be recreated in the sandbox.`,
      );
  }
}

/** Attach an explicit schema to a type reference only when it is not a built-in. */
function typeReference(dataType: string, schema: string | undefined): string {
  if (!schema || schema === 'pg_catalog' || dataType.includes('.')) return dataType;
  const suffix = dataType.endsWith('[]') ? '[]' : '';
  const base = suffix ? dataType.slice(0, -2) : dataType;
  return `${quoteIdent(schema)}.${base}${suffix}`;
}

function collationReference(schema: string | undefined, name: string): string {
  return schema && schema !== 'pg_catalog' ? qualifiedName(schema, name) : quoteIdent(name);
}

function typeKey(type: { readonly schema: string; readonly name: string }): string {
  return `${type.schema}.${type.name}`;
}

function typeKeyFromReference(dataType: string, schema: string | undefined): string | undefined {
  if (!schema || schema === 'pg_catalog') return undefined;
  const base = dataType.endsWith('[]') ? dataType.slice(0, -2) : dataType;
  return `${schema}.${typeReferenceName(base)}`;
}

function columnDefinition(
  column: TableInfo['columns'][number],
  sequence: SequenceInfo | undefined,
): string {
  const parts = [quoteIdent(column.name), typeReference(column.dataType, column.dataTypeSchema)];
  if (column.collationName) {
    parts.push(`COLLATE ${collationReference(column.collationSchema, column.collationName)}`);
  }
  if (column.generated && column.generatedExpression) {
    parts.push(`GENERATED ALWAYS AS (${column.generatedExpression}) STORED`);
  } else if (column.identity !== 'none') {
    const sequenceOptions = sequence ? identitySequenceOptions(sequence) : '';
    parts.push(
      `GENERATED ${column.identity === 'always' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY${
        sequenceOptions ? ` (${sequenceOptions})` : ''
      }`,
    );
  } else if (column.defaultExpression) {
    parts.push(`DEFAULT ${column.defaultExpression}`);
  }
  if (!column.nullable) parts.push('NOT NULL');
  return parts.join(' ');
}

function identitySequenceOptions(sequence: SequenceInfo): string {
  return [
    `SEQUENCE NAME ${qualifiedName(sequence.schema, sequence.name)}`,
    `INCREMENT BY ${numeric(sequence.increment)}`,
    `MINVALUE ${numeric(sequence.minValue)}`,
    `MAXVALUE ${numeric(sequence.maxValue)}`,
    `START WITH ${numeric(sequence.start)}`,
    `CACHE ${numeric(sequence.cache)}`,
    sequence.cycle ? 'CYCLE' : 'NO CYCLE',
  ].join(' ');
}

function numeric(value: string): string {
  if (!/^-?\d+$/.test(value)) throw new Error('Unexpected non-numeric sequence metadata.');
  return value;
}

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function dataInsertSql(table: SnapshotTableData): {
  sql: string;
  params: unknown[];
}[] {
  const columns = table.columns.map((column) => quoteIdent(column)).join(', ');
  const override = table.hasIdentity ? ' OVERRIDING SYSTEM VALUE' : '';
  const statements: { sql: string; params: unknown[] }[] = [];
  for (let offset = 0; offset < table.rows.length; offset += DATA_BATCH_ROWS) {
    const batch = table.rows.slice(offset, offset + DATA_BATCH_ROWS);
    let paramIndex = 0;
    const placeholders = batch.map((row) => {
      const values = row.map(() => `$${++paramIndex}`);
      return `(${values.join(', ')})`;
    });
    const params: unknown[] = [];
    for (const row of batch) params.push(...row);
    statements.push({
      sql: `INSERT INTO ${qualifiedName(table.schema, table.table)} (${columns})${override} VALUES ${placeholders.join(
        ', ',
      )};`,
      params,
    });
  }
  return statements;
}

export { DATA_BATCH_ROWS };
