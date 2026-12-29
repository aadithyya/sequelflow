import { access } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DOCKER_IMAGE,
  DEFAULT_DOCKER_LIMITS,
  DockerPostgresSandboxProvider,
  dockerRunArgs,
  type DockerCommandResult,
} from '../src/agent/sandbox/docker-provider';
import { SandboxProviderError } from '../src/agent/sandbox/provider';
import type { SnapshotArtifact } from '../src/agent/sandbox/snapshot';

/**
 * These tests never contact a Docker daemon. They pin down the exact command
 * vector, the fail-closed consent path, and cleanup behaviour, which are the
 * parts that decide what a sandbox is allowed to do to the host.
 */

const ARTIFACT: SnapshotArtifact = {
  version: 1,
  id: 'snap_docker_test',
  capturedAt: '2026-01-01T00:00:00.000Z',
  dataMode: 'none',
  source: { database: 'app', version: '17.6', fingerprint: 'a'.repeat(64) },
  tables: [],
  preDataSql: [],
  data: [],
  postDataSql: [],
  sequenceResetSql: [],
  warnings: [],
  includedDataTables: [],
  rowCount: 0,
  partial: false,
  partialReasons: [],
  limits: {
    maxRows: 0,
    maxBytes: 0,
    maxRowBytes: 0,
    maxDurationMs: 0,
    batchRows: 0,
  },
  consistency: 'repeatable-read-read-only',
  fingerprint: 'f'.repeat(64),
};

interface FakeCall {
  readonly args: readonly string[];
}

function fakeExec(
  handler: (args: readonly string[]) => DockerCommandResult | Promise<DockerCommandResult>,
): {
  exec: (args: readonly string[], timeoutMs: number) => Promise<DockerCommandResult>;
  calls: FakeCall[];
} {
  const calls: FakeCall[] = [];
  return {
    calls,
    exec: async (args) => {
      calls.push({ args });
      return handler(args);
    },
  };
}

