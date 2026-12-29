import { parse as parseArray } from 'postgres-array';
import { types } from 'pg';

/**
 * PostgreSQL array output that must never be converted to a JavaScript number.
 *
 * The `pg` driver registers parsers for `int8[]` and `numeric[]` that map every
 * element through `parseInt`/`parseFloat`. That silently rounds elements beyond
 * 2^53, so a value read from a native PostgreSQL sandbox can differ from the
 * value the server holds. PGlite returns these arrays as text and therefore did
 * not expose the defect; native conformance did.
 *
 * These parsers keep every element as its exact decimal text (and NULL as
 * null). The rest of SequelFlow already treats exact numerics as text: capture,
 * promotion binding and the conformance fixture all expect strings.
 */
export const EXACT_ARRAY_TEXT_OIDS = [1016, 1231] as const;

/**
 * Parse one PostgreSQL array literal without numeric coercion. Invalid input is
 * returned unchanged rather than guessed at; the caller's schema validation
 * then rejects it instead of accepting a rounded value.
 */
export function parseExactTextArray(source: string): Array<string | null> | string {
  try {
    return parseArray(source, (entry) => entry);
  } catch {
    return source;
  }
}

let installed = false;

/**
 * Install the exact-array parsers once per process. `pg`'s type registry is
 * global, so this must be idempotent.
 */
export function installExactNumericArrayParsers(): void {
  if (installed) return;
  installed = true;
  for (const oid of EXACT_ARRAY_TEXT_OIDS) {
    // pg brands OIDs as TypeId; a literal OID is valid at runtime and the
    // public setTypeParser signature does not accept a plain number.
    types.setTypeParser(oid as never, parseExactTextArray);
  }
}
