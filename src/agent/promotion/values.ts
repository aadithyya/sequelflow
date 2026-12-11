import type { JsonSafe } from '../../core/util/json';
import { stableStringify } from '../../core/util/json';

/**
 * PostgreSQL spells several built-in types more than one way (`int8` vs
 * `bigint`, `decimal` vs `numeric`, `timestamptz` vs
 * `timestamp with time zone`). `format_type()` normally returns the canonical
 * spelling, but domain definitions, hand-written migrations and other callers
 * can produce aliases, so canonicalization normalizes them first.
 */
const TYPE_ALIASES: Readonly<Record<string, string>> = {
  int2: 'smallint',
  int4: 'integer',
  int8: 'bigint',
  float4: 'real',
  float8: 'double precision',
  decimal: 'numeric',
  varchar: 'character varying',
  bpchar: 'character',
  char: 'character',
  bool: 'boolean',
  timestamptz: 'timestamp with time zone',
  timetz: 'time with time zone',
  'timestamp without time zone': 'timestamp',
  'time without time zone': 'time',
};

const NUMERIC_TYPES = new Set([
  'smallint',
  'integer',
  'bigint',
  'numeric',
  'real',
  'double precision',
]);

/** Numeric types whose decimal text is exact at every digit. */
const EXACT_NUMERIC_TYPES = new Set(['bigint', 'numeric']);

const TEMPORAL_TYPES = new Set([
  'timestamp with time zone',
  'timestamp',
  'date',
  'time with time zone',
  'time',
]);

/**
 * Base SQL type without modifiers, array suffix or alias spelling. Lowercased
 * and with internal whitespace collapsed so `TIMESTAMP  WITH TIME ZONE`
 * compares equal to `timestamp with time zone`.
 */
export function baseType(dataType: string): string {
  let value = dataType.trim().toLowerCase();
  if (value.endsWith('[]')) value = value.slice(0, -2);
  // Modifiers are not always at the end: `timestamp(3) with time zone` and
  // `time(3) without time zone` both carry the precision in the middle.
  value = value
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return TYPE_ALIASES[value] ?? value;
}

export function isArrayType(dataType: string): boolean {
  return dataType.trim().endsWith('[]');
}

/** Convert a captured JSON-safe value into the value passed to the driver. */
export function bindValue(dataType: string, value: JsonSafe): unknown {
  if (value === null) return null;
  if (isArrayType(dataType)) {
    if (!Array.isArray(value)) return value;
    const elementType = dataType.trim().slice(0, -2);
    // A PostgreSQL array literal is unambiguous for every element type,
    // including a domain over an array whose parameter type the driver cannot
    // infer from a JavaScript array.
    return arrayLiteral(value.map((item) => bindValue(elementType, item)));
  }
  const base = baseType(dataType);
  if (base === 'json' || base === 'jsonb') {
    return typeof value === 'string' ? value : JSON.stringify(value);
  }
  if (base === 'bytea') {
    return value;
  }
  return value;
}

/**
 * Renders bound element values as a PostgreSQL array literal. Quoting follows
 * the array-input rules: an element is quoted when it is empty, is the word
 * `NULL`, or contains a brace, comma, double quote, backslash, or whitespace.
 */
function arrayLiteral(items: readonly unknown[]): string {
  return `{${items.map(arrayElement).join(',')}}`;
}

function arrayElement(item: unknown): string {
  if (item === null || item === undefined) return 'NULL';
  const text =
    typeof item === 'string'
      ? item
      : typeof item === 'object'
        ? JSON.stringify(item)
        : String(item);
  if (text === '' || /^null$/i.test(text) || /[{}",\\\s]/.test(text)) {
    return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
  }
  return text;
}

/**
 * Produce a comparable representation for staleness checks. The same logical
 * value can arrive as a Date, a numeric string, a BigInt or a boolean from
 * different PostgreSQL drivers, so comparisons are normalized by declared
 * column type.
 */
export function canonicalValue(dataType: string, value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (isArrayType(dataType)) {
    if (Array.isArray(value)) {
      const elementType = dataType.trim().slice(0, -2);
      return `[${value.map((item) => canonicalValue(elementType, item)).join(',')}]`;
    }
    return `raw:${stableStringify(value)}`;
  }
  const base = baseType(dataType);
  if (base === 'json' || base === 'jsonb') {
    if (typeof value === 'string') {
      try {
        return `json:${stableStringify(JSON.parse(value))}`;
      } catch {
        return `json-string:${value}`;
      }
    }
    return `json:${stableStringify(value)}`;
  }
  if (EXACT_NUMERIC_TYPES.has(base)) {
    return `num:${normalizeDecimal(decimalText(value))}`;
  }
  if (NUMERIC_TYPES.has(base)) {
    // `real`/`double precision` are binary floats: compare their shortest
    // round-trip text rather than trying to invent extra digits.
    if (typeof value === 'number') return `num:${String(value)}`;
    if (typeof value === 'bigint') return `num:${value.toString()}`;
    if (typeof value === 'string') return `num:${value.trim()}`;
  }
  if (base === 'boolean') {
    if (value === true || value === 't' || value === 'true' || value === 1) return 'bool:true';
    if (value === false || value === 'f' || value === 'false' || value === 0) return 'bool:false';
  }
  if (base === 'interval') {
    const text = intervalText(value);
    if (text !== null) return `interval:${text}`;
    return `raw:${stableStringify(value)}`;
  }
  if (TEMPORAL_TYPES.has(base)) {
    if (value instanceof Date) return `time:${value.getTime()}`;
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      if (!Number.isNaN(parsed)) return `time:${parsed}`;
      return `time-string:${value}`;
    }
  }
  if (base === 'bytea') {
    if (value instanceof Uint8Array) return `bytes:${Buffer.from(value).toString('hex')}`;
    if (typeof value === 'string') return `bytes:${value.toLowerCase().replace(/^\\x/, '')}`;
  }
  if (typeof value === 'string') return `str:${value}`;
  if (typeof value === 'number') return `num:${normalizeDecimal(String(value))}`;
  if (typeof value === 'boolean') return `bool:${value}`;
  if (value instanceof Date) return `time:${value.getTime()}`;
  return stableStringify(value);
}

