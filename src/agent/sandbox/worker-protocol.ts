import type { SnapshotArtifact } from './snapshot';
import type { SandboxExecutionResult } from '../../core/changes/types';
import type { SandboxLimits, SandboxStatement } from './sandbox-database';
import type { TableInfo } from '../postgres/introspect';

export interface WorkerProvisionRequest {
  readonly type: 'provision';
  readonly requestId: string;
  readonly artifact: SnapshotArtifact;
  readonly limits?: Partial<SandboxLimits>;
}

export interface WorkerExecuteRequest {
  readonly type: 'execute';
  readonly requestId: string;
  readonly statement: SandboxStatement;
}

export interface WorkerRefreshRequest {
  readonly type: 'refresh';
  readonly requestId: string;
}

export interface WorkerCloseRequest {
  readonly type: 'close';
  readonly requestId: string;
}

export type SandboxWorkerRequest =
  WorkerProvisionRequest | WorkerExecuteRequest | WorkerRefreshRequest | WorkerCloseRequest;

export interface WorkerProvisionResult {
  readonly fingerprint: string;
  readonly schemaMatchesSource: boolean;
  readonly serverVersion: string;
  readonly warnings: readonly string[];
  readonly tables: readonly TableInfo[];
}

export interface WorkerRefreshResult {
  readonly fingerprint: string;
  readonly tables: readonly TableInfo[];
}

export type SandboxWorkerResponse =
  | { readonly type: 'ready' }
  | {
      readonly type: 'result';
      readonly requestId: string;
      readonly ok: true;
      readonly result: SandboxExecutionResult | WorkerProvisionResult | WorkerRefreshResult | null;
    }
  | {
      readonly type: 'result';
      readonly requestId: string;
      readonly ok: false;
      readonly error: string;
    }
  | { readonly type: 'fatal'; readonly error: string };
