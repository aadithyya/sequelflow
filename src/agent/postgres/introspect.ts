import { createHash } from 'node:crypto';
import type { SqlExecutor } from './executor';

export type SqlQuerier = Pick<SqlExecutor, 'query'>;

export type IdentityKind = 'none' | 'always' | 'by-default';

export interface ColumnInfo {
  readonly name: string;
  readonly dataType: string;
  /** Namespace of the declared type; lets the sandbox qualify user-defined types. */
  readonly dataTypeSchema?: string;
  readonly nullable: boolean;
  readonly defaultExpression?: string;
  readonly identity: IdentityKind;
  readonly generated: boolean;
  readonly generatedExpression?: string;
  readonly collationSchema?: string;
  readonly collationName?: string;
  readonly ordinal: number;
}

export type ConstraintKind = 'primary-key' | 'unique' | 'foreign-key' | 'check';

export interface ConstraintInfo {
  readonly name: string;
  readonly kind: ConstraintKind;
  readonly definition: string;
  readonly columns: readonly string[];
  readonly referencedSchema?: string;
  readonly referencedTable?: string;
  readonly referencedColumns?: readonly string[];
  readonly onDelete?: string;
  readonly onUpdate?: string;
  readonly deferrable: boolean;
  readonly initiallyDeferred: boolean;
}

export interface IndexInfo {
  readonly name: string;
  readonly definition: string;
}

export interface SequenceInfo {
  readonly schema: string;
  readonly name: string;
  readonly dataType: string;
  readonly start: string;
  readonly increment: string;
  readonly minValue: string;
  readonly maxValue: string;
  readonly cache: string;
  readonly cycle: boolean;
  readonly lastValue?: string;
  readonly isCalled?: boolean;
  readonly ownedBySchema?: string;
  readonly ownedByTable?: string;
  readonly ownedByColumn?: string;
}

export type TriggerEnabled = 'origin' | 'disabled' | 'replica' | 'always';

/**
 * A user-visible trigger. SequelFlow capture triggers are identified by their
 * function identity (schema + name), never by trigger name. Trigger names are
 * user-controlled and must not influence safety decisions.
 */
export interface TriggerInfo {
  readonly name: string;
  readonly definition: string;
  readonly enabled: TriggerEnabled;
  readonly functionSchema: string;
  readonly functionName: string;
  readonly isSequelFlowCapture: boolean;
}

export interface RuleInfo {
  readonly name: string;
  readonly definition: string;
}

export interface PolicyInfo {
  readonly name: string;
  readonly command: string;
  readonly permissive: boolean;
  readonly roles: readonly string[];
  readonly usingExpression?: string;
  readonly checkExpression?: string;
}

export type RelationKind =
  'view' | 'materialized-view' | 'partitioned-table' | 'foreign-table' | 'other';

export interface RelationInfo {
  readonly schema: string;
  readonly name: string;
  readonly kind: RelationKind;
  readonly definition?: string;
  readonly partitionKey?: string;
}

export type UserTypeKind = 'enum' | 'domain' | 'composite' | 'range' | 'other';

export interface CompositeAttributeInfo {
  readonly name: string;
  readonly dataType: string;
  readonly dataTypeSchema?: string;
  readonly collationSchema?: string;
  readonly collationName?: string;
}

export interface DomainConstraintInfo {
  readonly name: string;
  readonly definition: string;
}

export interface UserTypeInfo {
  readonly schema: string;
  readonly name: string;
  readonly kind: UserTypeKind;
  readonly enumLabels: readonly string[];
  readonly domainBase?: string;
  readonly domainBaseSchema?: string;
  readonly collationSchema?: string;
  readonly collationName?: string;
  readonly notNull: boolean;
  readonly defaultExpression?: string;
  readonly compositeAttributes: readonly CompositeAttributeInfo[];
  readonly domainConstraints: readonly DomainConstraintInfo[];
}

export interface FunctionInfo {
  readonly schema: string;
  readonly name: string;
  readonly identityArguments: string;
  readonly kind: string;
  readonly securityDefiner: boolean;
  readonly sourceHash: string;
}

export interface ExtensionInfo {
  readonly name: string;
  readonly version: string;
}

export interface OtherObjectInfo {
  readonly kind: string;
  readonly name: string;
}

export interface TableInfo {
  readonly schema: string;
  readonly name: string;
  readonly columns: readonly ColumnInfo[];
  readonly constraints: readonly ConstraintInfo[];
  readonly indexes: readonly IndexInfo[];
  readonly primaryKey: readonly string[];
  readonly rowSecurityEnabled: boolean;
  readonly rowSecurityForced: boolean;
  readonly triggers: readonly TriggerInfo[];
  readonly rules: readonly RuleInfo[];
  readonly policies: readonly PolicyInfo[];
  readonly userTriggerCount: number;
  readonly userRuleCount: number;
  readonly isPartition: boolean;
  readonly partitionBound?: string;
  readonly parentTables: readonly string[];
  readonly incomingCascades: readonly IncomingCascade[];
}

export interface IncomingCascade {
  readonly schema: string;
  readonly table: string;
  readonly constraint: string;
  readonly onDelete: string;
  readonly onUpdate: string;
}

