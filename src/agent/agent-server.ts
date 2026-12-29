import { z } from 'zod';
import type { ChangeRecord, SandboxExecutionResult } from '../core/changes/types';
import type { SnapshotArtifact } from './sandbox/snapshot';
import { buildSnapshot } from './sandbox/snapshot';
import type { SandboxLimits } from './sandbox/sandbox-database';
import {
  AGENT_PROTOCOL_VERSION,
  AgentError,
  methodSchemas,
  requestEnvelopeSchema,
  type MethodParams,
  type MethodName,
} from '../protocol/agent';
import { introspectSchema } from './postgres/introspect';
import { analyzeSql } from '../core/policy/analyze';
import { PostgresSqlParser } from '../core/sql/parser';
import { ConnectionManager, connectionIdentity, type OpenConnection } from './connections';
import { SandboxWorkerError } from './sandbox/sandbox-worker-client';
import type { SandboxProvider, SandboxSession } from './sandbox/provider';
import { PgliteSandboxProvider, SandboxProviderError } from './sandbox/provider';
import { DockerPostgresSandboxProvider } from './sandbox/docker-provider';
import { buildPromotionPlan } from './promotion/plan';
import { applyPromotion, PromotionError } from './promotion/apply';
import {
  deriveCoverage,
  normalizeStatement,
  verifyCoverage,
  type CapturedStatement,
  type CoverageEntry,
} from './promotion/coverage';
import type { PromotionPlan } from './promotion/types';
import {
  FilePromotionLedger,
  PromotionLedgerError,
  defaultLedgerPath,
  resolveEntryStatus,
  type LedgerResolution,
  type PromotionLedgerEntry,
} from './promotion/ledger';
import {
  HistoryLog,
  HistoryQueryError,
  connectionClosedEvent,
  connectionFailedEvent,
  connectionOpenedEvent,
  defaultHistoryPath,
  historyRetentionDaysFromEnv,
  historyStoreImagesFromEnv,
  planAppliedEvent,
  planBlockedEvent,
  planCreatedEvent,
  planExpiredEvent,
  planRejectedEvent,
  sandboxCreatedEvent,
  sandboxDestroyedEvent,
  sandboxFailedEvent,
  sandboxResetEvent,
  statementExecutedEvent,
  statementFailedEvent,
  statementRejectedEvent,
} from './history';

const AGENT_VERSION = '0.1.0';
const MAX_STORED_EXECUTIONS = 100;
const MAX_STORED_CHANGES = 50_000;

interface StoredExecution {
  readonly id: string;
  readonly changeSetId: string;
  readonly changes: readonly ChangeRecord[];
  readonly executionPromotable: boolean;
  readonly truncated: boolean;
  readonly schemaChanged: boolean;
  readonly createdAt: string;
  /** The parsed statement this change set came from, retained in memory only. */
  readonly statement: CapturedStatement;
}

interface SandboxRecord {
  readonly artifact: SnapshotArtifact;
  readonly provider: SandboxProvider;
  readonly session: SandboxSession;
  readonly createdAt: string;
  readonly limits?: Partial<SandboxLimits>;
  readonly executions: Map<string, StoredExecution>;
  storedChanges: number;
}

interface StoredPlan {
  readonly plan: PromotionPlan;
  readonly sandboxId: string;
  readonly targetConnectionId: string;
  readonly executionIds: readonly string[];
}

export interface AgentServerOptions {
  readonly workerPath: string;
  /**
   * Durable promotion ledger path. Defaults to SEQUELFLOW_LEDGER_PATH, then
   * SEQUELFLOW_STATE_DIR, then ~/.sequelflow/promotion-ledger.jsonl.
   */
  readonly ledgerPath?: string;
  /** Review history path; defaults to a sibling of the ledger. */
  readonly historyPath?: string;
  /** Days of review history to keep. 0 keeps everything. Default 90. */
  readonly historyRetentionDays?: number;
  /** Record captured before/after row values in the history. Default false. */
  readonly historyStoreImages?: boolean;
  /**
   * Plan lifetime. Exposed so a test can prove the expiry path without waiting
   * for the 15 minute default.
   */
  readonly planTtlMs?: number;
}

export interface AgentResponse {
  readonly result?: unknown;
  readonly shutdown?: boolean;
}

export class AgentServer {
  private readonly connections = new ConnectionManager();
  private readonly sandboxes = new Map<string, SandboxRecord>();
  private readonly plans = new Map<string, StoredPlan>();
  private readonly appliedPlans = new Set<string>();
  private readonly uncertainPlans = new Set<string>();
  private readonly activeRequests = new Map<string, string>();
  private readonly parser = new PostgresSqlParser();
  private readonly ledger: FilePromotionLedger;
  private readonly history: HistoryLog;
  private readonly options: AgentServerOptions;
  private readonly sandboxProviderInstance: SandboxProvider;

  constructor(options: AgentServerOptions) {
    this.options = options;
    const ledgerPath = options.ledgerPath ?? defaultLedgerPath();
    this.ledger = new FilePromotionLedger({ path: ledgerPath });
    this.history = new HistoryLog({
      path: options.historyPath ?? defaultHistoryPath(ledgerPath),
      retentionDays: options.historyRetentionDays ?? historyRetentionDaysFromEnv(),
      storeImages: options.historyStoreImages ?? historyStoreImagesFromEnv(),
    });
    this.sandboxProviderInstance = createSandboxProvider(options.workerPath);
  }

  async handle(raw: unknown): Promise<AgentResponse> {
    const envelope = requestEnvelopeSchema.safeParse(raw);
    if (!envelope.success) {
      throw new AgentError('INVALID_ENVELOPE', 'The agent request envelope is not valid.', {
        issues: envelope.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      });
    }
    const { id, method, params } = envelope.data;
    const schema = methodSchemas[method as MethodName];
    if (!schema) {
      throw new AgentError('UNKNOWN_METHOD', `Unknown agent method: ${method}`);
    }
    const parsed = schema.safeParse(params);
    if (!parsed.success) {
      throw new AgentError('INVALID_REQUEST', `Invalid parameters for ${method}.`, {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      });
    }
    return this.dispatch(method as MethodName, parsed.data, id);
  }

