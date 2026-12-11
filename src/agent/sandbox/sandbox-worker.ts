import { parentPort } from 'node:worker_threads';
import { PGliteExecutor } from '../postgres/pglite-executor';
import { SandboxDatabase } from './sandbox-database';
import type { SandboxWorkerRequest, SandboxWorkerResponse } from './worker-protocol';

if (!parentPort) {
  throw new Error('The sandbox worker must run inside a worker thread.');
}
const port = parentPort;

let sandbox: SandboxDatabase | undefined;
let closed = false;
let queue: Promise<void> = Promise.resolve();

function send(message: SandboxWorkerResponse): void {
  port.postMessage(message);
}

async function handle(request: SandboxWorkerRequest): Promise<void> {
  try {
    switch (request.type) {
      case 'provision': {
        if (sandbox) throw new Error('This sandbox worker is already provisioned.');
        const executor = await PGliteExecutor.create();
        sandbox = await SandboxDatabase.provision(executor, request.artifact);
        send({
          type: 'result',
          requestId: request.requestId,
          ok: true,
          result: {
            fingerprint: sandbox.sandboxFingerprint,
            schemaMatchesSource: sandbox.schemaMatchesSource,
            serverVersion: sandbox.serverVersion,
            warnings: sandbox.warnings,
            tables: sandbox.tables,
          },
        });
        return;
      }
      case 'execute': {
        if (!sandbox) throw new Error('The sandbox worker is not provisioned.');
        const result = await sandbox.execute(request.statement);
        send({ type: 'result', requestId: request.requestId, ok: true, result });
        return;
      }
      case 'refresh': {
        if (!sandbox) throw new Error('The sandbox worker is not provisioned.');
        const tables = await sandbox.refreshTableMetadata();
        send({
          type: 'result',
          requestId: request.requestId,
          ok: true,
          result: { fingerprint: sandbox.sandboxFingerprint, tables },
        });
        return;
      }
      case 'close': {
        if (sandbox && !closed) {
          closed = true;
          await sandbox.close();
        }
        send({ type: 'result', requestId: request.requestId, ok: true, result: null });
        return;
      }
    }
  } catch (error) {
    send({
      type: 'result',
      requestId: request.requestId,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

port.on('message', (message: SandboxWorkerRequest) => {
  queue = queue.then(() => handle(message));
});

port.on('error', (error) => {
  send({ type: 'fatal', error: error.message });
});

send({ type: 'ready' });
