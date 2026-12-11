import type { ParseIssue, ParsedStatement, SourceRange, SqlParser } from '../sql/parser';
import { asNode, isInlineRangeVar, nodeArray, stringValue, walkAst } from '../sql/ast';

export const POLICY_VERSION = '2026-12-05.1';
export const ANALYZER_VERSION = '2026-12-05.1';

export type StatementFamily =
  | 'read'
  | 'data-mutation'
  | 'schema-mutation'
  | 'destructive'
  | 'privilege-modification'
  | 'security-sensitive'
  | 'transaction-control'
  | 'maintenance'
  | 'unsupported';

export type RiskLevel = 'none' | 'low' | 'medium' | 'high' | 'critical';

export interface TableRef {
  readonly schema?: string;
  readonly name: string;
}

export interface FunctionRef {
  readonly schema?: string;
  readonly name: string;
  readonly qualifiedName: string;
}

export interface PolicyReason {
  readonly code: string;
  readonly message: string;
  readonly severity: 'info' | 'warning' | 'error';
}

export interface StatementFacts {
  readonly topLevelNode: string;
  readonly dataMutationNodes: readonly string[];
  readonly schemaMutationNodes: readonly string[];
  readonly dangerousNodes: readonly string[];
  readonly writeTargets: readonly TableRef[];
  readonly referencedTables: readonly TableRef[];
  readonly functionCalls: readonly FunctionRef[];
  readonly unknownFunctions: readonly FunctionRef[];
  readonly dangerousFunctions: readonly FunctionRef[];
  readonly dangerousOperators: readonly string[];
  readonly hasDataModifyingCte: boolean;
  readonly selectInto: boolean;
  readonly unboundedMutation: boolean;
  readonly privilegeChange: boolean;
  readonly walkTruncated: boolean;
  readonly walkVisited: number;
}

export interface PolicyDecision {
  readonly policyVersion: string;
  readonly category: StatementFamily;
  readonly risk: RiskLevel;
  readonly allowedInSandbox: boolean;
  readonly allowedForPromotion: boolean;
  readonly requiresExplicitRun: boolean;
  readonly sandboxBlockers: readonly PolicyReason[];
  readonly promotionBlockers: readonly PolicyReason[];
  readonly reasons: readonly PolicyReason[];
}

export interface StatementAnalysis {
  readonly index: number;
  readonly nodeType: string;
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly range: SourceRange;
  /** Raw libpg-query node, retained in-process for selector derivation. */
  readonly ast: unknown;
  readonly facts: StatementFacts;
  readonly policy: PolicyDecision;
}

export interface ExecutionEligibility {
  readonly eligible: boolean;
  readonly requiresExplicitRun: boolean;
  readonly reason: string;
}

export interface SqlAnalysis {
  readonly parserVersion?: number;
  readonly issue?: ParseIssue;
  readonly statements: readonly StatementAnalysis[];
  readonly execution: ExecutionEligibility;
  readonly documentRisk: RiskLevel;
}

const READ_NODES = new Set(['SelectStmt', 'VariableShowStmt']);

const DATA_MUTATION_NODES = new Set(['InsertStmt', 'UpdateStmt', 'DeleteStmt', 'MergeStmt']);

const SCHEMA_MUTATION_NODES = new Set([
  'CreateStmt',
  'CreateTableAsStmt',
  'CreateSeqStmt',
  'CreateSchemaStmt',
  'CreateDomainStmt',
  'CreateEnumStmt',
  'CompositeTypeStmt',
  'CreateStatsStmt',
  'CreateRangeStmt',
  'CreatePolicyStmt',
  'AlterPolicyStmt',
  'AlterTableStmt',
  'AlterSeqStmt',
  'AlterDomainStmt',
  'AlterEnumStmt',
  'AlterCollationStmt',
  'AlterStatsStmt',
  'AlterObjectSchemaStmt',
  'AlterTableMoveAllStmt',
  'IndexStmt',
  'ViewStmt',
  'RenameStmt',
  'CommentStmt',
]);

const DESTRUCTIVE_NODES = new Set(['DropStmt', 'TruncateStmt']);

const PRIVILEGE_NODES = new Set([
  'GrantStmt',
  'GrantRoleStmt',
  'AlterDefaultPrivilegesStmt',
  'AlterOwnerStmt',
  'DropOwnedStmt',
  'ReassignOwnedStmt',
  'CreateRoleStmt',
  'AlterRoleStmt',
  'AlterRoleSetStmt',
  'DropRoleStmt',
  'SecLabelStmt',
]);

