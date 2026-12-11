import { describe, expect, it } from 'vitest';
import { BoundedLineReader, encodeLine } from '../src/protocol/lines';

function collect(maxBytes: number) {
  const lines: string[] = [];
  const overflows: number[] = [];
  const reader = new BoundedLineReader({
    maxBytes,
    onLine: (line) => lines.push(line),
    onOverflow: (bytes) => overflows.push(bytes),
  });
  return { reader, lines, overflows };
}

describe('bounded line reader', () => {
  it('splits complete lines and keeps a partial line for the next chunk', () => {
    const { reader, lines } = collect(1024);
    reader.write(Buffer.from('{"a":1}\n{"b"'));
    expect(lines).toEqual(['{"a":1}']);
    reader.write(Buffer.from(':2}\n'));
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
  });

  it('strips CRLF terminators and ignores empty lines', () => {
    const { reader, lines } = collect(1024);
    reader.write(Buffer.from('one\r\n\r\ntwo\r\n'));
    expect(lines).toEqual(['one', 'two']);
  });

  it('reassembles a multi-byte character split across chunks', () => {
    const { reader, lines, overflows } = collect(1024);
    const bytes = Buffer.from('café\n', 'utf8');
    const split = bytes.indexOf(0xc3);
    reader.write(bytes.subarray(0, split + 1));
    reader.write(bytes.subarray(split + 1));
    expect(lines).toEqual(['café']);
    expect(overflows).toEqual([]);
  });

  it('caps a line that never ends, reports it once, and resumes on the next line', () => {
    const { reader, lines, overflows } = collect(64);
    reader.write(Buffer.from('x'.repeat(40)));
    expect(overflows).toEqual([]);
    reader.write(Buffer.from('x'.repeat(40)));
    expect(overflows).toEqual([80]);
    // The rest of the oversized line is discarded, not delivered.
    reader.write(Buffer.from('x'.repeat(10)));
    expect(lines).toEqual([]);
    reader.write(Buffer.from('tail\nok\n'));
    expect(lines).toEqual(['ok']);
    expect(overflows).toEqual([80]);
  });

  it('rejects a single over-cap line that arrives with its newline', () => {
    const { reader, lines, overflows } = collect(8);
    reader.write(Buffer.from(`${'y'.repeat(12)}\nnext\n`));
    expect(overflows).toHaveLength(1);
    expect(lines).toEqual(['next']);
  });

  it('stops delivering lines after stop()', () => {
    const { reader, lines } = collect(1024);
    reader.write(Buffer.from('one\n'));
    reader.stop();
    reader.write(Buffer.from('two\n'));
    expect(lines).toEqual(['one']);
  });
});

describe('encodeLine', () => {
  it('serializes a message and reports its size without the newline', () => {
    const encoded = encodeLine({ a: 1 }, 1024);
    expect(encoded).toEqual({ ok: true, text: '{"a":1}', bytes: 7 });
  });

  it('rejects a message over the cap instead of producing a line the peer must drop', () => {
    const encoded = encodeLine({ pad: 'x'.repeat(100) }, 32);
    expect(encoded).toMatchObject({ ok: false, reason: 'too-large' });
    if (!encoded.ok) expect(encoded.bytes).toBeGreaterThan(32);
  });

  it('rejects values JSON cannot represent', () => {
    expect(encodeLine({ n: 1n }, 1024)).toEqual({
      ok: false,
      reason: 'not-serializable',
      bytes: 0,
    });
    expect(encodeLine(undefined, 1024)).toEqual({
      ok: false,
      reason: 'not-serializable',
      bytes: 0,
    });
  });

  it('measures bytes, not characters', () => {
    // Four 3-byte characters: 4 characters, 12 bytes of UTF-8.
    expect(encodeLine('日本語', 20).ok).toBe(true);
    expect(encodeLine('日本語', 10).ok).toBe(false);
  });
});