  private async dispatch<M extends MethodName>(
    method: M,
    params: MethodParams<M>,
    requestId: string,
  ): Promise<AgentResponse> {
    switch (method) {
      case 'hello': {
        const p = params as MethodParams<'hello'>;
        if (p.protocolVersion !== AGENT_PROTOCOL_VERSION) {
          throw new AgentError(
            'PROTOCOL_MISMATCH',
            `This extension speaks protocol ${p.protocolVersion}, but the agent speaks ${AGENT_PROTOCOL_VERSION}. Update the extension and retry.`,
          );
        }
        const descriptor = this.sandboxProvider().describe();
        return {
          result: {
            protocolVersion: AGENT_PROTOCOL_VERSION,
            agentVersion: AGENT_VERSION,
            nodeVersion: process.version,
            features: {
              sandbox: descriptor.kind,
              dockerSandbox: descriptor.kind === 'docker-postgres',
              promotion: ['INSERT', 'UPDATE', 'DELETE'],
              provider: descriptor,
            },
          },
        };
      }
      case 'connection.test': {
        const p = params as MethodParams<'connection.test'>;
        const started = Date.now();
        try {
          return { result: await this.connections.test(p.config, p.password) };
        } catch (error) {
          // Only identifiers and a status code: driver messages can contain
          // endpoint detail and are never journaled.
          await this.history.record(
            connectionFailedEvent({
              purpose: 'test',
              host: p.config.host,
              port: p.config.port,
              database: p.config.database,
              stage: 'test',
              code: errorCodeOf(error),
              durationMs: Date.now() - started,
            }),
          );
          throw error;
        }
      }
      case 'connection.open': {
        const p = params as MethodParams<'connection.open'>;
        const started = Date.now();
        try {
          const result = await this.connections.open(
            p.connectionId,
            p.purpose,
            p.config,
            p.password,
          );
          const historyWarning = await this.history.record(
            connectionOpenedEvent({
              connectionId: p.connectionId,
              purpose: p.purpose,
              host: p.config.host,
              port: p.config.port,
              database: p.config.database,
              serverVersion: result.serverVersion,
              readOnly: result.readOnly,
              tlsInUse: result.sslInUse,
            }),
          );
          return {
            result: historyWarning ? { ...result, warnings: [historyWarning] } : result,
          };
        } catch (error) {
          await this.history.record(
            connectionFailedEvent({
              connectionId: p.connectionId,
              purpose: p.purpose,
              host: p.config.host,
              port: p.config.port,
              database: p.config.database,
              stage: 'open',
              code: errorCodeOf(error),
              durationMs: Date.now() - started,
            }),
          );
          throw error;
        }
      }
      case 'connection.close': {
        const p = params as MethodParams<'connection.close'>;
        const connection = this.connections.find(p.connectionId);
        if (!connection) {
          await this.connections.close(p.connectionId);
          return { result: { closed: true } };
        }
        const started = Date.now();
        try {
          await this.connections.close(p.connectionId);
        } catch (error) {
          await this.history.record(
            connectionFailedEvent({
              connectionId: p.connectionId,
              purpose: connection.purpose,
              host: connection.config.host,
              port: connection.config.port,
              database: connection.config.database,
              stage: 'close',
              code: errorCodeOf(error),
              durationMs: Date.now() - started,
            }),
          );
          throw error;
        }
        const historyWarning = await this.history.record(
          connectionClosedEvent({
            connectionId: connection.id,
            purpose: connection.purpose,
            host: connection.config.host,
            database: connection.config.database,
            durationMs: Math.max(0, started - Date.parse(connection.openedAt)),
          }),
        );
        return {
          result: historyWarning ? { closed: true, warnings: [historyWarning] } : { closed: true },
        };
      }
      case 'schema.introspect': {
        const p = params as MethodParams<'schema.introspect'>;
        const connection = this.connections.get(p.connectionId);
        return { result: await introspectSchema(connection.executor) };
      }
      case 'sandbox.create': {
        const p = params as MethodParams<'sandbox.create'>;
        return { result: await this.createSandbox(p) };
      }
      case 'sandbox.execute': {
        const p = params as MethodParams<'sandbox.execute'>;
        return { result: await this.executeInSandbox(p, requestId) };
      }
      case 'sandbox.refresh': {
        const p = params as MethodParams<'sandbox.refresh'>;
        const sandbox = this.requireSandbox(p.sandboxId);
        const result = await sandbox.session.refresh();
        return { result };
      }
      case 'sandbox.reset': {
        const p = params as MethodParams<'sandbox.reset'>;
        return { result: await this.resetSandbox(p.sandboxId) };
      }
      case 'sandbox.destroy': {
        const p = params as MethodParams<'sandbox.destroy'>;
        const historyWarning = await this.destroySandbox(p.sandboxId);
        return {
          result: historyWarning
            ? { destroyed: true, warnings: [historyWarning] }
            : { destroyed: true },
        };
      }
      case 'promotion.plan': {
        const p = params as MethodParams<'promotion.plan'>;
        return { result: await this.planPromotion(p) };
      }
      case 'promotion.apply': {
        const p = params as MethodParams<'promotion.apply'>;
        return { result: await this.applyStoredPlan(p) };
      }
      case 'promotion.status': {
        const p = params as MethodParams<'promotion.status'>;
        return { result: await this.promotionStatus(p) };
      }
      case 'history.export': {
        const p = params as MethodParams<'history.export'>;
        return { result: await this.exportHistory(p) };
      }
      case 'history.list': {
        const p = params as MethodParams<'history.list'>;
        return { result: await this.listHistory(p) };
      }
      case 'cancel': {
        const p = params as MethodParams<'cancel'>;
        return { result: await this.cancelRequest(p.requestId) };
      }
      case 'shutdown': {
        await this.dispose();
        return { result: { shutdown: true }, shutdown: true };
      }
      default: {
        throw new AgentError('UNKNOWN_METHOD', `Unknown agent method: ${String(method)}`);
      }
    }
  }

