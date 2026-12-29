# Limitations

SequelFlow 0.1.0 is a working pre-release with a deliberately narrow scope. This page lists what it
does **not** do so the tool is not mistaken for a general migration platform.

## Sandbox engine

- The default sandbox provider is **PGlite 0.6.1**, a single-user WebAssembly build reporting
  `PostgreSQL 19.0 (PGlite 0.6.1) on wasm32-unknown-emscripten`. It is not a real PostgreSQL server and
  not a Docker container.
- The agent now reports a provider descriptor and declared fidelity in `hello` and `sandbox.create`.
  `nativeServer: false`, `timeoutEnforcement: "worker-termination"`, `catalog: "partial"`, and
  `wireProtocol: "embedded"` describe the default PGlite worker; consumers must not infer native-server
  parity from a successful sandbox.
- A **Docker PostgreSQL sandbox** provider is implemented and opt-in
  (`sequelflow.sandbox.provider = "docker"`, pinned image, explicit consent). It is not the default and
  a Docker failure is never replaced by PGlite. The real-daemon test (`SEQUELFLOW_REQUIRE_DOCKER=1`)
  passed in hosted CI (run `52531021570`), provisioning a real pinned container and cleaning up every
  labelled resource; it was **not** executed locally because this machine has no Docker daemon.
  Docker is not a hard security boundary against a hostile Docker administrator, and the logical
  snapshot still omits grants, roles, extensions, publications, subscriptions and server processes.
- An experimental native PostgreSQL provider exists in the source tree but is **not exposed** through
  the extension. Its conformance and preflight paths are executed against PostgreSQL 17.12 in tests,
  but the extension UI only offers the embedded and Docker engines.
- The shared session executor path can run over PGlite for conformance, but it has no thread to
  terminate. Its descriptor declares `timeoutEnforcement: "none"` because PGlite ignores
  `statement_timeout`.
- PGlite does **not** honor `statement_timeout`. The default PGlite worker enforces deadlines by
  terminating the worker thread, which makes the sandbox unusable until it is recreated.
- Extensions, custom access methods, server processes, replication, roles/`GRANT` parity, and
  multi-user concurrency are not available.
- Performance and planner behavior differ from a native server; do not benchmark through the sandbox.

## Snapshot fidelity

The snapshot copies ordinary tables, columns, constraints, indexes, sequences, user-defined `enum`,
`domain`, and composite types, and optional data. It does **not** recreate:

- partitioned tables, views, materialized views, or foreign tables (reported as warnings),
- extensions (reported as warnings),
- user-defined range or multirange types; a table that uses one is rejected before provisioning,
- user triggers or rewrite rules (reported as warnings; not copied),
- row-level security policies (reported as warnings; not reproduced),
- functions, procedures, custom casts, operators, collations, publications, or subscriptions.

Enum labels, domain base types, defaults, `NOT NULL`, explicit collations, domain check constraints, and
composite attributes are read from the catalog. Types are emitted in dependency order, so a composite
type can reference an enum or domain created later in catalog order. Table columns that use a
user-defined type are schema-qualified. Types that depend on an extension-owned type are not supported.

Composite columns are copied and enforced in the sandbox, but they are not promotable in this release:
a captured composite value is a JSON object, while the driver returns composite text, so planning blocks
a table that contains a composite column instead of comparing against a different representation.

The schema fingerprint is versioned (`v: 4`) and covers the safety-relevant catalog objects that can
change the meaning of a row diff: columns (types, defaults, identity, generated expressions,
collations), constraints, indexes, user triggers (definition, enabled state, and function identity),
rewrite rules, RLS enabled/forced flags and policies, sequence definitions/ownership, extensions,
user-defined types (including enum labels, domain base/constraints, and composite attributes),
functions (identity arguments, kind, `SECURITY DEFINER`, source hash), views, materialized views,
partitioned and foreign tables, partitions/inheritance, and custom aggregates, operators, and casts.
Volatile values such as a sequence's current value and catalog OIDs are excluded so the fingerprint
does not change without a schema change.

