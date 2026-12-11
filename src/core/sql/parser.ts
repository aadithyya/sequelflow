import { parse } from 'libpg-query';

export const MAX_SQL_BYTES = 1_000_000;
export const MAX_STATEMENTS = 100;
export const PARSER_NAME = 'libpg-query (PostgreSQL 18 parser, WebAssembly)';
export const MASQUERADE_NOTE =
  'libpg-query is the official PostgreSQL parser compiled to WebAssembly; it is a parser, not a database.';

export interface SourcePosition {
  /** Zero-based line. */
  readonly line: number;
  /** Zero-based UTF-16 column. */
  readonly character: number;
}

export interface SourceRange {
  readonly start: SourcePosition;
  readonly end: SourcePosition;
}

export interface ParsedStatement {
  readonly index: number;
  readonly nodeType: string;
  readonly text: string;
  /** Character offsets into the parsed SQL string. */
  readonly startOffset: number;
  readonly endOffset: number;
  /** Opaque PostgreSQL AST passed only to the analyzer. */
  readonly ast: unknown;
}

export interface ParseIssue {
  readonly code: 'PARSE_ERROR' | 'SQL_TOO_LARGE' | 'TOO_MANY_STATEMENTS' | 'EMPTY_SQL';
  readonly message: string;
  readonly range: SourceRange;
}

export type ParseOutcome =
  | {
      readonly ok: true;
      readonly parserVersion: number;
      readonly statements: readonly ParsedStatement[];
    }
  | {
      readonly ok: false;
      readonly parserVersion?: number;
      readonly issue: ParseIssue;
      readonly statements: readonly [];
    };

export interface SqlParser {
  parse(sql: string): Promise<ParseOutcome>;
}

interface RawStatement {
  readonly stmt?: unknown;
  readonly stmt_location?: number;
  readonly stmt_len?: number;
}

interface RawParseResult {
  readonly version?: number;
  readonly stmts?: readonly RawStatement[];
}

export class PostgresSqlParser implements SqlParser {
  async parse(sql: string): Promise<ParseOutcome> {
    const byteLength = Buffer.byteLength(sql, 'utf8');
    if (byteLength > MAX_SQL_BYTES) {
      return {
        ok: false,
        issue: {
          code: 'SQL_TOO_LARGE',
          message: `SQL is ${byteLength} bytes; the analysis limit is ${MAX_SQL_BYTES} bytes.`,
          range: atStart(sql),
        },
        statements: [],
      };
    }
    if (sql.trim().length === 0) {
      return {
        ok: false,
        issue: {
          code: 'EMPTY_SQL',
          message: 'There is no SQL to analyze.',
          range: atStart(sql),
        },
        statements: [],
      };
    }

    try {
      const result = (await parse(sql)) as unknown as RawParseResult;
      const rawStatements = result.stmts ?? [];
      if (rawStatements.length > MAX_STATEMENTS) {
        return {
          ok: false,
          parserVersion: result.version,
          issue: {
            code: 'TOO_MANY_STATEMENTS',
            message: `SQL contains ${rawStatements.length} statements; the limit is ${MAX_STATEMENTS}.`,
            range: atStart(sql),
          },
          statements: [],
        };
      }

      const byteToChar = createByteToCharMapper(sql);
      const statements: ParsedStatement[] = [];
      rawStatements.forEach((raw, index) => {
        if (!raw.stmt) return;
        const nodeType = topLevelNodeType(raw.stmt);
        const startOffset = byteToChar(raw.stmt_location ?? 0);
        const rawLength = raw.stmt_len ?? Math.max(0, byteLength - (raw.stmt_location ?? 0));
        const endOffset = byteToChar(Math.min(byteLength, (raw.stmt_location ?? 0) + rawLength));
        statements.push({
          index,
          nodeType,
          text: sql.slice(startOffset, endOffset),
          startOffset,
          endOffset,
          ast: raw.stmt,
        });
      });

      if (statements.length === 0) {
        return {
          ok: false,
          parserVersion: result.version,
          issue: {
            code: 'EMPTY_SQL',
            message: 'The parser produced no executable statements.',
            range: atStart(sql),
          },
          statements: [],
        };
      }

      return {
        ok: true,
        parserVersion: result.version ?? 0,
        statements,
      };
    } catch (error) {
      return {
        ok: false,
        issue: {
          code: 'PARSE_ERROR',
          message: parserErrorMessage(error),
          range: parserErrorRange(error, sql),
        },
        statements: [],
      };
    }
  }
}

export function topLevelNodeType(stmt: unknown): string {
  if (typeof stmt !== 'object' || stmt === null) return 'UnknownStmt';
  const keys = Object.keys(stmt);
  if (keys.length !== 1) return 'UnknownStmt';
  return keys[0] ?? 'UnknownStmt';
}

function parserErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return `PostgreSQL parse error: ${error.message}`;
  }
  return 'PostgreSQL parse error: malformed SQL.';
}

function parserErrorRange(error: unknown, sql: string): SourceRange {
  let cursor: number | undefined;
  if (typeof error === 'object' && error !== null && 'sqlDetails' in error) {
    const details = (error as { sqlDetails?: { cursorPosition?: unknown } }).sqlDetails;
    if (details && typeof details.cursorPosition === 'number') {
      cursor = details.cursorPosition;
    }
  }
  const offset = createByteToCharMapper(sql)(Math.max(0, cursor ?? 0));
  const bounded = Math.min(sql.length, Math.max(0, offset));
  return {
    start: offsetToPosition(sql, bounded),
    end: offsetToPosition(sql, Math.min(sql.length, bounded + 1)),
  };
}

function atStart(sql: string): SourceRange {
  return {
    start: offsetToPosition(sql, 0),
    end: offsetToPosition(sql, Math.min(sql.length, 1)),
  };
}

export function offsetToPosition(sql: string, offset: number): SourcePosition {
  const bounded = Math.min(sql.length, Math.max(0, offset));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < bounded; i += 1) {
    if (sql.charCodeAt(i) === 10) {
      line += 1;
      lineStart = i + 1;
    }
  }
  return { line, character: bounded - lineStart };
}

/**
 * PostgreSQL reports byte offsets. VS Code uses UTF-16 offsets. This mapper
 * preserves positions around multi-byte identifiers and literals.
 */
export function createByteToCharMapper(sql: string): (byteOffset: number) => number {
  const byteStarts: number[] = [];
  const charStarts: number[] = [];
  let bytes = 0;
  for (let charIndex = 0; charIndex < sql.length;) {
    byteStarts.push(bytes);
    charStarts.push(charIndex);
    const codePoint = sql.codePointAt(charIndex);
    if (codePoint === undefined) break;
    const charLength = codePoint > 0xffff ? 2 : 1;
    bytes += Buffer.byteLength(String.fromCodePoint(codePoint), 'utf8');
    charIndex += charLength;
  }
  byteStarts.push(bytes);
  charStarts.push(sql.length);

  return (byteOffset: number): number => {
    if (byteOffset <= 0) return 0;
    if (byteOffset >= bytes) return sql.length;
    let low = 0;
    let high = byteStarts.length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if ((byteStarts[mid] ?? 0) < byteOffset) low = mid + 1;
      else high = mid;
    }
    return Math.min(sql.length, charStarts[low] ?? sql.length);
  };
}