const SECURITY_NODES = new Set([
  'DoStmt',
  'CallStmt',
  'ExecuteStmt',
  'PrepareStmt',
  'CreateFunctionStmt',
  'AlterFunctionStmt',
  'CreateTrigStmt',
  'CreateEventTrigStmt',
  'AlterEventTrigStmt',
  'RuleStmt',
  'CreateExtensionStmt',
  'AlterExtensionStmt',
  'AlterExtensionContentsStmt',
  'CreateFdwStmt',
  'AlterFdwStmt',
  'CreateForeignServerStmt',
  'AlterForeignServerStmt',
  'CreateUserMappingStmt',
  'AlterUserMappingStmt',
  'DropUserMappingStmt',
  'ImportForeignSchemaStmt',
  'CreateForeignTableStmt',
  'CreateSubscriptionStmt',
  'AlterSubscriptionStmt',
  'DropSubscriptionStmt',
  'CreatePublicationStmt',
  'AlterPublicationStmt',
  'CreatePLangStmt',
  'CreateTransformStmt',
  'CreateCastStmt',
  'CreateAmStmt',
  'CreateOpClassStmt',
  'CreateOpFamilyStmt',
  'AlterOpFamilyStmt',
  'AlterOperatorStmt',
  'DefineStmt',
  'CreateConversionStmt',
  'AlterSystemStmt',
  'LoadStmt',
  'VariableSetStmt',
]);

const TRANSACTION_NODES = new Set([
  'TransactionStmt',
  'ConstraintsSetStmt',
  'DiscardStmt',
  'LockStmt',
]);

const MAINTENANCE_NODES = new Set([
  'VacuumStmt',
  'ReindexStmt',
  'ClusterStmt',
  'RefreshMatViewStmt',
  'CheckPointStmt',
  'CopyStmt',
  'ListenStmt',
  'NotifyStmt',
  'UnlistenStmt',
  'DeclareCursorStmt',
  'FetchStmt',
  'ClosePortalStmt',
  'DeallocateStmt',
  'ExplainStmt',
  'CreatedbStmt',
  'DropdbStmt',
  'AlterDatabaseStmt',
  'AlterDatabaseSetStmt',
  'AlterDatabaseRefreshCollStmt',
  'CreateTableSpaceStmt',
  'DropTableSpaceStmt',
  'AlterTableSpaceOptionsStmt',
]);

const KNOWN_TOP_LEVEL = new Set([
  ...READ_NODES,
  ...DATA_MUTATION_NODES,
  ...SCHEMA_MUTATION_NODES,
  ...DESTRUCTIVE_NODES,
  ...PRIVILEGE_NODES,
  ...SECURITY_NODES,
  ...TRANSACTION_NODES,
  ...MAINTENANCE_NODES,
]);

const DANGEROUS_NESTED_NODES = new Set([
  'CopyStmt',
  'DoStmt',
  'CallStmt',
  'ExecuteStmt',
  'PrepareStmt',
  'CreateFunctionStmt',
  'AlterFunctionStmt',
  'CreateTrigStmt',
  'CreateEventTrigStmt',
  'AlterEventTrigStmt',
  'RuleStmt',
  'CreateExtensionStmt',
  'AlterExtensionStmt',
  'AlterExtensionContentsStmt',
  'CreateFdwStmt',
  'AlterFdwStmt',
  'CreateForeignServerStmt',
  'AlterForeignServerStmt',
  'CreateUserMappingStmt',
  'AlterUserMappingStmt',
  'DropUserMappingStmt',
  'ImportForeignSchemaStmt',
  'CreateForeignTableStmt',
  'CreateSubscriptionStmt',
  'AlterSubscriptionStmt',
  'DropSubscriptionStmt',
  'CreatePublicationStmt',
  'AlterPublicationStmt',
  'CreatePLangStmt',
  'CreateTransformStmt',
  'CreateCastStmt',
  'CreateAmStmt',
  'CreateOpClassStmt',
  'CreateOpFamilyStmt',
  'AlterOpFamilyStmt',
  'AlterOperatorStmt',
  'DefineStmt',
  'CreateConversionStmt',
  'AlterSystemStmt',
  'LoadStmt',
  'VariableSetStmt',
  'GrantStmt',
  'GrantRoleStmt',
  'AlterDefaultPrivilegesStmt',
  'AlterOwnerStmt',
  'CreateRoleStmt',
  'AlterRoleStmt',
  'AlterRoleSetStmt',
  'DropRoleStmt',
  'DropOwnedStmt',
  'ReassignOwnedStmt',
  'SecLabelStmt',
  'TransactionStmt',
  'LockStmt',
]);

/**
 * Curated PostgreSQL built-ins that are safe to execute against a disposable
 * sandbox as far as their side effects are known. Any function not on this
 * list is rejected for execution. This list is intentionally explicit; it is
 * not a keyword blocklist and it is not a substitute for database privileges.
 */
