import { describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { baseType, bindValue, canonicalValue } from '../src/agent/promotion/values';
import {
  isExactNumericArray,
  isExactNumericColumn,
  isJsonColumn,
  resolveColumnType,
  type DomainTypeMetadata,
} from '../src/agent/postgres/column-types';
import { toJsonSafe } from '../src/core/util/json';

interface FidelityCase {
  readonly type: string;
  readonly literal: string;
}

/**
 * Column types the sandbox can snapshot. For each one, the capture trigger
 * stores `to_jsonb(value)` while the driver returns its own representation;
 * the before-image comparison must canonicalize both to the same string.
 */
const CASES: readonly FidelityCase[] = [
  { type: 'smallint', literal: '32000' },
  { type: 'integer', literal: '2147483647' },
  { type: 'bigint', literal: '9007199254740993' },
  { type: 'bigint', literal: '-9007199254740993' },
  { type: 'nullable bigint', literal: 'NULL' },
  { type: 'numeric', literal: '123456789012345678901234567890.123456789' },
  { type: 'numeric(12,2)', literal: '10.00' },
  { type: 'numeric', literal: '-0.000' },
  { type: 'real', literal: '1.25' },
  { type: 'double precision', literal: '1.2345678901234567e300' },
  { type: 'boolean', literal: 'true' },
  { type: 'boolean', literal: 'false' },
  { type: 'text', literal: `'hello'` },
  { type: 'text', literal: `''` },
  { type: 'text', literal: `'9007199254740993'` },
  { type: 'character varying(20)', literal: `'hello'` },
  { type: 'character(8)', literal: `'hi'` },
  { type: 'uuid', literal: `'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'` },
  { type: 'date', literal: `date '2024-03-01'` },
  { type: 'time', literal: `time '12:34:56.789'` },
  { type: 'time with time zone', literal: `timetz '12:34:56+05:30'` },
  { type: 'timestamp', literal: `timestamp '2024-03-01 12:34:56.789'` },
  { type: 'timestamp with time zone', literal: `timestamptz '2024-03-01 12:34:56.789+00'` },
  { type: 'interval', literal: `interval '1 day 02:03:04.5'` },
  { type: 'bytea', literal: `'\\x00ff10'::bytea` },
  { type: 'json', literal: `'{"b": 2, "a": 1.5}'::json` },
  { type: 'jsonb', literal: `'{"b": 2, "a": 1.5}'::jsonb` },
  { type: 'integer[]', literal: `ARRAY[1, NULL, 3]` },
  { type: 'text[]', literal: `ARRAY['a,b', NULL, 'c']` },
  { type: 'numeric[]', literal: `ARRAY[1.5, 2.5]::numeric[]` },
  { type: 'money', literal: `'$12.34'::money` },
  { type: 'inet', literal: `'192.168.0.1'::inet` },
  { type: 'macaddr', literal: `'a0:00:00:00:00:00'::macaddr` },
  { type: 'bit(4)', literal: `B'1010'` },
  { type: 'varbit(8)', literal: `B'1010'` },
  { type: 'point', literal: `point '(1.5,2.5)'` },
  { type: 'int4range', literal: `int4range(1, 10)` },
];

describe('capture value fidelity', () => {
  it('canonicalizes every supported scalar and array type consistently', async () => {
    const db = new PGlite();
    await db.waitReady;
    const failures: string[] = [];
    for (const { type, literal } of CASES) {
      const declared = type === 'nullable bigint' ? 'bigint' : type;
      const exact = isExactNumericColumn(declared, 'pg_catalog', []);
      const result = await db.query<{
        capture: unknown;
        exact_text: string | null;
        observed: unknown;
      }>(
        `SELECT to_jsonb(x) AS capture,
                CASE WHEN ${exact ? 'true' : 'false'} THEN to_jsonb(x)::text END AS exact_text,
                x AS observed
           FROM (SELECT ${literal}::${declared} AS x) s`,
      );
      const row = result.rows[0];
      // The capture trigger stores `to_jsonb(value)`; the sandbox reads exact
      // text for bigint/numeric so the JSON parser cannot round it. Model that
      // repaired capture value here.
      const captured =
        exact && row?.exact_text !== null ? row?.exact_text : toJsonSafe(row?.capture);
      const observed = toJsonSafe(row?.observed);
      const capturedKey = canonicalValue(declared, captured);
      const observedKey = canonicalValue(declared, observed);
      if (capturedKey !== observedKey) {
        failures.push(
          `${declared} ${literal}: captured=${JSON.stringify(captured)} (${capturedKey}) observed=${JSON.stringify(observed)} (${observedKey})`,
        );
      }
    }
    await db.close();
    expect(failures).toEqual([]);
  });

  it('would round bigint/numeric without the exact-text repair', async () => {
    const db = new PGlite();
    await db.waitReady;
    const result = await db.query<{ capture: unknown; observed: unknown }>(
      `SELECT to_jsonb(x) AS capture, x AS observed
         FROM (SELECT 9007199254740993::bigint AS x) s`,
    );
    const row = result.rows[0];
    expect(toJsonSafe(row?.capture)).toBe(9007199254740992);
    expect(toJsonSafe(row?.observed)).toBe('9007199254740993');
    await db.close();
  });

  it('marks only exact numeric types for text capture', () => {
    const exact = CASES.map((item) =>
      isExactNumericColumn(
        item.type === 'nullable bigint' ? 'bigint' : item.type,
        'pg_catalog',
        [],
      ),
    );
    const expected = CASES.map((item) => {
      const type = item.type === 'nullable bigint' ? 'bigint' : item.type;
      return !type.endsWith('[]') && /^(bigint|numeric)\b/.test(type);
    });
    expect(exact).toEqual(expected);
    // Arrays are never repaired by the scalar projection; planning blocks them.
    expect(isExactNumericArray('numeric[]', 'pg_catalog', [])).toBe(true);
    expect(isExactNumericArray('bigint[]', 'pg_catalog', [])).toBe(true);
    expect(isExactNumericColumn('numeric[]', 'pg_catalog', [])).toBe(false);
    expect(isExactNumericArray('integer[]', 'pg_catalog', [])).toBe(false);
  });
});

describe('column type resolution', () => {
  const types: readonly DomainTypeMetadata[] = [
    {
      schema: 'app',
      name: 'positive_total',
      kind: 'domain',
      domainBase: 'numeric',
      domainBaseSchema: 'pg_catalog',
    },
    {
      schema: 'app',
      name: 'wrapped_total',
      kind: 'domain',
      domainBase: 'app.positive_total',
      domainBaseSchema: 'app',
    },
    { schema: 'app', name: 'order_state', kind: 'enum' },
    {
      schema: 'app',
      name: 'Mixed Name',
      kind: 'domain',
      domainBase: 'bigint',
      domainBaseSchema: 'pg_catalog',
    },
  ];

  it('follows domains, including nested and schema-qualified references', () => {
    expect(resolveColumnType('app.positive_total', 'app', types)).toEqual({
      base: 'numeric',
      isArray: false,
    });
    expect(resolveColumnType('app.wrapped_total', 'app', types)).toEqual({
      base: 'numeric',
      isArray: false,
    });
    expect(isExactNumericColumn('app.wrapped_total', 'app', types)).toBe(true);
  });

  it('treats arrays of exact numerics as arrays, not scalars', () => {
    expect(resolveColumnType('app.wrapped_total[]', 'app', types)).toEqual({
      base: 'numeric',
      isArray: true,
    });
    expect(isExactNumericArray('app.wrapped_total[]', 'app', types)).toBe(true);
    expect(isExactNumericArray('numeric(12,2)[]', 'pg_catalog', types)).toBe(true);
  });

  it('strips modifiers, resolves quoted names, and leaves other types alone', () => {
    expect(resolveColumnType('numeric(40,12)', 'pg_catalog', types).base).toBe('numeric');
    expect(resolveColumnType('app."Mixed Name"', 'app', types).base).toBe('bigint');
    expect(resolveColumnType('integer', 'pg_catalog', types).base).toBe('integer');
    expect(resolveColumnType('app.order_state', 'app', types).base).toBe('order_state');
    expect(isExactNumericColumn('app.order_state', 'app', types)).toBe(false);
    expect(isJsonColumn('jsonb', 'pg_catalog', types)).toBe(true);
    expect(isJsonColumn('app.order_state', 'app', types)).toBe(false);
  });

  it('does not loop on a circular domain chain', () => {
    const cyclic: readonly DomainTypeMetadata[] = [
      { schema: 'app', name: 'a', kind: 'domain', domainBase: 'app.b', domainBaseSchema: 'app' },
      { schema: 'app', name: 'b', kind: 'domain', domainBase: 'app.a', domainBaseSchema: 'app' },
    ];
    expect(resolveColumnType('app.a', 'app', cyclic).base).toBe('a');
  });
});

describe('value canonicalization', () => {
  it('normalizes type aliases and modifiers to one base name', () => {
    expect(baseType('int8')).toBe('bigint');
    expect(baseType('INT8')).toBe('bigint');
    expect(baseType('numeric(40,12)')).toBe('numeric');
    expect(baseType('decimal(8,2)')).toBe('numeric');
    expect(baseType('float8')).toBe('double precision');
    expect(baseType('timestamptz')).toBe('timestamp with time zone');
    expect(baseType('timestamp(3) with time zone')).toBe('timestamp with time zone');
    expect(baseType('time(3) without time zone')).toBe('time');
    expect(baseType('varchar(20)')).toBe('character varying');
    expect(baseType('char(8)')).toBe('character');
    expect(baseType('bigint[]')).toBe('bigint');
  });

  it('compares exact decimals without routing through a float', () => {
    expect(canonicalValue('bigint', '9007199254740993')).toBe('num:9007199254740993');
    expect(canonicalValue('int8', '9007199254740993')).toBe('num:9007199254740993');
    expect(canonicalValue('numeric', '123456789012345678901234567890.123456789')).toBe(
      'num:123456789012345678901234567890.123456789',
    );
    expect(canonicalValue('numeric(12,2)', '10.00')).toBe(canonicalValue('numeric', '10'));
    expect(canonicalValue('bigint', -0)).toBe('num:0');
    expect(canonicalValue('numeric', '1e2')).toBe(canonicalValue('numeric', '100'));
    expect(canonicalValue('numeric', '1.5E-3')).toBe(canonicalValue('numeric', '0.0015'));
  });

  it('does not equate a rounded double with its exact decimal neighbour', () => {
    // This is the Milestone 9 bug: JSON.parse turns 9007199254740993 into
    // 9007199254740992. A rounded capture must never match the exact target
    // value, because promotion would silently write wrong data.
    expect(canonicalValue('bigint', 9007199254740992)).not.toBe(
      canonicalValue('bigint', '9007199254740993'),
    );
  });

  it('accepts both interval text and the node-postgres interval object', () => {
    expect(canonicalValue('interval', '1 day 02:03:04.5')).toBe(
      canonicalValue('interval', '1 days 02:03:04.50'),
    );
    const driverObject = { toPostgres: () => '1 day 02:03:04.5' };
    expect(canonicalValue('interval', driverObject)).toBe(
      canonicalValue('interval', '1 day 02:03:04.5'),
    );
    expect(canonicalValue('interval', '1 day')).not.toBe(canonicalValue('interval', '2 days'));
  });

  it('compares temporal values across text and Date driver shapes', () => {
    const stamp = new Date('2024-03-01T12:34:56.789Z');
    expect(canonicalValue('timestamptz', '2024-03-01T12:34:56.789Z')).toBe(
      canonicalValue('timestamp with time zone', stamp),
    );
    expect(canonicalValue('date', '2024-03-01')).toBe(canonicalValue('date', '2024-03-01'));
    expect(canonicalValue('date', '2024-03-01')).not.toBe(canonicalValue('date', '2024-03-02'));
  });

  it('canonicalizes json/jsonb independently of key order and source shape', () => {
    expect(canonicalValue('jsonb', '{"b":2,"a":1}')).toBe(canonicalValue('jsonb', { a: 1, b: 2 }));
    expect(canonicalValue('jsonb', '{"a":1}')).not.toBe(canonicalValue('jsonb', '{"a":2}'));
  });

  it('binds captured values as driver parameters without rewriting them', () => {
    expect(bindValue('bigint', '9007199254740993')).toBe('9007199254740993');
    expect(bindValue('numeric', '10.00')).toBe('10.00');
    expect(bindValue('jsonb', { a: 1 })).toBe('{"a":1}');
    expect(bindValue('jsonb', '{"a":1}')).toBe('{"a":1}');
    expect(bindValue('text[]', ['a', null])).toBe('{a,NULL}');
    expect(bindValue('numeric[]', ['1.5', '2.50'])).toBe('{1.5,2.50}');
    expect(bindValue('text[]', ['a,b', 'say "hi"', 'back\\slash', '', 'NULL', 'NULL a'])).toBe(
      '{"a,b","say \\"hi\\"","back\\\\slash","","NULL","NULL a"}',
    );
    expect(bindValue('integer', null)).toBeNull();
  });

  it('binds arrays through a domain as an array literal', () => {
    const types: readonly DomainTypeMetadata[] = [
      {
        schema: 'app',
        name: 'amount_list',
        kind: 'domain',
        domainBase: 'numeric[]',
        domainBaseSchema: 'pg_catalog',
      },
    ];
    expect(resolveColumnType('app.amount_list', 'app', types)).toEqual({
      base: 'numeric',
      isArray: true,
    });
    expect(isExactNumericArray('app.amount_list', 'app', types)).toBe(true);
    expect(isExactNumericColumn('app.amount_list', 'app', types)).toBe(false);
  });

  it('would round array elements without the element-text capture', async () => {
    const db = new PGlite();
    await db.waitReady;
    const result = await db.query<{ captured: unknown; exact: string[] }>(
      `SELECT to_jsonb(x) AS captured,
              (SELECT array_agg(e ORDER BY ord)
                 FROM jsonb_array_elements_text(to_jsonb(x)) WITH ORDINALITY AS a(e, ord)) AS exact
         FROM (SELECT ARRAY[9007199254740993, 1]::bigint[] AS x) s`,
    );
    const row = result.rows[0];
    expect(toJsonSafe(row?.captured)).toEqual([9007199254740992, 1]);
    expect(row?.exact).toEqual(['9007199254740993', '1']);
    await db.close();
  });
});
