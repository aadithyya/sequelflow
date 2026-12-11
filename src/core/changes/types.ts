import type { JsonSafe } from '../util/json';

export type ChangeOperation = 'INSERT' | 'UPDATE' | 'DELETE';

export interface ChangeRecord {
  readonly id: string;
  readonly changeSetId: string;
  readonly schema: string;
  readonly table: string;
  readonly operation: ChangeOperation;
  readonly oldPrimaryKey: Record<string, JsonSafe> | null;
  readonly newPrimaryKey: Record<string, JsonSafe> | null;
  readonly before: Record<string, JsonSafe> | null;
  readonly after: Record<string, JsonSafe> | null;
  readonly changedColumns: readonly string[];
  readonly capturedAt: string;
}

export interface ChangeSummary {
  readonly inserts: number;
  readonly updates: number;
  readonly deletes: number;
  readonly total: number;
  readonly truncated: boolean;
}

export interface ExecutionInfo {
  readonly id: string;
  readonly contextId: string;
  readonly statementType: string;
  readonly sqlPreview: string;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly status: 'completed' | 'failed' | 'cancelled';
  readonly rowCount: number;
  readonly command?: string;
  readonly changes?: ChangeSummary;
  readonly error?: string;
}

export interface SandboxExecutionResult {
  readonly id: string;
  readonly contextId: string;
  readonly statementType: string;
  readonly columns: readonly { name: string; dataTypeID?: number }[];
  readonly rows: readonly Record<string, JsonSafe>[];
  readonly rowCount: number;
  readonly command?: string;
  readonly durationMs: number;
  readonly truncated: boolean;
  readonly limitReached: boolean;
  readonly changeSetId?: string;
  readonly changes: readonly ChangeRecord[];
  readonly changeSummary: ChangeSummary;
  readonly changesTruncated: boolean;
  readonly schemaFingerprintBefore?: string;
  readonly schemaFingerprintAfter?: string;
  readonly schemaChanged: boolean;
  readonly warnings: readonly string[];
}