const SAFE_BUILTIN_FUNCTIONS = new Set([
  'abs',
  'array_agg',
  'array_append',
  'array_cat',
  'array_dims',
  'array_fill',
  'array_length',
  'array_lower',
  'array_ndims',
  'array_position',
  'array_positions',
  'array_prepend',
  'array_remove',
  'array_replace',
  'array_to_json',
  'array_to_string',
  'array_upper',
  'ascii',
  'avg',
  'bit_and',
  'bit_length',
  'bit_or',
  'bool_and',
  'bool_or',
  'btrim',
  'cardinality',
  'cbrt',
  'ceil',
  'ceiling',
  'char_length',
  'character_length',
  'chr',
  'clock_timestamp',
  'coalesce',
  'col_description',
  'concat',
  'concat_ws',
  'convert',
  'convert_from',
  'convert_to',
  'corr',
  'count',
  'covar_pop',
  'covar_samp',
  'cume_dist',
  'current_database',
  'current_date',
  'current_schema',
  'current_schemas',
  'current_setting',
  'current_time',
  'current_timestamp',
  'current_user',
  'date_bin',
  'date_part',
  'date_trunc',
  'decode',
  'degrees',
  'dense_rank',
  'div',
  'encode',
  'enum_first',
  'enum_last',
  'enum_range',
  'every',
  'exp',
  'extract',
  'factorial',
  'first_value',
  'floor',
  'format',
  'format_type',
  'gcd',
  'gen_random_uuid',
  'generate_series',
  'generate_subscripts',
  'greatest',
  'grouping',
  'has_column_privilege',
  'has_database_privilege',
  'has_function_privilege',
  'has_schema_privilege',
  'has_sequence_privilege',
  'has_table_privilege',
  'has_tablespace_privilege',
  'has_type_privilege',
  'initcap',
  'isempty',
  'isfinite',
  'json_agg',
  'json_array_elements',
  'json_array_elements_text',
  'json_array_length',
  'json_build_array',
  'json_build_object',
  'json_each',
  'json_each_text',
  'json_object',
  'json_object_agg',
  'json_populate_record',
  'json_populate_recordset',
  'json_to_record',
  'json_to_recordset',
  'json_typeof',
  'jsonb_agg',
  'jsonb_array_elements',
  'jsonb_array_elements_text',
  'jsonb_array_length',
  'jsonb_build_array',
  'jsonb_build_object',
  'jsonb_each',
  'jsonb_each_text',
  'jsonb_extract_path',
  'jsonb_extract_path_text',
  'jsonb_insert',
  'jsonb_object',
  'jsonb_object_agg',
  'jsonb_object_keys',
  'jsonb_path_exists',
  'jsonb_path_match',
  'jsonb_path_query',
  'jsonb_path_query_array',
  'jsonb_path_query_first',
  'jsonb_populate_record',
  'jsonb_populate_recordset',
  'jsonb_pretty',
  'jsonb_set',
  'jsonb_set_lax',
  'jsonb_strip_nulls',
  'jsonb_to_record',
  'jsonb_to_recordset',
  'jsonb_typeof',
  'justify_days',
  'justify_hours',
  'justify_interval',
  'lag',
  'last_value',
  'lcm',
  'lead',
  'least',
  'left',
  'length',
  'ln',
  'log',
  'log10',
  'lower',
  'lpad',
  'ltrim',
  'make_date',
  'make_interval',
  'make_time',
  'make_timestamp',
  'make_timestamptz',
  'max',
  'md5',
  'min',
  'mod',
  'mode',
  'now',
  'nth_value',
  'ntile',
  'nullif',
  'num_nonnulls',
  'num_nulls',
  'obj_description',
  'octet_length',
  'overlay',
  'percent_rank',
  'percentile_cont',
  'percentile_disc',
  'pg_backend_pid',
  'pg_column_size',
  'pg_database_size',
  'pg_encoding_to_char',
  'pg_get_constraintdef',
  'pg_get_expr',
  'pg_get_indexdef',
  'pg_get_serial_sequence',
  'pg_get_userbyid',
  'pg_get_viewdef',
  'pg_indexes_size',
  'pg_relation_size',
  'pg_size_pretty',
  'pg_table_is_visible',
  'pg_table_size',
  'pg_total_relation_size',
  'pg_typeof',
  'pi',
  'position',
  'power',
  'quote_ident',
  'quote_literal',
  'quote_nullable',
  'radians',
  'random',
  'rank',
  'regexp_count',
  'regexp_instr',
  'regexp_like',
  'regexp_match',
  'regexp_matches',
  'regexp_replace',
  'regexp_split_to_array',
  'regexp_split_to_table',
  'regexp_substr',
  'repeat',
  'replace',
  'reverse',
  'right',
  'round',
  'row_number',
  'row_to_json',
  'rpad',
  'rtrim',
  'session_user',
  'setseed',
  'sha224',
  'sha256',
  'sha384',
  'sha512',
  'shobj_description',
  'sign',
  'split_part',
  'sqrt',
  'statement_timestamp',
  'stddev',
  'stddev_pop',
  'stddev_samp',
  'string_agg',
  'string_to_array',
  'string_to_table',
  'strpos',
  'substr',
  'substring',
  'sum',
  'timeofday',
  'timezone',
  'to_char',
  'to_date',
  'to_hex',
  'to_json',
  'to_jsonb',
  'to_number',
  'to_regclass',
  'to_regnamespace',
  'to_regproc',
  'to_regtype',
  'to_timestamp',
  'transaction_timestamp',
  'translate',
  'trim',
  'trim_array',
  'trunc',
  'unicode',
  'unnest',
  'upper',
  'user',
  'var_pop',
  'var_samp',
  'variance',
  'version',
  'width_bucket',
]);

