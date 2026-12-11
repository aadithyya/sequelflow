# Milestone 1 acceptance report

Status: **implementation complete; gate passed in this environment.**
Date: 2026-12-07.
Scope: critical security and correctness defects identified in the 0.1.0 audit.

This report records what was changed, what was actually executed, and what remains unverified. It does
not claim native PostgreSQL or VS Code runtime coverage that was not available here.

## Environment

- macOS (darwin), Node.js 26.13.1, npm 11.20.0.
- No native PostgreSQL server, `psql`, `pg_isready`, `docker`, or `code` binary.
- Runtime tests use PGlite 0.6.1, both embedded and as a PostgreSQL wire-protocol socket server.
- Repository state: no commits; all files are working-tree files.

## Defects, root causes, and fixes

### 4.1 Trigger-name bypass

**Root cause.** Capture triggers were recognized by trigger name. A user trigger named like a
SequelFlow trigger could be ignored, or could be mistaken for the internal capture trigger.

**Fix.** `introspectSchema` returns full trigger metadata (definition, enabled state, function schema
and name). Capture triggers are identified only by function identity
(`sequelflow_internal.capture_change`). Sandbox introspection ignores that function; source/target
introspection reports every user-visible trigger, including one deliberately named `sequelflow_*`.
User-trigger counts are derived from the reported trigger list, not from a name filter.

**Evidence.** `test/hardening.test.ts` — “detects a user trigger named like a SequelFlow trigger”,
“does not count its own capture trigger as a user trigger”.

### 4.2 Incomplete schema fingerprint

**Root cause.** The fingerprint omitted objects that can change the meaning or effect of a row diff
(trigger enablement, rules, RLS, policies, relation types, functions, user types, extensions, and more).

**Fix.** New canonical, versioned fingerprint (`v: 3`) covering:

- columns: type, nullability, default, identity kind, generated expression, collation;
- constraints and indexes;
- user triggers: definition, enabled state, function schema/name;
- rewrite rules;
- RLS enabled/forced and every policy (command, permissive, roles, using, check);
- sequence definitions and ownership (current value deliberately excluded);
- extensions and versions;
- user types (enum labels, domain base/constraints);
- functions/procedures (identity arguments, kind, `SECURITY DEFINER`, source hash);
- views, materialized views, partitioned tables, foreign tables;
- partitions and inheritance;
- custom aggregates, operators, and casts.

**Evidence.** `test/hardening.test.ts` — fingerprint changes when a trigger is added, disabled, or its
function body changes; when RLS, a policy, or a rule changes; when a view or function changes.

### 4.3 Inconsistent snapshot

**Root cause.** Schema introspection and row reads ran as separate statements/transactions, so a
concurrent DDL or write could produce a snapshot that never existed.

**Fix.** `buildSnapshot` takes a `SqlExecutor` and runs all introspection, row reads, and sequence reads
in one `REPEATABLE READ, READ ONLY` transaction. `TransactionOptions` was added to the executor
interface; both `PgExecutor` and `PGliteExecutor` apply isolation/read-only settings. The artifact
records `consistency: 'repeatable-read-read-only'`.

**Evidence.** `test/hardening.test.ts` — “streams with a cursor without a COUNT query or unbounded
SELECT” asserts the consistency field and cursor path; all existing snapshot tests still pass.

### 4.4 Unbounded snapshot memory

**Root cause.** Snapshot used `COUNT(*)` and a full-table `SELECT`, buffering the entire result before
checking limits.

**Fix.** Removed the count query and unbounded fetch. Rows are read with
`DECLARE … CURSOR` + `FETCH FORWARD` batches. Limits are enforced while streaming: `maxRows`,
`maxBytes`, `maxRowBytes`, and `maxDurationMs` (defaults 250,000 / 64 MiB / 1 MiB / 300 s). The
artifact records the effective limits.

**Evidence.** `test/hardening.test.ts` — no `COUNT(*)` or unbounded `SELECT`; row-limit and per-row-byte
failures. `test/sandbox.test.ts` still covers consent and existing size limits.

### 4.5 Post-hoc change-capture limit

**Root cause.** The change cap was applied after all audit rows were written, so one statement could
create an unbounded audit backlog and consume memory before truncation was noticed.

