import net from 'node:net';
import type { ConnectionConfig, SslMode } from '../src/core/connection/types';
import { PgExecutor } from '../src/agent/postgres/pg-executor';

/**
 * Shared plumbing for the M17 native tests. Every helper is explicit about the
 * database it touches: the native suites are only allowed to create, empty and
 * drop databases whose name carries the `sequelflow_` test prefix.
 */

export const NATIVE_TEST_DATABASE_PREFIX = 'sequelflow_';

export function nativeUrl(): string | undefined {
  const value = process.env.SEQUELFLOW_NATIVE_PG_URL?.trim();
  return value ? value : undefined;
}

export function requireNativeUrl(): string {
  const url = nativeUrl();
  if (!url) {
    throw new Error('SEQUELFLOW_NATIVE_PG_URL is required for this test.');
  }
  return url;
}

export function parsePostgresUrl(raw: string): { config: ConnectionConfig; password: string } {
  const url = new URL(raw);
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('SEQUELFLOW_NATIVE_PG_URL must use the postgres:// or postgresql:// scheme.');
  }
  const sslMode = (url.searchParams.get('sslmode') ?? 'disable') as SslMode;
  if (!['disable', 'require', 'verify-ca', 'verify-full'].includes(sslMode)) {
    throw new Error(`Unsupported sslmode in SEQUELFLOW_NATIVE_PG_URL: ${sslMode}`);
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!database) throw new Error('SEQUELFLOW_NATIVE_PG_URL must include a database name.');
  return {
    config: {
      host: url.hostname || '127.0.0.1',
      port: url.port ? Number(url.port) : 5432,
      database,
      user: decodeURIComponent(url.username),
      sslMode,
      connectTimeoutMs: 15_000,
      applicationName: 'sequelflow-m17',
    },
    password: decodeURIComponent(url.password),
  };
}

export function databaseUrl(raw: string, database: string): string {
  const url = new URL(raw);
  url.pathname = `/${database}`;
  return url.toString();
}

export interface NativeTarget {
  readonly config: ConnectionConfig;
  readonly password: string;
  readonly database: string;
}

export function nativeTarget(database: string, raw = requireNativeUrl()): NativeTarget {
  const { config, password } = parsePostgresUrl(databaseUrl(raw, database));
  return { config, password, database };
}

export async function connectNative(database: string): Promise<PgExecutor> {
  const target = nativeTarget(database);
  return PgExecutor.connect(target.config, target.password);
}

/**
 * Create a fresh database through the maintenance database. Names are checked
 * before any destructive statement, so a mistaken URL cannot drop an
 * application database.
 */
export async function resetNativeDatabase(database: string): Promise<void> {
  if (!database.startsWith(NATIVE_TEST_DATABASE_PREFIX)) {
    throw new Error(
      `Refusing to reset database "${database}": the name must start with ${NATIVE_TEST_DATABASE_PREFIX}.`,
    );
  }
  const admin = await connectNative('postgres');
  try {
    await admin.exec(`DROP DATABASE IF EXISTS ${quoteIdent(database)} WITH (FORCE)`);
    await admin.exec(`CREATE DATABASE ${quoteIdent(database)}`);
  } finally {
    await admin.close();
  }
}

export async function dropNativeDatabase(database: string): Promise<void> {
  if (!database.startsWith(NATIVE_TEST_DATABASE_PREFIX)) return;
  const admin = await connectNative('postgres');
  try {
    await admin.exec(`DROP DATABASE IF EXISTS ${quoteIdent(database)} WITH (FORCE)`);
  } finally {
    await admin.close();
  }
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * A TCP proxy that can sever the PostgreSQL connection at the COMMIT boundary.
 *
 * `drop-after-commit` forwards the client's COMMIT to the server and destroys
 * the client socket as soon as the server responds. PostgreSQL has already
 * committed when it sends that response, but the client never sees it.
 *
 * `drop-before-commit` destroys both sockets when it sees COMMIT, so the server
 * never receives it and will roll the transaction back when the backend exits.
 *
 * The proxy is unarmed until `arm()` is called, so introspection and planning
 * traffic is unaffected.
 */
export class CommitFaultProxy {
  readonly port: number;
  private readonly server: net.Server;
  private mode: 'drop-after-commit' | 'drop-before-commit' | undefined;
  private readonly sockets = new Set<net.Socket>();
  private fired = false;
  private dropNextUpstreamResponse = false;

  private constructor(
    server: net.Server,
    port: number,
    private readonly upstreamPort: number,
  ) {
    this.server = server;
    this.port = port;
  }

  static async start(upstreamPort: number): Promise<CommitFaultProxy> {
    const proxy = new CommitFaultProxy(new net.Server(), 0, upstreamPort);
    await new Promise<void>((resolve, reject) => {
      proxy.server.once('error', reject);
      proxy.server.listen(0, '127.0.0.1', () => {
        const address = proxy.server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('The fault proxy did not receive a TCP port.'));
          return;
        }
        (proxy as { port: number }).port = address.port;
        resolve();
      });
    });
    proxy.server.on('connection', (client) => proxy.onConnection(client));
    return proxy;
  }

  arm(mode: 'drop-after-commit' | 'drop-before-commit'): void {
    this.mode = mode;
    this.fired = false;
  }

  get intervened(): boolean {
    return this.fired;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private onConnection(client: net.Socket): void {
    client.setNoDelay(true);
    const upstream = net.connect(this.upstreamPort, '127.0.0.1');
    upstream.setNoDelay(true);
    this.sockets.add(client);
    this.sockets.add(upstream);

    const closeBoth = (): void => {
      client.destroy();
      upstream.destroy();
      this.sockets.delete(client);
      this.sockets.delete(upstream);
    };

    client.on('error', closeBoth);
    upstream.on('error', closeBoth);
    client.on('close', () => {
      upstream.destroy();
      this.sockets.delete(client);
      this.sockets.delete(upstream);
    });
    upstream.on('close', () => {
      client.destroy();
      this.sockets.delete(client);
      this.sockets.delete(upstream);
    });

    let clientBuffer = Buffer.alloc(0);
    client.on('data', (chunk) => {
      if (!this.mode || this.fired) {
        upstream.write(chunk);
        return;
      }
      clientBuffer = Buffer.concat([clientBuffer, chunk]);
      if (!hasCommitMessage(clientBuffer)) {
        upstream.write(chunk);
        return;
      }
      this.fired = true;
      if (this.mode === 'drop-before-commit') {
        closeBoth();
        return;
      }
      // Forward COMMIT, then cut the client off before the acknowledgement.
      // PostgreSQL sends its response only after the commit is durable.
      upstream.write(chunk);
      this.dropNextUpstreamResponse = true;
    });

    upstream.on('data', (chunk) => {
      if (this.dropNextUpstreamResponse) {
        this.dropNextUpstreamResponse = false;
        closeBoth();
        return;
      }
      client.write(chunk);
    });
  }
}

/** A PostgreSQL simple-query message carrying exactly COMMIT. */
export function hasCommitMessage(buffer: Buffer): boolean {
  // 'Q' + int32 length + "COMMIT\0". Searching the literal is sufficient here:
  // the fault suites never send a parameter value containing "COMMIT\0".
  const needle = Buffer.from('COMMIT\0', 'ascii');
  return buffer.includes(needle);
}