  private async createSandbox(p: MethodParams<'sandbox.create'>): Promise<unknown> {
    if (this.sandboxes.has(p.sandboxId)) {
      throw new AgentError('SANDBOX_EXISTS', 'That sandbox already exists.');
    }
    const source = this.connections.requirePurpose(p.sourceConnectionId, 'source');
    const provider = this.sandboxProvider();
    const started = Date.now();
    let artifact: SnapshotArtifact;
    try {
      artifact = await buildSnapshot(
        source.executor,
        {
          dataMode: p.options.dataMode,
          tables: p.options.tables,
          acknowledgeFullData: p.options.acknowledgeFullData,
          maxRows: p.options.maxRows,
          maxBytes: p.options.maxBytes,
        },
        {
          database: source.config.database,
          version: source.serverVersion,
        },
      );
    } catch (error) {
      await this.history.record(
        sandboxFailedEvent({
          sandboxId: p.sandboxId,
          provider: provider.describe().kind,
          ...(provider.describe().engine ? { engine: provider.describe().engine } : {}),
          stage: 'snapshot',
          dataMode: p.options.dataMode,
          code: 'SNAPSHOT_FAILED',
          durationMs: Date.now() - started,
        }),
      );
      throw new AgentError('SNAPSHOT_FAILED', errorMessage(error));
    }
    let session: SandboxSession | undefined;
    try {
      session = await provider.provision(artifact, p.limits);
      const record: SandboxRecord = {
        artifact,
        provider,
        session,
        createdAt: new Date().toISOString(),
        limits: p.limits,
        executions: new Map(),
        storedChanges: 0,
      };
      this.sandboxes.set(p.sandboxId, record);
      const historyWarning = await this.history.record(
        sandboxCreatedEvent({
          sandboxId: p.sandboxId,
          provider: session.descriptor,
          fingerprint: session.fingerprint,
          sourceFingerprint: artifact.source.fingerprint,
          partial: artifact.partial,
          partialReasons: artifact.partialReasons,
          rowCount: artifact.rowCount,
          tableCount: session.tables.length,
          dataMode: artifact.dataMode,
        }),
      );
      return {
        sandboxId: p.sandboxId,
        fingerprint: session.fingerprint,
        schemaMatchesSource: session.schemaMatchesSource,
        warnings: historyWarning ? [...session.warnings, historyWarning] : session.warnings,
        tables: session.tables,
        provider: session.descriptor,
        source: {
          database: artifact.source.database,
          version: artifact.source.version,
          fingerprint: artifact.source.fingerprint,
        },
        snapshot: {
          id: artifact.id,
          capturedAt: artifact.capturedAt,
          dataMode: artifact.dataMode,
          rowCount: artifact.rowCount,
          partial: artifact.partial,
          partialReasons: [...artifact.partialReasons],
        },
        includedDataTables: artifact.includedDataTables,
      };
    } catch (error) {
      // Cleanup failure must not hide the provisioning failure that caused it,
      // nor prevent the failure event from being journaled.
      try {
        await session?.close();
      } catch {
        // The original error is the one the caller needs.
      }
      const mapped = mapError(error);
      await this.history.record(
        sandboxFailedEvent({
          sandboxId: p.sandboxId,
          provider: provider.describe().kind,
          ...(provider.describe().engine ? { engine: provider.describe().engine } : {}),
          stage: 'provision',
          dataMode: p.options.dataMode,
          code: mapped.code,
          durationMs: Date.now() - started,
        }),
      );
      throw mapped;
    }
  }