/**
 * Functions whose behavior crosses the database sandbox boundary, changes
 * session authority, or can manipulate the server filesystem/process table.
 * Rejected even if PostgreSQL would grant access.
 */
const DANGEROUS_FUNCTIONS = new Set([
  'dblink',
  'dblink_connect',
  'dblink_connect_u',
  'dblink_disconnect',
  'dblink_exec',
  'lo_export',
  'lo_import',
  'lo_unlink',
  'nextval',
  'pg_advisory_lock',
  'pg_advisory_lock_shared',
  'pg_advisory_unlock',
  'pg_advisory_unlock_all',
  'pg_advisory_unlock_shared',
  'pg_advisory_xact_lock',
  'pg_advisory_xact_lock_shared',
  'pg_append_file',
  'pg_backup_start',
  'pg_backup_stop',
  'pg_cancel_backend',
  'pg_create_restore_point',
  'pg_drop_replication_slot',
  'pg_execute_server_program',
  'pg_log_backend_memory_contexts',
  'pg_ls_dir',
  'pg_promote',
  'pg_read_binary_file',
  'pg_read_file',
  'pg_read_server_files',
  'pg_reload_conf',
  'pg_replication_origin_advance',
  'pg_replication_origin_create',
  'pg_replication_origin_drop',
  'pg_replication_origin_session_setup',
  'pg_replication_origin_xact_setup',
  'pg_rotate_logfile',
  'pg_set_backend',
  'pg_sleep',
  'pg_sleep_for',
  'pg_sleep_until',
  'pg_stat_file',
  'pg_switch_wal',
  'pg_terminate_backend',
  'pg_try_advisory_lock',
  'pg_try_advisory_lock_shared',
  'pg_try_advisory_xact_lock',
  'pg_try_advisory_xact_lock_shared',
  'pg_write_binary_file',
  'pg_write_file',
  'pg_write_server_files',
  'set_config',
  'setval',
]);

const SAFE_OPERATORS = new Set([
  '=',
  '<>',
  '!=',
  '<',
  '>',
  '<=',
  '>=',
  '+',
  '-',
  '*',
  '/',
  '%',
  '^',
  '||',
  '->',
  '->>',
  '#>',
  '#>>',
  '@>',
  '<@',
  '?',
  '?|',
  '?&',
  '&&',
  '~',
  '~*',
  '!~',
  '!~*',
  '~~',
  '!~~',
  '~~*',
  '!~~*',
  '@@',
  '@?',
  '&',
  '|',
  '#',
  '<<',
  '>>',
  '<=>',
]);

export interface AnalyzeOptions {
  readonly maxNodes?: number;
  readonly maxDepth?: number;
}

export async function analyzeSql(
  parser: SqlParser,
  sql: string,
  options: AnalyzeOptions = {},
): Promise<SqlAnalysis> {
  const outcome = await parser.parse(sql);
  if (!outcome.ok) {
    return {
      parserVersion: outcome.parserVersion,
      issue: outcome.issue,
      statements: [],
      execution: {
        eligible: false,
        requiresExplicitRun: false,
        reason: 'Parsing failed. Execution is blocked because unclear SQL is never assumed safe.',
      },
      documentRisk: 'high',
    };
  }

  const statements = outcome.statements.map((statement) =>
    analyzeStatement(statement, sql, options),
  );
  const documentRisk = maxRisk(statements.map((statement) => statement.policy.risk));
  const execution = executionEligibility(statements);
  return {
    parserVersion: outcome.parserVersion,
    statements,
    execution,
    documentRisk,
  };
}

function analyzeStatement(
  statement: ParsedStatement,
  sql: string,
  options: AnalyzeOptions,
): StatementAnalysis {
  const facts = inspectStatement(statement, options);
  const policy = decidePolicy(statement.nodeType, facts);
  return {
    index: statement.index,
    nodeType: statement.nodeType,
    text: statement.text,
    startOffset: statement.startOffset,
    endOffset: statement.endOffset,
    range: {
      start: positionAt(sql, statement.startOffset),
      end: positionAt(sql, statement.endOffset),
    },
    ast: statement.ast,
    facts,
    policy,
  };
}

