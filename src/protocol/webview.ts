import { z } from 'zod';

const idSchema = z.string().min(1).max(200);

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
  | { readonly type: 'error'; readonly code?: string; readonly message: string }
  | { readonly type: 'status'; readonly message: string }
  | { readonly type: 'busy'; readonly busy: boolean };