Snapshot metadata and row data are read in one `REPEATABLE READ, READ ONLY` transaction, so the schema,
rows, and sequence state come from the same database snapshot. Data is streamed with a cursor in
batches; it is never fetched with an unbounded `SELECT` or a separate `COUNT(*)`. The defaults are
250,000 rows, 64 MiB total, 1 MiB per row, and a 300-second read budget. The artifact records the
effective limits, `consistency: 'repeatable-read-read-only'`, and `partial` with the reasons when a
limit stopped the copy. A limit no longer aborts the snapshot: the rows already read are kept, an
oversized row is skipped, and the incomplete data is marked and surfaced in `sandbox.create`, the UI,
and the plan warnings. Reads from a partial sandbox can be misleading; promotion from it is allowed
only when the coverage check proves the reviewed statement still affects exactly the captured rows.

## Change capture

- Changes are captured by audit triggers installed on ordinary tables. The capture trigger is
  identified by its function identity (`sequelflow_internal.capture_change`), never by the trigger
  name, so a user trigger named `sequelflow_*` is not mistaken for SequelFlow's own trigger and a
  naturally named trigger is not ignored. The trigger comment `sequelflow.capture:v1` is additional
  evidence only.
- Only row-level `INSERT`/`UPDATE`/`DELETE` effects are recorded. Function side effects, sequence-only
  effects, `NOTIFY`, large objects, and DDL are not represented as changes.
- The per-execution change cap (default 5,000 records) is enforced **inside the database trigger**. The
  trigger atomically counts captured rows and stops inserting once the limit is exceeded, then marks
  the change set truncated. A session-local flag avoids further per-row work after truncation. Reads
  treat a missing state row, a truncation flag, or a count mismatch as incomplete and disable
  promotion.
- The sandbox audit tables (`change_log`, `change_set_state`) are cleared after a change set is read;
  they are a transaction-local collection area, not an unbounded history.
- **High-precision numbers are repaired after capture.** The trigger stores `to_jsonb(OLD/NEW)`, and a
  JSON parser would round numbers beyond 2^53. For scalar `bigint`/`numeric` columns (and domains over
  them) the agent reads the captured values again with `->>` as exact decimal text and substitutes them
  before computing changed columns. The captured value for those columns is therefore a decimal string.
- `bigint`/`numeric` **arrays** are repaired element by element with
  `jsonb_array_elements_text(...) WITH ORDINALITY`, so captured elements are decimal strings (or
  `null`) and keep every digit. Array detection follows a domain to its resolved base, so a domain over
  `numeric[]` is covered too.
- A **multidimensional** exact numeric array is blocked at plan time: PostgreSQL does not record
  dimensionality, and the captured top-level element text (for example `[1.5, 2.5]`) cannot be bound
  back as a numeric. `NaN`/`Infinity` element text is accepted because it round-trips exactly.
- A `json`/`jsonb` document containing an integer outside the IEEE-754 safe range is blocked, because
  the captured number was already rounded. Decimals with more than 17 significant digits can be rounded
  without detection; store such values as `numeric` or text.
- `BigInt` values returned by the PGlite driver are serialized as decimal strings at the result and
  snapshot boundaries so reads and snapshot seeding do not throw.
- Only the most recent 100 executions and 50,000 retained changes per sandbox are available for
  promotion. Older or oversized executions are returned to the UI but cannot be planned.

## Promotion

Promotion supports **only row-level `INSERT`, `UPDATE`, and `DELETE` against existing tables**.

Promotion is blocked when:

- the source and target schema fingerprints differ,
- the change set is truncated or the sandbox schema changed,
- a table has no primary key,
- a statement is not promotion-eligible under the policy engine,
- a change touches a primary-key, unique-key, or referenced foreign-key column,
- the change would cascade a delete, or the table uses RLS, user rules, or user triggers,
- the same row is changed more than once in a way that cannot be ordered safely,
- the statement is `MERGE`, a data-modifying CTE, a multi-target mutation, or calls functions whose
  side effects cannot be captured,
- the operation is `TRUNCATE`, `DROP`, or any schema change,
- an insert depends on a sequence that is cycling, has a non-positive increment, is not owned by the
  inserted column, or receives a non-integer value,
- a `bigint[]`/`numeric[]` value is multidimensional (its element text is not a decimal), or a changed
  `json`/`jsonb` value contains an integer outside the IEEE-754 safe range,