  private async executeInSandbox(
    p: MethodParams<'sandbox.execute'>,
    requestId: string,
  ): Promise<SandboxExecutionResult> {
    const sandbox = this.requireSandbox(p.sandboxId);
    const started = Date.now();
    // Rejected and failed statements are journaled without SQL text: only a
    // fingerprint, its length, the stage and bounded reason codes.
    const base = {
      sandboxId: p.sandboxId,
      contextId: p.contextId,
      sql: p.sql,
    };
    this.activeRequests.set(requestId, p.sandboxId);
    try {
      let analysis: Awaited<ReturnType<typeof analyzeSql>>;
      try {
        analysis = await analyzeSql(this.parser, p.sql);
      } catch (error) {
        await this.history.record(
          statementRejectedEvent({
            ...base,
            stage: 'parse',
            code: errorCodeOf(error),
            durationMs: Date.now() - started,
          }),
        );
        throw error;
      }
      const only = analysis.statements.length === 1 ? analysis.statements[0] : undefined;
      const classified = only
        ? {
            statementType: only.nodeType,
            risk: only.policy.risk,
            category: only.policy.category,
          }
        : {};
      if (!analysis.execution.eligible) {
        const parseFailure = analysis.issue !== undefined;
        await this.history.record(
          statementRejectedEvent({
            ...base,
            ...classified,
            stage: parseFailure ? 'parse' : 'policy',
            code: parseFailure ? 'PARSE_FAILED' : 'POLICY_BLOCKED',
            codes: analysis.statements.flatMap((statement) =>
              statement.policy.sandboxBlockers.map((blocker) => blocker.code),
            ),
            durationMs: Date.now() - started,
          }),
        );
        throw new AgentError(
          'POLICY_BLOCKED',
          analysis.execution.reason || 'The SQL policy blocks this statement.',
          analysis.statements.flatMap((statement) => statement.policy.sandboxBlockers),
        );
      }
      if (analysis.statements.length !== 1) {
        await this.history.record(
          statementRejectedEvent({
            ...base,
            ...classified,
            stage: 'policy',
            code: 'MULTIPLE_STATEMENTS',
            durationMs: Date.now() - started,
          }),
        );
        throw new AgentError(
          'MULTIPLE_STATEMENTS',
          'Run exactly one statement at a time in the sandbox so each change set can be reviewed.',
        );
      }
      const statement = analysis.statements[0];
      if (!statement) {
        await this.history.record(
          statementRejectedEvent({
            ...base,
            stage: 'policy',
            code: 'NO_STATEMENT',
            durationMs: Date.now() - started,
          }),
        );
        throw new AgentError('NO_STATEMENT', 'There is no statement to execute.');
      }
      const policy = statement.policy;
      const readOnly = policy.category === 'read';
      if (!readOnly && p.explicitRun !== true) {
        await this.history.record(
          statementRejectedEvent({
            ...base,
            ...classified,
            stage: 'policy',
            code: 'EXPLICIT_RUN_REQUIRED',
            durationMs: Date.now() - started,
          }),
        );
        throw new AgentError(
          'EXPLICIT_RUN_REQUIRED',
          'Writes require an explicit Run in Sandbox confirmation.',
        );
      }
      const schemaMutation =
        policy.category === 'schema-mutation' ||
        (policy.category === 'destructive' &&
          !['InsertStmt', 'UpdateStmt', 'DeleteStmt'].includes(statement.nodeType));

      let result: SandboxExecutionResult;
      const executeStarted = Date.now();
      try {
        result = await sandbox.session.execute({
          contextId: p.contextId,
          sql: p.sql,
          params: p.params ?? [],
          statementType: statement.nodeType,
          readOnly,
          schemaMutation,
          limits: p.limits,
        });
      } catch (error) {
        await this.history.record(
          statementFailedEvent({
            ...base,
            statementType: statement.nodeType,
            risk: policy.risk,
            category: policy.category,
            stage: statementFailureStage(error),
            code: errorCodeOf(error),
            durationMs: Date.now() - executeStarted,
          }),
        );
        throw error;
      }

      let retained = true;
      if (result.changes.length > 0) {
        retained = this.rememberExecution(sandbox, result, policy.allowedForPromotion, {
          sql: p.sql,
          normalizedSql: normalizeStatement(statement.ast, statement.text),
          ast: statement.ast,
        });
      }
      const historyWarning = await this.history.record(
        statementExecutedEvent(
          {
            sandboxId: p.sandboxId,
            executionId: result.id,
            sql: p.sql,
            statementType: statement.nodeType,
            risk: policy.risk,
            category: policy.category,
            readOnly,
            changeCount: result.changes.length,
            truncated: result.changesTruncated,
            schemaChanged: result.schemaChanged,
            retained,
            durationMs: result.durationMs,
            images: result.changes,
          },
          { storeImages: this.history.imagesEnabled },
        ),
      );
      if (!retained) {
        return {
          ...result,
          warnings: [
            ...result.warnings,
            'This change set was too large to retain for promotion. Promote smaller batches.',
            ...(historyWarning ? [historyWarning] : []),
          ],
        };
      }
      return historyWarning
        ? { ...result, warnings: [...result.warnings, historyWarning] }
        : result;
    } finally {
      this.activeRequests.delete(requestId);
    }
  }

  private rememberExecution(
    sandbox: SandboxRecord,
    result: SandboxExecutionResult,
    executionPromotable: boolean,
    statement: CapturedStatement,
  ): boolean {
    while (
      sandbox.executions.size >= MAX_STORED_EXECUTIONS ||
      sandbox.storedChanges + result.changes.length > MAX_STORED_CHANGES
    ) {
      const oldest = sandbox.executions.keys().next().value as string | undefined;
      if (!oldest) break;
      const removed = sandbox.executions.get(oldest);
      sandbox.executions.delete(oldest);
      sandbox.storedChanges -= removed?.changes.length ?? 0;
    }
    if (sandbox.storedChanges + result.changes.length > MAX_STORED_CHANGES) return false;
    sandbox.executions.set(result.id, {
      id: result.id,
      changeSetId: result.changeSetId ?? '',
      changes: result.changes,
      executionPromotable,
      truncated: result.changesTruncated,
      schemaChanged: result.schemaChanged,
      createdAt: new Date().toISOString(),
      statement,
    });
    sandbox.storedChanges += result.changes.length;
    return true;
  }

  private async resetSandbox(sandboxId: string): Promise<unknown> {
    const existing = this.requireSandbox(sandboxId);
    const started = Date.now();
    try {
      await existing.session.close();
    } catch (error) {
      const mapped = mapError(error);
      await this.history.record(
        sandboxResetEvent({
          sandboxId,
          provider: existing.provider.describe().kind,
          ...(existing.provider.describe().engine
            ? { engine: existing.provider.describe().engine }
            : {}),
          outcome: 'failed',
          code: mapped.code,
          durationMs: Date.now() - started,
        }),
      );
      throw mapped;
    }
    this.sandboxes.delete(sandboxId);
    for (const [planId, plan] of this.plans) {
      if (plan.sandboxId === sandboxId) this.plans.delete(planId);
    }
    let session: SandboxSession | undefined;
    try {
      session = await existing.provider.provision(existing.artifact, existing.limits);
      this.sandboxes.set(sandboxId, {
        artifact: existing.artifact,
        provider: existing.provider,
        session,
        createdAt: new Date().toISOString(),
        limits: existing.limits,
        executions: new Map(),
        storedChanges: 0,
      });
      const historyWarning = await this.history.record(
        sandboxResetEvent({
          sandboxId,
          provider: session.descriptor.kind,
          ...(session.descriptor.engine ? { engine: session.descriptor.engine } : {}),
          outcome: 'ok',
          fingerprint: session.fingerprint,
          durationMs: Date.now() - started,
        }),
      );
      return {
        sandboxId,
        fingerprint: session.fingerprint,
        schemaMatchesSource: session.schemaMatchesSource,
        warnings: historyWarning ? [...session.warnings, historyWarning] : session.warnings,
        tables: session.tables,
        provider: session.descriptor,
      };
    } catch (error) {
      // Same rule as create: a cleanup failure cannot replace the reset failure.
      try {
        await session?.close();
      } catch {
        // The original error is the one the caller needs.
      }
      const mapped = mapError(error);
      await this.history.record(
        sandboxResetEvent({
          sandboxId,
          provider: existing.provider.describe().kind,
          ...(existing.provider.describe().engine
            ? { engine: existing.provider.describe().engine }
            : {}),
          outcome: 'failed',
          code: mapped.code,
          durationMs: Date.now() - started,
        }),
      );
      throw mapped;
    }
  }

