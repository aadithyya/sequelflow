# Milestone 10 acceptance report

Status: **exact `bigint[]`/`numeric[]` capture and promotion PASS on the PGlite sandbox; native
PostgreSQL remains NOT TESTED.**
Date: 2026-12-10.
Scope: remove the last numeric capture blocker from Milestone 9 by preserving array elements exactly,
fix the driver's array parameter binding for domain-wrapped arrays, and keep every unrepairable shape
fail-closed.

This report records what was changed and what was executed. It does not claim a native PostgreSQL run, a
Docker provider, or a VS Code host check that was not available here.

## Environment

- macOS (darwin), Node.js 26.13.1, npm 11.20.0.
- No native PostgreSQL server, `psql`, `pg_isready`, `docker`, or `code` binary.
- Runtime tests use PGlite 0.6.1 (`PostgreSQL 19.0 (PGlite 0.6.1)`).
- Repository state: no commits; all files are working-tree files.

## Problem

Milestone 9 made scalar `bigint`/`numeric` capture exact but still blocked any table with a
`bigint[]`/`numeric[]` column, because a JSON array of numbers loses element digits the same way a
scalar does. Two adjacent defects were found while probing:

1. **Domain over an array was neither repaired nor blocked.** `CREATE DOMAIN app.amounts AS numeric[]`
   reports its base as `numeric[]`, but the column type is the domain name. The Milestone 9 resolver only
   looked for an array suffix on the declared spelling, so such a column was treated as an unsupported
   scalar: its captured elements stayed rounded numbers and planning did not block it. That was a silent
   corruption path.
2. **Domain-wrapped arrays could not be bound.** Even after capture, binding a JavaScript array to a
   parameter whose inferred type is a domain over an array failed with
   `malformed array literal: "1.000000000000000000000000000001"` — the driver treated the array as a
   scalar string.

The probe also showed that PGlite returns `int8[]` as a mix of `BigInt` and `number`, so snapshot
seeding and result bounding had the same `JSON.stringify` problem Milestone 9 fixed for scalar `bigint`.

## What changed

### Array detection through domains

`src/agent/postgres/column-types.ts`:

- `resolveColumnType()` now detects an array suffix on the **resolved base type**, not only on the
  declared name, so a domain (or nested domain) wrapping `numeric[]`/`bigint[]` is recognized as an
  array of exact numerics.
- `isExactNumericColumn()` and `isExactNumericArray()` therefore classify domain-wrapped arrays
  correctly, closing the silent-corruption path above.

### Exact element capture

`src/agent/sandbox/sandbox-database.ts`:

- After the change rows are read, one parameterized query returns, per exact column and per image:
  - the scalar text projection (`before_row ->> $n`) for scalar `bigint`/`numeric`, and
  - an array projection guarded by `jsonb_typeof(...) = 'array'` that aggregates
    `jsonb_array_elements_text(...) WITH ORDINALITY` into a `text[]`.
- The array projection keeps every digit and every `NULL` element; an empty array aggregates to SQL
  `NULL` and the parsed `[]` is kept, and a `NULL` column keeps its parsed `null`.
- Repaired arrays replace the parsed numbers before `changedColumns` is computed, so an update that only
  changes digits inside an array element is still detected.

### Safe array binding

`src/agent/promotion/values.ts`:

- `bindValue()` now renders an array as a PostgreSQL array literal instead of returning a JavaScript
  array. Quoting follows array-input rules: empty strings, the word `NULL`, braces, commas, quotes,
  backslashes, and whitespace are quoted and escaped. This is unambiguous for every element type and
  works where the driver cannot infer an array parameter (a domain over an array).
- `src/agent/promotion/plan.ts` resolves each column's effective array type for binding, so a
  domain-over-array column is handed the concrete element array type (`numeric[]`/`bigint[]`).

### Snapshot serialization

`src/agent/sandbox/snapshot.ts` normalizes `BigInt` recursively, so a `bigint[]` source column becomes
decimal text in the snapshot artifact and casts back exactly when seeded.

### Fail-closed array guard

`src/agent/promotion/plan.ts`:

- A repaired exact numeric array must be a list of decimal strings and `null`s. A multidimensional
  array surfaces as element text such as `[1.5, 2.5]`, which cannot be bound back as a numeric; the
  change is blocked with an explicit reason instead of writing malformed elements.