describe('docker run argument vector', () => {
  const args = dockerRunArgs({
    image: DEFAULT_DOCKER_IMAGE,
    containerName: 'sequelflow-sbx-0123456789ab',
    networkName: 'sequelflow-sbx-net-0123456789ab',
    envFile: '/tmp/sequelflow-docker-x/env',
    limits: { cpus: 2, memoryMb: 1024, pids: 96, dataVolumeMb: 2048 },
  });

  function value(flag: string): string | undefined {
    const index = args.indexOf(flag);
    return index === -1 ? undefined : args[index + 1];
  }

  it('drops every capability and forbids privilege escalation', () => {
    expect(value('--cap-drop')).toBe('ALL');
    expect(value('--security-opt')).toBe('no-new-privileges:true');
    expect(args).toContain('--read-only');
    expect(value('--user')).toBe('70:70');
  });

  it('publishes only on loopback with an ephemeral port', () => {
    expect(value('--publish')).toBe('127.0.0.1::5432');
    expect(args.join(' ')).not.toContain('0.0.0.0');
    expect(value('--network')).toBe('sequelflow-sbx-net-0123456789ab');
  });

  it('applies CPU, memory, swap, process and storage ceilings', () => {
    expect(value('--cpus')).toBe('2');
    expect(value('--memory')).toBe('1024m');
    expect(value('--memory-swap')).toBe('1024m');
    expect(value('--pids-limit')).toBe('96');
    expect(args.find((argument) => argument.startsWith('/var/lib/postgresql/data:'))).toBe(
      '/var/lib/postgresql/data:rw,noexec,nosuid,size=2048m,mode=0700,uid=70,gid=70',
    );
    expect(args).toContain('/var/run/postgresql:rw,noexec,nosuid,size=16m,mode=3777,uid=70,gid=70');
    expect(args).toContain('/tmp:rw,noexec,nosuid,size=64m,mode=1777,uid=70,gid=70');
  });

  it('rejects a shell-like or non-numeric container user', () => {
    expect(
      () =>
        new DockerPostgresSandboxProvider({
          consent: true,
          user: 'root; rm -rf /',
        }),
    ).toThrow(/numeric uid:gid/);
  });

  it('passes the pinned digest image and no shell string', () => {
    expect(args.at(-1)).toBe(DEFAULT_DOCKER_IMAGE);
    expect(args[0]).toBe('run');
    expect(args.every((argument) => !/[\n;&|`$]/.test(argument))).toBe(true);
  });

  it('uses temporary credentials from a file, never argv', () => {
    expect(value('--env-file')).toBe('/tmp/sequelflow-docker-x/env');
    expect(args.join(' ')).not.toContain('POSTGRES_PASSWORD=');
  });
});

describe('docker provider policy', () => {
  it('rejects an image that is not pinned by digest', () => {
    expect(
      () => new DockerPostgresSandboxProvider({ consent: true, image: 'postgres:17.6-alpine' }),
    ).toThrow(/pinned by sha256 digest/);
  });

  it('accepts the default pinned image', () => {
    expect(DEFAULT_DOCKER_IMAGE).toMatch(/@sha256:[a-f0-9]{64}$/);
    expect(() => new DockerPostgresSandboxProvider({ consent: true })).not.toThrow();
  });

  it('refuses to provision without explicit consent before touching the daemon', async () => {
    const { exec, calls } = fakeExec(() => ({ stdout: '', stderr: '' }));
    const provider = new DockerPostgresSandboxProvider({ consent: false, exec });
    await expect(provider.provision(ARTIFACT)).rejects.toBeInstanceOf(SandboxProviderError);
    await expect(provider.provision(ARTIFACT)).rejects.toMatchObject({
      code: 'DOCKER_CONSENT_REQUIRED',
    });
    expect(calls).toEqual([]);
  });

  it('fails closed when the daemon is unavailable', async () => {
    const { exec } = fakeExec(() => {
      throw new Error('Cannot connect to the Docker daemon');
    });
    const provider = new DockerPostgresSandboxProvider({ consent: true, exec });
    await expect(provider.provision(ARTIFACT)).rejects.toMatchObject({
      code: 'DOCKER_UNAVAILABLE',
    });
  });

  it('refuses unsafe resource limits', () => {
    expect(
      () => new DockerPostgresSandboxProvider({ consent: true, limits: { memoryMb: 16 } }),
    ).toThrow(/within safe bounds/);
    expect(() => new DockerPostgresSandboxProvider({ consent: true, limits: { pids: 1 } })).toThrow(
      /within safe bounds/,
    );
  });
});

describe('docker provider lifecycle', () => {
  it('cleans up the container, network and credential file when the server cannot start', async () => {
    const { exec, calls } = fakeExec((args) => {
      if (args[0] === 'version') return { stdout: '27.0.0\n', stderr: '' };
      if (args[0] === 'image') return { stdout: '[]', stderr: '' };
      if (args[0] === 'network') return { stdout: 'net', stderr: '' };
      if (args[0] === 'run') return { stdout: 'container-id', stderr: '' };
      // A port that refuses instantly: the readiness loop gives up.
      if (args[0] === 'port') return { stdout: '127.0.0.1:1\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const provider = new DockerPostgresSandboxProvider({
      consent: true,
      exec,
      readinessTimeoutMs: 600,
    });
    await expect(provider.provision(ARTIFACT)).rejects.toMatchObject({
      code: 'DOCKER_START_TIMEOUT',
    });
    const commands = calls.map((call) => call.args.slice(0, 2).join(' '));
    expect(commands).toContain('network create');
    expect(commands).toContain('run --detach');
    expect(commands).toContain('rm --force');
    expect(commands).toContain('network rm');
    const remove = calls.find((call) => call.args[0] === 'rm');
    expect(remove?.args).toContain('--volumes');
    // The temporary credential file must be gone, not merely unreferenced.
    const run = calls.find((call) => call.args[0] === 'run');
    const envFileIndex = run?.args.indexOf('--env-file') ?? -1;
    const envFile = envFileIndex >= 0 ? run?.args[envFileIndex + 1] : undefined;
    expect(envFile).toBeTruthy();
    expect(run?.args.join(' ')).not.toContain('POSTGRES_PASSWORD=');
    await expect(access(String(envFile))).rejects.toBeDefined();
    await expect(access(path.dirname(String(envFile)))).rejects.toBeDefined();
  }, 90_000);

  it('never pulls a mutable tag when the pinned image is missing', async () => {
    const { exec, calls } = fakeExec((args) => {
      if (args[0] === 'version') return { stdout: '27.0.0\n', stderr: '' };
      if (args[0] === 'image') throw new Error('No such image');
      if (args[0] === 'pull') throw new Error('pull denied');
      return { stdout: '', stderr: '' };
    });
    const provider = new DockerPostgresSandboxProvider({ consent: true, exec });
    await expect(provider.provision(ARTIFACT)).rejects.toMatchObject({
      code: 'DOCKER_IMAGE_UNAVAILABLE',
    });
    const pull = calls.find((call) => call.args[0] === 'pull');
    expect(pull?.args).toEqual(['pull', DEFAULT_DOCKER_IMAGE]);
  });
});

describe('docker descriptor', () => {
  it('reports Docker isolation and its fidelity gaps', () => {
    const provider = new DockerPostgresSandboxProvider({ consent: true });
    const descriptor = provider.describe();
    expect(descriptor.kind).toBe('docker-postgres');
    expect(descriptor.isolation).toBe('docker-container');
    expect(descriptor.fidelity.nativeServer).toBe(true);
    expect(descriptor.fidelity.gaps.join(' ')).toMatch(/not a hard security boundary/);
  });

  it('defaults to bounded but usable limits', () => {
    expect(DEFAULT_DOCKER_LIMITS.memoryMb).toBeGreaterThanOrEqual(512);
    expect(DEFAULT_DOCKER_LIMITS.pids).toBeGreaterThanOrEqual(64);
    expect(DEFAULT_DOCKER_LIMITS.cpus).toBeLessThanOrEqual(2);
  });
});