  private async destroySandbox(sandboxId: string): Promise<string | undefined> {
    const sandbox = this.sandboxes.get(sandboxId);
    if (!sandbox) return undefined;
    const started = Date.now();
    const descriptor = sandbox.provider.describe();
    this.sandboxes.delete(sandboxId);
    for (const [planId, plan] of this.plans) {
      if (plan.sandboxId === sandboxId) this.plans.delete(planId);
    }
    try {
      await sandbox.session.close();
    } catch (error) {
      await this.history.record(
        sandboxDestroyedEvent({
          sandboxId,
          provider: descriptor.kind,
          ...(descriptor.engine ? { engine: descriptor.engine } : {}),
          outcome: 'failed',
          code: errorCodeOf(error),
          durationMs: Date.now() - started,
        }),
      );
      throw mapError(error);
    }
    return this.history.record(
      sandboxDestroyedEvent({
        sandboxId,
        provider: descriptor.kind,
        ...(descriptor.engine ? { engine: descriptor.engine } : {}),
        outcome: 'ok',
        durationMs: Date.now() - started,
      }),
    );
  }

  private async planPromotion(p: MethodParams<'promotion.plan'>): Promise<PromotionPlan> {
    const sandbox = this.requireSandbox(p.sandboxId);
    const target = this.connections.requirePurpose(p.targetConnectionId, 'target');
    const targetSchema = await introspectSchema(target.executor);
    const executions: StoredExecution[] = [];
    for (const executionId of p.executionIds) {
      const stored = sandbox.executions.get(executionId);
      if (!stored) {
        throw new AgentError(
          'EXECUTION_NOT_FOUND',
          'One of the selected sandbox executions is no longer available. Run the change again or recreate the sandbox.',
        );
      }
      executions.push(stored);
    }

    const coverage: CoverageEntry[] = [];
    const coverageBlockers: string[] = [];
    for (const execution of executions) {
      const derived = deriveCoverage({
        executionId: execution.id,
        statement: execution.statement,
        changes: execution.changes,
        tables: targetSchema.tables,
        userTypes: targetSchema.userTypes,
      });
      if (!derived.ok) {
        coverageBlockers.push(derived.reason);
        continue;
      }
      coverage.push(derived.entry);
      const requirement = derived.entry.requirement;
      if (!requirement) continue;
      // The generated selector is deparsed from the validated AST, then run
      // through the same policy engine as user SQL. A selector that the policy
      // will not run in the sandbox cannot be used to prove coverage.
      const selectorAnalysis = await analyzeSql(this.parser, requirement.sql);
      const selector = selectorAnalysis.statements[0];
      if (
        !selectorAnalysis.execution.eligible ||
        selectorAnalysis.statements.length !== 1 ||
        selector?.nodeType !== 'SelectStmt' ||
        !selector.policy.allowedInSandbox
      ) {
        coverageBlockers.push(
          `Execution ${execution.id}: the generated coverage selector was rejected by the SQL policy, so the plan cannot be proven complete.`,
        );
      }
    }

    if (coverageBlockers.length === 0 && coverage.length > 0) {
      // Plan-time check: read-only, outside the apply transaction, so a user
      // sees drift before confirming. The authoritative check runs again
      // inside the apply transaction after locking.
      try {
        const checked = await target.executor.transaction((tx) => verifyCoverage(tx, coverage), {
          readOnly: true,
        });
        for (const mismatch of checked.mismatches) {
          coverageBlockers.push(
            `Execution ${mismatch.executionId}: the target currently affects a different row set than the sandbox captured (missing ${mismatch.missing}, extra ${mismatch.extra}). Promotion is blocked until the sandbox and target match.`,
          );
        }
      } catch {
        coverageBlockers.push(
          'The target coverage check could not be completed. Promotion is blocked because the plan cannot be proven complete.',
        );
      }
    }

    const plan = buildPromotionPlan({
      sandboxId: p.sandboxId,
      sourceFingerprint: sandbox.artifact.source.fingerprint,
      targetFingerprint: targetSchema.fingerprint,
      targetIdentity: connectionIdentity(target),
      tables: targetSchema.tables,
      sequences: targetSchema.sequences,
      userTypes: targetSchema.userTypes,
      changes: executions.flatMap((execution) => execution.changes),
      changeSetTruncated: executions.some((execution) => execution.truncated),
      schemaChanged: executions.some((execution) => execution.schemaChanged),
      executionPromotable: executions.every((execution) => execution.executionPromotable),
      coverage,
      coverageBlockers,
      sandboxPartial: sandbox.artifact.partial,
      ...(this.options.planTtlMs !== undefined ? { ttlMs: this.options.planTtlMs } : {}),
    });
    this.plans.set(plan.id, {
      plan,
      sandboxId: p.sandboxId,
      targetConnectionId: p.targetConnectionId,
      executionIds: p.executionIds,
    });
    const historyInput = {
      planId: plan.id,
      sandboxId: plan.sandboxId,
      digest: plan.digest,
      targetIdentity: plan.targetIdentity,
      expiresAt: plan.expiresAt,
      steps: {
        inserts: plan.summary.inserts,
        updates: plan.summary.updates,
        deletes: plan.summary.deletes,
      },
      coverage: plan.coverage.length,
      blockers: plan.blockers,
      warnings: plan.warnings.length,
    };
    // The plan is digest-bound; a history warning must not be appended to it.
    await this.history.record(
      plan.eligible ? planCreatedEvent(historyInput) : planBlockedEvent(historyInput),
    );
    return plan;
  }