export interface SchemaSnapshotInfo {
  readonly schemas: readonly string[];
  readonly tables: readonly TableInfo[];
  readonly sequences: readonly SequenceInfo[];
  readonly extensionNames: readonly string[];
  readonly extensions: readonly ExtensionInfo[];
  readonly userTypes: readonly UserTypeInfo[];
  readonly functions: readonly FunctionInfo[];
  readonly relations: readonly RelationInfo[];
  readonly otherObjects: readonly OtherObjectInfo[];
  readonly unsupported: readonly string[];
  readonly fingerprint: string;
}

export interface IntrospectOptions {
  /**
   * Only the sandbox sets this. The source/target must report every trigger,
   * including anything that happens to be named `sequelflow_*`.
   */
  readonly ignoreSequelFlowCapture?: boolean;
}

interface TableRow {
  schema: string;
  name: string;
  rls_enabled: boolean;
  rls_forced: boolean;
  is_partition: boolean;
  partition_bound: string | null;
  parent_tables: string[] | null;
}

interface ColumnRow {
  schema: string;
  table: string;
  name: string;
  data_type: string;
  data_type_schema: string;
  not_null: boolean;
  default_expr: string | null;
  identity: string;
  generated: string;
  collation_schema: string | null;
  collation_name: string | null;
  ordinal: number;
}

interface ConstraintRow {
  schema: string;
  table: string;
  name: string;
  contype: string;
  definition: string;
  columns: string[] | null;
  ref_schema: string | null;
  ref_table: string | null;
  ref_columns: string[] | null;
  confdeltype: string;
  confupdtype: string;
  condeferrable: boolean;
  condeferred: boolean;
}

interface IndexRow {
  schema: string;
  table: string;
  name: string;
  definition: string;
}

interface SequenceRow {
  schema: string;
  name: string;
  data_type: string;
  start_value: string;
  increment_by: string;
  min_value: string;
  max_value: string;
  cache_size: string;
  cycle: boolean;
  last_value: string | null;
  owned_by_schema: string | null;
  owned_by_table: string | null;
  owned_by_column: string | null;
  dependency_type: string | null;
}

interface TriggerRow {
  schema: string;
  table: string;
  name: string;
  definition: string;
  enabled: string;
  function_schema: string;
  function_name: string;
}

interface RuleRow {
  schema: string;
  table: string;
  name: string;
  definition: string;
}

interface PolicyRow {
  schema: string;
  table: string;
  name: string;
  command: string;
  permissive: string;
  roles: string[] | null;
  using_expression: string | null;
  check_expression: string | null;
}

interface ExtensionRow {
  extname: string;
  extversion: string;
}

interface RelationRow {
  schema: string;
  name: string;
  kind: string;
  definition: string | null;
  partition_key: string | null;
}

interface OtherObjectRow {
  kind: string;
  name: string;
}

interface UserTypeRow {
  schema: string;
  name: string;
  typtype: string;
  enum_labels: string[] | null;
  domain_base: string | null;
  domain_base_schema: string | null;
  domain_not_null: boolean;
  domain_default: string | null;
  collation_schema: string | null;
  collation_name: string | null;
}

interface CompositeAttributeRow {
  schema: string;
  type_name: string;
  name: string;
  data_type: string;
  data_type_schema: string;
  collation_schema: string | null;
  collation_name: string | null;
  ordinal: number;
}

interface DomainConstraintRow {
  schema: string;
  type_name: string;
  name: string;
  definition: string;
}

interface FunctionRow {
  schema: string;
  name: string;
  identity_arguments: string;
  kind: string;
  security_definer: boolean;
  source_hash: string;
}

const SYSTEM_SCHEMAS = new Set(['pg_catalog', 'information_schema', 'sequelflow_internal']);