function inspectStatement(statement: ParsedStatement, options: AnalyzeOptions): StatementFacts {
  const writeTargets: TableRef[] = [];
  const referencedTables: TableRef[] = [];
  const functionCalls: FunctionRef[] = [];
  const dangerousFunctions: FunctionRef[] = [];
  const unknownFunctions: FunctionRef[] = [];
  const dangerousOperators = new Set<string>();
  let selectInto = false;
  let unboundedMutation = false;
  let privilegeChange = false;

  const topLevel = asNode(statement.ast);
  if (topLevel?.type === 'SelectStmt') {
    const intoClause = topLevel.body.intoClause;
    if (isInlineIntoClause(intoClause)) {
      selectInto = true;
      const table = tableRefFromValue(intoClause.rel);
      if (table) writeTargets.push(table);
    }
  }
  if (topLevel?.type === 'CreateTableAsStmt') {
    const intoClause = topLevel.body.into;
    if (isInlineIntoClause(intoClause)) {
      const table = tableRefFromValue(intoClause.rel);
      if (table) writeTargets.push(table);
    }
  }
  if (
    topLevel &&
    (topLevel.type === 'InsertStmt' ||
      topLevel.type === 'UpdateStmt' ||
      topLevel.type === 'DeleteStmt' ||
      topLevel.type === 'MergeStmt')
  ) {
    const table = tableRefFromValue(topLevel.body.relation);
    if (table) writeTargets.push(table);
    if (
      (topLevel.type === 'UpdateStmt' || topLevel.type === 'DeleteStmt') &&
      !topLevel.body.whereClause
    ) {
      unboundedMutation = true;
    }
  }

  const walk = walkAst(statement.ast, {
    maxNodes: options.maxNodes,
    maxDepth: options.maxDepth,
    visit: (node) => {
      switch (node.type) {
        case 'RangeVar': {
          const table = tableRef(node.body);
          if (table) referencedTables.push(table);
          break;
        }
        case 'FuncCall': {
          const fn = functionRef(node.body);
          if (!fn) break;
          functionCalls.push(fn);
          const lower = fn.name.toLowerCase();
          if (DANGEROUS_FUNCTIONS.has(lower)) {
            dangerousFunctions.push(fn);
          } else if (!functionIsVerifiedBuiltin(fn)) {
            unknownFunctions.push(fn);
          }
          break;
        }
        case 'A_Expr': {
          const kind = typeof node.body.kind === 'string' ? node.body.kind : '';
          if (kind === 'AEXPR_OP' || kind === 'AEXPR_OP_ANY' || kind === 'AEXPR_OP_ALL') {
            for (const operator of operatorRefs(node.body)) {
              if (!operatorIsSafe(operator)) dangerousOperators.add(operator.display);
            }
          }
          break;
        }
        case 'InsertStmt':
        case 'UpdateStmt':
        case 'DeleteStmt':
        case 'MergeStmt': {
          const table = tableRefFromValue(node.body.relation);
          if (table) writeTargets.push(table);
          if (
            (node.type === 'UpdateStmt' || node.type === 'DeleteStmt') &&
            !node.body.whereClause
          ) {
            unboundedMutation = true;
          }
          break;
        }
        case 'IntoClause': {
          const relation = asNode(node.body.rel);
          if (relation) {
            selectInto = true;
            if (relation.type === 'RangeVar') {
              const table = tableRef(relation.body);
              if (table) writeTargets.push(table);
            }
          }
          break;
        }
        case 'AlterTableCmd': {
          if (node.body.subtype === 'AT_ChangeOwner') privilegeChange = true;
          break;
        }
        default:
          break;
      }
    },
  });

  const dataMutationNodes = [...walk.nodeTypes.entries()]
    .filter(([type]) => DATA_MUTATION_NODES.has(type))
    .map(([type, count]) => `${type}${count > 1 ? ` x${count}` : ''}`);
  const schemaMutationNodes = [...walk.nodeTypes.entries()]
    .filter(([type]) => SCHEMA_MUTATION_NODES.has(type))
    .map(([type, count]) => `${type}${count > 1 ? ` x${count}` : ''}`);
  const dangerousNodes = [...walk.nodeTypes.entries()]
    .filter(([type]) => DANGEROUS_NESTED_NODES.has(type))
    .map(([type, count]) => `${type}${count > 1 ? ` x${count}` : ''}`);

  const hasDataModifyingCte = statement.nodeType === 'SelectStmt' && dataMutationNodes.length > 0;

  return {
    topLevelNode: statement.nodeType,
    dataMutationNodes,
    schemaMutationNodes,
    dangerousNodes,
    writeTargets: uniqueTables(writeTargets),
    referencedTables: uniqueTables(referencedTables),
    functionCalls: uniqueFunctions(functionCalls),
    unknownFunctions: uniqueFunctions(unknownFunctions),
    dangerousFunctions: uniqueFunctions(dangerousFunctions),
    dangerousOperators: [...dangerousOperators].sort(),
    hasDataModifyingCte,
    selectInto,
    unboundedMutation,
    privilegeChange,
    walkTruncated: walk.truncated,
    walkVisited: walk.visited,
  };
}

