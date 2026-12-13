import { z } from 'zod';

const idSchema = z.string().min(1).max(200);
const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * The history event kinds the UI may filter on. Kept as a literal list rather
 * than an import from the agent protocol so the webview contract stays inert.
 */
export const historyKindSchema = z.enum([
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

export const webviewMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }).strict(),
  z.object({ type: z.literal('addConnection') }).strict(),
  z.object({ type: z.literal('testConnection') }).strict(),
  z.object({ type: z.literal('removeConnection') }).strict(),
  z.object({ type: z.literal('analyzeActive') }).strict(),
  z.object({ type: z.literal('runActive') }).strict(),
  z.object({ type: z.literal('cancel') }).strict(),
  z.object({ type: z.literal('selectSource'), profileId: idSchema.nullable() }).strict(),
  z.object({ type: z.literal('selectTarget'), profileId: idSchema.nullable() }).strict(),
  z
    .object({
      type: z.literal('createSandbox'),
      profileId: idSchema,
      dataMode: z.enum(['none', 'selected', 'all']),
      tables: z.array(z.string().max(500)).max(500).optional(),
      acknowledgeFullData: z.boolean().optional(),
    })
    .strict(),
  z.object({ type: z.literal('resetSandbox'), profileId: idSchema }).strict(),
  z.object({ type: z.literal('destroySandbox'), profileId: idSchema }).strict(),
  z.object({ type: z.literal('refreshSandbox'), profileId: idSchema }).strict(),
  z
    .object({
      type: z.literal('promote'),
      sourceProfileId: idSchema,
      targetProfileId: idSchema,
      executionIds: z.array(idSchema).min(1).max(500),
    })
    .strict(),
  z.object({ type: z.literal('applyPromotion'), planId: idSchema }).strict(),
  z
    .object({
      type: z.literal('historyList'),
      limit: z.number().int().min(1).max(100).optional(),
      cursor: z.string().min(1).max(512).optional(),
      kinds: z.array(historyKindSchema).min(1).max(15).optional(),
      from: daySchema.optional(),
      to: daySchema.optional(),
      contextId: idSchema.optional(),
      planId: idSchema.optional(),
    })
    .strict()
    .refine((value) => !value.from || !value.to || value.from <= value.to, {
      message: 'The start of the date range must not be after its end.',
      path: ['from'],
    }),
  // No path or destination: the host owns the save dialog.
  z.object({ type: z.literal('exportHistory') }).strict(),
  z.object({ type: z.literal('promotionStatus'), planId: idSchema }).strict(),
]);

export type WebviewMessage = z.infer<typeof webviewMessageSchema>;

export interface PublicProfile {
  readonly id: string;
  readonly name: string;
  readonly purpose: 'source' | 'target';
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly sslMode: string;
}

export interface SandboxSummary {
  readonly sandboxId: string;
  readonly sourceProfileId: string;
  readonly fingerprint: string;
  readonly sourceFingerprint: string;
  readonly schemaMatchesSource: boolean;
  readonly warnings: readonly string[];
  readonly tableCount: number;
  readonly tables: readonly {
    readonly schema: string;
    readonly name: string;
    readonly primaryKey: readonly string[];
    readonly columnCount: number;
    readonly promotable: boolean;
  }[];
  readonly rowCount: number;
  readonly dataMode: 'none' | 'selected' | 'all';
  readonly partial: boolean;
  readonly partialReasons: readonly string[];
  readonly createdAt: string;
}

export interface AnalysisSummary {
  readonly sqlLength: number;
  readonly documentRisk: string;
  readonly eligible: boolean;
  readonly reason: string;
  readonly statements: readonly {
    readonly index: number;
    readonly nodeType: string;
    readonly text: string;
    readonly category: string;
    readonly risk: string;
    readonly allowedInSandbox: boolean;
    readonly allowedForPromotion: boolean;
    readonly reasons: readonly {
      readonly code: string;
      readonly message: string;
      readonly severity: string;
    }[];
  }[];
}

/**
 * A journal event as displayed by the webview. `data` is already JSON-safe on
 * the agent side; the webview only renders it as text and never evaluates it.
 */
export interface HistoryEventView {
  readonly id: string;
  readonly kind: string;
  readonly at: string;
  readonly v?: number;
  readonly sandboxId?: string;
  readonly planId?: string;
  readonly executionId?: string;
  readonly contextId?: string;
  readonly targetIdentity?: string;
  readonly data: Record<string, unknown>;
}

export interface HistoryDiagnosticsView {
  readonly droppedEvents: number;
  readonly corruptArchives: number;
  readonly prunedEvents: number;
  readonly lastError?: string;
}

export interface HistoryPageView {
  readonly events: readonly HistoryEventView[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
  readonly staleCursor: boolean;
  readonly totalEvents: number;
  readonly scanned: number;
  readonly retentionDays: number;
  readonly storeImages: boolean;
  readonly oldestEventAt?: string;
  readonly newestEventAt?: string;
  readonly diagnostics: HistoryDiagnosticsView;
}

/**
 * The ledger's own answer. No field here is inferred by the client: `status`
 * and `resolvedAgainstTarget` come from `promotion.status` unchanged.
 */
export interface PromotionStatusView {
  readonly planId: string;
  readonly status: string;
  readonly resolvedAgainstTarget: boolean;
  readonly xid?: string;
  readonly targetIdentity?: string;
  readonly sandboxId?: string;
  readonly startedAt?: string;
  readonly updatedAt?: string;
  readonly finishedAt?: string;
  readonly resolvedAt?: string;
  readonly errorCode?: string;
  readonly summary?: {
    readonly inserts: number;
    readonly updates: number;
    readonly deletes: number;
    readonly total: number;
  };
  readonly message: string;
}

export type HostMessage =
  | {
      readonly type: 'state';
      readonly profiles: readonly PublicProfile[];
      readonly sourceProfileId: string | null;
      readonly targetProfileId: string | null;
      readonly sandbox: SandboxSummary | null;
      readonly busy: boolean;
      readonly status: string;
      readonly agentVersion?: string;
    }
  | { readonly type: 'analysis'; readonly analysis: AnalysisSummary }
  | {
      readonly type: 'execution';
      readonly sandboxId: string;
      readonly result: unknown;
    }
  | { readonly type: 'schema'; readonly tables: unknown; readonly fingerprint: string }
  | {
      readonly type: 'promotionPlan';
      readonly sandboxId: string;
      readonly plan: unknown;
    }
  | {
      readonly type: 'promotionApplied';
      readonly planId: string;
      readonly executionIds: readonly string[];
      readonly applied: { inserts: number; updates: number; deletes: number; total: number };
      readonly durationMs: number;
      readonly warnings: readonly string[];
    }
  | { readonly type: 'changesCleared'; readonly sandboxId: string }
  | { readonly type: 'historyPage'; readonly page: HistoryPageView; readonly cursor?: string }
  | { readonly type: 'historyError'; readonly message: string; readonly code?: string }
  | { readonly type: 'promotionStatus'; readonly status: PromotionStatusView }
  | { readonly type: 'error'; readonly code?: string; readonly message: string }
  | { readonly type: 'status'; readonly message: string }
  | { readonly type: 'busy'; readonly busy: boolean };
