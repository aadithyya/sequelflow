import { z } from 'zod';
import type { JsonSafe } from '../core/util/json';

export const AGENT_PROTOCOL_VERSION = 1;
export const MAX_IPC_MESSAGE_BYTES = 16 * 1024 * 1024;

export const jsonSafeSchema: z.ZodType<JsonSafe> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(jsonSafeSchema),
    z.record(z.string(), jsonSafeSchema),
  ]),
);

export const connectionConfigSchema = z.object({
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  database: z.string().min(1).max(255),
  user: z.string().min(1).max(255),
  sslMode: z.enum(['disable', 'require', 'verify-ca', 'verify-full']),
  connectTimeoutMs: z.number().int().min(1_000).max(120_000).optional(),
  applicationName: z.string().min(1).max(64).optional(),
});

const passwordSchema = z.string().max(10_000);
const idSchema = z.string().min(1).max(200);
/** A UTC calendar day filter, `YYYY-MM-DD`. */
const historyDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * Declared fidelity of the engine that executes sandbox statements. This is
 * deliberately explicit: a caller must not infer that an embedded engine has
 * the catalog, concurrency, or timeout behavior of a native server.
 */
export const sandboxProviderDescriptorSchema = z
  .object({
    kind: z.enum(['pglite-worker', 'pglite-session', 'native-postgres', 'docker-postgres']),
    engine: z.enum(['pglite', 'postgres']),
    serverVersion: z.string().min(1).max(500).nullable(),
    isolation: z.enum(['worker-thread', 'database-session', 'docker-container']),
    fidelity: z
      .object({
        nativeServer: z.boolean(),
        timeoutEnforcement: z.enum(['postgres', 'worker-termination', 'none']),
        catalog: z.enum(['full', 'partial']),
        wireProtocol: z.enum(['embedded', 'postgres']),
        gaps: z.array(z.string().min(1).max(1_000)).max(50),
      })
      .strict(),
  })
  .strict();

export type SandboxProviderDescriptor = z.infer<typeof sandboxProviderDescriptorSchema>;

export const snapshotOptionsSchema = z
  .object({
    dataMode: z.enum(['none', 'selected', 'all']),
    tables: z.array(z.string().min(3).max(500)).max(500).optional(),
    acknowledgeFullData: z.boolean().optional(),
    maxRows: z.number().int().min(0).max(1_000_000).optional(),
    maxBytes: z
      .number()
      .int()
      .min(0)
      .max(512 * 1024 * 1024)
      .optional(),
  })
  .strict();

export const sandboxLimitsSchema = z
  .object({
    statementTimeoutMs: z.number().int().min(100).max(600_000).optional(),
    maxRows: z.number().int().min(1).max(100_000).optional(),
    maxResultBytes: z
      .number()
      .int()
      .min(1024)
      .max(12 * 1024 * 1024)
      .optional(),
    maxChangeRecords: z.number().int().min(1).max(100_000).optional(),
    maxChangeBytes: z
      .number()
      .int()
      .min(1024)
      .max(12 * 1024 * 1024)
      .optional(),
  })
  .strict();

export const changeRecordSchema = z.object({
  id: z.string().min(1).max(100),
  changeSetId: z.string().min(1).max(200),
  schema: z.string().min(1).max(255),
  table: z.string().min(1).max(255),
  operation: z.enum(['INSERT', 'UPDATE', 'DELETE']),
  oldPrimaryKey: z.record(z.string(), jsonSafeSchema).nullable(),
  newPrimaryKey: z.record(z.string(), jsonSafeSchema).nullable(),
  before: z.record(z.string(), jsonSafeSchema).nullable(),
  after: z.record(z.string(), jsonSafeSchema).nullable(),
  changedColumns: z.array(z.string().max(255)).max(1000),
  capturedAt: z.string().max(100),
});

export const promotionStepSchema = z.object({
  changeId: z.string().min(1).max(100),
  phase: z.enum(['delete', 'update', 'insert']),
  operation: z.enum(['INSERT', 'UPDATE', 'DELETE']),
  schema: z.string().min(1).max(255),
  table: z.string().min(1).max(255),
  sql: z.string().min(1).max(1_000_000),
  values: z.array(jsonSafeSchema).max(1000),
  valueTypes: z.array(z.string().max(255)).max(1000),
  primaryKey: z.record(z.string(), jsonSafeSchema),
  expectedBefore: z.record(z.string(), jsonSafeSchema).nullable(),
  changedColumns: z.array(z.string().max(255)).max(1000),
});

