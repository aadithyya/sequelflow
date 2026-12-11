import { typeReferenceName } from '../../core/util/identifiers';

/**
 * The parts of a captured user type this module needs to follow a domain to its
 * concrete base type. `UserTypeInfo` from introspection satisfies this shape.
 */
export interface DomainTypeMetadata {
  readonly schema: string;
  readonly name: string;
  readonly kind: string;
  readonly domainBase?: string;
  readonly domainBaseSchema?: string;
}

export interface ResolvedColumnType {
  /** Concrete base type name, lowercased, without modifiers or array suffix. */
  readonly base: string;
  /** Whether the column stores an array, either declared or through a domain. */
  readonly isArray: boolean;
}

/**
 * Bases whose JSON capture representation cannot hold every value as a
 * JavaScript number. `bigint` and `numeric` are exact decimal types, but
 * `to_jsonb` renders them as JSON numbers, and JSON.parse rounds them to a
 * double. Capture must read these as text instead.
 */
const EXACT_NUMERIC_BASES = new Set(['bigint', 'numeric']);

/** Removes a type modifier such as `(12,2)` or `(3)` from a type reference. */
function withoutModifier(reference: string): string {
  const text = reference.trim();
  // A reference ending in a quote is a quoted identifier; a `(` inside it is
  // part of the name, not a type modifier.
  if (text.endsWith('"') && text.includes('"')) return typeReferenceName(text);
  const paren = text.indexOf('(');
  return typeReferenceName(paren >= 0 ? text.slice(0, paren).trim() : text);
}

/**
 * Resolves a column's declared type to its concrete base type, following
 * domains (including nested domains and `pg_catalog` domains) to the type that
 * actually defines the stored value. A domain may wrap an array type, so array
 * detection also applies to the resolved base, not just the declared spelling.
 */
export function resolveColumnType(
  dataType: string,
  dataTypeSchema: string | undefined,
  types: readonly DomainTypeMetadata[],
): ResolvedColumnType {
  const trimmed = dataType.trim();
  let isArray = trimmed.endsWith('[]');
  const declared = isArray ? trimmed.slice(0, -2) : trimmed;
  let name = withoutModifier(declared);
  let schema = dataTypeSchema;
  const seen = new Set<string>();
  while (schema && schema !== 'pg_catalog') {
    const key = `${schema}.${name}`;
    if (seen.has(key)) break;
    seen.add(key);
    const domain = types.find(
      (type) => type.kind === 'domain' && type.schema === schema && type.name === name,
    );
    if (!domain?.domainBase) break;
    name = withoutModifier(domain.domainBase);
    schema = domain.domainBaseSchema;
  }
  // `CREATE DOMAIN app.amounts AS numeric[]` reports its base as `numeric[]`;
  // the domain name itself carries no array suffix.
  while (name.endsWith('[]')) {
    isArray = true;
    name = withoutModifier(name.slice(0, -2));
  }
  return { base: name.toLowerCase(), isArray };
}

export function isExactNumericBase(base: string): boolean {
  return EXACT_NUMERIC_BASES.has(base);
}

/**
 * True for a scalar `bigint`/`numeric` column or a domain over one. Capture
 * must return these as decimal text so no digits are lost.
 */
export function isExactNumericColumn(
  dataType: string,
  dataTypeSchema: string | undefined,
  types: readonly DomainTypeMetadata[],
): boolean {
  const resolved = resolveColumnType(dataType, dataTypeSchema, types);
  return !resolved.isArray && isExactNumericBase(resolved.base);
}

/**
 * True for an array whose elements resolve to `bigint`/`numeric`. The capture
 * JSON holds these as a JSON array of numbers, so element precision cannot be
 * repaired with a single text projection; promotion blocks them instead.
 */
export function isExactNumericArray(
  dataType: string,
  dataTypeSchema: string | undefined,
  types: readonly DomainTypeMetadata[],
): boolean {
  const resolved = resolveColumnType(dataType, dataTypeSchema, types);
  return resolved.isArray && isExactNumericBase(resolved.base);
}

/** True for a scalar `json`/`jsonb` column, where nested numbers are not exact. */
export function isJsonColumn(
  dataType: string,
  dataTypeSchema: string | undefined,
  types: readonly DomainTypeMetadata[],
): boolean {
  const resolved = resolveColumnType(dataType, dataTypeSchema, types);
  return !resolved.isArray && (resolved.base === 'json' || resolved.base === 'jsonb');
}