**Fix.** Added `sequelflow_internal.change_set_state`. The capture trigger atomically increments a
counter and stops inserting beyond `sequelflow.max_change_records`, marks the set truncated, and sets a
session-local flag so later rows do no per-row work. `readChanges` treats a missing state row, the
truncation flag, or a count mismatch as incomplete. Audit and state rows are deleted after the change
set is read, so the tables do not grow across executions.

**Evidence.** `test/hardening.test.ts` — “enforces the limit inside the capture trigger and marks the
set truncated”, “increments the counter even when the audit table stays bounded”.

### 4.6 Promotion race, expiry, identity, and integrity gaps

**Root cause.** A plan could be applied after its reviewed target drifted, with no expiry, no content
integrity check, and no binding to the endpoint that was reviewed. There was no lock between
fingerprint verification and row changes.

**Fix.**

- Plans carry a SHA-256 digest over the complete plan, a 15-minute `expiresAt`, and a `targetIdentity`
  hash (host, port, database, user, TLS mode, server version; no password).
- Apply rejects `PLAN_BLOCKED`, `INVALID_CONFIRMATION`, `PLAN_CORRUPT`, `PLAN_EXPIRED`, and
  `PLAN_TARGET_MISMATCH` before touching the target.
- Apply locks every affected table in deterministic order with
  `LOCK TABLE … IN SHARE ROW EXCLUSIVE MODE`, then re-introspects and compares the fingerprint again.
- After the row changes, it re-introspects and aborts on any schema change; every step re-checks user
  triggers, rewrite rules, and RLS on the actual target table and requires exactly one affected row.
- A connection-level `COMMIT` failure becomes `COMMIT_OUTCOME_UNKNOWN`; the agent records the plan as
  uncertain and refuses any replay.

**Evidence.** `test/hardening.test.ts` — expired plan, tampered plan, target mismatch, unknown commit,
and commit-error classification (`EPIPE`/`ECONNRESET` are unknown, not server-confirmed rollbacks);
`test/promotion.test.ts` — stale row, drift, key/cascade blockers, transactional apply.

### 4.7 Unsafe sequence assumptions

**Root cause.** Sequence advancement assumed `setval()` and sequence reads were safe and transactional,
and did not block unsafe sequence definitions.

**Fix.**

- Plan-time and apply-time blocking for inserts whose sequence is cycling, has a non-positive
  increment, is not owned by the inserted column, or receives a non-integer value.
- `setval()` runs only after all other checks. It uses `GREATEST(inserted, current)` and
  `pg_sequence_last_value()`, which returns `NULL` for a never-called sequence instead of erroring.
- The result reports `sequenceAdjustments` and a warning that sequence state is not transactional.
- The concurrent `nextval()` race and non-transactional gaps are documented as residual risks. No
  sequence table-lock claim is made, because that behavior was not verified on a native server.

**Evidence.** `test/hardening.test.ts` — cycling sequence blocked, unowned sequence blocked,
uninitialized target sequence advanced correctly, missing sequence metadata fails closed.

### TLS reporting

`ConnectionTestResult` now reports `tlsStatus`: `disabled`, `enabled-verified`, `enabled-unverified`, or
`unknown`, based on `pg_stat_ssl` and the configured TLS mode. The controller displays the distinction.
The previous nonstandard `ssl_is_used()` call and unconditional `sslInUse: false` fallback were
removed.

**Evidence.** Typecheck/lint/build; native TLS negotiation remains **NOT TESTED** (no native server).

## Commands and results

| Command                | Result                                                                       |
| ---------------------- | ---------------------------------------------------------------------------- |
| `npm run check`        | **PASS** — typecheck, lint, Prettier, 97 tests in 7 files, development build |
| `npm run package`      | **PASS** — 396 files, 8.24 MB VSIX                                           |
| `npm run verify:vsix`  | **PASS** — `PACKAGED_AGENT_OK agent=0.1.0 … promotion=applied`               |
| `npm audit --omit=dev` | **PASS** — 0 vulnerabilities (last recorded in this environment)             |

Test totals: 3 manifest + 6 parser + 55 policy + 7 sandbox + 4 promotion + 20 hardening + 2 agent E2E
= **97 tests in 7 files**.

The packaged verification now drives the extracted production `agent.js` against two PGlite
wire-protocol endpoints, captures an update, generates a plan, applies it to the second database,
verifies the target row, and confirms the plan cannot be replayed.