export const promotionCoverageSchema = z.object({
  executionId: z.string().min(1).max(200),
  kind: z.enum(['insert-values', 'selector', 'insert-select']),
  requirement: z
    .object({
      executionId: z.string().min(1).max(200),
      kind: z.enum(['selector', 'insert-select']),
      sql: z.string().min(1).max(1_000_000),
      schema: z.string().min(1).max(255),
      table: z.string().min(1).max(255),
      lockTables: z.array(z.string().max(600)).max(10_000),
      primaryKey: z.array(z.string().max(255)).max(100),
      primaryKeyTypes: z.array(z.string().max(255)).max(100),
      expectedKeys: z.array(z.string().max(10_000)).max(100_000),
      columns: z.array(z.string().max(255)).max(1000),
      columnTypes: z.array(z.string().max(255)).max(1000),
      expectedRows: z.array(z.string().max(100_000)).max(100_000),
    })
    .optional(),
});

export const promotionPlanSchema = z.object({
  version: z.literal(1),
  id: z.string().min(1).max(200),
  sandboxId: z.string().min(1).max(200),
  createdAt: z.string().max(100),
  expiresAt: z.string().max(100),
  sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  targetFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  targetIdentity: z.string().min(1).max(128),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  steps: z.array(promotionStepSchema).max(10_000),
  coverage: z.array(promotionCoverageSchema).max(10_000),
  blockers: z.array(z.string().max(4000)).max(1000),
  warnings: z.array(z.string().max(4000)).max(1000),
  summary: z.object({
    inserts: z.number().int().min(0),
    updates: z.number().int().min(0),
    deletes: z.number().int().min(0),
    total: z.number().int().min(0),
  }),
  eligible: z.boolean(),
});

const fingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/);

const connectionTestResultSchema = z.object({
  serverVersion: z.string().min(1).max(500),
  currentUser: z.string().min(1).max(500),
  database: z.string().min(1).max(500),
  isSuperuser: z.boolean(),
  sslInUse: z.boolean(),
  tlsStatus: z.enum(['disabled', 'enabled-verified', 'enabled-unverified', 'unknown']),
});

export const columnInfoSchema = z.object({
  name: z.string(),
  dataType: z.string(),
  dataTypeSchema: z.string().optional(),
  nullable: z.boolean(),
  defaultExpression: z.string().optional(),
  identity: z.enum(['none', 'always', 'by-default']),
  generated: z.boolean(),
  generatedExpression: z.string().optional(),
  collationSchema: z.string().optional(),
  collationName: z.string().optional(),
  ordinal: z.number().int(),
});

export const constraintInfoSchema = z.object({
  name: z.string(),
  kind: z.enum(['primary-key', 'unique', 'foreign-key', 'check']),
  definition: z.string(),
  columns: z.array(z.string()),
  referencedSchema: z.string().optional(),
  referencedTable: z.string().optional(),
  referencedColumns: z.array(z.string()).optional(),
  onDelete: z.string().optional(),
  onUpdate: z.string().optional(),
  deferrable: z.boolean(),
  initiallyDeferred: z.boolean(),
});

export const indexInfoSchema = z.object({
  name: z.string(),
  definition: z.string(),
});

export const sequenceInfoSchema = z.object({
  schema: z.string(),
  name: z.string(),
  dataType: z.string(),
  start: z.string(),
  increment: z.string(),
  minValue: z.string(),
  maxValue: z.string(),
  cache: z.string(),
  cycle: z.boolean(),
  lastValue: z.string().optional(),
  isCalled: z.boolean().optional(),
  ownedBySchema: z.string().optional(),
  ownedByTable: z.string().optional(),
  ownedByColumn: z.string().optional(),
});

export const triggerInfoSchema = z.object({
  name: z.string(),
  definition: z.string(),
  enabled: z.enum(['origin', 'disabled', 'replica', 'always']),
  functionSchema: z.string(),
  functionName: z.string(),
  isSequelFlowCapture: z.boolean(),
});

export const ruleInfoSchema = z.object({
  name: z.string(),
  definition: z.string(),
});

export const policyInfoSchema = z.object({
  name: z.string(),
  command: z.string(),
  permissive: z.boolean(),
  roles: z.array(z.string()),
  usingExpression: z.string().optional(),
  checkExpression: z.string().optional(),
});

