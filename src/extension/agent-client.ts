import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { BoundedLineReader, encodeLine } from '../protocol/lines';
import {
  AGENT_PROTOCOL_VERSION,
  MAX_IPC_MESSAGE_BYTES,
  responseEnvelopeSchema,
  validateMethodParams,
  validateMethodResult,
  type AgentErrorPayload,
  type MethodName,
  type MethodParams,
  type MethodResult,
  type SandboxProviderDescriptor,
} from '../protocol/agent';

export class AgentClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AgentClientError';
  }
}

interface Pending {
  readonly method: string;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

export interface AgentClientOptions {
  readonly agentPath: string;
  /** Durable promotion ledger path passed to the agent process. */
  readonly ledgerPath?: string;
  /** Review history path passed to the agent process. */
  readonly historyPath?: string;
  readonly historyRetentionDays?: number;
  readonly historyStoreImages?: boolean;
  /** Sandbox engine. Docker is used only when selected and consented to. */
  readonly sandboxProvider?: 'pglite' | 'docker';
  readonly dockerConsent?: boolean;
  readonly dockerImage?: string;
  readonly dockerLimits?: {
    readonly cpus?: number;
    readonly memoryMb?: number;
    readonly pids?: number;
    readonly dataVolumeMb?: number;
  };
  readonly onExit?: (message: string) => void;
}

export interface AgentHello {
  readonly agentVersion: string;
  readonly protocolVersion: number;
  readonly nodeVersion?: string;
  readonly features?: {
    readonly sandbox?: string;
    readonly dockerSandbox?: boolean;
    readonly promotion?: readonly string[];
    readonly provider?: SandboxProviderDescriptor;
  };
}

export class AgentClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private stdout: Readable | undefined;
  private reader: BoundedLineReader | undefined;
  private protocolFailed = false;
  private readonly handleStdout = (chunk: Buffer): void => this.onStdout(chunk);
  private readonly pending = new Map<string, Pending>();
  private starting: Promise<void> | undefined;
  private stderrTail = '';
  private disposed = false;

  constructor(private readonly options: AgentClientOptions) {}