- `NaN`/`Infinity` element text is accepted because it round-trips exactly as text.

### Conformance and tests

- `src/agent/sandbox/conformance.ts` seeds a 39-digit `numeric[]` with a `NULL` element, and the
  `exact-numeric` check now asserts the read, the before-image, and an updated after-image for the
  array (including an element beyond 2^53).
- `test/promotion.test.ts` (now 12 tests) covers exact `numeric[]`/`bigint[]` update and apply,
  domains over numeric arrays, multidimensional blocking, and empty/`NULL` arrays.
- `test/value-fidelity.test.ts` (now 16 tests) covers array rounding without the repair, exact element
  text, domain-over-array resolution, and array literal quoting/escaping.
- `test/sandbox.test.ts` extends the bigint snapshot test to `bigint[]` and `numeric[]`.

## Evidence

Commands were run from the repository root with Node on `PATH`:

- `npx tsc --noEmit` — **PASS**, no errors.
- `npm run lint` — **PASS**, no errors or warnings.
- `npx prettier --check .` — **PASS**.
- `npm run check` — **PASS**, 14 files, 164 passed, 1 skipped (the native provider run), build OK.
- `test/promotion.test.ts` — **PASS**, 12 tests.
- `test/value-fidelity.test.ts` — **PASS**, 16 tests.
- `test/sandbox.test.ts` — **PASS**, 9 tests.
- `test/provider-conformance.test.ts` — **PASS**, 2 tests, 1 skipped; the `exact-numeric` conformance
  check now covers the array through both PGlite provider paths.
- `npm run package` — **PASS**.
- `npm run verify:vsix` — **PASS** (packaged agent; the array matrix is covered by the tests above).
- `npm audit --omit=dev` — **PASS**, 0 vulnerabilities.

Artifact: `sequelflow-0.1.0.vsix`, 8,655,079 bytes, SHA-256
`65b3e005081d2a605714734a3447dd348e3049d3065f99e8d500f96bd80d288b`.

## Honest scorecard

| Area                                                                 | Result          |
| -------------------------------------------------------------------- | --------------- |
| `numeric[]`/`bigint[]` capture keeps every element digit (PGlite)    | **PASS**        |
| Promotion writes exact array elements                                | **PASS**        |
| Domain over a numeric array is captured and promoted exactly         | **PASS**        |
| Multidimensional numeric arrays are blocked with an explicit reason  | **PASS**        |
| Empty and `NULL` arrays remain promotable                            | **PASS**        |
| `bigint[]` snapshot seeding and reads no longer throw on `BigInt`    | **PASS**        |
| Array literal quoting/escaping (commas, quotes, backslashes, `NULL`) | **PASS** (unit) |
| Native PostgreSQL array driver shapes                                | **NOT TESTED**  |
| Native PostgreSQL `interval` object shape                            | **NOT TESTED**  |
| VS Code activation, webview, and `SecretStorage` runtime             | **NOT TESTED**  |

## Residual gaps

- **Native PostgreSQL is not verified.** PGlite returns `numeric[]` as text elements and `bigint[]` as
  a mix of numbers and `BigInt`; the code also handles node-postgres strings, but no native array was
  observed here. The conformance check would exercise the native path when `SEQUELFLOW_NATIVE_PG_URL` is
  set.
- **Multidimensional exact numeric arrays remain unpromotable.** They are blocked, not flattened, since
  PostgreSQL does not record dimensionality in the column type and a nested capture cannot be bound back
  reliably.
- **Existing tables with multidimensional values are only discovered at plan time**, when the captured
  element text is inspected.
- **`json`/`jsonb` decimals beyond 17 significant digits remain undetectable**, unchanged from
  Milestone 9.
- **No end-to-end webview check.** Array values reach the webview as arrays of strings, which is a shape
  change from numbers; the existing JSON-safe rendering is typechecked but not exercised in a running
  editor here.

## Next milestone candidates

1. Execute the CI native-conformance job on a real runner, now covering scalar and array exact numerics,
   and fix the first native driver-shape failures.
2. Exercise the extension, webview, and `SecretStorage` in a VS Code Extension Development Host.
3. Force a genuine over-16-MiB agent response end to end (the Milestone 8 residual gap) and assert the
   packaged agent answers `MESSAGE_TOO_LARGE` instead of emitting the line.
