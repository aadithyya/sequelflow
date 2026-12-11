# Milestone 9 acceptance report

Status: **exact `bigint`/`numeric` capture and comparison PASS on the PGlite sandbox; native PostgreSQL
remains NOT TESTED.**
Date: 2026-12-10.
Scope: stop the change-capture pipeline from rounding high-precision numbers, and make the before-image
comparison type-aware enough that correct rows are not reported as stale. Fail closed where exactness is
impossible in this release.

This report records what was changed and what was executed. It does not claim a native PostgreSQL run, a
Docker provider, or a VS Code host check that was not available here.

## Environment

- macOS (darwin), Node.js 26.13.1, npm 11.20.0.
- No native PostgreSQL server, `psql`, `pg_isready`, `docker`, or `code` binary.
- Runtime tests use PGlite 0.6.1 (`PostgreSQL 19.0 (PGlite 0.6.1)`).
- Repository state: no commits; all files are working-tree files.

## Problem

A row change captured in the sandbox is stored by the audit trigger as `to_jsonb(NEW)` / `to_jsonb(OLD)`
in a `jsonb` column. `jsonb` itself stores numbers exactly, but the agent read those columns through the
driver, which runs `JSON.parse`. Every JSON number becomes an IEEE-754 double.

That silently corrupted two things:

1. **Promotion wrote wrong data.** An `UPDATE ... SET bigint_col = 9007199254740993` was captured as
   `9007199254740992` and promoted that rounded value. A high-precision `numeric` such as
   `123456789012345678901234567890.123456789` was captured as `1.2345678901234568e+29` — the digits are
   gone entirely.
2. **A correct target row could be reported stale.** The before-image comparison compared the rounded
   capture with the exact target value, so a row that had not changed could raise `STALE_ROW`.

A probe against PGlite measured both halves:

- `to_jsonb(9007199254740993::bigint)` → `9007199254740992` after the driver parse.
- `to_jsonb(123456789012345678901234567890.123456789::numeric)` → `1.2345678901234568e+29`.
- `(to_jsonb(x))::text` and `to_jsonb(x) ->> 'col'` → exact decimal text for both types.

## What changed

### Type resolution for capture

`src/agent/postgres/column-types.ts` (new):

- `resolveColumnType()` maps a column's declared type to a concrete base type, following domains
  (including nested and schema-qualified domains) and stripping modifiers and array suffixes.
- `isExactNumericColumn()` is true for a scalar `bigint`/`numeric` column or a domain over one; this is
  the set whose capture must be repaired with exact text.
- `isExactNumericArray()` is true for `bigint[]`/`numeric[]` (including domains over them). These stay
  blocked at plan time because the captured value is a JSON array of numbers, so a single scalar text
  projection cannot recover the element digits.
- `isJsonColumn()` identifies `json`/`jsonb` for the separate rounding guard described below.
- A cyclic domain chain terminates instead of looping.

### Exact capture in the sandbox

`src/agent/sandbox/sandbox-database.ts`:

- `readChanges()` now receives the sandbox table metadata and user types. After the normal change rows
  are read, one additional parameterized query selects the exact text of every exact-numeric column:
  `before_row ->> $n`, `after_row ->> $n`, `old_primary_key ->> $n`, `new_primary_key ->> $n`.
- Those text values replace the parsed numbers in `before`, `after`, `oldPrimaryKey`, and
  `newPrimaryKey` before `changedColumns` is computed, so a change that only alters digits beyond
  double precision is still detected.
- The projection uses bind parameters, not interpolated names. A real JSON `null` is left as `null`.
- `limitRowsToBytes()` now normalizes a row before measuring it. PGlite returns `int8` as a JavaScript
  `BigInt`, which `JSON.stringify` throws on; reads of `bigint` columns previously crashed instead of
  returning rows.
- `src/agent/sandbox/snapshot.ts` normalizes `BigInt` to decimal text while copying snapshot data, so a
  `bigint` source row can be seeded into the sandbox without a serialization failure. PostgreSQL casts
  the string back to `bigint` on insert.

### Type-aware canonicalization

`src/agent/promotion/values.ts`:

- `baseType()` collapses aliases (`int8`/`bigint`, `decimal`/`numeric`, `float8`/`double precision`,
  `varchar`, `char`, `timestamptz`, `timetz`) and removes modifiers anywhere in the name, including
  `timestamp(3) with time zone`.
- Exact numeric types (`bigint`, `numeric`) are compared as decimal strings; exponent notation is
  expanded exactly by string manipulation, never by float arithmetic, so `1e2` and `100` agree.
- `real`/`double precision` are compared by their shortest round-trip text, which is what the driver and
  `to_jsonb` both produce.
- `interval` is normalized from PostgreSQL text and from a node-postgres `postgres-interval`-style
  object (using `toPostgres()` when present), so the two driver shapes compare equal.
- A rounded capture can never equal an exact value: `canonicalValue('bigint', 9007199254740992)` differs
  from `canonicalValue('bigint', '9007199254740993')`, which keeps the failure mode safe (a stale-row
  error) instead of silently writing rounded data.

### Fail-closed plan blockers

`src/agent/promotion/plan.ts`:

- A table with a `bigint`/`numeric` array column is blocked with an explicit blocker.
- A captured `json`/`jsonb` value that contains an integer-valued number outside the IEEE-754 safe range
  is blocked, because that number was already rounded and its original digits are unrecoverable. The
  scan is a bounded, non-recursive walk; exceeding the node bound is treated as unsafe.