export const relationInfoSchema = z.object({
  schema: z.string(),
  name: z.string(),
  kind: z.enum(['view', 'materialized-view', 'partitioned-table', 'foreign-table', 'other']),
  definition: z.string().optional(),
  partitionKey: z.string().optional(),
});

export const compositeAttributeInfoSchema = z.object({
  name: z.string(),
  dataType: z.string(),
  dataTypeSchema: z.string().optional(),
  collationSchema: z.string().optional(),
  collationName: z.string().optional(),
});

export const domainConstraintInfoSchema = z.object({
  name: z.string(),
  definition: z.string(),
});

export const userTypeInfoSchema = z.object({
  schema: z.string(),
  name: z.string(),
  kind: z.enum(['enum', 'domain', 'composite', 'range', 'other']),
  enumLabels: z.array(z.string()),
  domainBase: z.string().optional(),
  domainBaseSchema: z.string().optional(),
  collationSchema: z.string().optional(),
  collationName: z.string().optional(),
  notNull: z.boolean(),
  defaultExpression: z.string().optional(),
  compositeAttributes: z.array(compositeAttributeInfoSchema).optional(),
  domainConstraints: z.array(domainConstraintInfoSchema).optional(),
});

export const functionInfoSchema = z.object({
  schema: z.string(),
  name: z.string(),
  identityArguments: z.string(),
  kind: z.string(),
  securityDefiner: z.boolean(),
  sourceHash: z.string(),
});

export const extensionInfoSchema = z.object({
  name: z.string(),
  version: z.string(),
});

export const otherObjectInfoSchema = z.object({
  kind: z.string(),
  name: z.string(),
});

export const incomingCascadeSchema = z.object({
  schema: z.string(),
  table: z.string(),
  constraint: z.string(),
  onDelete: z.string(),
  onUpdate: z.string(),
});

export const tableInfoSchema = z.object({
  schema: z.string(),
  name: z.string(),
  columns: z.array(columnInfoSchema),
  constraints: z.array(constraintInfoSchema),
  indexes: z.array(indexInfoSchema),
  primaryKey: z.array(z.string()),
  rowSecurityEnabled: z.boolean(),
  rowSecurityForced: z.boolean(),
  triggers: z.array(triggerInfoSchema),
  rules: z.array(ruleInfoSchema),
  policies: z.array(policyInfoSchema),
  userTriggerCount: z.number().int().min(0),
  userRuleCount: z.number().int().min(0),
  isPartition: z.boolean(),
  partitionBound: z.string().optional(),
  parentTables: z.array(z.string()),
  incomingCascades: z.array(incomingCascadeSchema),
});

export const schemaSnapshotInfoSchema = z.object({
  schemas: z.array(z.string()),
  tables: z.array(tableInfoSchema),
  sequences: z.array(sequenceInfoSchema),
  extensionNames: z.array(z.string()),
  extensions: z.array(extensionInfoSchema),
  userTypes: z.array(userTypeInfoSchema),
  functions: z.array(functionInfoSchema),
  relations: z.array(relationInfoSchema),
  otherObjects: z.array(otherObjectInfoSchema),
  unsupported: z.array(z.string()),
  fingerprint: fingerprintSchema,
});

export const sandboxExecutionResultSchema = z.object({
  id: z.string().min(1),
  contextId: z.string(),
  statementType: z.string(),
  columns: z.array(
    z.object({
      name: z.string(),
      dataTypeID: z.number().int().min(0).optional(),
    }),
  ),
  rows: z.array(z.record(z.string(), jsonSafeSchema)),
  rowCount: z.number().int().min(0),
  command: z.string().optional(),
  durationMs: z.number().int().min(0),
  truncated: z.boolean(),
  limitReached: z.boolean(),
  changeSetId: z.string().optional(),
  changes: z.array(changeRecordSchema),
  changeSummary: z.object({
    inserts: z.number().int().min(0),
    updates: z.number().int().min(0),
    deletes: z.number().int().min(0),
    total: z.number().int().min(0),
    truncated: z.boolean(),
  }),
  changesTruncated: z.boolean(),
  schemaFingerprintBefore: z.string().optional(),
  schemaFingerprintAfter: z.string().optional(),
  schemaChanged: z.boolean(),
  warnings: z.array(z.string()),
});

const sandboxRefreshResultSchema = z.object({
  fingerprint: z.string().min(1),
  tables: z.array(tableInfoSchema),
});