/** Exact decimal text for a captured `bigint`/`numeric` value. */
function decimalText(value: unknown): string {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return value;
  if (typeof value === 'number') {
    // A number already lost precision when JSON.parse read it, but keeping the
    // shortest round-trip text at least lets an equally-rounded pair compare
    // equal instead of reporting a phantom staleness.
    return Number.isInteger(value) ? BigInt(value).toString() : String(value);
  }
  return String(value);
}

/**
 * `date`/`time`/`timestamp` values can arrive as ISO strings, PostgreSQL text
 * (space separated) or driver Date objects; `Date.parse` accepts all of them.
 * Interval values are not dates, so they are normalized separately.
 */
function intervalText(value: unknown): string | null {
  if (typeof value === 'string') return normalizeIntervalString(value);
  if (value instanceof Date) return String(value.getTime());
  if (typeof value !== 'object') return null;
  const candidate = value as {
    toPostgres?: () => string;
    years?: number;
    months?: number;
    days?: number;
    hours?: number;
    minutes?: number;
    seconds?: number;
    milliseconds?: number;
  };
  // node-postgres parses `interval` with `postgres-interval`, which can render
  // itself back to PostgreSQL text. Volunteer the exact string so the captured
  // text form and the driver object form compare equal.
  if (typeof candidate.toPostgres === 'function') {
    try {
      const text = candidate.toPostgres();
      return typeof text === 'string' ? normalizeIntervalString(text) : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Collapses the equivalent spellings PostgreSQL accepts for the same interval
 * (`1 day` / `1 days`, `00:00:04.5` / `4.5 secs`, leading zeros, trailing
 * fractional zeros) into one comparable string. Unknown spellings are returned
 * verbatim so an unrecognized value can never compare equal to a different one.
 */
function normalizeIntervalString(value: string): string {
  const text = value.trim().toLowerCase();
  const normalized = text
    .replace(/(\d)\s+days\b/g, '$1 day')
    .replace(/(\d)\s+hours\b/g, '$1 hour')
    .replace(/(\d)\s+minutes\b/g, '$1 minute')
    .replace(/(\d)\s+seconds\b/g, '$1 second')
    .replace(/\bsecs?\b/g, 'second')
    .replace(/\bmons?\b/g, 'month')
    .replace(/\byrs?\b/g, 'year')
    // Drop insignificant trailing zeros inside any decimal token, including
    // the seconds field of `HH:MM:SS.ffffff`.
    .replace(/(^|[^\d.])(\d+)\.(\d+)(?![\d.])/g, (_whole, prefix, integer, fraction) => {
      const trimmed = String(fraction).replace(/0+$/, '');
      return trimmed ? `${prefix}${integer}.${trimmed}` : `${prefix}${integer}`;
    })
    .replace(/\s+/g, ' ')
    .trim();
  return normalized;
}

/**
 * Strips insignificant zeros and expands exponent notation so `1e2`, `100`
 * and `100.00` compare equal without ever going through a float. Only exact
 * decimal strings reach this function; anything else is returned unchanged.
 */
function normalizeDecimal(value: string): string {
  let text = value.trim();
  if (!/^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(text)) return text;
  if (text.startsWith('+')) text = text.slice(1);
  const negative = text.startsWith('-');
  if (negative) text = text.slice(1);
  const [mantissa = '0', exponentText] = text.split(/[eE]/);
  const exponent = exponentText ? Number(exponentText) : 0;
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 100_000) return value.trim();
  const [rawInteger = '0', rawFraction = ''] = mantissa.split('.');
  let digits = `${rawInteger}${rawFraction}`.replace(/^0+(?=\d)/, '');
  let scale = rawFraction.length - exponent;
  if (scale < 0) {
    digits += '0'.repeat(-scale);
    scale = 0;
  }
  let integerPart = scale > 0 ? digits.slice(0, Math.max(0, digits.length - scale)) : digits;
  let fractionPart = scale > 0 ? digits.slice(Math.max(0, digits.length - scale)) : '';
  if (scale > digits.length) {
    integerPart = '0';
    fractionPart = '0'.repeat(scale - digits.length) + digits;
  }
  integerPart = integerPart.replace(/^0+(?=\d)/, '');
  fractionPart = fractionPart.replace(/0+$/, '');
  let result = fractionPart ? `${integerPart}.${fractionPart}` : integerPart;
  if (/^0*$/.test(result.replace('.', ''))) result = '0';
  return negative && result !== '0' ? `-${result}` : result;
}