export async function introspectSchema(
  executor: SqlQuerier,
  options: IntrospectOptions = {},
): Promise<SchemaSnapshotInfo> {
  const [
    tablesResult,
    columnsResult,
    constraintsResult,
    indexesResult,
    sequencesResult,
    userTypesResult,
    compositeAttributesResult,
    domainConstraintsResult,
    triggersResult,
    rulesResult,
    policiesResult,
    extensionsResult,
    relationsResult,
    otherObjectsResult,
    functionsResult,
  ] = await Promise.all([
    executor.query<TableRow>(`
        SELECT n.nspname AS schema, c.relname AS name,
               c.relrowsecurity AS rls_enabled,
               c.relforcerowsecurity AS rls_forced,
               c.relispartition AS is_partition,
               pg_get_expr(c.relpartbound, c.oid) AS partition_bound,
               ARRAY(
                 SELECT pn.nspname || '.' || pc.relname
                 FROM pg_inherits i
                 JOIN pg_class pc ON pc.oid = i.inhparent
                 JOIN pg_namespace pn ON pn.oid = pc.relnamespace
                 WHERE i.inhrelid = c.oid
                 ORDER BY pn.nspname, pc.relname
               ) AS parent_tables
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'r'
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'sequelflow_internal')
          AND n.nspname NOT LIKE 'pg_%'
        ORDER BY n.nspname, c.relname
      `),
    executor.query<ColumnRow>(`
        SELECT
          n.nspname AS schema,
          c.relname AS table,
          a.attname AS name,
          format_type(a.atttypid, a.atttypmod) AS data_type,
          tn.nspname AS data_type_schema,
          a.attnotnull AS not_null,
          pg_get_expr(d.adbin, d.adrelid) AS default_expr,
          a.attidentity AS identity,
          a.attgenerated AS generated,
          CASE WHEN a.attcollation <> 0 AND a.attcollation <> t.typcollation THEN cn.nspname END AS collation_schema,
          CASE WHEN a.attcollation <> 0 AND a.attcollation <> t.typcollation THEN co.collname END AS collation_name,
          a.attnum AS ordinal
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_type t ON t.oid = a.atttypid
        JOIN pg_namespace tn ON tn.oid = t.typnamespace
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        LEFT JOIN pg_collation co ON co.oid = a.attcollation
        LEFT JOIN pg_namespace cn ON cn.oid = co.collnamespace
        WHERE c.relkind = 'r'
          AND a.attnum > 0
          AND NOT a.attisdropped
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'sequelflow_internal')
          AND n.nspname NOT LIKE 'pg_%'
        ORDER BY n.nspname, c.relname, a.attnum
      `),
    executor.query<ConstraintRow>(`
        SELECT
          n.nspname AS schema,
          c.relname AS table,
          con.conname AS name,
          con.contype AS contype,
          pg_get_constraintdef(con.oid, true) AS definition,
          ARRAY(
            SELECT a.attname
            FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
            ORDER BY k.ord
          ) AS columns,
          rn.nspname AS ref_schema,
          rc.relname AS ref_table,
          ARRAY(
            SELECT a.attname
            FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
            ORDER BY k.ord
          ) AS ref_columns,
          con.confdeltype AS confdeltype,
          con.confupdtype AS confupdtype,
          con.condeferrable AS condeferrable,
          con.condeferred AS condeferred
        FROM pg_constraint con
        JOIN pg_class c ON c.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_class rc ON rc.oid = con.confrelid
        LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
        WHERE con.contype IN ('p', 'u', 'f', 'c')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'sequelflow_internal')
          AND n.nspname NOT LIKE 'pg_%'
        ORDER BY n.nspname, c.relname, con.conname
      `),
    executor.query<IndexRow>(`
        SELECT n.nspname AS schema, c.relname AS table, ic.relname AS name,
               pg_get_indexdef(i.indexrelid) AS definition
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_class ic ON ic.oid = i.indexrelid
        WHERE c.relkind = 'r'
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'sequelflow_internal')
          AND n.nspname NOT LIKE 'pg_%'
          AND NOT EXISTS (
            SELECT 1 FROM pg_constraint con WHERE con.conindid = i.indexrelid
          )
        ORDER BY n.nspname, c.relname, ic.relname
      `),
    executor.query<SequenceRow>(`
        SELECT ps.schemaname AS schema, ps.sequencename AS name, ps.data_type,
               ps.start_value::text AS start_value, ps.increment_by::text AS increment_by,
               ps.min_value::text AS min_value, ps.max_value::text AS max_value,
               ps.cache_size::text AS cache_size, ps.cycle, ps.last_value::text AS last_value,
               tn.nspname AS owned_by_schema,
               t.relname AS owned_by_table,
               a.attname AS owned_by_column,
               d.deptype::text AS dependency_type
        FROM pg_sequences ps
        JOIN pg_namespace sn ON sn.nspname = ps.schemaname
        JOIN pg_class s ON s.relnamespace = sn.oid AND s.relname = ps.sequencename AND s.relkind = 'S'
        LEFT JOIN pg_depend d
          ON d.classid = 'pg_class'::regclass
         AND d.objid = s.oid
         AND d.refclassid = 'pg_class'::regclass
         AND d.deptype IN ('a', 'i')
        LEFT JOIN pg_class t ON t.oid = d.refobjid
        LEFT JOIN pg_namespace tn ON tn.oid = t.relnamespace
        LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
        WHERE ps.schemaname NOT IN ('pg_catalog', 'information_schema', 'sequelflow_internal')
          AND ps.schemaname NOT LIKE 'pg_%'
        ORDER BY ps.schemaname, ps.sequencename
      `),
    executor.query<UserTypeRow>(`
        SELECT n.nspname AS schema, t.typname AS name, t.typtype,
               ARRAY(
                 SELECT e.enumlabel FROM pg_enum e
                 WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder
               ) AS enum_labels,
               CASE WHEN t.typtype = 'd' THEN format_type(t.typbasetype, t.typtypmod) END AS domain_base,
               bn.nspname AS domain_base_schema,
               t.typnotnull AS domain_not_null,
               t.typdefault AS domain_default,
               cn.nspname AS collation_schema,
               co.collname AS collation_name
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        LEFT JOIN pg_type bt ON bt.oid = t.typbasetype
        LEFT JOIN pg_namespace bn ON bn.oid = bt.typnamespace
        LEFT JOIN pg_collation co
          ON co.oid = t.typcollation AND t.typcollation <> 0 AND t.typcollation <> bt.typcollation
        LEFT JOIN pg_namespace cn ON cn.oid = co.collnamespace
        WHERE t.typtype IN ('e', 'd', 'c', 'r', 'm')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'sequelflow_internal')
          AND n.nspname NOT LIKE 'pg_%'
          AND NOT EXISTS (
            SELECT 1 FROM pg_class c
            WHERE c.reltype = t.oid AND c.relkind <> 'c'
          )
        ORDER BY n.nspname, t.typname
      `),
    executor.query<CompositeAttributeRow>(`
        SELECT tn.nspname AS schema, t.typname AS type_name, a.attname AS name,
               format_type(a.atttypid, a.atttypmod) AS data_type,
               atn.nspname AS data_type_schema,
               CASE WHEN a.attcollation <> 0 AND a.attcollation <> at.typcollation THEN cn.nspname END AS collation_schema,
               CASE WHEN a.attcollation <> 0 AND a.attcollation <> at.typcollation THEN co.collname END AS collation_name,
               a.attnum AS ordinal
        FROM pg_type t
        JOIN pg_namespace tn ON tn.oid = t.typnamespace
        JOIN pg_class c ON c.oid = t.typrelid
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        JOIN pg_type at ON at.oid = a.atttypid
        JOIN pg_namespace atn ON atn.oid = at.typnamespace
        LEFT JOIN pg_collation co ON co.oid = a.attcollation
        LEFT JOIN pg_namespace cn ON cn.oid = co.collnamespace
        WHERE t.typtype = 'c'
          AND tn.nspname NOT IN ('pg_catalog', 'information_schema', 'sequelflow_internal')
          AND tn.nspname NOT LIKE 'pg_%'
          AND NOT EXISTS (
            SELECT 1 FROM pg_class rc
            WHERE rc.reltype = t.oid AND rc.relkind <> 'c'
          )
        ORDER BY tn.nspname, t.typname, a.attnum
      `),
    executor.query<DomainConstraintRow>(`
        SELECT tn.nspname AS schema, t.typname AS type_name, con.conname AS name,
               pg_get_constraintdef(con.oid, true) AS definition
        FROM pg_constraint con
        JOIN pg_type t ON t.oid = con.contypid
        JOIN pg_namespace tn ON tn.oid = t.typnamespace
        WHERE con.contype = 'c'
          AND tn.nspname NOT IN ('pg_catalog', 'information_schema', 'sequelflow_internal')
          AND tn.nspname NOT LIKE 'pg_%'
        ORDER BY tn.nspname, t.typname, con.conname
      `),
    executor.query<TriggerRow>(`
        SELECT n.nspname AS schema, c.relname AS table, t.tgname AS name,
               pg_get_triggerdef(t.oid, true) AS definition,
               t.tgenabled AS enabled,
               fn.nspname AS function_schema,
               p.proname AS function_name
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_proc p ON p.oid = t.tgfoid
        JOIN pg_namespace fn ON fn.oid = p.pronamespace
        WHERE NOT t.tgisinternal
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'sequelflow_internal')
          AND n.nspname NOT LIKE 'pg_%'
        ORDER BY n.nspname, c.relname, t.tgname
      `),
    executor.query<RuleRow>(`
        SELECT n.nspname AS schema, c.relname AS table, r.rulename AS name,
               pg_get_ruledef(r.oid) AS definition
        FROM pg_rewrite r
        JOIN pg_class c ON c.oid = r.ev_class
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE r.rulename <> '_RETURN'
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'sequelflow_internal')
          AND n.nspname NOT LIKE 'pg_%'
        ORDER BY n.nspname, c.relname, r.rulename
      `),
    executor.query<PolicyRow>(`
        SELECT schemaname AS schema, tablename AS table, policyname AS name,
               cmd AS command, permissive, roles::text[] AS roles,
               qual AS using_expression, with_check AS check_expression
        FROM pg_policies
        WHERE schemaname NOT IN ('pg_catalog', 'information_schema', 'sequelflow_internal')
          AND schemaname NOT LIKE 'pg_%'
        ORDER BY schemaname, tablename, policyname
      `),
    executor.query<ExtensionRow>(`
        SELECT extname, extversion FROM pg_extension WHERE extname <> 'plpgsql' ORDER BY extname
      `),
    executor.query<RelationRow>(`
        SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind,
               CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid, true) END AS definition,
               CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END AS partition_key
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('p', 'v', 'm', 'f')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'sequelflow_internal')
          AND n.nspname NOT LIKE 'pg_%'
        ORDER BY n.nspname, c.relname
      `),
    executor.query<OtherObjectRow>(`
        SELECT 'aggregate' AS kind, n.nspname || '.' || p.proname AS name
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prokind = 'a'
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'sequelflow_internal')
          AND n.nspname NOT LIKE 'pg_%'
        UNION ALL
        SELECT 'operator',
               n.nspname || '.' || o.oprname || '(' ||
               CASE WHEN o.oprleft = 0 THEN '-' ELSE format_type(o.oprleft, NULL) END || ',' ||
               CASE WHEN o.oprright = 0 THEN '-' ELSE format_type(o.oprright, NULL) END || ')'
        FROM pg_operator o
        JOIN pg_namespace n ON n.oid = o.oprnamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'sequelflow_internal')
          AND n.nspname NOT LIKE 'pg_%'
        UNION ALL
        SELECT 'cast',
               format_type(c.castsource, NULL) || ' AS ' || format_type(c.casttarget, NULL)
        FROM pg_cast c
        WHERE c.oid >= 16384
        ORDER BY 1, 2
      `),
    executor.query<FunctionRow>(`
        SELECT n.nspname AS schema, p.proname AS name,
               pg_get_function_identity_arguments(p.oid) AS identity_arguments,
               p.prokind::text AS kind,
               p.prosecdef AS security_definer,
               md5(coalesce(p.prosrc, '')) AS source_hash
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prokind IN ('f', 'p')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'sequelflow_internal')
          AND n.nspname NOT LIKE 'pg_%'
        ORDER BY n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)
      `),
  ]);

  const tableMap = new Map<string, TableRow>();
  for (const row of tablesResult.rows) tableMap.set(`${row.schema}.${row.name}`, row);

  const columns = new Map<string, ColumnInfo[]>();
  for (const row of columnsResult.rows) {
    const key = `${row.schema}.${row.table}`;
    const list = columns.get(key) ?? [];
    list.push({
      name: row.name,
      dataType: row.data_type,
      dataTypeSchema: row.data_type_schema,
      nullable: !row.not_null,
      defaultExpression: row.default_expr ?? undefined,
      identity: row.identity === 'a' ? 'always' : row.identity === 'd' ? 'by-default' : 'none',
      generated: row.generated === 's',
      generatedExpression: row.generated === 's' ? (row.default_expr ?? undefined) : undefined,
      collationSchema: row.collation_schema ?? undefined,
      collationName: row.collation_name ?? undefined,
      ordinal: Number(row.ordinal),
    });
    columns.set(key, list);
  }

  const constraints = new Map<string, ConstraintInfo[]>();
  const incoming = new Map<string, IncomingCascade[]>();
  for (const row of constraintsResult.rows) {
    const key = `${row.schema}.${row.table}`;
    const list = constraints.get(key) ?? [];
    const kind: ConstraintKind =
      row.contype === 'p'
        ? 'primary-key'
        : row.contype === 'u'
          ? 'unique'
          : row.contype === 'f'
            ? 'foreign-key'
            : 'check';
    const constraint: ConstraintInfo = {
      name: row.name,
      kind,
      definition: row.definition,
      columns: normalizeTextArray(row.columns),
      referencedSchema: row.ref_schema ?? undefined,
      referencedTable: row.ref_table ?? undefined,
      referencedColumns:
        row.ref_columns === null || row.ref_columns === undefined
          ? undefined
          : normalizeTextArray(row.ref_columns),
      onDelete: row.confdeltype,
      onUpdate: row.confupdtype,
      deferrable: asBoolean(row.condeferrable),
      initiallyDeferred: asBoolean(row.condeferred),
    };
    list.push(constraint);
    constraints.set(key, list);

    if (kind === 'foreign-key' && row.ref_schema && row.ref_table) {
      const refKey = `${row.ref_schema}.${row.ref_table}`;
      const cascades = incoming.get(refKey) ?? [];
      cascades.push({
        schema: row.schema,
        table: row.table,
        constraint: row.name,
        onDelete: actionName(row.confdeltype),
        onUpdate: actionName(row.confupdtype),
      });
      incoming.set(refKey, cascades);
    }
  }

  const indexes = new Map<string, IndexInfo[]>();
  for (const row of indexesResult.rows) {
    const key = `${row.schema}.${row.table}`;
    const list = indexes.get(key) ?? [];
    list.push({ name: row.name, definition: row.definition });
    indexes.set(key, list);
  }

  const triggers = new Map<string, TriggerInfo[]>();
  for (const row of triggersResult.rows) {
    const isCapture =
      row.function_schema === 'sequelflow_internal' && row.function_name === 'capture_change';
    // Capture triggers are identified by function identity, not by trigger
    // name. Source introspection can set the option to false to report even a
    // deliberately mimicked internal function.
    if (options.ignoreSequelFlowCapture !== false && isCapture) continue;
    const key = `${row.schema}.${row.table}`;
    const list = triggers.get(key) ?? [];
    list.push({
      name: row.name,
      definition: row.definition,
      enabled: triggerEnabled(row.enabled),
      functionSchema: row.function_schema,
      functionName: row.function_name,
      isSequelFlowCapture: isCapture,
    });
    triggers.set(key, list);
  }

  const rules = new Map<string, RuleInfo[]>();
  for (const row of rulesResult.rows) {
    const key = `${row.schema}.${row.table}`;
    const list = rules.get(key) ?? [];
    list.push({ name: row.name, definition: row.definition });
    rules.set(key, list);
  }

  const policies = new Map<string, PolicyInfo[]>();
  for (const row of policiesResult.rows) {
    const key = `${row.schema}.${row.table}`;
    const list = policies.get(key) ?? [];
    list.push({
      name: row.name,
      command: row.command,
      permissive: row.permissive === 'PERMISSIVE',
      roles: normalizeTextArray(row.roles).sort(),
      usingExpression: row.using_expression ?? undefined,
      checkExpression: row.check_expression ?? undefined,
    });
    policies.set(key, list);
  }

  const tables: TableInfo[] = [];
  for (const row of tableMap.values()) {
    const key = `${row.schema}.${row.name}`;
    const tableConstraints = constraints.get(key) ?? [];
    const primary = tableConstraints.find((constraint) => constraint.kind === 'primary-key');
    const tableTriggers = triggers.get(key) ?? [];
    const tableRules = rules.get(key) ?? [];
    tables.push({
      schema: row.schema,
      name: row.name,
      columns: (columns.get(key) ?? []).sort((a, b) => a.ordinal - b.ordinal),
      constraints: tableConstraints,
      indexes: indexes.get(key) ?? [],
      primaryKey: primary?.columns ?? [],
      rowSecurityEnabled: asBoolean(row.rls_enabled),
      rowSecurityForced: asBoolean(row.rls_forced),
      triggers: tableTriggers,
      rules: tableRules,
      policies: policies.get(key) ?? [],
      userTriggerCount: tableTriggers.length,
      userRuleCount: tableRules.length,
      isPartition: asBoolean(row.is_partition),
      partitionBound: row.partition_bound ?? undefined,
      parentTables: normalizeTextArray(row.parent_tables).sort(),
      incomingCascades: incoming.get(key) ?? [],
    });
  }

  const sequences: SequenceInfo[] = sequencesResult.rows.map((row) => ({
    schema: row.schema,
    name: row.name,
    dataType: row.data_type,
    start: row.start_value,
    increment: row.increment_by,
    minValue: row.min_value,
    maxValue: row.max_value,
    cache: row.cache_size,
    cycle: row.cycle,
    lastValue: row.last_value ?? undefined,
    ownedBySchema: row.owned_by_schema ?? undefined,
    ownedByTable: row.owned_by_table ?? undefined,
    ownedByColumn: row.owned_by_column ?? undefined,
  }));

  const attributesByType = new Map<string, CompositeAttributeInfo[]>();
  for (const row of compositeAttributesResult.rows) {
    const key = `${row.schema}.${row.type_name}`;
    const list = attributesByType.get(key) ?? [];
    list.push({
      name: row.name,
      dataType: row.data_type,
      dataTypeSchema: row.data_type_schema,
      collationSchema: row.collation_schema ?? undefined,
      collationName: row.collation_name ?? undefined,
    });
    attributesByType.set(key, list);
  }

  const domainConstraintsByType = new Map<string, DomainConstraintInfo[]>();
  for (const row of domainConstraintsResult.rows) {
    const key = `${row.schema}.${row.type_name}`;
    const list = domainConstraintsByType.get(key) ?? [];
    list.push({ name: row.name, definition: row.definition });
    domainConstraintsByType.set(key, list);
  }

  const userTypes: UserTypeInfo[] = userTypesResult.rows.map((row) => ({
    schema: row.schema,
    name: row.name,
    kind: userTypeKind(row.typtype),
    enumLabels: normalizeTextArray(row.enum_labels),
    domainBase: row.domain_base ?? undefined,
    domainBaseSchema: row.domain_base_schema ?? undefined,
    collationSchema: row.collation_schema ?? undefined,
    collationName: row.collation_name ?? undefined,
    notNull: asBoolean(row.domain_not_null),
    defaultExpression: row.domain_default ?? undefined,
    compositeAttributes: attributesByType.get(`${row.schema}.${row.name}`) ?? [],
    domainConstraints: domainConstraintsByType.get(`${row.schema}.${row.name}`) ?? [],
  }));

  const functions: FunctionInfo[] = functionsResult.rows.map((row) => ({
    schema: row.schema,
    name: row.name,
    identityArguments: row.identity_arguments,
    kind: row.kind,
    securityDefiner: asBoolean(row.security_definer),
    sourceHash: row.source_hash,
  }));

  const relations: RelationInfo[] = relationsResult.rows.map((row) => ({
    schema: row.schema,
    name: row.name,
    kind: relationKind(row.kind),
    definition: row.definition ?? undefined,
    partitionKey: row.partition_key ?? undefined,
  }));

  const otherObjects: OtherObjectInfo[] = otherObjectsResult.rows.map((row) => ({
    kind: row.kind,
    name: row.name,
  }));

  const extensions: ExtensionInfo[] = extensionsResult.rows.map((row) => ({
    name: row.extname,
    version: row.extversion,
  }));

  const schemas = [
    ...new Set([
      ...[...tableMap.values()].map((row) => row.schema),
      ...sequences.map((sequence) => sequence.schema),
      ...userTypes.map((type) => type.schema),
    ]),
  ].sort();
  const unsupported: string[] = [];
  for (const relation of relations) {
    unsupported.push(
      `${relation.schema}.${relation.name} is a ${relationKindName(relation.kind)} and is not copied into the sandbox.`,
    );
  }
  for (const extension of extensions) {
    unsupported.push(
      `Extension ${extension.name} ${extension.version} is not installed in the local sandbox.`,
    );
  }
  const unsupportedTypes = userTypes.filter(
    (type) => type.kind === 'range' || type.kind === 'other',
  );
  if (unsupportedTypes.length > 0) {
    unsupported.push(
      `User-defined range and multirange types are not created in the local sandbox: ${unsupportedTypes
        .map((type) => `${type.schema}.${type.name}`)
        .join(', ')}`,
    );
  }
  if (functions.length > 0) {
    unsupported.push(
      `User-defined functions and procedures are not copied into the sandbox: ${functions
        .map((fn) => `${fn.schema}.${fn.name}(${fn.identityArguments})`)
        .join(', ')}`,
    );
  }
  if (otherObjects.length > 0) {
    unsupported.push(
      `Custom aggregates, operators, and casts are not copied into the sandbox: ${otherObjects
        .map((object) => `${object.kind} ${object.name}`)
        .join(', ')}`,
    );
  }
  const triggerTables = tables.filter((table) => table.userTriggerCount > 0);
  if (triggerTables.length > 0) {
    unsupported.push(
      `User triggers are not copied: ${triggerTables
        .map((table) => `${table.schema}.${table.name}`)
        .join(', ')}`,
    );
  }
  const ruleTables = tables.filter((table) => table.userRuleCount > 0);
  if (ruleTables.length > 0) {
    unsupported.push(
      `Rewrite rules are not copied: ${ruleTables
        .map((table) => `${table.schema}.${table.name}`)
        .join(', ')}`,
    );
  }
  const rlsTables = tables.filter((table) => table.rowSecurityEnabled);
  if (rlsTables.length > 0) {
    unsupported.push(
      `Row-level security is not reproduced: ${rlsTables
        .map((table) => `${table.schema}.${table.name}`)
        .join(', ')}`,
    );
  }
  const partitioned = tables.filter((table) => table.isPartition || table.parentTables.length > 0);
  if (partitioned.length > 0) {
    unsupported.push(
      `Partitioned/inherited tables are not reproduced: ${partitioned
        .map((table) => `${table.schema}.${table.name}`)
        .join(', ')}`,
    );
  }

  const base = {
    schemas,
    tables: tables.sort((a, b) => `${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`)),
    sequences,
    extensions,
    userTypes,
    functions,
    relations,
    otherObjects,
  };
  return {
    ...base,
    extensionNames: extensions.map((extension) => extension.name),
    unsupported,
    fingerprint: fingerprintSchema(base),
  };
}