const sandboxSnapshotSchema = z.object({
  id: z.string().min(1),
  capturedAt: z.string().min(1),
  dataMode: z.enum(['none', 'selected', 'all']),
  rowCount: z.number().int().min(0),
  partial: z.boolean(),
  partialReasons: z.array(z.string()),
});

const promotionSummarySchema = z.object({
  inserts: z.number().int().min(0),
  updates: z.number().int().min(0),
  deletes: z.number().int().min(0),
  total: z.number().int().min(0),
});

const promotionApplyResultSchema = z.object({
  applied: promotionSummarySchema,
  targetFingerprintBefore: fingerprintSchema,
  targetFingerprintAfter: fingerprintSchema,
  durationMs: z.number().int().min(0),
  warnings: z.array(z.string()),
  commitOutcome: z.literal('committed'),
  /** Target transaction id; used to resolve an uncertain commit via status. */
  xid: z.string().min(1).max(32).optional(),
  /** False when the promotion committed but the local ledger write failed. */
  ledgerRecorded: z.boolean().optional(),
  sequenceAdjustments: z.array(
    z.object({
      schema: z.string(),
      sequence: z.string(),
      value: z.string(),
    }),
  ),
});

const promotionStatusResultSchema = z.object({
  planId: z.string().min(1).max(200),
  status: z.enum([
    'pending',
    'committed',
    'aborted',
    'unknown',
    'resolved-committed',
    'resolved-aborted',
    'not-found',
  ]),
  /** True only when the target transaction log confirmed the outcome. */
  resolvedAgainstTarget: z.boolean(),
  xid: z.string().max(32).optional(),
  targetIdentity: z.string().max(128).optional(),
  sandboxId: z.string().max(200).optional(),
  startedAt: z.string().max(100).optional(),
  updatedAt: z.string().max(100).optional(),
  finishedAt: z.string().max(100).optional(),
  resolvedAt: z.string().max(100).optional(),
  errorCode: z.string().max(100).optional(),
  summary: promotionSummarySchema.optional(),
  message: z.string().max(2000),
});

export const historyEventKindSchema = z.enum([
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
]);

const historyEventSchema = z.object({
  id: z.string().min(1).max(100),
  kind: historyEventKindSchema,
  at: z.string().max(100),
  /** Envelope schema version. Missing means the Milestone 15 envelope. */
  v: z.number().int().min(1).max(2).optional(),
  sandboxId: z.string().max(200).optional(),
  planId: z.string().max(200).optional(),
  executionId: z.string().max(200).optional(),
  contextId: z.string().max(200).optional(),
  targetIdentity: z.string().max(128).optional(),
  data: z.record(z.string(), jsonSafeSchema),
});

const historyDiagnosticsSchema = z.object({
  droppedEvents: z.number().int().min(0),
  corruptArchives: z.number().int().min(0),
  prunedEvents: z.number().int().min(0),
  lastError: z.string().max(200).optional(),
});

const historyListResultSchema = z.object({
  events: z.array(historyEventSchema),
  hasMore: z.boolean(),
  nextCursor: z.string().max(512).optional(),
  /** The cursor's anchor was pruned; restart from the newest events. */
  staleCursor: z.boolean(),
  totalEvents: z.number().int().min(0),
  scanned: z.number().int().min(0),
  retentionDays: z.number().int().min(0),
  storeImages: z.boolean(),
  oldestEventAt: z.string().max(100).optional(),
  newestEventAt: z.string().max(100).optional(),
  diagnostics: historyDiagnosticsSchema,
});

const historyExportResultSchema = z.object({
  exportedAt: z.string().max(100),
  retentionDays: z.number().int().min(0),
  storeImages: z.boolean(),
  totalEvents: z.number().int().min(0),
  events: z.array(historyEventSchema),
  truncated: z.boolean(),
  promotions: z.array(
    z.object({
      planId: z.string().max(200),
      planDigest: z.string().max(128),
      targetIdentity: z.string().max(128),
      sandboxId: z.string().max(200),
      status: z.enum(['pending', 'committed', 'aborted', 'unknown']),
      attempts: z.number().int().min(0),
      resolvedAgainstTarget: z.boolean(),
      startedAt: z.string().max(100),
      updatedAt: z.string().max(100),
      xid: z.string().max(32).optional(),
      finishedAt: z.string().max(100).optional(),
      resolvedAt: z.string().max(100).optional(),
      errorCode: z.string().max(100).optional(),
      summary: promotionSummarySchema,
    }),
  ),
  diagnostics: historyDiagnosticsSchema,
});

