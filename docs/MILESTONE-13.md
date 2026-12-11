# Milestone 13 acceptance report

Status: **promotion now proves that its row-level plan contains every row the reviewed statement
affects on the target. A parsed statement is retained with each captured execution; a read-only
selector derived from its AST is re-run at plan time and again inside the apply transaction after
locking. A mismatch rolls back with `PLAN_COVERAGE_MISMATCH`. Snapshots that hit a data limit are marked
`partial` instead of failing or silently truncating. Native PostgreSQL and the VS Code runtime remain
NOT TESTED.**
Date: 2026-12-11.
Scope: close the gap between "the planned rows are unchanged" and "the plan contains every row the
statement would affect on the target".

This report records what was executed. It does not claim coverage was verified against a native
PostgreSQL server, and it does not claim the selector is expressive enough for every SQL shape the
parser accepts. Shapes that cannot be reduced to an exact selector are blocked by name.

## Environment

- macOS (darwin), Node.js 26.13.1, npm 11.20.0.
- No native PostgreSQL server, `psql`, `pg_isready`, `docker`, or `code` binary.
- Runtime tests use PGlite 0.6.1 (`PostgreSQL 19.0 (PGlite 0.6.1)`).
- Baseline commit: `516c000` (`baseline: SequelFlow 0.1.0 working tree`, tag `v0.1.0-baseline`).

## The gap

Before this milestone, promotion replayed captured row diffs and verified each affected row's
before-image. That proved the planned rows had not changed, but not that the plan was complete:

- a row inserted on the target after the snapshot that matches the statement's `WHERE` clause was
  invisible to the plan;
- a row-limited snapshot copied only part of a table, and the sandbox then reported the changes it saw
  as if they were the whole effect;
- engine differences (collation, `TimeZone`, planner behavior) could change which rows a statement
  selects;
- nothing tied a captured change set back to the statement that produced it.

The sandbox was honest about its limits only by throwing during snapshot creation; once a snapshot
succeeded there was no "this data may be incomplete" signal.

## What changed

### The statement is retained with the execution

`analyzeSql` now exposes the raw libpg-query node as `StatementAnalysis.ast`. `sandbox.execute` stores
`{ sql, normalizedSql, ast }` in agent memory with each captured execution. `normalizedSql` is produced
by `pgsql-deparser` (pinned `18.5.9`, MIT) from the validated AST, not by string manipulation. The AST is
never sent over the protocol and is lost when the agent restarts, like the rest of the sandbox state.

### Coverage derivation (`src/agent/promotion/coverage.ts`)

`deriveCoverage` turns a retained statement into one coverage entry:

- `UPDATE t SET ... [FROM ...] [WHERE p]` → `SELECT t.<pk> FROM t [, ...] WHERE p`.
- `DELETE FROM t [USING ...] [WHERE p]` → `SELECT t.<pk> FROM t [, ...] WHERE p`.
- `INSERT ... VALUES` / `INSERT ... DEFAULT VALUES` → no selector; coverage is the captured literal
  rows.
- `INSERT ... SELECT` → the original SELECT is wrapped as
  `SELECT r.c1 AS <column>, ... FROM (<select>) AS r(c1, ...)`, so every produced row is returned with
  the insert column's name regardless of the select's own output names, set operations, or `SELECT *`.
- `ON CONFLICT`, `WHERE CURRENT OF`, `SELECT INTO` inside `INSERT ... SELECT`, a non-mutation top-level
  node, an ambiguous unqualified relation, and a relation outside the target schema all return a named
  reason and block promotion.

Selectors are built as AST nodes and deparsed; no SQL is assembled by concatenating user text. Expected
primary keys and inserted rows are canonical strings produced with the type-aware
`canonicalValue` from Milestones 9/10, using the resolved column base type (domains included), so
driver shape differences do not create false mismatches.

Every relation the selector reads is collected for locking, including `FROM`/`USING` relations and the
bodies of non-mutating CTEs. An unresolvable user relation blocks promotion; system catalogs are read
without a lock.

The generated selector is parsed and run through the same policy engine as user SQL. A selector the
policy would not run in a sandbox blocks the plan.

### Plan-time and apply-time verification

- `promotion.plan` runs every coverage query read-only against the target, outside the apply
  transaction, and turns a mismatch into an explicit blocker
  (`missing N, extra M`) so the user sees it before confirming. One `WITH`-free selector is generated
  per execution and stored in the plan, covered by the plan digest.
- `promotion.apply` re-runs the same queries **after** locking and the fingerprint check, inside the
  apply transaction. A mismatch throws `PLAN_COVERAGE_MISMATCH` with counts only and rolls back before
  the first row is written. The plan stays stored and is not marked applied.
- Tables are locked in deterministic order with `SHARE ROW EXCLUSIVE`. The lock set is the union of
  step tables and every relation read by a coverage selector, so concurrent writers to a source table of
  `INSERT ... SELECT` are blocked for the whole apply.
- Selector results are capped at `expected + 1` rows. The comparison is set-based for `UPDATE`/`DELETE`
  and multiset-based for `INSERT ... SELECT`; only counts are reported, never values.

### Partial snapshots

`buildSnapshot` no longer throws when a data limit is reached. `fetchTableRows` stops reading, keeps the
rows it has, and returns a reason for the trigger:

- the global row limit is reached before or during a table,
- the global byte limit is reached during a table,
- a row exceeds the per-row byte limit (that row is skipped),
- the duration budget expires.

The artifact gains `partial` and `partialReasons`, the fingerprint includes them, `sandbox.create`
reports them in `snapshot`, the UI shows a "Data complete: no" stat and the reasons, and the plan carries
a warning when the snapshot was partial. Promotion from a partial sandbox is not blocked categorically:
the coverage check decides. If the truncation is in an affected table, the target selector sees more
rows than were captured and blocks the plan; if it is in an unrelated table, a reviewed change that is
provably complete can still be promoted. This is "never silently truncate", not "always fail".

## Proof

`npm run check` passed: `tsc --noEmit`, ESLint, Prettier, 16 test files, **176 passed, 1 skipped**
(native conformance), and the production build.

New tests in `test/coverage.test.ts` (PGlite source and target):

1. An `UPDATE` selector matches exactly and the plan applies.
2. A row inserted on the target that matches `WHERE` is reported as `extra 1`; apply rejects with
   `PLAN_COVERAGE_MISMATCH` and the target rows are unchanged.
3. A captured row deleted from the target is reported as `missing 1`; apply rejects.
4. A snapshot cut at the row limit is `partial`; an `UPDATE` over it sees fewer rows than the target and
   the plan is ineligible with an explicit blocker and a partial-data warning.
5. `INSERT ... VALUES` is accepted as `insert-values` and applies.
6. `INSERT ... SELECT` produces an `insert-select` requirement, locks both the target and source table,
   applies, and detects a source row added after planning as `extra 1`.
7. `ON CONFLICT` is rejected during derivation with a named reason.

`test/agent-e2e.test.ts` gained an agent-level test that drives the protocol: a drifted target makes
`promotion.plan` ineligible with "different row set", the plan becomes eligible after the drift is
removed, a new drift after planning makes `promotion.apply` fail with `PLAN_COVERAGE_MISMATCH`, and the
same plan then applies successfully once the target matches again.

`test/hardening.test.ts` now asserts that a row-limited snapshot and an oversized row are marked
partial with reasons instead of throwing.

The packaged VSIX was rebuilt and `npm run verify:vsix` still passes end to end
(`promotion=applied`), which exercises coverage inside the shipped agent.

### Mutation checks

- Removing the apply-side `PLAN_COVERAGE_MISMATCH` throw made the extra-row, missing-row, and
  insert-select drift tests fail (3 failures); restoring it made them pass.
- Forcing the selector comparison to report `missing 0, extra 0` made both selector drift tests fail
  (2 failures).
- Forcing the `INSERT ... SELECT` comparison to report zero made the source-drift test fail.
- Reverting each mutation restored the passing suite.

## Residual gaps

- Coverage was proven on PGlite only. A native server's collation, `TimeZone`, and driver value shapes
  have not been observed; the check is designed to be the safety net for exactly those differences.
- The selector is only as good as the AST translation. `INSERT ... SELECT` compares the insert columns,
  not columns filled by defaults or identity; the latter are not part of the reviewed select. A
  non-deterministic SELECT (`random()`, `now()`, volatile functions) can legitimately produce a
  different row set on the target and will block; that is fail-closed, not a guarantee of success.
- Coverage proves the row set at check time and holds it with `SHARE ROW EXCLUSIVE` locks through the
  transaction. It does not reproduce the statement's side effects, triggers, rules, or RLS; those remain
  separately blocked.
- A partial snapshot is still visible to the user and can produce misleading sandbox results for reads.
  It is flagged in the UI, the artifact, the plan warnings, and the coverage gate.
- Retaining the AST increases agent memory per execution; the existing 100-execution / 50,000-change
  retention bounds it. The AST is not persisted, so a restarted agent cannot plan old executions.
- Security and TLS, native commit-failure classification, concurrency, the VS Code host, and the CI
  runner remain NOT TESTED exactly as recorded in STATUS and LIMITATIONS.

## Scorecard

| Claim                                                                          | Result                                                       |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| Statement AST and normalized SQL retained per execution                        | **PASS** (`test/coverage.test.ts`, `test/agent-e2e.test.ts`) |
| `UPDATE`/`DELETE` selector derived by deparsing, not concatenation             | **PASS**                                                     |
| `INSERT ... VALUES` needs no selector                                          | **PASS**                                                     |
| `INSERT ... SELECT` re-run and compared as a multiset                          | **PASS**                                                     |
| Non-derivable shapes blocked with a reason                                     | **PASS** (`ON CONFLICT`)                                     |
| Selector passes the policy engine                                              | **PASS** (agent-level plan test)                             |
| Plan-time mismatch blocks with counts                                          | **PASS**                                                     |
| Apply-time mismatch rolls back with `PLAN_COVERAGE_MISMATCH`                   | **PASS**                                                     |
| Lock mode is `SHARE ROW EXCLUSIVE`, deterministic, includes selector relations | **PASS** (code + apply test)                                 |
| Limited snapshots marked `partial`, never silently truncated                   | **PASS**                                                     |
| Partial snapshot promotion gated by coverage                                   | **PASS**                                                     |
| Coverage against native PostgreSQL                                             | **NOT TESTED**                                               |
| Mutation checks                                                                | **PASS** (recorded above)                                    |
