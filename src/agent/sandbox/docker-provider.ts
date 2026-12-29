import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ConnectionConfig } from '../../core/connection/types';
import type { SandboxProviderDescriptor } from '../../protocol/agent';
import { PgExecutor } from '../postgres/pg-executor';
import type { SandboxExecutionResult } from '../../core/changes/types';
import type { TableInfo } from '../postgres/introspect';
import { assertDedicatedSandboxDatabase } from './native-provider';
import type { SandboxProvider, SandboxSession } from './provider';
import { SandboxProviderError, descriptorWithVersion } from './provider';
import { SandboxDatabase } from './sandbox-database';
import type { SandboxLimits, SandboxStatement } from './sandbox-database';
import type { SnapshotArtifact } from './snapshot';

/**
 * Pinned, reproducible PostgreSQL image. The digest is the multi-arch manifest
 * digest published for postgres:17.6-alpine; a tag alone is not accepted.
 */
export const DEFAULT_DOCKER_IMAGE =
  'postgres:17.6-alpine@sha256:ef257d85f76e48da1c64832459b59fcaba1a4dac97bf5d7450c77753542eee94';

const DIGESTED_IMAGE = /^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9._-]+)?@sha256:[a-f0-9]{64}$/;
const DATABASE_NAME = /^sequelflow_sandbox_[a-z0-9_]{1,40}$/;
const CONTAINER_NAME = /^sequelflow-sbx-[a-f0-9]{12}$/;
const DOCKER_USER = /^([0-9]{1,7}):([0-9]{1,7})$/;

export interface DockerResourceLimits {
  /** CPU cores, as accepted by `--cpus`. */
  readonly cpus: number;
  /** Hard memory ceiling and swap ceiling, in MiB. */
  readonly memoryMb: number;
  /** Maximum processes inside the container. */
  readonly pids: number;
  /** Size of the writable PGDATA volume, in MiB. */
  readonly dataVolumeMb: number;
}

export const DEFAULT_DOCKER_LIMITS: DockerResourceLimits = {
  cpus: 1,
  memoryMb: 768,
  pids: 128,
  dataVolumeMb: 1024,
};

/**
 * Numeric uid:gid to run the container as. The pinned alpine image creates
 * `postgres` as 70:70. Override it when pinning a digest for an image whose
 * postgres user has a different uid.
 */
export const DEFAULT_DOCKER_USER = '70:70';

export interface DockerProviderOptions {
  /**
   * Explicit consent to create Docker resources. Provisioning fails closed
   * without it; the extension maps this to a user-facing setting.
   */
  readonly consent: boolean;
  readonly image?: string;
  readonly user?: string;
  readonly database?: string;
  readonly limits?: Partial<DockerResourceLimits>;
  readonly dockerPath?: string;
  /** How long to wait for the container's PostgreSQL to accept connections. */
  readonly readinessTimeoutMs?: number;
  /** Test seam for command construction only; a real run uses the docker CLI. */
  readonly exec?: DockerExec;
}

export interface DockerCommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

export type DockerExec = (
  args: readonly string[],
  timeoutMs: number,
) => Promise<DockerCommandResult>;

const DOCKER_GAPS = [
  'Docker daemon access is a powerful host capability. The container is not a hard security boundary against a compromised Docker administrator or a hostile local user.',
  'The logical snapshot does not reproduce ownership, grants, extensions, roles, publications, subscriptions or server processes.',
  'The tmpfs-backed PGDATA directory is destroyed with the container; nothing survives a sandbox reset or host reboot.',
  'Container CPU, memory, process and storage limits bound resource use but do not make a hostile SQL workload safe to run against untrusted code.',
] as const;

export function dockerSandboxDescriptor(): SandboxProviderDescriptor {
  return {
    kind: 'docker-postgres',
    engine: 'postgres',
    serverVersion: null,
    isolation: 'docker-container',
    fidelity: {
      nativeServer: true,
      timeoutEnforcement: 'postgres',
      catalog: 'full',
      wireProtocol: 'postgres',
      gaps: [...DOCKER_GAPS],
    },
  };
}

/**
 * Build the exact `docker run` argument vector. It is a separate exported
 * function so the security-relevant flags can be asserted without a daemon, and
 * so no user value is ever assembled into a shell string.
 */