/**
 * The contract every successful method result must satisfy. The agent and the
 * extension share one protocol; a response that does not match the declared
 * shape is rejected instead of being cast and rendered by the webview. Schemas
 * do not reject unknown extra fields, so an additive agent change stays
 * forward-compatible.
 */
export const methodResultSchemas = {
  hello: z.object({
    protocolVersion: z.number().int().min(1),
    agentVersion: z.string().min(1),
    nodeVersion: z.string().min(1),
    features: z.object({
      sandbox: z.string().min(1),
      dockerSandbox: z.boolean(),
      promotion: z.array(z.string()),
      provider: sandboxProviderDescriptorSchema,
    }),
  }),
  'connection.test': connectionTestResultSchema,
  'connection.open': connectionTestResultSchema.extend({
    readOnly: z.boolean(),
    /** Present only when the audit journal could not record the open. */
    warnings: z.array(z.string()).optional(),
  }),
  'connection.close': z.object({
    closed: z.literal(true),
    warnings: z.array(z.string()).optional(),
  }),
  'schema.introspect': schemaSnapshotInfoSchema,
  'sandbox.create': z.object({
    sandboxId: z.string().min(1),
    fingerprint: z.string().min(1),
    schemaMatchesSource: z.boolean(),
    warnings: z.array(z.string()),
    tables: z.array(tableInfoSchema),
    provider: sandboxProviderDescriptorSchema,
    source: z.object({
      database: z.string().min(1),
      version: z.string().min(1),
      fingerprint: fingerprintSchema,
    }),
    snapshot: sandboxSnapshotSchema,
    includedDataTables: z.array(z.string()),
  }),
  'sandbox.execute': sandboxExecutionResultSchema,
  'sandbox.refresh': sandboxRefreshResultSchema,
  'sandbox.reset': z.object({
    sandboxId: z.string().min(1),
    fingerprint: z.string().min(1),
    schemaMatchesSource: z.boolean(),
    warnings: z.array(z.string()),
    tables: z.array(tableInfoSchema),
    provider: sandboxProviderDescriptorSchema,
  }),
  'sandbox.destroy': z.object({
    destroyed: z.literal(true),
    warnings: z.array(z.string()).optional(),
  }),
  'promotion.plan': promotionPlanSchema,
  'promotion.apply': promotionApplyResultSchema,
  'promotion.status': promotionStatusResultSchema,
  'history.export': historyExportResultSchema,
  'history.list': historyListResultSchema,
  cancel: z.object({
    cancelled: z.boolean(),
    sandboxId: z.string().optional(),
  }),
  shutdown: z.object({ shutdown: z.literal(true) }),
} as const;

export interface MethodValidation {
  readonly ok: boolean;
  readonly path?: string;
  readonly message?: string;
}

/**
 * Every method the protocol declares a response contract for. Using the result
 * map as the source of truth means a method cannot be typed without a result
 * shape; `methodSchemas` below is checked against this set.
 */
export type MethodName = keyof typeof methodResultSchemas;

/** The validated result type for a method. */
export type MethodResult<M extends MethodName> = z.infer<(typeof methodResultSchemas)[M]>;

/**
 * Validate a successful result for a known method. Unknown methods are
 * reported as valid here because the agent already rejects unknown methods;
 * this helper only enforces the declared response contract.
 */
export function validateMethodResult(method: string, result: unknown): MethodValidation {
  const schemas = methodResultSchemas as Record<string, z.ZodType>;
  const schema = schemas[method];
  if (!schema) return { ok: true };
  const parsed = schema.safeParse(result);
  if (parsed.success) return { ok: true };
  const issue = parsed.error.issues[0];
  return {
    ok: false,
    path: issue?.path.join('.') ?? '',
    message: issue?.message ?? 'The response did not match the method contract.',
  };
}