  private async applyStoredPlan(p: MethodParams<'promotion.apply'>): Promise<unknown> {
    let stored: StoredPlan | undefined;
    let sandbox: SandboxRecord;
    let target: OpenConnection;
    let targetIdentity: string;
    try {
      stored = this.plans.get(p.planId);
      if (!stored || stored.sandboxId !== p.sandboxId) {
        throw new AgentError(
          'PLAN_NOT_FOUND',
          'That promotion plan is not available. Generate a fresh review before applying.',
        );
      }
      if (stored.targetConnectionId !== p.targetConnectionId) {
        throw new AgentError(
          'PLAN_TARGET_MISMATCH',
          'This plan was reviewed for a different target connection.',
        );
      }
      if (this.appliedPlans.has(p.planId)) {
        throw new AgentError(
          'PLAN_ALREADY_APPLIED',
          'This promotion plan has already been applied.',
        );
      }
      if (this.uncertainPlans.has(p.planId)) {
        throw new AgentError(
          'COMMIT_OUTCOME_UNKNOWN',
          'The previous commit for this plan had an unknown outcome. Reconnect, inspect the target, and generate a new review; do not retry this plan.',
        );
      }
      sandbox = this.requireSandbox(p.sandboxId);
      if (stored.plan.sourceFingerprint !== sandbox.artifact.source.fingerprint) {
        throw new AgentError(
          'PLAN_MISMATCH',
          'This plan no longer matches the sandbox it came from.',
        );
      }
      target = this.connections.requirePurpose(p.targetConnectionId, 'target');
      targetIdentity = connectionIdentity(target);
    } catch (error) {
      await this.recordApplyFailure(p, error, stored);
      throw error;
    }
    let attempted = false;
    try {
      const result = await applyPromotion(
        target.executor,
        stored.plan,
        { confirmPlanId: p.planId },
        {
          statementTimeoutMs: sandbox.limits?.statementTimeoutMs ?? 30_000,
          targetIdentity,
          onAttempt: async () => {
            try {
              await this.ledger.begin({
                planId: stored.plan.id,
                planDigest: stored.plan.digest,
                targetIdentity,
                sandboxId: stored.plan.sandboxId,
                summary: stored.plan.summary,
                coverageExecutions: stored.plan.coverage.length,
              });
              attempted = true;
            } catch (error) {
              if (error instanceof PromotionLedgerError) {
                throw new PromotionError(
                  error.code === 'PLAN_ALREADY_ATTEMPTED'
                    ? 'PLAN_ALREADY_ATTEMPTED'
                    : 'LEDGER_UNAVAILABLE',
                  error.message,
                );
              }
              throw new PromotionError(
                'LEDGER_UNAVAILABLE',
                'SequelFlow could not record this promotion attempt durably, so nothing was applied.',
              );
            }
          },
          onTransactionId: async (xid) => {
            await this.ledger.setTransactionId(stored.plan.id, xid);
          },
        },
      );
      this.appliedPlans.add(p.planId);
      this.plans.delete(p.planId);
      for (const executionId of stored.executionIds) {
        const execution = sandbox.executions.get(executionId);
        if (execution) {
          sandbox.storedChanges -= execution.changes.length;
          sandbox.executions.delete(executionId);
        }
      }
      for (const [planId, plan] of this.plans) {
        if (plan.sandboxId !== p.sandboxId) continue;
        if (plan.executionIds.some((id) => stored.executionIds.includes(id))) {
          this.plans.delete(planId);
        }
      }
      // COMMIT already succeeded. A failure to update the local ledger must not
      // turn a committed promotion into an error: the recorded `pending` entry
      // still has the target transaction id, so promotion.status can confirm it.
      let ledgerRecorded = true;
      try {
        await this.ledger.finish(p.planId, 'committed');
      } catch {
        ledgerRecorded = false;
      }
      const warnings = [...result.warnings];
      if (!ledgerRecorded) {
        warnings.push(
          `The promotion committed, but its local ledger entry could not be updated. Its target transaction id is ${result.xid}; use promotion.status to confirm the outcome.`,
        );
      }
      const historyWarning = await this.history.record(
        planAppliedEvent({
          planId: stored.plan.id,
          sandboxId: stored.plan.sandboxId,
          targetIdentity,
          xid: result.xid,
          durationMs: result.durationMs,
          beforeFingerprint: result.targetFingerprintBefore,
          afterFingerprint: result.targetFingerprintAfter,
          ledgerRecorded,
          steps: {
            inserts: stored.plan.summary.inserts,
            updates: stored.plan.summary.updates,
            deletes: stored.plan.summary.deletes,
          },
        }),
      );
      if (historyWarning) warnings.push(historyWarning);
      return { ...result, ledgerRecorded, warnings };
    } catch (error) {
      if (attempted) {
        const code = error instanceof PromotionError ? error.code : 'AGENT_FAILURE';
        const outcome =
          error instanceof PromotionError && error.code === 'COMMIT_OUTCOME_UNKNOWN'
            ? 'unknown'
            : 'aborted';
        try {
          await this.ledger.finish(p.planId, outcome, code);
        } catch {
          // The original failure is more important. The ledger retains the
          // transaction id, so promotion.status can still resolve it.
        }
      }
      if (error instanceof PromotionError && error.code === 'COMMIT_OUTCOME_UNKNOWN') {
        // Never allow an automatic or user-driven replay of a plan whose commit
        // may have succeeded. The plan stays stored for inspection only.
        this.uncertainPlans.add(p.planId);
      }
      if (!attempted) {
        // The refusal happened before the target was touched. Post-start
        // failures are already recorded by the promotion ledger.
        await this.recordApplyFailure(p, error, stored);
      }
      throw mapError(error);
    }
  }