function asBoolean(value: unknown): boolean {
  return value === true || value === 't' || value === 'true' || value === 1 || value === '1';
}

/**
 * Some PostgreSQL protocol proxies return array columns as their text
 * representation. Normalize either form into a string array so catalog
 * introspection does not depend on the driver's type parser.
 */
function normalizeTextArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string');
  }
  if (typeof value !== 'string') return [];
  const text = value.trim();
  if (text === '' || text === '{}') return [];
  if (!text.startsWith('{') || !text.endsWith('}')) return [];
  const result: string[] = [];
  let current = '';
  let quoted = false;
  let escaped = false;
  for (let index = 1; index < text.length - 1; index += 1) {
    const char = text[index];
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (char === ',' && !quoted) {
      result.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current.length > 0) result.push(current);
  return result.map((item) => (item === 'NULL' ? '' : item)).filter((item) => item.length > 0);
}

function actionName(code: string): string {
  switch (code) {
    case 'c':
      return 'CASCADE';
    case 'n':
      return 'SET NULL';
    case 'd':
      return 'SET DEFAULT';
    case 'r':
      return 'RESTRICT';
    default:
      return 'NO ACTION';
  }
}

function triggerEnabled(value: string): TriggerEnabled {
  switch (value) {
    case 'D':
      return 'disabled';
    case 'R':
      return 'replica';
    case 'A':
      return 'always';
    default:
      return 'origin';
  }
}

