import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import type { SandboxExecutionResult } from '../../core/changes/types';
import type { TableInfo } from '../postgres/introspect';
import type { SandboxLimits, SandboxStatement } from './sandbox-database';
import type { SnapshotArtifact } from './snapshot';
import type {
  SandboxWorkerRequest,
  SandboxWorkerResponse,
  WorkerProvisionResult,
  WorkerRefreshResult,
} from './worker-protocol';

export class SandboxWorkerError extends Error {
  constructor(
    readonly code: 'WORKER_TIMEOUT' | 'WORKER_CRASHED' | 'WORKER_CANCELLED' | 'WORKER_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'SandboxWorkerError';
  }
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

export interface SandboxWorkerClientOptions {
  readonly workerPath: string;
}

export class SandboxWorkerClient {
  private readonly worker: Worker;
  private readonly pending = new Map<string, Pending>();
  private readonly ready: Promise<void>;
  private dead = false;
  private closing = false;

  constructor(options: SandboxWorkerClientOptions) {
    this.worker = new Worker(options.workerPath, {
      stdout: true,
      stderr: true,
      resourceLimits: {
        maxOldGenerationSizeMb: 2048,
        maxYoungGenerationSizeMb: 256,
      },
    });
    this.worker.stdout?.resume();
    this.worker.stderr?.resume();
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new SandboxWorkerError('WORKER_TIMEOUT', 'The sandbox worker did not start in time.'),
        );
        void this.terminate();
      }, 20_000);
      const onMessage = (message: SandboxWorkerResponse): void => {
        if (message.type === 'ready') {
          clearTimeout(timer);
          this.worker.off('message', onMessage);
          resolve();
        }
      };
      this.worker.on('message', onMessage);
      this.worker.once('error', (error) => {
        clearTimeout(timer);
        reject(
          new SandboxWorkerError(
            'WORKER_CRASHED',
            `The sandbox worker failed to start: ${error.message}`,
          ),
        );
      });
    });
    this.worker.on('message', (message: SandboxWorkerResponse) => this.onMessage(message));
    this.worker.on('error', (error) => this.fail(`The sandbox worker crashed: ${error.message}`));
    this.worker.on('exit', (code) => {
      if (!this.closing) {
        this.fail(`The sandbox worker exited unexpectedly (code ${code}).`);
      }
    });
  }

  async provision(
    artifact: SnapshotArtifact,
    limits?: Partial<SandboxLimits>,
  ): Promise<WorkerProvisionResult> {
    await this.ready;
    return this.request<WorkerProvisionResult>(
      { type: 'provision', requestId: randomUUID(), artifact, limits },
      30_000,
    );
  }

  async execute(statement: SandboxStatement): Promise<SandboxExecutionResult> {
    const timeout = (statement.limits?.statementTimeoutMs ?? 30_000) + 5_000;
    return this.request<SandboxExecutionResult>(
      { type: 'execute', requestId: randomUUID(), statement },
      timeout,
    );
  }

  async refresh(): Promise<WorkerRefreshResult> {
    return this.request<WorkerRefreshResult>({ type: 'refresh', requestId: randomUUID() }, 20_000);
  }

  async close(): Promise<void> {
    if (this.dead) return;
    this.closing = true;
    try {
      await this.request({ type: 'close', requestId: randomUUID() }, 5_000);
    } catch {
      // The worker is terminated below regardless.
    }
    await this.terminate();
  }

  /** Stop the worker immediately. Pending work fails with WORKER_CANCELLED. */
  async cancel(reason = 'The sandbox operation was cancelled.'): Promise<void> {
    this.closing = true;
    await this.terminate();
    this.rejectAll(new SandboxWorkerError('WORKER_CANCELLED', reason));
  }

  private request<T>(message: SandboxWorkerRequest, timeoutMs: number): Promise<T> {
    if (this.dead) {
      return Promise.reject(
        new SandboxWorkerError('WORKER_CRASHED', 'The sandbox worker is not running.'),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(message.requestId);
        const error = new SandboxWorkerError(
          'WORKER_TIMEOUT',
          `The sandbox operation exceeded its ${Math.round(timeoutMs / 1000)} second limit and was stopped. The sandbox must be recreated before it can be used again.`,
        );
        reject(error);
        void this.terminate();
        this.rejectAll(error);
      }, timeoutMs);
      this.pending.set(message.requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      try {
        this.worker.postMessage(message);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(message.requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private onMessage(message: SandboxWorkerResponse): void {
    if (message.type === 'ready') return;
    if (message.type === 'fatal') {
      this.fail(message.error);
      return;
    }
    const pending = this.pending.get(message.requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.requestId);
    if (message.ok) {
      pending.resolve(message.result);
    } else {
      pending.reject(new SandboxWorkerError('WORKER_FAILED', message.error));
    }
  }

  private fail(message: string): void {
    if (this.dead) return;
    this.dead = true;
    this.rejectAll(new SandboxWorkerError('WORKER_CRASHED', message));
  }

  private rejectAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  private async terminate(): Promise<void> {
    if (this.dead) return;
    this.dead = true;
    try {
      await this.worker.terminate();
    } catch {
      // Already gone.
    }
  }

  get isAlive(): boolean {
    return !this.dead;
  }
}

export type { TableInfo };