export function dockerRunArgs(input: {
  readonly image: string;
  readonly user?: string;
  readonly containerName: string;
  readonly networkName: string;
  readonly envFile: string;
  readonly limits: DockerResourceLimits;
}): string[] {
  const { image, containerName, networkName, envFile, limits } = input;
  const user = input.user ?? DEFAULT_DOCKER_USER;
  const [uid, gid] = dockerUser(user);
  return [
    'run',
    '--detach',
    '--rm',
    '--name',
    containerName,
    '--label',
    'sequelflow.sandbox=true',
    '--network',
    networkName,
    // Loopback only, random host port. Never bind the database publicly.
    '--publish',
    '127.0.0.1::5432',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--read-only',
    '--user',
    user,
    // PGDATA and the runtime/socket directories are size-limited tmpfs mounts.
    // They are owned by the container user and disappear with the container,
    // so a read-only root filesystem needs no writable volume on the host.
    '--tmpfs',
    `/var/lib/postgresql/data:rw,noexec,nosuid,size=${limits.dataVolumeMb}m,mode=0700,uid=${uid},gid=${gid}`,
    '--tmpfs',
    `/var/run/postgresql:rw,noexec,nosuid,size=16m,mode=3777,uid=${uid},gid=${gid}`,
    '--tmpfs',
    `/tmp:rw,noexec,nosuid,size=64m,mode=1777,uid=${uid},gid=${gid}`,
    '--memory',
    `${limits.memoryMb}m`,
    '--memory-swap',
    `${limits.memoryMb}m`,
    '--cpus',
    String(limits.cpus),
    '--pids-limit',
    String(limits.pids),
    '--env-file',
    envFile,
    image,
  ];
}

function dockerUser(user: string): readonly [string, string] {
  const match = DOCKER_USER.exec(user);
  const uid = match?.[1];
  const gid = match?.[2];
  if (!uid || !gid) {
    throw new SandboxProviderError(
      'DOCKER_USER_INVALID',
      'The Docker sandbox user must be numeric uid:gid.',
    );
  }
  return [uid, gid];
}

export class DockerPostgresSandboxProvider implements SandboxProvider {
  private readonly image: string;
  private readonly user: string;
  private readonly database: string;
  private readonly limits: DockerResourceLimits;
  private readonly dockerPath: string;
  private readonly exec: DockerExec;

  constructor(private readonly options: DockerProviderOptions) {
    this.image = options.image?.trim() || DEFAULT_DOCKER_IMAGE;
    this.user = options.user?.trim() || DEFAULT_DOCKER_USER;
    this.database = options.database?.trim() || 'sequelflow_sandbox_docker';
    this.limits = { ...DEFAULT_DOCKER_LIMITS, ...options.limits };
    this.dockerPath = options.dockerPath?.trim() || 'docker';
    this.exec = options.exec ?? dockerCliExec(this.dockerPath);
    if (!DIGESTED_IMAGE.test(this.image)) {
      throw new SandboxProviderError(
        'DOCKER_IMAGE_NOT_PINNED',
        `The Docker sandbox image must be pinned by sha256 digest, not a mutable tag: ${this.image}`,
      );
    }
    if (!DOCKER_USER.test(this.user)) {
      throw new SandboxProviderError(
        'DOCKER_USER_INVALID',
        'The Docker sandbox user must be numeric uid:gid.',
      );
    }
    if (!DATABASE_NAME.test(this.database)) {
      throw new SandboxProviderError(
        'DOCKER_DATABASE_NAME',
        `The Docker sandbox database must match ${DATABASE_NAME}.`,
      );
    }
    if (
      !Number.isFinite(this.limits.cpus) ||
      this.limits.cpus <= 0 ||
      !Number.isInteger(this.limits.memoryMb) ||
      this.limits.memoryMb < 128 ||
      !Number.isInteger(this.limits.pids) ||
      this.limits.pids < 32 ||
      !Number.isInteger(this.limits.dataVolumeMb) ||
      this.limits.dataVolumeMb < 128
    ) {
      throw new SandboxProviderError(
        'DOCKER_LIMITS_INVALID',
        'Docker sandbox limits must be positive and within safe bounds.',
      );
    }
  }

  describe(): SandboxProviderDescriptor {
    return dockerSandboxDescriptor();
  }