- the statement cannot be reduced to an exact read-only coverage selector (`ON CONFLICT`,
  `WHERE CURRENT OF`, `SELECT INTO` inside `INSERT ... SELECT`, ambiguous unqualified relations),
- the target's selector does not select exactly the planned primary keys (or, for `INSERT ... SELECT`,
  the same row multiset) at plan time or inside the apply transaction (`PLAN_COVERAGE_MISMATCH`).

Promotion does not implement conflict resolution, upserts, retries, partial apply, or cross-database
fan-out. A plan is single-use and applies all-or-nothing.

Plan integrity:

- Each plan carries a SHA-256 digest over its full contents. Apply rejects a plan whose digest does not
  match (`PLAN_CORRUPT`).
- Plans expire 15 minutes after creation (`PLAN_EXPIRED`).
- A plan is bound to a hash of the reviewed target endpoint (host, port, database, user, TLS mode, and
  reported server version). Apply rejects a different target (`PLAN_TARGET_MISMATCH`).
- Apply locks every affected table and every relation a coverage selector reads in deterministic order
  in `SHARE ROW EXCLUSIVE` mode, then re-introspects the target and runs the coverage queries before
  applying any row change and again before commit. The lock set covers `INSERT ... SELECT` source
  tables, so concurrent writers cannot change the verified row set before the transaction ends.
- Every step re-checks triggers, rules, and RLS on the actual target table, and requires exactly one
  affected row.

Commit outcomes:

- Every attempt is written and fsynced to a local append-only ledger before the target transaction
  starts, and the apply transaction records its `pg_current_xact_id()` before any row write.
- A server-side error during `COMMIT` is treated as a definite rollback and recorded as such.
- A connection-level failure during `COMMIT` (SQLSTATE class 08 or 57P01–57P03, or a lost connection)
  is reported as `COMMIT_OUTCOME_UNKNOWN`. The agent keeps the plan but blocks any replay;
  `promotion.status` can then ask the recorded target (`pg_xact_status`) whether that transaction
  committed. The ledger is local and never stores SQL or parameter values.

Durable ledger limits:

- The ledger lives on the agent machine at `<globalStorage>/promotion-ledger.jsonl` (or
  `SEQUELFLOW_LEDGER_PATH` / `~/.sequelflow/`). It is not a distributed audit log and cannot answer
  "who promoted what" across machines.
- One agent process per ledger file is assumed. Appends are atomic and fsynced, but no cross-process
  lock protects the tail-repair step; do not point two concurrently applying agents at one file.
- `pg_current_xact_id()` and `pg_xact_status(xid8)` require PostgreSQL 13 or newer. Older targets block
  promotion rather than applying without a resolvable transaction id.
- The ledger refuses new attempts above 64 MiB instead of deleting history; archival is manual.
- `promotion.status` is implemented in the agent protocol but is not yet shown in the webview.

Review history limits:

- The review history is a **separate** journal at `<globalStorage>/review-history.jsonl` (or
  `SEQUELFLOW_HISTORY_PATH`), so the 90-day retention policy can never prune an unresolved promotion
  record. The two files answer different questions and are exported together.
- Statement text **is** recorded by default because it is the audit trail, and user SQL can contain
  literals (`update users set name = 'Augusta'`). Parameter values, connection strings, and credentials
  are never recorded. Captured before/after row images are opt-in (`sequelflow.history.storeImages`) and
  are omitted with a recorded reason when they exceed the 64 KiB per-statement budget.
- Retention (`sequelflow.history.retentionDays`, default 90, `0` keeps everything) is applied when the
  agent loads the journal, i.e. at agent start, not continuously. The 64 MiB size cap trims the oldest
  events to 75% instead of failing, so a long session is bounded by size rather than age.
- A damaged history file is renamed to `review-history.jsonl.corrupt-<timestamp>` and a fresh journal
  starts; journaling never fails a sandbox, execution, plan, or apply. Dropped events and archives are
  counted and reported in the export, so a gap is visible rather than silent.
- Statements that did not execute (policy-refused or failed inside the sandbox), connection open/close,
  and sandbox destroy/reset are not journaled.
- Diagnostics counters are per agent process and reset when it restarts. One agent process per history
  file is assumed; concurrent tail repair or retention rewrite across two agents is not locked.