function decidePolicy(nodeType: string, facts: StatementFacts): PolicyDecision {
  const reasons: PolicyReason[] = [];
  const sandboxBlockers: PolicyReason[] = [];
  const promotionBlockers: PolicyReason[] = [];

  const blockSandbox = (code: string, message: string): void => {
    const reason = { code, message, severity: 'error' as const };
    reasons.push(reason);
    sandboxBlockers.push(reason);
  };
  const blockPromotion = (code: string, message: string): void => {
    const reason = { code, message, severity: 'warning' as const };
    reasons.push(reason);
    promotionBlockers.push(reason);
  };

  if (!KNOWN_TOP_LEVEL.has(nodeType)) {
    blockSandbox(
      'UNSUPPORTED_STATEMENT',
      `The statement type ${nodeType} is not supported. It is blocked until SequelFlow understands its effects.`,
    );
    return decision(
      'unsupported',
      'high',
      false,
      false,
      true,
      reasons,
      sandboxBlockers,
      promotionBlockers,
    );
  }

  if (facts.walkTruncated) {
    blockSandbox(
      'AST_LIMIT',
      'The SQL structure exceeded SequelFlow’s safe traversal limits, so its effects cannot be established.',
    );
  }
  if (facts.dangerousNodes.length > 0) {
    blockSandbox(
      'DANGEROUS_NESTED_OPERATION',
      `The statement contains operations that are not safe to execute in a sandbox: ${facts.dangerousNodes.join(', ')}.`,
    );
  }
  if (facts.dangerousFunctions.length > 0) {
    blockSandbox(
      'DANGEROUS_FUNCTION',
      `The statement calls functions that cross the sandbox boundary: ${facts.dangerousFunctions
        .map((fn) => fn.qualifiedName)
        .join(', ')}.`,
    );
  }
  if (facts.unknownFunctions.length > 0) {
    blockSandbox(
      'UNVERIFIED_FUNCTION',
      `SequelFlow cannot verify the side effects of these functions: ${facts.unknownFunctions
        .map((fn) => fn.qualifiedName)
        .join(', ')}. Only verified PostgreSQL built-ins are executable.`,
    );
  }
  if (facts.dangerousOperators.length > 0) {
    blockSandbox(
      'UNVERIFIED_OPERATOR',
      `The statement uses unverified operators: ${facts.dangerousOperators.join(', ')}.`,
    );
  }

  let category: StatementFamily;
  let risk: RiskLevel;
  if (PRIVILEGE_NODES.has(nodeType) || facts.privilegeChange) {
    category = 'privilege-modification';
    risk = 'critical';
    blockSandbox(
      'PRIVILEGE_CHANGE',
      'Privilege and ownership changes are blocked. They could grant access outside the sandbox policy.',
    );
  } else if (SECURITY_NODES.has(nodeType)) {
    category = 'security-sensitive';
    risk = 'critical';
    blockSandbox(
      'SECURITY_SENSITIVE',
      'This operation can execute arbitrary code, alter session authority, or cross the database boundary.',
    );
  } else if (TRANSACTION_NODES.has(nodeType)) {
    category = 'transaction-control';
    risk = 'high';
    blockSandbox(
      'TRANSACTION_CONTROL',
      'Transaction control is managed by SequelFlow and cannot be supplied by the document.',
    );
  } else if (MAINTENANCE_NODES.has(nodeType)) {
    category = 'maintenance';
    risk = 'high';
    blockSandbox(
      'UNSUPPORTED_MAINTENANCE',
      'Server maintenance, cursors, COPY, and external notification operations are not supported.',
    );
  } else if (DESTRUCTIVE_NODES.has(nodeType) || facts.unboundedMutation) {
    category = 'destructive';
    risk = nodeType === 'DropStmt' || nodeType === 'TruncateStmt' ? 'critical' : 'high';
    reasons.push({
      code: 'DESTRUCTIVE_OPERATION',
      message:
        nodeType === 'DropStmt' || nodeType === 'TruncateStmt'
          ? 'This is a destructive schema/data operation. It is allowed only in the disposable sandbox and cannot be promoted.'
          : 'This mutation has no WHERE clause. It can affect every row in its target table.',
      severity: 'warning',
    });
    if (nodeType === 'DropStmt' || nodeType === 'TruncateStmt') {
      blockPromotion(
        'PROMOTION_UNSUPPORTED_DESTRUCTIVE',
        'DROP and TRUNCATE are not promotable. Export or recreate the schema explicitly.',
      );
    }
  } else if (DATA_MUTATION_NODES.has(nodeType) || facts.hasDataModifyingCte) {
    category = 'data-mutation';
    risk = facts.hasDataModifyingCte ? 'high' : 'medium';
    if (facts.hasDataModifyingCte) {
      reasons.push({
        code: 'DATA_MODIFYING_CTE',
        message:
          'The top-level SELECT contains a data-modifying CTE. It is a write query, not a read-only query.',
        severity: 'warning',
      });
    }
    reasons.push({
      code: 'EXPLICIT_SANDBOX_RUN',
      message: 'Writes run only after an explicit Run in Sandbox action.',
      severity: 'info',
    });
  } else if (SCHEMA_MUTATION_NODES.has(nodeType) || facts.selectInto) {
    category = 'schema-mutation';
    risk = 'high';
    reasons.push({
      code: 'SCHEMA_EXPERIMENT',
      message:
        'Schema experimentation is allowed in the disposable sandbox. Schema changes are never auto-promoted.',
      severity: 'info',
    });
    blockPromotion(
      'PROMOTION_SCHEMA_UNSUPPORTED',
      'Schema promotion is not implemented for this operation. Keep the sandbox preview or export a schema artifact.',
    );
  } else if (READ_NODES.has(nodeType)) {
    category = 'read';
    risk = 'none';
    reasons.push({
      code: 'READ_ONLY',
      message: 'No data or schema mutation was found in the parsed statement.',
      severity: 'info',
    });
  } else {
    category = 'unsupported';
    risk = 'high';
    blockSandbox(
      'UNSUPPORTED_STATEMENT',
      `The statement type ${nodeType} has no safe execution policy.`,
    );
  }

  if (facts.functionCalls.length > 0) {
    reasons.push({
      code: 'FUNCTION_CALLS',
      message: `Verified function calls: ${facts.functionCalls
        .map((fn) => fn.qualifiedName)
        .join(', ')}. Function effects are not part of the captured row diff.`,
      severity: 'info',
    });
    if (category === 'data-mutation') {
      blockPromotion(
        'PROMOTION_FUNCTION_SIDE_EFFECTS',
        'Promotion is disabled for mutations that call functions because their side effects cannot be captured as row changes.',
      );
    }
  }

  if (category === 'data-mutation') {
    if (nodeType === 'MergeStmt') {
      blockPromotion(
        'PROMOTION_MERGE_UNSUPPORTED',
        'MERGE promotion is not enabled in this release. It remains available as a sandbox preview.',
      );
    }
    if (facts.hasDataModifyingCte) {
      blockPromotion(
        'PROMOTION_DATA_MODIFYING_CTE',
        'Promotion through a data-modifying CTE is not enabled. The top-level SELECT cannot be promoted as one validated plan.',
      );
    }
    const nestedMutationCount = facts.dataMutationNodes.reduce((sum, item) => {
      const match = / x(\d+)$/.exec(item);
      return sum + (match ? Number(match[1]) : 1);
    }, 0);
    if (nestedMutationCount > 1) {
      blockPromotion(
        'PROMOTION_MULTIPLE_WRITES',
        'This statement writes through more than one mutation (for example a data-modifying CTE). Multi-target promotion is not enabled.',
      );
    }
    if (facts.writeTargets.length === 0) {
      blockPromotion(
        'PROMOTION_UNKNOWN_TARGET',
        'SequelFlow could not identify a write target, so a row-level change plan cannot be validated.',
      );
    }
  }

  const allowedInSandbox = sandboxBlockers.length === 0;
  const allowedForPromotion =
    allowedInSandbox &&
    category === 'data-mutation' &&
    promotionBlockers.length === 0 &&
    (nodeType === 'InsertStmt' || nodeType === 'UpdateStmt' || nodeType === 'DeleteStmt');
  const requiresExplicitRun =
    allowedInSandbox &&
    (category === 'data-mutation' || category === 'schema-mutation' || category === 'destructive');

  if (category === 'read' && sandboxBlockers.length > 0) {
    risk = 'high';
  }

  return decision(
    category,
    risk,
    allowedInSandbox,
    allowedForPromotion,
    requiresExplicitRun,
    reasons,
    sandboxBlockers,
    promotionBlockers,
  );
}