  /** Process id of the running agent, for diagnostics and host-level tests. */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  async start(): Promise<void> {
    if (this.disposed) throw new AgentClientError('AGENT_DISPOSED', 'The agent is shut down.');
    if (this.child) return;
    if (this.starting) return this.starting;
    this.starting = new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [this.options.agentPath], {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          ...(this.options.ledgerPath ? { SEQUELFLOW_LEDGER_PATH: this.options.ledgerPath } : {}),
          ...(this.options.historyPath
            ? { SEQUELFLOW_HISTORY_PATH: this.options.historyPath }
            : {}),
          ...(this.options.historyRetentionDays !== undefined
            ? { SEQUELFLOW_HISTORY_RETENTION_DAYS: String(this.options.historyRetentionDays) }
            : {}),
          ...(this.options.historyStoreImages !== undefined
            ? { SEQUELFLOW_HISTORY_STORE_IMAGES: this.options.historyStoreImages ? '1' : '0' }
            : {}),
          ...(this.options.sandboxProvider
            ? { SEQUELFLOW_SANDBOX_PROVIDER: this.options.sandboxProvider }
            : {}),
          // Consent is only ever forwarded as an explicit boolean. A missing
          // setting must keep the Docker provider fail-closed.
          ...(this.options.dockerConsent !== undefined
            ? { SEQUELFLOW_DOCKER_CONSENT: this.options.dockerConsent ? '1' : '0' }
            : {}),
          ...(this.options.dockerImage
            ? { SEQUELFLOW_DOCKER_IMAGE: this.options.dockerImage }
            : {}),
          ...(this.options.dockerLimits?.cpus !== undefined
            ? { SEQUELFLOW_DOCKER_CPUS: String(this.options.dockerLimits.cpus) }
            : {}),
          ...(this.options.dockerLimits?.memoryMb !== undefined
            ? { SEQUELFLOW_DOCKER_MEMORY_MB: String(this.options.dockerLimits.memoryMb) }
            : {}),
          ...(this.options.dockerLimits?.pids !== undefined
            ? { SEQUELFLOW_DOCKER_PIDS: String(this.options.dockerLimits.pids) }
            : {}),
          ...(this.options.dockerLimits?.dataVolumeMb !== undefined
            ? { SEQUELFLOW_DOCKER_DATA_MB: String(this.options.dockerLimits.dataVolumeMb) }
            : {}),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.child = child;
      this.stderrTail = '';
      this.protocolFailed = false;
      this.reader = new BoundedLineReader({
        maxBytes: MAX_IPC_MESSAGE_BYTES,
        onLine: (line) => this.onLine(line),
        onOverflow: () =>
          this.failProtocol(
            'MESSAGE_TOO_LARGE',
            `The agent sent a response larger than the ${MAX_IPC_MESSAGE_BYTES}-byte IPC limit.`,
          ),
      });
      this.stdout = child.stdout;
      child.stdout.on('data', this.handleStdout);
      child.stderr.on('data', (chunk: Buffer) => {
        this.stderrTail = `${this.stderrTail}${chunk.toString('utf8')}`.slice(-4_000);
      });
      child.once('spawn', () => resolve());
      child.once('error', (error) => {
        this.failAll(
          new AgentClientError(
            'AGENT_START_FAILED',
            `Could not start the SequelFlow agent: ${error.message}`,
          ),
        );
        reject(error);
      });
      child.once('exit', (code, signal) => {
        const wasDisposed = this.disposed;
        this.cleanupChild();
        if (!wasDisposed) {
          const detail = this.stderrTail.trim().split('\n').slice(-3).join(' ').slice(0, 500);
          const message = `The SequelFlow agent stopped unexpectedly (${signal ?? `code ${code}`}).${
            detail ? ` ${detail}` : ''
          }`;
          this.failAll(new AgentClientError('AGENT_STOPPED', message));
          this.options.onExit?.(message);
        }
      });
    }).finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  /** Sends a request and returns the request id plus its pending response. */
  send<M extends MethodName>(
    method: M,
    params: MethodParams<M>,
    timeoutMs?: number,
  ): { id: string; promise: Promise<MethodResult<M>> };
  send<T>(method: string, params: unknown, timeoutMs?: number): { id: string; promise: Promise<T> };
  send<T>(
    method: string,
    params: unknown,
    timeoutMs = 30_000,
  ): { id: string; promise: Promise<T> } {
    const id = `req_${randomUUID()}`;
    if (this.protocolFailed) {
      return {
        id,
        promise: Promise.reject(
          new AgentClientError(
            'AGENT_STOPPED',
            'The agent violated the IPC protocol and was stopped.',
          ),
        ),
      };
    }
    const validation = validateMethodParams(method, params);
    if (!validation.ok) {
      const location = validation.path ? ` at ${validation.path}` : '';
      return {
        id,
        promise: Promise.reject(
          new AgentClientError(
            'INVALID_REQUEST',
            `The ${method} request is invalid${location}: ${
              validation.message ?? 'the payload did not match the method contract'
            }`,
            { method, path: validation.path },
          ),
        ),
      };
    }
    const encoded = encodeLine(
      { v: AGENT_PROTOCOL_VERSION, id, method, params },
      MAX_IPC_MESSAGE_BYTES,
    );
    if (!encoded.ok) {
      const tooLarge = encoded.reason === 'too-large';
      return {
        id,
        promise: Promise.reject(
          new AgentClientError(
            tooLarge ? 'MESSAGE_TOO_LARGE' : 'INVALID_REQUEST',
            tooLarge
              ? `The ${method} request exceeds the ${MAX_IPC_MESSAGE_BYTES}-byte IPC limit.`
              : `The ${method} request could not be serialized.`,
            { method },
          ),
        ),
      };
    }
    const promise = (async () => {
      await this.start();
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(
            new AgentClientError(
              'AGENT_TIMEOUT',
              `The SequelFlow agent did not answer within ${Math.round(timeoutMs / 1000)} seconds.`,
            ),
          );
        }, timeoutMs);
        this.pending.set(id, {
          method,
          resolve: resolve as (result: unknown) => void,
          reject,
          timer,
        });
        const child = this.child;
        if (!child || !child.stdin.writable) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new AgentClientError('AGENT_STOPPED', 'The SequelFlow agent is not running.'));
          return;
        }
        child.stdin.write(`${encoded.text}\n`);
      });
    })();
    return { id, promise };
  }

  request<M extends MethodName>(
    method: M,
    params: MethodParams<M>,
    timeoutMs?: number,
  ): Promise<MethodResult<M>>;
  request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T>;
  request<T>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    return this.send<T>(method, params, timeoutMs).promise;
  }

  async cancel(requestId: string): Promise<boolean> {
    try {
      const result = await this.request('cancel', { requestId }, 10_000);
      return result.cancelled;
    } catch {
      return false;
    }
  }

  async hello(): Promise<AgentHello> {
    // The result contract, including the provider descriptor, is validated by
    // the response-contract check in onLine before this value is returned.
    return this.request('hello', { protocolVersion: AGENT_PROTOCOL_VERSION }, 20_000);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const child = this.child;
    if (child) {
      try {
        await this.request('shutdown', {}, 5_000);
      } catch {
        // Best effort.
      }
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    }
    this.cleanupChild();
  }

  private onStdout(chunk: Buffer): void {
    this.reader?.write(chunk);
  }

  /**
   * A line that exceeds the IPC cap means the agent is not speaking the
   * protocol we declared. Stop reading, fail every pending request, and kill the
   * process rather than buffer an unbounded amount of data in the extension host.
   */
  private failProtocol(code: string, message: string): void {
    this.protocolFailed = true;
    this.reader?.stop();
    this.failAll(new AgentClientError(code, message));
    try {
      this.child?.kill();
    } catch {
      // Already gone.
    }
  }

  private onLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const envelope = responseEnvelopeSchema.safeParse(parsed);
    if (!envelope.success || envelope.data.type !== 'response') return;
    const response = envelope.data;
    const pending = this.pending.get(response.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(response.id);
    if (response.ok) {
      const validation = validateMethodResult(pending.method, response.result);
      if (!validation.ok) {
        const location = validation.path ? ` at ${validation.path}` : '';
        pending.reject(
          new AgentClientError(
            'INVALID_RESPONSE',
            `The agent returned an invalid ${pending.method} response${location}: ${
              validation.message ?? 'the payload did not match the method contract'
            }`,
            { method: pending.method, path: validation.path },
          ),
        );
        return;
      }
      pending.resolve(response.result);
    } else {
      const error: AgentErrorPayload = response.error;
      pending.reject(new AgentClientError(error.code, error.message, error.details));
    }
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  private cleanupChild(): void {
    this.stdout?.removeListener('data', this.handleStdout);
    this.stdout = undefined;
    this.reader?.stop();
    this.reader = undefined;
    this.child = undefined;
    this.starting = undefined;
    this.failAll(new AgentClientError('AGENT_STOPPED', 'The SequelFlow agent is not running.'));
  }
}