- The history is available on the agent protocol (`history.export`) and through the
  `SequelFlow: Export Review History` command; it is not yet shown in the webview. An export is capped
  at 50,000 events / 8 MiB and reports `truncated`.

Sequence advancement:

- Owned sequences are advanced with `setval()` only after every other check has passed, using the
  greatest of the inserted value and the current value. A never-called sequence is handled with
  `pg_sequence_last_value()`, which returns `NULL` rather than erroring.
- `setval()` is **not transactional**. If the transaction rolls back or its commit outcome is unknown,
  a sequence can remain ahead of the committed rows. Gaps are safe.
- Sequence advancement is **not serialized against concurrent `nextval()` callers**. A concurrent
  writer can consume or advance the sequence between the read and `setval()`. SequelFlow does not
  claim that `LOCK TABLE` on a sequence blocks `nextval()`; that behavior was not verified against a
  native server. Run promotions while application writers that use the sequence are quiescent.

## Protocol responses

- Every successful agent method result is validated by the extension client against a per-method Zod
  schema. A mismatch rejects with `INVALID_RESPONSE`; the payload is not cast or posted to the webview.
- Validation is structural only. It does not prove that a well-formed result is semantically correct;
  the server-side policy, fingerprint, lock, and before-image checks remain authoritative.
- The contracts allow unknown extra fields so an additive agent change stays compatible, except the
  strict provider descriptor. A buggy agent can still return a structurally valid but wrong value;
  validation is defense-in-depth, not a substitute for testing the agent.
- Validating a large execution result walks every returned row and changed value. The configured
  `maxRows` and `maxResultBytes` bound that cost.
- Every IPC message is capped at 16 MiB in both directions. A sandbox result larger than the cap is not
  delivered: the agent answers `MESSAGE_TOO_LARGE` and the caller must lower the row byte limit, change
  byte limit, or change-record count. `maxResultBytes` bounds **rows** (default 5 MiB, protocol ceiling
  12 MiB) and `maxChangeBytes` bounds **captured changes** (default 5 MiB, protocol ceiling 12 MiB).
  Both are enforced where the data is produced: rows by the fetch/row limiter and changes by a byte
  counter inside the capture trigger, which stops recording and marks the change set truncated. A
  truncated change set is not promotable.
- Rows and changes are capped **independently**, so a caller that raises both to 12 MiB can still build a
  reply above 16 MiB. That case is handled by the IPC backstop: the mutation commits, but the reply
  (including the execution id) is withheld, so the change set cannot be planned or promoted and must be
  re-run smaller. There is no composed `rows + changes <= 16 MiB` rule.
- The capture trigger must detoast a row to measure it, so peak transient memory is the change budget
  plus the image of the row being processed. The set is bounded; an individual value is bounded only by
  PostgreSQL's own limits. The trigger's byte estimate counts the row images, primary-key objects, and a
  256-byte envelope, which approximates the assembled record; an assembly-side guard re-checks the
  budget, so a set close to the limit may keep one or two fewer records than the counter implies.
- An agent line that exceeds the cap is treated as a protocol violation, so the extension kills the
  agent instead of accepting the rest of its output. The agent is written not to emit such a line.

## Verification gaps

These are areas that have **not** been verified in the development environment:

- **Only PostgreSQL 17.12 was executed here.** A disposable Homebrew cluster was used for conformance,
  promotion and lost-`COMMIT` faults. PostgreSQL 14, 15, 16 and 18 are covered by the CI matrix, not by
  a local run. TLS modes and authentication methods beyond local trust/password were not exercised
  locally; the PGlite socket path remains the only transport tested for some client shapes.
- **The native conformance suite needs a disposable database.** `SEQUELFLOW_NATIVE_PG_URL` must point
  at an empty database whose name starts with `sequelflow_sandbox_`; the suite resets and drops it.
  It refuses to run otherwise. This is a guard, not a limitation of the provider, but it means the
  suite cannot be pointed at a shared database.
- **Exact numeric capture is verified on native PostgreSQL 17.12 and PGlite.** The native-only
  `int8[]`/`numeric[]` rounding defect was found and fixed in M17; the fix is exercised by the native
  promotion and conformance suites. Other server versions still depend on the CI matrix.