export const methodSchemas = {
  hello: z.object({ protocolVersion: z.number().int().min(1).max(100) }).strict(),
  'connection.test': z
    .object({ config: connectionConfigSchema, password: passwordSchema })
    .strict(),
  'connection.open': z
    .object({
      connectionId: idSchema,
      purpose: z.enum(['source', 'target']),
      config: connectionConfigSchema,
      password: passwordSchema,
    })
    .strict(),
  'connection.close': z.object({ connectionId: idSchema }).strict(),
  'schema.introspect': z.object({ connectionId: idSchema }).strict(),
  'sandbox.create': z
    .object({
      sandboxId: idSchema,
      sourceConnectionId: idSchema,
      options: snapshotOptionsSchema,
      limits: sandboxLimitsSchema.optional(),
    })
    .strict(),
  'sandbox.execute': z
    .object({
      sandboxId: idSchema,
      contextId: idSchema,
      sql: z.string().min(1).max(1_000_000),
      params: z.array(jsonSafeSchema).max(100).optional(),
      explicitRun: z.boolean().optional(),
      limits: sandboxLimitsSchema.optional(),
    })
    .strict(),
  'sandbox.refresh': z.object({ sandboxId: idSchema }).strict(),
  'sandbox.reset': z.object({ sandboxId: idSchema }).strict(),
  'sandbox.destroy': z.object({ sandboxId: idSchema }).strict(),
  'promotion.plan': z
    .object({
      sandboxId: idSchema,
      targetConnectionId: idSchema,
      executionIds: z.array(idSchema).min(1).max(500),
    })
    .strict(),
  'promotion.apply': z
    .object({
      sandboxId: idSchema,
      targetConnectionId: idSchema,
      planId: idSchema,
    })
    .strict(),
  'promotion.status': z
    .object({
      planId: idSchema,
      targetConnectionId: idSchema.optional(),
    })
    .strict(),
  'history.export': z
    .object({
      limit: z.number().int().min(1).max(50_000).optional(),
    })
    .strict(),
  'history.list': z
    .object({
      limit: z.number().int().min(1).max(100).optional(),
      cursor: z.string().min(1).max(512).optional(),
      kinds: z.array(historyEventKindSchema).min(1).max(15).optional(),
      from: historyDaySchema.optional(),
      to: historyDaySchema.optional(),
      contextId: z.string().min(1).max(200).optional(),
      planId: z.string().min(1).max(200).optional(),
    })
    .strict()
    .refine((value) => !value.from || !value.to || value.from <= value.to, {
      message: 'The start of the date range must not be after its end.',
      path: ['from'],
    }),
  cancel: z.object({ requestId: idSchema }).strict(),
  shutdown: z.object({}).strict(),
} as const satisfies Record<MethodName, z.ZodTypeAny>;

export type MethodParams<M extends MethodName> = z.infer<(typeof methodSchemas)[M]>;

/**
 * Validate a request before it crosses the process boundary. The agent remains
 * the authority; this is an early, local failure so a controller bug cannot
 * reach the agent with a shape the protocol never declared. Unknown methods are
 * reported as valid because the agent owns the method table and rejects them.
 * The error deliberately reports only the method and failing path, never the
 * params, which may contain a password.
 */
export function validateMethodParams(method: string, params: unknown): MethodValidation {
  const schemas = methodSchemas as Record<string, z.ZodType>;
  const schema = schemas[method];
  if (!schema) return { ok: true };
  const parsed = schema.safeParse(params);
  if (parsed.success) return { ok: true };
  const issue = parsed.error.issues[0];
  return {
    ok: false,
    path: issue?.path.join('.') ?? '',
    message: issue?.message ?? 'The request did not match the method contract.',
  };
}

export const requestEnvelopeSchema = z.object({
  v: z.literal(AGENT_PROTOCOL_VERSION),
  id: z.string().min(1).max(200),
  method: z.string().min(1).max(100),
  params: z.unknown(),
});

export const responseEnvelopeSchema = z.union([
  z.object({
    v: z.literal(AGENT_PROTOCOL_VERSION),
    id: z.string(),
    type: z.literal('response'),
    ok: z.literal(true),
    result: z.unknown(),
  }),
  z.object({
    v: z.literal(AGENT_PROTOCOL_VERSION),
    id: z.string(),
    type: z.literal('response'),
    ok: z.literal(false),
    error: z.object({
      code: z.string(),
      message: z.string(),
      details: z.unknown().optional(),
    }),
  }),
  z.object({
    v: z.literal(AGENT_PROTOCOL_VERSION),
    type: z.literal('event'),
    event: z.string(),
    data: z.unknown(),
  }),
]);

export type RequestEnvelope = z.infer<typeof requestEnvelopeSchema>;
export type ResponseEnvelope = z.infer<typeof responseEnvelopeSchema>;

export interface AgentErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
}

export class AgentError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AgentError';
  }
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