  async provision(
    artifact: SnapshotArtifact,
    _limits?: Partial<SandboxLimits>,
  ): Promise<SandboxSession> {
    if (this.options.consent !== true) {
      throw new SandboxProviderError(
        'DOCKER_CONSENT_REQUIRED',
        'Creating a Docker sandbox requires explicit consent. Enable the SequelFlow Docker sandbox setting first.',
      );
    }
    await this.assertDaemon();
    await this.ensureImage();

    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const containerName = `sequelflow-sbx-${suffix}`;
    const networkName = `sequelflow-sbx-net-${suffix}`;
    if (!CONTAINER_NAME.test(containerName)) {
      throw new SandboxProviderError(
        'DOCKER_NAME_INVALID',
        'The generated container name was not safe.',
      );
    }
    const secret = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
    const envDir = await mkdtemp(path.join(tmpdir(), 'sequelflow-docker-'));
    const envFile = path.join(envDir, 'env');
    let containerStarted = false;
    let executor: PgExecutor | undefined;
    let database: SandboxDatabase | undefined;
    try {
      await writeFile(
        envFile,
        [
          `POSTGRES_USER=sequelflow`,
          `POSTGRES_PASSWORD=${secret}`,
          `POSTGRES_DB=${this.database}`,
          'POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 --auth-local=trust',
          '',
        ].join('\n'),
        { encoding: 'utf8', mode: 0o600 },
      );

      await this.docker(
        ['network', 'create', '--label', 'sequelflow.sandbox=true', networkName],
        60_000,
      );

      const args = dockerRunArgs({
        image: this.image,
        user: this.user,
        containerName,
        networkName,
        envFile,
        limits: this.limits,
      });
      await this.docker(args, 120_000);
      containerStarted = true;

      const port = await this.mappedPort(containerName);
      executor = await this.connectWhenReady(
        {
          host: '127.0.0.1',
          port,
          database: this.database,
          user: 'sequelflow',
          sslMode: 'disable',
          connectTimeoutMs: 5_000,
          applicationName: 'sequelflow-docker-sandbox',
        },
        secret,
      );

      await assertDedicatedSandboxDatabase(executor, this.database);
      database = await SandboxDatabase.provision(executor, artifact);
      return new DockerSandboxSession(
        database,
        descriptorWithVersion(this.describe(), database.serverVersion),
        async () => {
          await this.cleanup({
            containerName,
            networkName,
            envDir,
            containerStarted,
          });
        },
      );
    } catch (error) {
      await executor?.close().catch(() => undefined);
      await this.cleanup({ containerName, networkName, envDir, containerStarted });
      if (error instanceof SandboxProviderError) throw error;
      throw new SandboxProviderError(
        'DOCKER_PROVISION_FAILED',
        `The Docker sandbox could not be provisioned: ${errorMessage(error)}`,
      );
    }
  }

  private async assertDaemon(): Promise<void> {
    try {
      await this.docker(['version', '--format', '{{.Server.Version}}'], 20_000);
    } catch (error) {
      throw new SandboxProviderError(
        'DOCKER_UNAVAILABLE',
        `The Docker daemon is not available to this user: ${errorMessage(error)}`,
      );
    }
  }

  private async ensureImage(): Promise<void> {
    try {
      await this.docker(['image', 'inspect', this.image], 60_000);
      return;
    } catch {
      // The pinned digest is not present locally. Pulling by digest is the only
      // way to obtain exactly this image; a failed pull fails closed.
    }
    try {
      await this.docker(['pull', this.image], 600_000);
    } catch (error) {
      throw new SandboxProviderError(
        'DOCKER_IMAGE_UNAVAILABLE',
        `The pinned PostgreSQL image could not be pulled: ${errorMessage(error)}`,
      );
    }
  }

  private async mappedPort(containerName: string): Promise<number> {
    const output = await this.docker(['port', containerName, '5432/tcp'], 20_000);
    const match = /:(\d+)\s*$/.exec(output.stdout.trim());
    const port = match ? Number(match[1]) : NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new SandboxProviderError(
        'DOCKER_PORT_UNAVAILABLE',
        'The Docker sandbox did not publish a loopback port.',
      );
    }
    return port;
  }

  private async connectWhenReady(config: ConnectionConfig, password: string): Promise<PgExecutor> {
    const deadline = Date.now() + (this.options.readinessTimeoutMs ?? 60_000);
    let lastError: unknown;
    while (Date.now() < deadline) {
      try {
        return await PgExecutor.connect(config, password);
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    throw new SandboxProviderError(
      'DOCKER_START_TIMEOUT',
      `The Docker sandbox did not accept SQL connections in time: ${errorMessage(lastError)}`,
    );
  }

  private async cleanup(state: {
    readonly containerName: string;
    readonly networkName: string;
    readonly envDir: string;
    readonly containerStarted: boolean;
  }): Promise<void> {
    if (state.containerStarted) {
      await this.docker(['rm', '--force', '--volumes', state.containerName], 120_000).catch(
        () => undefined,
      );
    }
    await this.docker(['network', 'rm', state.networkName], 60_000).catch(() => undefined);
    await rm(state.envDir, { recursive: true, force: true }).catch(() => undefined);
  }

  private docker(args: readonly string[], timeoutMs: number): Promise<DockerCommandResult> {
    return this.exec(args, timeoutMs);
  }
}

class DockerSandboxSession implements SandboxSession {
  private closed = false;

  constructor(
    private readonly database: SandboxDatabase,
    readonly descriptor: SandboxProviderDescriptor,
    private readonly removeResources: () => Promise<void>,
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
    await this.close();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.database.close();
    } finally {
      await this.removeResources();
    }
  }
}

function dockerCliExec(dockerPath: string): DockerExec {
  return (args, timeoutMs) =>
    new Promise((resolve, reject) => {
      execFile(
        dockerPath,
        [...args],
        { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
        (error, stdout, stderr) => {
          if (error) {
            reject(
              new Error(
                `${error.message}${stderr ? `: ${String(stderr).trim().slice(0, 500)}` : ''}`,
              ),
            );
            return;
          }
          resolve({ stdout: String(stdout), stderr: String(stderr) });
        },
      );
    });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
}