Packaged artifact:

- Path: `sequelflow-0.1.0.vsix`
- Size: 8,641,170 bytes (396 files)
- SHA-256: `956329f18917516bc808cf1c4051104b45cf91f0b34d501bea6afc16447366ae`
- `npm run verify:vsix`: `PACKAGED_AGENT_OK agent=0.1.0 vsix=sequelflow-0.1.0.vsix promotion=applied`

## Scorecard

| Item                                              | Status             | Evidence / note                                                 |
| ------------------------------------------------- | ------------------ | --------------------------------------------------------------- |
| Trigger identity, no name-based bypass            | **PASS**           | regression tests                                                |
| Fingerprint covers safety-relevant objects        | **PASS**           | versioned v3 fingerprint + regression tests                     |
| Snapshot consistency                              | **PASS**           | repeatable-read/read-only transaction; test asserts consistency |
| Snapshot memory bounds                            | **PASS**           | cursor streaming; row/byte/per-row/duration tests               |
| DB-side change-capture cap                        | **PASS**           | trigger counter/truncation tests                                |
| Promotion digest, expiry, target binding          | **PASS**           | tamper/expiry/mismatch tests                                    |
| Promotion table locking and re-verification       | **PASS**           | implementation + existing drift/stale tests                     |
| Unknown commit outcome is not reported as success | **PASS**           | executor classification (incl. `EPIPE`), unknown-commit test    |
| Unsafe sequences blocked                          | **PASS**           | cycling/unowned/increment/value checks                          |
| Uninitialized sequence advancement                | **PASS**           | `pg_sequence_last_value` test                                   |
| Packaged agent applies a promotion                | **PASS**           | `verify:vsix` promotion=applied                                 |
| Native PostgreSQL source/target behavior          | **NOT TESTED**     | no native server or `psql`                                      |
| Native TLS negotiation and `pg_stat_ssl`          | **NOT TESTED**     | same limitation                                                 |
| Concurrent `nextval()` during promotion           | **NOT TESTED**     | documented residual race; no native concurrency test            |
| Sequence table locking as extra protection        | **NOT APPLICABLE** | not implemented; behavior not verified                          |
| VS Code activation, webview, `SecretStorage`      | **NOT TESTED**     | no VS Code binary or Extension Development Host                 |
| Docker sandbox provider                           | **NOT APPLICABLE** | intentionally not implemented                                   |
| Marketplace publish                               | **NOT APPLICABLE** | pre-release; publisher must be confirmed                        |

## Residual risks

1. **Sequence concurrency.** `setval()` is not serialized against concurrent `nextval()` callers. A
   concurrent writer can consume or advance the sequence between the read and the update. Run
   promotions while writers that use the affected sequences are quiescent.
2. **Unknown commit outcome.** If the connection is lost during `COMMIT`, the client cannot know
   whether the server committed. SequelFlow fails closed and forbids replay, but a human must inspect
   the target and generate a new plan.
3. **Sandbox fidelity.** PGlite is single-user and does not reproduce native concurrency, planner
   behavior, extensions, roles, or every server feature. It is a declared-fidelity sandbox, not a
   native server.
4. **Unverified native path.** The `pg` executor, TLS modes, authentication, and native PostgreSQL
   catalog behavior have not been exercised here.
5. **Unverified editor path.** Activation, webview CSP, command wiring, and `SecretStorage` are
   typechecked and bundled but not exercised in a running VS Code instance.
6. **In-memory state.** Sandboxes, changes, and plans are lost when the agent exits.

## Next milestone

**Milestone 2: sandbox/provider fidelity and native conformance.**

Recommended, in order:

1. Add a provider abstraction with a native PostgreSQL sandbox (local server or container) behind the
   existing declared-fidelity contract; keep PGlite as the zero-dependency default.
2. Add a native PostgreSQL conformance suite for the `pg` source/target path: schema introspection,
   snapshot consistency, trigger identity, promotion locks, TLS reporting, and commit-failure
   classification.
3. Verify concurrent sequence behavior on a native server and either implement a proven safe strategy
   or keep the documented maintenance-window requirement.
4. Run the extension in a VS Code Extension Development Host and automate activation, command, webview,
   and `SecretStorage` smoke tests.
5. Only then consider broader features (schema promotion, Docker packaging, CI matrix).
