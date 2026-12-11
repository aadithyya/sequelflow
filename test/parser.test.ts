import { describe, expect, it } from 'vitest';
import { createByteToCharMapper, PostgresSqlParser } from '../src/core/sql/parser';

describe('PostgreSQL parser adapter', () => {
  const parser = new PostgresSqlParser();

  it('parses multiple statements and keeps source order', async () => {
    const result = await parser.parse('SELECT 1;\nUPDATE t SET x = 2;');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.statements.map((statement) => statement.nodeType)).toEqual([
      'SelectStmt',
      'UpdateStmt',
    ]);
    expect(result.statements[0]?.startOffset).toBe(0);
    expect(result.statements[1]?.text).toContain('UPDATE');
  });

  it('returns a structured parse error instead of throwing', async () => {
    const result = await parser.parse('SELECT * FROM');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issue.code).toBe('PARSE_ERROR');
    expect(result.issue.message).toContain('PostgreSQL parse error');
    expect(result.issue.range.start.line).toBe(0);
    expect(result.statements).toHaveLength(0);
  });

  it('rejects empty and oversized SQL', async () => {
    await expect(parser.parse('   ')).resolves.toMatchObject({
      ok: false,
      issue: { code: 'EMPTY_SQL' },
    });
    const oversized = `SELECT '${'x'.repeat(1_000_001)}'`;
    await expect(parser.parse(oversized)).resolves.toMatchObject({
      ok: false,
      issue: { code: 'SQL_TOO_LARGE' },
    });
  });

  it('handles dollar-quoted bodies and nested comments without losing statement boundaries', async () => {
    const sql = `/* outer /* nested */ comment */
DO $body$ BEGIN PERFORM 1; END $body$;
SELECT 'a; b' AS value;`;
    const result = await parser.parse(sql);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.statements).toHaveLength(2);
    expect(result.statements[0]?.nodeType).toBe('DoStmt');
    expect(result.statements[1]?.text).toContain("SELECT 'a; b'");
  });

  it('maps PostgreSQL byte offsets to UTF-16 offsets for non-ASCII SQL', () => {
    const sql = 'SELECT 😀, café, 日本語;';
    const mapper = createByteToCharMapper(sql);
    const emojiByte = Buffer.byteLength('SELECT ', 'utf8');
    expect(mapper(emojiByte)).toBe('SELECT '.length);
    expect(mapper(Buffer.byteLength(sql, 'utf8'))).toBe(sql.length);
  });

  it('fails closed on malformed multi-byte input', async () => {
    const result = await parser.parse('SELECT $é;');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issue.code).toBe('PARSE_ERROR');
    expect(result.issue.range.start.character).toBeGreaterThan(0);
  });
});
