import type { SandboxExecutionResult } from '../../core/changes/types';
import type { SandboxProviderDescriptor } from '../../protocol/agent';
import type { TableInfo } from '../postgres/introspect';
import type { SandboxLimits, SandboxStatement } from './sandbox-database';
import type { SnapshotArtifact } from './snapshot';
import { SandboxWorkerClient } from './sandbox-worker-client';
import type { WorkerProvisionResult, WorkerRefreshResult } from './worker-protocol';

/**
 * A provisioned sandbox. The agent and the conformance harness only depend on
 * this interface, never on PGlite, a worker thread, or a particular driver.
 */
export interface SandboxSession {
  readonly descriptor: SandboxProviderDescriptor;
  readonly fingerprint: string;
  readonly schemaMatchesSource: boolean;
  readonly tables: readonly TableInfo[];
  readonly warnings: readonly string[];
  execute(statement: SandboxStatement): Promise<SandboxExecutionResult>;
  refresh(): Promise<{ fingerprint: string; tables: readonly TableInfo[] }>;
  /** Stop the session immediately, abandoning in-flight work where supported. */
  cancel?(reason?: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * A factory for sandbox sessions. Providers must be able to provision more than
 * one session over their lifetime so a reset can discard all session state.
 */
export interface SandboxProvider {
  /** Static description available before any database work has happened. */
  describe(): SandboxProviderDescriptor;
  provision(artifact: SnapshotArtifact, limits?: Partial<SandboxLimits>): Promise<SandboxSession>;
}

export class SandboxProviderError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SandboxProviderError';
  }
}

export interface PgliteSandboxProviderOptions {
  readonly workerPath: string;
}

const PGLITE_GAPS = [
  'PGlite is an embedded single-user engine, not a native PostgreSQL server; planner and concurrency behavior differ.',
  'statement_timeout is enforced by terminating the worker thread, which discards the sandbox.',
  'Extensions, roles and grants, replication, publications, and server processes are not reproduced.',
] as const;

/**
 * Default sandbox provider: one PGlite instance inside a dedicated worker
 * thread. The worker boundary lets the agent terminate a runaway statement.
 */
export class PgliteSandboxProvider implements SandboxProvider {
  constructor(private readonly options: PgliteSandboxProviderOptions) {}

  describe(): SandboxProviderDescriptor {
    return {
      kind: 'pglite-worker',
      engine: 'pglite',
      serverVersion: null,
      isolation: 'worker-thread',
      fidelity: {
        nativeServer: false,
        timeoutEnforcement: 'worker-termination',
        catalog: 'partial',
        wireProtocol: 'embedded',
        gaps: [...PGLITE_GAPS],
      },
    };
  }

  async provision(
    artifact: SnapshotArtifact,
    limits?: Partial<SandboxLimits>,
  ): Promise<SandboxSession> {
    const client = new SandboxWorkerClient({ workerPath: this.options.workerPath });
    try {
      const provisioned = await client.provision(artifact, limits);
      return new PgliteSandboxSession(
        client,
        provisioned,
        descriptorWithVersion(this.describe(), provisioned.serverVersion),
      );
    } catch (error) {
      await client.close();
      throw error;
    }
  }
}

class PgliteSandboxSession implements SandboxSession {
  constructor(
    private readonly client: SandboxWorkerClient,
    private readonly provisioned: WorkerProvisionResult,
    readonly descriptor: SandboxProviderDescriptor,
  ) {}

  get fingerprint(): string {
    return this.provisioned.fingerprint;
  }

  get schemaMatchesSource(): boolean {
    return this.provisioned.schemaMatchesSource;
  }

  get tables(): readonly TableInfo[] {
    return this.provisioned.tables;
  }

  get warnings(): readonly string[] {
    return this.provisioned.warnings;
  }

  execute(statement: SandboxStatement): Promise<SandboxExecutionResult> {
    return this.client.execute(statement);
  }

  refresh(): Promise<WorkerRefreshResult> {
    return this.client.refresh();
  }

  cancel(reason?: string): Promise<void> {
    return this.client.cancel(reason);
  }

  close(): Promise<void> {
    return this.client.close();
  }
}

/**
 * Attach the version reported by the provisioned engine. The static descriptor
 * cannot know it before a session exists, so it reports null until then.
 */
export function descriptorWithVersion(
  descriptor: SandboxProviderDescriptor,
  serverVersion: string,
): SandboxProviderDescriptor {
  return { ...descriptor, serverVersion };
}
