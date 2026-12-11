import path from 'node:path';
import process from 'node:process';
import { AgentServer } from './agent-server';
import { AGENT_PROTOCOL_VERSION, AgentError, MAX_IPC_MESSAGE_BYTES } from '../protocol/agent';
import { BoundedLineReader, encodeLine } from '../protocol/lines';

const server = new AgentServer({
  workerPath: path.join(__dirname, 'sandbox-worker.js'),
});

let shuttingDown = false;

function writeLine(payload: string): Promise<void> {
  return new Promise((resolve) => {
    if (process.stdout.write(payload)) {
      resolve();
      return;
    }
    process.stdout.once('drain', resolve);
  });
}

function writeMessage(message: unknown): Promise<void> {
  return writeLine(`${JSON.stringify(message)}\n`);
}

function errorResponse(id: string, error: unknown): unknown {
  const payload =
    error instanceof AgentError
      ? { code: error.code, message: error.message, details: error.details }
      : {
          code: 'AGENT_FAILURE',
          message: error instanceof Error ? error.message.slice(0, 2_000) : 'The agent failed.',
        };
  return {
    v: AGENT_PROTOCOL_VERSION,
    id,
    type: 'response',
    ok: false,
    error: payload,
  };
}

async function handleLine(line: string): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    await writeMessage(
      errorResponse('unknown', new AgentError('INVALID_JSON', 'The request is not valid JSON.')),
    );
    return;
  }
  const record =
    typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  // Bound the echoed id: a non-conforming peer could otherwise make every reply
  // as large as its request, and a request is allowed to be many megabytes.
  const id = typeof record?.id === 'string' ? record.id.slice(0, 200) : 'unknown';
  try {
    const response = await server.handle(parsed);
    const encoded = encodeLine(
      {
        v: AGENT_PROTOCOL_VERSION,
        id,
        type: 'response',
        ok: true,
        result: response.result,
      },
      MAX_IPC_MESSAGE_BYTES,
    );
    if (encoded.ok) {
      await writeLine(`${encoded.text}\n`);
    } else {
      // Never write a line the peer is required to reject. A result that large
      // is a limit failure, not a transport failure, so answer normally.
      await writeMessage(
        errorResponse(
          id,
          new AgentError(
            'MESSAGE_TOO_LARGE',
            encoded.reason === 'too-large'
              ? `The ${id} response exceeds the ${MAX_IPC_MESSAGE_BYTES}-byte IPC limit. Reduce the result size or the row limit.`
              : `The ${id} response could not be serialized.`,
          ),
        ),
      );
    }
    if (response.shutdown) {
      shuttingDown = true;
      process.stdin.pause();
      setTimeout(() => process.exit(0), 20);
    }
  } catch (error) {
    await writeMessage(errorResponse(id, error));
  }
}

const reader = new BoundedLineReader({
  maxBytes: MAX_IPC_MESSAGE_BYTES,
  onLine: (line) => {
    if (shuttingDown) return;
    void handleLine(line).catch((error) => {
      process.stderr.write(`SequelFlow agent failed to answer a request: ${String(error)}\n`);
    });
  },
  onOverflow: () => {
    if (shuttingDown) return;
    void writeMessage(
      errorResponse('unknown', new AgentError('MESSAGE_TOO_LARGE', 'The request is too large.')),
    );
  },
});

process.stdin.on('data', (chunk: Buffer) => reader.write(chunk));

function handleInputClosed(): void {
  reader.stop();
  if (shuttingDown) return;
  shuttingDown = true;
  void server.dispose().finally(() => process.exit(0));
}

process.stdin.once('end', handleInputClosed);
process.stdin.once('close', handleInputClosed);

process.on('SIGTERM', () => {
  void server.dispose().finally(() => process.exit(0));
});

process.on('SIGINT', () => {
  void server.dispose().finally(() => process.exit(0));
});

process.on('uncaughtException', (error) => {
  process.stderr.write(`SequelFlow agent crashed: ${error.message}\n`);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  process.stderr.write(`SequelFlow agent rejected a request: ${String(reason)}\n`);
});