- **Plan coverage is verified against PGlite and partly against native PostgreSQL.** The native
  integration suite proves the plan/apply path and refusal cases on 17.12; collation, `TimeZone`, and
  regional driver shapes were not varied. The coverage check is designed to catch those differences,
  so a different server may still surface a new mismatch.
- **Commit-loss recovery is verified with a real TCP fault.** `test/native-fault.test.ts` drops the
  connection after the server committed and after it did not, and delays reconciliation. Very old or
  future xids and a server restart during reconciliation are not covered.
- **A real VS Code host is exercised, but not every surface.** Activation, all commands, the workbench
  panel and CSP, message validation, diagnostics, debounce/stale analysis, history paging/filters,
  promotion status, export success/cancel/failure, agent crash/restart, and shutdown run in VS Code
  1.96.4. The native save dialog, `SecretStorage` input prompts, window reload, and multi-root
  workspaces are manual checks; the suite substitutes only the save-dialog destination under
  `SEQUELFLOW_E2E=1`.
- **The review history is verified on PGlite, the packaged agent, and a real VS Code host.**
  `test/history.test.ts`, `test/agent-e2e.test.ts`, `npm run verify:vsix`, and the Extension Host suite
  prove the journal, paging/cursor, filters, retention, corruption handling, export and the History
  view. A page is computed by scanning the already-parsed journal in memory; the file is capped at
  64 MiB, so a page never re-reads the file, but a filter that matches nothing still scans every
  retained event. Diagnostics are per agent process and reset when it restarts. One agent process per
  history file is assumed; concurrent tail repair or retention rewrite from two agents is not locked.
- **Rejected and failed statements are journaled without their SQL text.** A `statement.rejected` or
  `statement.failed` event stores a truncated SHA-256 fingerprint, the SQL length, the stage, the code,
  and bounded reason codes. That is enough to correlate events and see why a statement did not run,
  but it is not the statement. Statements that did execute keep their text, as they did in Milestone 15.
- **No Docker daemon was available locally.** The Docker provider's argument vector, consent, digest,
  limits and cleanup are unit-tested locally (15/15); real provisioning passed in hosted CI run
  `52531021570` but was not repeated on this machine. The CI workflow also passed all nine jobs on
  that run; the tag-triggered release workflow has not executed because no `v*` tag has been pushed.
  Native tests passed locally on PostgreSQL 17.12 and in hosted CI on 14–18 with SCRAM password auth;
  TLS and other authentication modes remain untested. The exact commands are in
  [MILESTONE-17.md](MILESTONE-17.md#14-residual-gaps).

See [STATUS.md](STATUS.md) for the exact matrix, [MILESTONE-1.md](MILESTONE-1.md) for the hardening
acceptance report, [MILESTONE-2.md](MILESTONE-2.md) for provider fidelity and conformance evidence, and
[MILESTONE-3.md](MILESTONE-3.md) for response-contract evidence, and
[MILESTONE-9.md](MILESTONE-9.md) for exact numeric capture,
[MILESTONE-10.md](MILESTONE-10.md) for exact numeric arrays,
[MILESTONE-13.md](MILESTONE-13.md) for plan coverage and partial snapshots, and
[MILESTONE-14.md](MILESTONE-14.md) for the durable promotion ledger and commit-status resolution, and
[MILESTONE-15.md](MILESTONE-15.md) for the review history, its retention, and its export, and
[MILESTONE-16.md](MILESTONE-16.md) for history paging, lifecycle events, the History view, and the
read-only promotion-status surface, and
[MILESTONE-17.md](MILESTONE-17.md) for the real VS Code host, native PostgreSQL, lost `COMMIT`,
Docker provider, CI/release, and performance evidence.

## Operational

- Sandboxes, captured changes, and promotion plans live in agent memory. They are lost if the agent
  exits or crashes; an in-flight cancellation destroys the sandbox.
- The extension persists a local review history and promotion ledger (see above), but they are not a
  distributed audit log and do not survive deleting extension storage.
- The webview is not localized, and accessibility has not been audited with assistive technology.
- The `publisher` field must be confirmed with your own Marketplace publisher ID; no marketplace
  release exists, and no extension icon is included.
- The extension has no automatic update channel beyond VS Code's normal extension mechanism.
