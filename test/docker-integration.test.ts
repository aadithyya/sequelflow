import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { PGliteExecutor } from '../src/agent/postgres/pglite-executor';
import { buildConformanceArtifact } from '../src/agent/sandbox/conformance';
import { DockerPostgresSandboxProvider } from '../src/agent/sandbox/docker-provider';
import type { SnapshotArtifact } from '../src/agent/sandbox/snapshot';

/**
 * Real Docker provisioning. This suite only runs when the environment opts in,
 * because it needs a Docker daemon, network access to pull the pinned image and
 * the ability to create containers. CI sets SEQUELFLOW_REQUIRE_DOCKER=1, so a
 * missing daemon there fails the job instead of silently skipping.
 *
 * Nothing here mocks Docker: the provider creates and removes real resources.
 * A local run without a daemon is reported as NOT TESTED, never as a pass.
 */

const exec = promisify(execFile);
const required = process.env.SEQUELFLOW_REQUIRE_DOCKER === '1';

async function assertDockerDaemon(): Promise<void> {
  await exec('docker', ['version', '--format', '{{.Server.Version}}']).catch((error: unknown) => {
    throw new Error(
      `SEQUELFLOW_REQUIRE_DOCKER=1 requires a working Docker daemon: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  });
}

async function sandboxContainers(): Promise<string[]> {
  const { stdout } = await exec('docker', [
    'ps',
    '--all',
    '--filter',
    'label=sequelflow.sandbox=true',
    '--format',
    '{{.Names}}',
  ]);
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

async function sandboxNetworks(): Promise<string[]> {
  const { stdout } = await exec('docker', [
    'network',
    'ls',
    '--filter',
    'label=sequelflow.sandbox=true',
    '--format',
    '{{.Name}}',
  ]);
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

let artifact: SnapshotArtifact | undefined;

async function conformanceArtifact(): Promise<SnapshotArtifact> {
  if (artifact) return artifact;
  const source = await PGliteExecutor.create();
  try {
    artifact = await buildConformanceArtifact(source);
  } finally {
    await source.close();
  }
  return artifact;
}

describe.skipIf(!required)('Docker PostgreSQL sandbox (real daemon)', () => {
  beforeAll(async () => {
    await assertDockerDaemon();
  });

  it('provisions, executes SQL, and removes every resource it created', async () => {
    const provider = new DockerPostgresSandboxProvider({
      consent: true,
      readinessTimeoutMs: 180_000,
    });
    const containersBefore = await sandboxContainers();
    const networksBefore = await sandboxNetworks();

    const session = await provider.provision(await conformanceArtifact());
    try {
      expect(session.descriptor.kind).toBe('docker-postgres');
      expect(session.descriptor.isolation).toBe('docker-container');
      expect(session.schemaMatchesSource).toBe(true);

      const result = await session.execute({
        contextId: 'ctx_docker_integration',
        sql: 'SELECT 1::int AS one',
        statementType: 'SelectStmt',
        readOnly: true,
        schemaMutation: false,
      });
      expect(result.rows).toEqual([{ one: 1 }]);

      // A real write runs with change capture, exactly as the extension does.
      const write = await session.execute({
        contextId: 'ctx_docker_integration',
        sql: 'UPDATE public.accounts SET balance = balance + 1 WHERE id = 1',
        statementType: 'UpdateStmt',
        readOnly: false,
        schemaMutation: false,
      });
      expect(write.changes.length).toBeGreaterThan(0);
    } finally {
      await session.close();
    }

    const containersAfter = await sandboxContainers();
    const networksAfter = await sandboxNetworks();
    expect(containersAfter.filter((name) => !containersBefore.includes(name))).toEqual([]);
    expect(networksAfter.filter((name) => !networksBefore.includes(name))).toEqual([]);
  }, 300_000);
});