function relationKind(kind: string): RelationKind {
  switch (kind) {
    case 'v':
      return 'view';
    case 'm':
      return 'materialized-view';
    case 'p':
      return 'partitioned-table';
    case 'f':
      return 'foreign-table';
    default:
      return 'other';
  }
}

function relationKindName(kind: RelationKind): string {
  switch (kind) {
    case 'view':
      return 'view';
    case 'materialized-view':
      return 'materialized view';
    case 'partitioned-table':
      return 'partitioned table';
    case 'foreign-table':
      return 'foreign table';
    default:
      return 'unsupported relation';
  }
}

function userTypeKind(kind: string): UserTypeKind {
  switch (kind) {
    case 'e':
      return 'enum';
    case 'd':
      return 'domain';
    case 'c':
      return 'composite';
    case 'r':
    case 'm':
      return 'range';
    default:
      return 'other';
  }
}

type FingerprintSource = Pick<
  SchemaSnapshotInfo,
  | 'schemas'
  | 'tables'
  | 'sequences'
  | 'extensions'
  | 'userTypes'
  | 'functions'
  | 'relations'
  | 'otherObjects'
>;

/**
 * Versioned canonical fingerprint. Every safety-relevant catalog object that
 * can alter the meaning of a row diff is included. Volatile values (sequence
 * last_value, timestamps, OIDs) are deliberately excluded.
 */