- Other `json`/`jsonb` values still promote, with a warning that decimals with more than 17 significant
  digits may have been rounded without detection.

### Conformance suite

`src/agent/sandbox/conformance.ts` now seeds an `app.ledger` table with `id bigint` = 9007199254740993
and a 39-digit `numeric`, adds it to `CONFORMANCE_TABLES`, and runs an `exact-numeric` check that reads
the row and captures an update, asserting the exact digits in the read, the old primary key, the
before-image, and the after-image. The check runs in both PGlite provider paths locally.

### Tests

- `test/value-fidelity.test.ts` (new, 14 tests): a 37-case type matrix comparing the capture shape with
  the driver shape through the real canonicalizer; a regression asserting the unrepaired capture really
  is rounded; exact-numeric classification; domain/alias/modifier resolution; cyclic domains; decimal
  normalization (including exponent expansion and the rounded-vs-exact inequality); interval text and
  object shapes; temporal text/Date shapes; JSON key-order independence; and driver binding.
- `test/promotion.test.ts` (now 9 tests): extreme-value update and insert (beyond 2^53, 39-digit
  `numeric`, domain over `numeric`) prove the exact captured text and the exact target row; a
  `bigint`/`numeric[]` table is blocked; a JSON document with an unrepresentable number is blocked; a
  JSON document that survives the parser is promoted with a warning.
- `test/sandbox.test.ts` (now 9 tests): snapshot seeding and reading of a `bigint`/`numeric` row beyond
  2^53 is exact, covering the `BigInt` serialization fix.

## Evidence

Commands were run from the repository root with Node on `PATH`:

- `npx tsc --noEmit` — **PASS**, no errors.
- `npm run lint` — **PASS**, no errors or warnings.
- `npx prettier --check .` — **PASS**.
- `npm run check` — **PASS**, 14 files, 159 passed, 1 skipped (the native provider run), build OK.
- `test/value-fidelity.test.ts` — **PASS**, 14 tests.
- `test/promotion.test.ts` — **PASS**, 9 tests.
- `test/sandbox.test.ts` — **PASS**, 9 tests.
- `test/provider-conformance.test.ts` — **PASS**, 2 tests, 1 skipped; includes the new `exact-numeric`
  conformance check through the PGlite worker and the session executor.
- `npm run package` — **PASS**.
- `npm run verify:vsix` — **PASS** (packaged agent; this flow does not exercise the numeric matrix, which
  is covered by the unit/integration tests above).
- `npm audit --omit=dev` — **PASS**, 0 vulnerabilities.

Artifact: `sequelflow-0.1.0.vsix`, 8,654,088 bytes, SHA-256
`86058f74325bd6a7bd6900e16e357dc62827ba203a9acf8544cabadf7e5ba467`.

## Honest scorecard

| Area                                                                    | Result            |
| ----------------------------------------------------------------------- | ----------------- |
| `bigint`/`numeric` capture keeps every digit (PGlite sandbox)           | **PASS**          |
| Promotion writes the exact `bigint`/`numeric` value                     | **PASS** (PGlite) |
| Exact capture prevents a false `STALE_ROW` against an exact target row  | **PASS**          |
| A rounded capture cannot compare equal to an exact value                | **PASS** (unit)   |
| `bigint` reads/snapshots no longer crash on `BigInt` serialization      | **PASS**          |
| Domains over `numeric`, aliases, and type modifiers resolve correctly   | **PASS** (unit)   |
| `bigint[]`/`numeric[]` columns are blocked with an explicit blocker     | **PASS**          |
| JSON numbers outside the safe range block promotion                     | **PASS**          |
| Interval text and node-postgres object shapes canonicalize consistently | **PASS** (unit)   |
| Native PostgreSQL `interval` object shape                               | **NOT TESTED**    |
| Native PostgreSQL exact numeric capture                                 | **NOT TESTED**    |
| VS Code activation, webview, and `SecretStorage` runtime                | **NOT TESTED**    |

## Residual gaps

- **Native PostgreSQL is not verified.** The `pg` driver path returns `int8`/`numeric` as strings and
  `interval` as a `postgres-interval` object; the code handles those shapes, but only PGlite
  representations were observed here. The new conformance check would exercise the native path when
  `SEQUELFLOW_NATIVE_PG_URL` is available.
- **JSON decimals with more than 17 significant digits are still undetectable** once parsed. Only the
  safe-integer rule is enforced. Storing such a number as `numeric` text avoids the issue.
- **`bigint`/`numeric` arrays remain unavailable for promotion.** They are blocked rather than captured
  element-by-element; supporting them requires a per-element text projection or a different capture
  format.
- **Composite, range, and extension-owned types remain unsupported**, unchanged from earlier milestones.
- **No end-to-end webview check.** The change record now carries exact numeric values as strings for
  exact-numeric columns; the webview renders those values through the existing JSON-safe path, which is
  typechecked but not exercised in a running editor here.

## Next milestone candidates

1. Execute the CI native-conformance job on a real runner, with the new `exact-numeric` check, and fix
   what the first native run exposes (especially `interval` and `time with time zone` driver shapes).
2. Exercise the extension, webview, and `SecretStorage` in a VS Code Extension Development Host.
3. Extend capture to `bigint`/`numeric` arrays element-by-element if real schemas need promotion of them.