  private async recordApplyFailure(
    p: MethodParams<'promotion.apply'>,
    error: unknown,
    stored: StoredPlan | undefined,
  ): Promise<void> {
    const code = errorCodeOf(error);
    if (stored && code === 'PLAN_EXPIRED') {
      await this.history.record(
        planExpiredEvent({
          planId: stored.plan.id,
          sandboxId: stored.plan.sandboxId,
          digest: stored.plan.digest,
          expiresAt: stored.plan.expiresAt,
          targetIdentity: stored.plan.targetIdentity,
        }),
      );
      return;
    }
    await this.history.record(
      planRejectedEvent({
        planId: stored?.plan.id ?? p.planId,
        ...(stored
          ? {
              sandboxId: stored.sandboxId,
              targetIdentity: stored.plan.targetIdentity,
            }
          : {}),
        code,
        reason: errorMessage(error),
      }),
    );
  }

  private async listHistory(p: MethodParams<'history.list'>): Promise<unknown> {
    try {
      return await this.history.list({
        ...(p.limit !== undefined ? { limit: p.limit } : {}),
        ...(p.cursor !== undefined ? { cursor: p.cursor } : {}),
        ...(p.kinds !== undefined ? { kinds: p.kinds } : {}),
        ...(p.from !== undefined ? { from: p.from } : {}),
        ...(p.to !== undefined ? { to: p.to } : {}),
        ...(p.contextId !== undefined ? { contextId: p.contextId } : {}),
        ...(p.planId !== undefined ? { planId: p.planId } : {}),
      });
    } catch (error) {
      // Cursor and range failures carry codes the UI shows. Without this the
      // IPC boundary would flatten them into AGENT_FAILURE.
      throw mapError(error);
    }
  }

  private async exportHistory(p: MethodParams<'history.export'>): Promise<unknown> {
    const exported = await this.history.export({ limit: p.limit });
    let promotions: PromotionLedgerEntry[] = [];
    try {
      promotions = await this.ledger.list();
    } catch {
      // The history itself is still exportable; a missing ledger section is
      // visible in diagnostics rather than silently presented as empty.
      promotions = [];
    }
    return {
      ...exported,
      promotions: promotions.map((entry) => ({
        planId: entry.planId,
        planDigest: entry.planDigest,
        targetIdentity: entry.targetIdentity,
        sandboxId: entry.sandboxId,
        status: entry.status,
        attempts: entry.attempts,
        resolvedAgainstTarget: entry.resolvedAgainstTarget,
        startedAt: entry.startedAt,
        updatedAt: entry.updatedAt,
        ...(entry.xid ? { xid: entry.xid } : {}),
        ...(entry.finishedAt ? { finishedAt: entry.finishedAt } : {}),
        ...(entry.resolvedAt ? { resolvedAt: entry.resolvedAt } : {}),
        ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
        summary: entry.summary,
      })),
    };
  }

  private async promotionStatus(p: MethodParams<'promotion.status'>): Promise<unknown> {
    let entry: PromotionLedgerEntry | undefined;
    try {
      entry = await this.ledger.get(p.planId);
    } catch (error) {
      throw mapError(error);
    }
    if (!entry) {
      return {
        planId: p.planId,
        status: 'not-found',
        resolvedAgainstTarget: false,
        message:
          'No promotion attempt is recorded for this plan id on this agent. The plan may belong to another machine or a ledger that was removed.',
      };
    }
    const target = p.targetConnectionId
      ? this.connections.requirePurpose(p.targetConnectionId, 'target')
      : undefined;
    const resolution = await resolveEntryStatus(
      entry,
      target ? { identity: connectionIdentity(target), executor: target.executor } : undefined,
    );
    if (resolution.resolvedAgainstTarget) {
      try {
        await this.ledger.resolve(
          p.planId,
          resolution.status === 'resolved-committed' ? 'committed' : 'aborted',
        );
      } catch {
        // The confirmed answer is still returned; the next status call retries
        // the ledger update.
      }
    }
    return {
      planId: entry.planId,
      status: resolution.status,
      resolvedAgainstTarget: resolution.resolvedAgainstTarget,
      ...(entry.xid ? { xid: entry.xid } : {}),
      targetIdentity: entry.targetIdentity,
      sandboxId: entry.sandboxId,
      startedAt: entry.startedAt,
      updatedAt: entry.updatedAt,
      ...(entry.finishedAt ? { finishedAt: entry.finishedAt } : {}),
      ...(entry.resolvedAt ? { resolvedAt: entry.resolvedAt } : {}),
      ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
      summary: entry.summary,
      message: statusMessage(entry, resolution.status, resolution.reason),
    };
  }

  private async cancelRequest(
    requestId: string,
  ): Promise<{ cancelled: boolean; sandboxId?: string }> {
    const sandboxId = this.activeRequests.get(requestId);
    if (!sandboxId) return { cancelled: false };
    const sandbox = this.sandboxes.get(sandboxId);
    if (!sandbox) return { cancelled: false };
    if (!sandbox.session.cancel) return { cancelled: false };
    await sandbox.session.cancel(
      'The sandbox operation was cancelled. Recreate the sandbox to continue.',
    );
    return { cancelled: true, sandboxId };
  }

  private sandboxProvider(): SandboxProvider {
    return this.sandboxProviderInstance;
  }

  private requireSandbox(sandboxId: string): SandboxRecord {
    const sandbox = this.sandboxes.get(sandboxId);
    if (!sandbox) {
      throw new AgentError('SANDBOX_NOT_FOUND', 'That sandbox does not exist or was destroyed.');
    }
    return sandbox;
  }

  async dispose(): Promise<void> {
    await this.connections.closeAll();
    const sandboxes = [...this.sandboxes.values()];
    this.sandboxes.clear();
    await Promise.allSettled(sandboxes.map((sandbox) => sandbox.session.close()));
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 2_000) : 'The operation failed.';
}

