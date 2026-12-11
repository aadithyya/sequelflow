import type { JsonSafe } from '../../core/util/json';
import type { ChangeOperation } from '../../core/changes/types';
import type { SequenceInfo, TableInfo } from '../postgres/introspect';

export type PromotionStepPhase = 'delete' | 'update' | 'insert';

export interface PromotionStep {
  readonly changeId: string;
  readonly phase: PromotionStepPhase;
  readonly operation: ChangeOperation;
  readonly schema: string;
  readonly table: string;
  readonly sql: string;
  /** Values bound to the statement placeholders, in order. */
  readonly values: readonly JsonSafe[];
  /** PostgreSQL type names for each bound value, used for type-aware binding. */
  readonly valueTypes: readonly string[];
  readonly primaryKey: Readonly<Record<string, JsonSafe>>;
  /** Row state that must still hold in the target before the step is applied. */
  readonly expectedBefore: Readonly<Record<string, JsonSafe>> | null;
  readonly changedColumns: readonly string[];
}

export interface PromotionSummary {
  readonly inserts: number;
  readonly updates: number;
  readonly deletes: number;
  readonly total: number;
}

export interface PromotionPlan {
  readonly version: 1;
  readonly id: string;
  readonly sandboxId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly sourceFingerprint: string;
  readonly targetFingerprint: string;
  /** Hash of the target endpoint identity captured when the plan was made. */
  readonly targetIdentity: string;
  /** Hash over the complete plan contents; detects tampering in transit/storage. */
  readonly digest: string;
  readonly steps: readonly PromotionStep[];
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
  readonly summary: PromotionSummary;
  readonly eligible: boolean;
}

export interface PromotionPlanInput {
  readonly sandboxId: string;
  readonly sourceFingerprint: string;
  readonly targetFingerprint: string;
  readonly targetIdentity?: string;
  /** Plan lifetime. Defaults to 15 minutes. */
  readonly ttlMs?: number;
  readonly tables: readonly TableInfo[];
  /** Every sequence visible in the target schema. Required for sequence safety. */
  readonly sequences: readonly SequenceInfo[];
  /** User-defined types visible in the target schema. */
  readonly userTypes: readonly import('../postgres/introspect').UserTypeInfo[];
  readonly changes: readonly import('../../core/changes/types').ChangeRecord[];
  readonly changeSetTruncated: boolean;
  readonly schemaChanged: boolean;
  readonly executionPromotable: boolean;
}

export interface PromotionApplyOptions {
  /** Must equal the plan id; guards against replaying a stale review. */
  readonly confirmPlanId: string;
}

export interface SequenceAdjustment {
  readonly schema: string;
  readonly sequence: string;
  readonly value: string;
}

export interface PromotionApplyResult {
  readonly applied: PromotionSummary;
  readonly targetFingerprintBefore: string;
  readonly targetFingerprintAfter: string;
  readonly durationMs: number;
  readonly warnings: readonly string[];
  readonly commitOutcome: 'committed';
  readonly sequenceAdjustments: readonly SequenceAdjustment[];
}