function decision(
  category: StatementFamily,
  risk: RiskLevel,
  allowedInSandbox: boolean,
  allowedForPromotion: boolean,
  requiresExplicitRun: boolean,
  reasons: PolicyReason[],
  sandboxBlockers: PolicyReason[],
  promotionBlockers: PolicyReason[],
): PolicyDecision {
  return {
    policyVersion: POLICY_VERSION,
    category,
    risk,
    allowedInSandbox,
    allowedForPromotion,
    requiresExplicitRun,
    sandboxBlockers: [...sandboxBlockers],
    promotionBlockers: [...promotionBlockers],
    reasons: [...reasons],
  };
}

function executionEligibility(statements: readonly StatementAnalysis[]): ExecutionEligibility {
  if (statements.length === 0) {
    return {
      eligible: false,
      requiresExplicitRun: false,
      reason: 'There is no statement to execute.',
    };
  }
  if (statements.length > 1) {
    return {
      eligible: false,
      requiresExplicitRun: false,
      reason:
        'Select exactly one statement. Multiple-statement execution is deliberately disabled.',
    };
  }
  const statement = statements[0];
  if (!statement) {
    return { eligible: false, requiresExplicitRun: false, reason: 'No statement was analyzed.' };
  }
  if (!statement.policy.allowedInSandbox) {
    return {
      eligible: false,
      requiresExplicitRun: false,
      reason:
        statement.policy.sandboxBlockers[0]?.message ??
        'The statement is blocked by the policy engine.',
    };
  }
  return {
    eligible: true,
    requiresExplicitRun: statement.policy.requiresExplicitRun,
    reason: statement.policy.requiresExplicitRun
      ? 'Eligible only for a deliberate Run in Sandbox action.'
      : 'Eligible for explicit sandbox execution.',
  };
}