function errorCodeOf(error: unknown): string {
  if (
    error instanceof AgentError ||
    error instanceof PromotionError ||
    error instanceof PromotionLedgerError ||
    error instanceof SandboxWorkerError ||
    error instanceof SandboxProviderError
  ) {
    return error.code;
  }
  return 'AGENT_FAILURE';
}

/**
 * The largest honest bucket for a statement that did not return a result. A
 * worker cancellation is not a timeout, and a driver error is not a sandbox
 * failure; the journal keeps them apart so a reader can tell a policy refusal
 * from an infrastructure problem.
 */
function statementFailureStage(error: unknown): 'sandbox' | 'limit' | 'cancelled' | 'database' {
  if (error instanceof SandboxWorkerError) {
    switch (error.code) {
      case 'WORKER_CANCELLED':
        return 'cancelled';
      case 'WORKER_TIMEOUT':
        return 'limit';
      case 'WORKER_CRASHED':
        return 'sandbox';
      case 'WORKER_FAILED':
        // The worker reports statement/database execution failures with this
        // code; the statement was already classified and sent to the sandbox.
        return 'database';
    }
  }
  if (error instanceof SandboxProviderError) return 'sandbox';
  return 'database';
}

function statusMessage(
  entry: PromotionLedgerEntry,
  status: LedgerResolution['status'],
  reason: LedgerResolution['reason'],
): string {
  switch (status) {
    case 'not-found':
      return 'No promotion attempt is recorded for this plan id on this agent.';
    case 'resolved-committed':
      return 'The target transaction log confirms this promotion committed.';
    case 'resolved-aborted':
      return 'The target transaction log confirms this promotion was aborted; no row change was applied.';
    case 'committed':
      return 'The agent recorded this promotion as committed. It has not been re-confirmed against the target.';
    case 'aborted':
      return 'The agent recorded this promotion as aborted; no row change was applied.';
    case 'pending':
      return reason === 'still-in-progress'
        ? 'The target reports that the promotion transaction is still in progress. Do not retry; check again shortly.'
        : 'A promotion attempt is recorded but has not finished. Do not retry; check again shortly.';
    case 'unknown':
      if (reason === 'no-xid') {
        return entry.status === 'aborted'
          ? 'The agent recorded this promotion as aborted.'
          : 'The attempt is recorded, but no target transaction id was captured. Its outcome cannot be confirmed; inspect the target rows before doing anything else.';
      }
      if (reason === 'no-target') {
        return 'The outcome is unconfirmed. Reopen the target connection and call promotion.status again to check the target transaction log.';
      }
      if (reason === 'identity-mismatch') {
        return 'The supplied target connection is not the endpoint this attempt was made against. Refusing to treat it as confirmation.';
      }
      return 'The target could not confirm the transaction id; it may be too old or unsupported. Its outcome remains unknown.';
  }
}

function mapError(error: unknown): AgentError {
  if (error instanceof AgentError) return error;
  if (error instanceof PromotionError) {
    return new AgentError(error.code, error.message);
  }
  if (error instanceof PromotionLedgerError) {
    return new AgentError(error.code, error.message);
  }
  if (error instanceof SandboxWorkerError) {
    return new AgentError(error.code, error.message);
  }
  if (error instanceof SandboxProviderError) {
    return new AgentError(error.code, error.message);
  }
  if (error instanceof HistoryQueryError) {
    return new AgentError(error.code, error.message);
  }
  if (error instanceof z.ZodError) {
    return new AgentError('INVALID_DATA', 'Internal data validation failed.');
  }
  return new AgentError('OPERATION_FAILED', errorMessage(error));
}

/**
 * Sandbox provider selection is explicit. `pglite` is the default lightweight
 * engine; `docker` is only used when requested, so a Docker failure is never
 * silently replaced by PGlite. Docker also requires an explicit consent flag.
 */
function createSandboxProvider(workerPath: string): SandboxProvider {
  const mode = (process.env.SEQUELFLOW_SANDBOX_PROVIDER ?? 'pglite').trim().toLowerCase();
  if (mode === 'pglite' || mode === '') {
    return new PgliteSandboxProvider({ workerPath });
  }
  if (mode !== 'docker') {
    throw new AgentError(
      'SANDBOX_PROVIDER_UNKNOWN',
      `Unknown sandbox provider "${mode}". Supported values are pglite and docker.`,
    );
  }
  return new DockerPostgresSandboxProvider({
    consent: process.env.SEQUELFLOW_DOCKER_CONSENT === '1',
    ...(process.env.SEQUELFLOW_DOCKER_IMAGE ? { image: process.env.SEQUELFLOW_DOCKER_IMAGE } : {}),
    limits: dockerLimitsFromEnv(),
  });
}

function positiveNumber(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function positiveInteger(value: string | undefined): number | undefined {
  const parsed = positiveNumber(value);
  return parsed !== undefined && Number.isInteger(parsed) ? parsed : undefined;
}

function dockerLimitsFromEnv(): {
  cpus?: number;
  memoryMb?: number;
  pids?: number;
  dataVolumeMb?: number;
} {
  return {
    ...(positiveNumber(process.env.SEQUELFLOW_DOCKER_CPUS) !== undefined
      ? { cpus: positiveNumber(process.env.SEQUELFLOW_DOCKER_CPUS) }
      : {}),
    ...(positiveInteger(process.env.SEQUELFLOW_DOCKER_MEMORY_MB) !== undefined
      ? { memoryMb: positiveInteger(process.env.SEQUELFLOW_DOCKER_MEMORY_MB) }
      : {}),
    ...(positiveInteger(process.env.SEQUELFLOW_DOCKER_PIDS) !== undefined
      ? { pids: positiveInteger(process.env.SEQUELFLOW_DOCKER_PIDS) }
      : {}),
    ...(positiveInteger(process.env.SEQUELFLOW_DOCKER_DATA_MB) !== undefined
      ? { dataVolumeMb: positiveInteger(process.env.SEQUELFLOW_DOCKER_DATA_MB) }
      : {}),
  };
}
