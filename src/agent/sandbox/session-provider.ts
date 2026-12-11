import type { SandboxProviderDescriptor } from '../../protocol/agent';
import type { SandboxExecutionResult } from '../../core/changes/types';
import type { SqlExecutor } from '../postgres/executor';
import type { TableInfo } from '../postgres/introspect';
import type { SandboxProvider, SandboxSession } from './provider';
import { descriptorWithVersion } from './provider';
import { SandboxDatabase } from './sandbox-database';
import type { SandboxLimits, SandboxStatement } from './sandbox-database';
import type { SnapshotArtifact } from './snapshot';

export interface SessionSandboxProviderOptions {
  /**
   * Static descriptor for the executor family. For example, a PGlite executor
   * reports engine 'pglite'; a native PostgreSQL executor reports 'postgres'.
   */
  readonly descriptor: SandboxProviderDescriptor;
  /** Create a fresh executor for each provisioned session. */
  readonly createExecutor: () => Promise<SqlExecutor>;
}

/**
 * Provider for any executor that can host a session-scoped sandbox database.
 * The experimental native provider and the conformance session path share this
 * class; the PGlite worker uses the same SandboxDatabase engine inside its
 * worker thread.
 */
export class SessionSandboxProvider implements SandboxProvider {
  constructor(private readonly options: SessionSandboxProviderOptions) {}

  describe(): SandboxProviderDescriptor {
    return this.options.descriptor;
  }

  async provision(
    artifact: SnapshotArtifact,
    _limits?: Partial<SandboxLimits>,
  ): Promise<SandboxSession> {
    const executor = await this.options.createExecutor();
    let database: SandboxDatabase | undefined;
    try {
      database = await SandboxDatabase.provision(executor, artifact);
      return new SessionSandboxSession(
        database,
        descriptorWithVersion(this.describe(), database.serverVersion),
      );
    } catch (error) {
      await executor.close();
      throw error;
    }
  }
}

class SessionSandboxSession implements SandboxSession {
  constructor(
    private readonly database: SandboxDatabase,
    readonly descriptor: SandboxProviderDescriptor,
  ) {}

  get fingerprint(): string {
    return this.database.sandboxFingerprint;
  }

  get schemaMatchesSource(): boolean {
    return this.database.schemaMatchesSource;
  }

  get tables(): readonly TableInfo[] {
    return this.database.tables;
  }

  get warnings(): readonly string[] {
    return this.database.warnings;
  }

  execute(statement: SandboxStatement): Promise<SandboxExecutionResult> {
    return this.database.execute(statement);
  }

  async refresh(): Promise<{ fingerprint: string; tables: readonly TableInfo[] }> {
    const tables = await this.database.refreshTableMetadata();
    return { fingerprint: this.database.sandboxFingerprint, tables };
  }

  async cancel(_reason?: string): Promise<void> {
    // A session executor has no portable server-side cancel token. Closing the
    // session is the fail-safe action: the agent forces the sandbox to be
    // recreated and never retries the cancelled statement.
    await this.close();
  }

  close(): Promise<void> {
    return this.database.close();
  }
}