export function fingerprintSchema(source: FingerprintSource): string {
  const canonical = {
    v: 4,
    schemas: [...source.schemas].sort(),
    tables: source.tables
      .map((table) => ({
        schema: table.schema,
        name: table.name,
        isPartition: table.isPartition,
        partitionBound: normalizeOptional(table.partitionBound),
        parentTables: [...table.parentTables].sort(),
        rls: {
          enabled: table.rowSecurityEnabled,
          forced: table.rowSecurityForced,
          policies: table.policies
            .map((policy) => ({
              name: policy.name,
              command: policy.command,
              permissive: policy.permissive,
              roles: [...policy.roles].sort(),
              using: normalizeOptional(policy.usingExpression),
              check: normalizeOptional(policy.checkExpression),
            }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        },
        columns: table.columns.map((column) => ({
          name: column.name,
          type: column.dataType,
          typeSchema: column.dataTypeSchema ?? null,
          nullable: column.nullable,
          default: column.defaultExpression ?? null,
          identity: column.identity,
          generated: column.generated,
          generatedExpression: column.generatedExpression ?? null,
          collation: column.collationName
            ? `${column.collationSchema ?? 'pg_catalog'}.${column.collationName}`
            : null,
        })),
        constraints: table.constraints
          .map((constraint) => ({
            name: constraint.name,
            kind: constraint.kind,
            definition: normalizeWhitespace(constraint.definition),
            deferrable: constraint.deferrable,
            deferred: constraint.initiallyDeferred,
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        indexes: table.indexes
          .map((index) => ({
            name: index.name,
            definition: normalizeWhitespace(index.definition),
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        triggers: table.triggers
          .map((trigger) => ({
            name: trigger.name,
            definition: normalizeWhitespace(trigger.definition),
            enabled: trigger.enabled,
            functionSchema: trigger.functionSchema,
            functionName: trigger.functionName,
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        rules: table.rules
          .map((rule) => ({
            name: rule.name,
            definition: normalizeWhitespace(rule.definition),
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      }))
      .sort((a, b) => `${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`)),
    sequences: source.sequences
      .map((sequence) => ({
        schema: sequence.schema,
        name: sequence.name,
        dataType: sequence.dataType,
        start: sequence.start,
        increment: sequence.increment,
        minValue: sequence.minValue,
        maxValue: sequence.maxValue,
        cache: sequence.cache,
        cycle: sequence.cycle,
        ownedBy: sequence.ownedBySchema
          ? `${sequence.ownedBySchema}.${sequence.ownedByTable ?? ''}.${sequence.ownedByColumn ?? ''}`
          : null,
      }))
      .sort((a, b) => `${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`)),
    extensions: source.extensions
      .map((extension) => ({ name: extension.name, version: extension.version }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    userTypes: source.userTypes
      .map((type) => ({
        schema: type.schema,
        name: type.name,
        kind: type.kind,
        enumLabels: [...type.enumLabels],
        domainBase: type.domainBase ?? null,
        domainBaseSchema: type.domainBaseSchema ?? null,
        collation: type.collationName
          ? `${type.collationSchema ?? 'pg_catalog'}.${type.collationName}`
          : null,
        notNull: type.notNull,
        defaultExpression: type.defaultExpression ?? null,
        compositeAttributes: type.compositeAttributes.map((attribute) => ({
          name: attribute.name,
          dataType: attribute.dataType,
          dataTypeSchema: attribute.dataTypeSchema ?? null,
          collation: attribute.collationName
            ? `${attribute.collationSchema ?? 'pg_catalog'}.${attribute.collationName}`
            : null,
        })),
        domainConstraints: type.domainConstraints
          .map((constraint) => ({
            name: constraint.name,
            definition: normalizeWhitespace(constraint.definition),
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      }))
      .sort((a, b) => `${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`)),
    functions: source.functions
      .map((fn) => ({
        schema: fn.schema,
        name: fn.name,
        identityArguments: fn.identityArguments,
        kind: fn.kind,
        securityDefiner: fn.securityDefiner,
        sourceHash: fn.sourceHash,
      }))
      .sort((a, b) =>
        `${a.schema}.${a.name}.${a.identityArguments}`.localeCompare(
          `${b.schema}.${b.name}.${b.identityArguments}`,
        ),
      ),
    relations: source.relations
      .map((relation) => ({
        schema: relation.schema,
        name: relation.name,
        kind: relation.kind,
        definition: relation.definition ? normalizeWhitespace(relation.definition) : null,
        partitionKey: relation.partitionKey ?? null,
      }))
      .sort((a, b) => `${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`)),
    otherObjects: source.otherObjects
      .map((object) => ({ kind: object.kind, name: object.name }))
      .sort((a, b) => `${a.kind}.${a.name}`.localeCompare(`${b.kind}.${b.name}`)),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function normalizeOptional(value: string | undefined): string | null {
  return value === undefined || value === '' ? null : normalizeWhitespace(value);
}

export function safeSchemaName(schema: string): boolean {
  return !SYSTEM_SCHEMAS.has(schema) && !schema.startsWith('pg_');
}
