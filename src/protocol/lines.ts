import { StringDecoder } from 'node:string_decoder';

/**
 * Splits a byte stream into newline-delimited messages while enforcing a hard
 * cap on any single line.
 *
 * Both ends of the agent IPC channel need the same rule: a peer may not grow
 * the other side's buffer without bound. `readline` will happily accumulate an
 * arbitrarily large line, so a buggy or hostile peer that never writes `\n`
 * could exhaust the extension host or the agent. This reader caps the pending
 * bytes, reports the overflow once, drops the rest of that line, and resumes
 * with the next one.
 *
 * A line is the bytes between newlines; a trailing `\r` is stripped so CRLF
 * input behaves like LF. Empty lines are ignored. The cap is measured on the
 * line without its terminator.
 */
export interface BoundedLineReaderOptions {
  readonly maxBytes: number;
  readonly onLine: (line: string) => void;
  /** Called once per oversized line, with the number of bytes discarded. */
  readonly onOverflow: (bytes: number) => void;
}

export class BoundedLineReader {
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private bufferedBytes = 0;
  private discarding = false;
  private stopped = false;

  constructor(private readonly options: BoundedLineReaderOptions) {}

  write(chunk: Buffer): void {
    if (this.stopped) return;
    const text = this.decoder.write(chunk);
    if (text.length === 0) return;
    this.buffer += text;
    this.bufferedBytes += Buffer.byteLength(text, 'utf8');
    this.drain();
  }

  /** Stops reading and releases the pending buffer. Further writes are ignored. */
  stop(): void {
    this.stopped = true;
    this.buffer = '';
    this.bufferedBytes = 0;
  }

  private drain(): void {
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) break;
      const consumed = this.buffer.slice(0, newline + 1);
      const raw = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.bufferedBytes -= Buffer.byteLength(consumed, 'utf8');
      if (this.discarding) {
        // The tail of a line that already overflowed.
        this.discarding = false;
        continue;
      }
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (line.length === 0) continue;
      const bytes = Buffer.byteLength(line, 'utf8');
      if (bytes > this.options.maxBytes) {
        this.options.onOverflow(bytes);
        if (this.stopped) return;
        continue;
      }
      this.options.onLine(line);
      if (this.stopped) return;
    }
    if (this.bufferedBytes > this.options.maxBytes) {
      const bytes = this.bufferedBytes;
      this.buffer = '';
      this.bufferedBytes = 0;
      this.discarding = true;
      this.options.onOverflow(bytes);
    }
  }
}

export type EncodedLine =
  | { readonly ok: true; readonly text: string; readonly bytes: number }
  | {
      readonly ok: false;
      readonly reason: 'too-large' | 'not-serializable';
      readonly bytes: number;
    };

/**
 * Serializes a message for one IPC line and rejects it if the encoded line
 * exceeds the cap, so a caller never writes a message the peer is required to
 * reject. The cap is measured without the trailing newline, matching
 * {@link BoundedLineReader}.
 */
export function encodeLine(value: unknown, maxBytes: number): EncodedLine {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    return { ok: false, reason: 'not-serializable', bytes: 0 };
  }
  if (typeof text !== 'string') return { ok: false, reason: 'not-serializable', bytes: 0 };
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > maxBytes) return { ok: false, reason: 'too-large', bytes };
  return { ok: true, text, bytes };
}