function positionAt(sql: string, offset: number): { line: number; character: number } {
  const bounded = Math.min(sql.length, Math.max(0, offset));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < bounded; i += 1) {
    if (sql.charCodeAt(i) === 10) {
      line += 1;
      lineStart = i + 1;
    }
  }
  return { line, character: bounded - lineStart };
}

function maxRisk(values: readonly RiskLevel[]): RiskLevel {
  const rank: Record<RiskLevel, number> = {
    none: 0,
    low: 1,
    medium: 2,
    high: 3,
    critical: 4,
  };
  return values.reduce<RiskLevel>(
    (current, value) => (rank[value] > rank[current] ? value : current),
    'none',
  );
}

function tableRef(body: Record<string, unknown>): TableRef | undefined {
  const name = body.relname;
  if (typeof name !== 'string' || name.length === 0) return undefined;
  const schema = typeof body.schemaname === 'string' ? body.schemaname : undefined;
  return schema ? { schema, name } : { name };
}

function tableRefFromValue(value: unknown): TableRef | undefined {
  if (isInlineRangeVar(value)) return tableRef(value);
  const node = asNode(value);
  return node?.type === 'RangeVar' ? tableRef(node.body) : undefined;
}

function isInlineIntoClause(value: unknown): value is { rel?: unknown } & Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'rel' in value &&
    'onCommit' in value
  );
}

function functionRef(body: Record<string, unknown>): FunctionRef | undefined {
  const parts = nodeArray(body.funcname)
    .map((part) => stringValue(part))
    .filter((part): part is string => typeof part === 'string' && part.length > 0);
  if (parts.length === 0) return undefined;
  const name = parts[parts.length - 1];
  if (!name) return undefined;
  const schema = parts.length > 1 ? parts[parts.length - 2] : undefined;
  return {
    schema,
    name,
    qualifiedName: parts.join('.'),
  };
}

function functionIsVerifiedBuiltin(fn: FunctionRef): boolean {
  const safeName = SAFE_BUILTIN_FUNCTIONS.has(fn.name.toLowerCase());
  const builtinSchema = fn.schema === undefined || fn.schema === 'pg_catalog';
  return safeName && builtinSchema;
}

interface OperatorRef {
  readonly schema?: string;
  readonly name: string;
  readonly display: string;
}

function operatorRefs(body: Record<string, unknown>): OperatorRef[] {
  const parts = nodeArray(body.name)
    .map((part) => stringValue(part))
    .filter((part): part is string => typeof part === 'string' && part.length > 0);
  const name = parts[parts.length - 1];
  if (!name) return [];
  const schema = parts.length > 1 ? parts[parts.length - 2] : undefined;
  return [{ schema, name, display: parts.join('.') }];
}

function operatorIsSafe(operator: OperatorRef): boolean {
  if (!SAFE_OPERATORS.has(operator.name)) return false;
  return operator.schema === undefined || operator.schema === 'pg_catalog';
}

function uniqueTables(values: readonly TableRef[]): TableRef[] {
  const seen = new Set<string>();
  const result: TableRef[] = [];
  for (const value of values) {
    const key = `${value.schema ?? ''}.${value.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

function uniqueFunctions(values: readonly FunctionRef[]): FunctionRef[] {
  const seen = new Set<string>();
  const result: FunctionRef[] = [];
  for (const value of values) {
    if (seen.has(value.qualifiedName)) continue;
    seen.add(value.qualifiedName);
    result.push(value);
  }
  return result;
}
