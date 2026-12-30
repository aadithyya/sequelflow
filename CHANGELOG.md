# Changelog

All notable changes to SequelFlow are documented here. This project follows a pre-1.0 versioning
scheme; minor releases may include breaking changes.

## [0.1.0] — Unreleased

Initial pre-release.

### Added

- PostgreSQL SQL analysis using the real PostgreSQL 18 parser (`libpg-query`).
- Fail-closed policy engine with sandbox and promotion decisions, risk levels, and diagnostics.
- VS Code webview workbench with source/target profiles, sandbox controls, analysis, results, change
  review, and promotion review.
- Connection profiles stored in VS Code `SecretStorage`; source sessions forced read-only.
- Embedded PGlite sandbox running in a terminable worker thread with row/byte limits and timeouts.
- Schema and optional data snapshots, dependency-safe DDL ordering, and sequence handling.
- Audit-trigger change capture for inserts, updates, and deletes.
- Transactional promotion of reviewed `INSERT`/`UPDATE`/`DELETE` changes with schema-fingerprint and
  before-image re-verification.
- Versioned Zod agent protocol over NDJSON stdio.
- Test suite covering parser, policy, sandbox, promotion, and full agent flows.

### Hardened (Milestone 1)

- **Trigger identity.** Capture triggers are recognized by the `sequelflow_internal.capture_change`
  function identity, not by trigger name. A user trigger named `sequelflow_*` is detected; SequelFlow's
  own trigger is not counted as a user trigger.
- **Schema fingerprint v3.** The canonical fingerprint now covers defaults, identity/generated columns,
  collations, constraints, indexes, trigger definitions/enabled state/function identity, rules,
  RLS enabled/forced flags and policies, sequence definitions/ownership, extensions, user types,
  functions and source hashes, views/materialized views/partitioned/foreign relations,
  partitions/inheritance, and custom aggregates/operators/casts.
- **Consistent bounded snapshots.** Schema, rows, and sequence state are read in one
  `REPEATABLE READ, READ ONLY` transaction. Data uses cursor batching under row, total-byte,
  per-row-byte, and duration limits; the artifact records the limits and consistency mode.
- **Database-enforced change cap.** The capture trigger atomically counts and truncates at
  `sequelflow.max_change_records`, marks the set truncated, and avoids per-row work afterwards. The
  sandbox audit tables no longer grow across executions.
- **Promotion integrity.** Plans carry a SHA-256 digest, a 15-minute expiry, and a target-endpoint
  identity. Apply verifies all three, locks affected tables deterministically, re-introspects before
  and after the changes, and re-checks triggers/rules/RLS per table.
- **Commit-outcome safety.** Connection-level `COMMIT` failures are reported as
  `COMMIT_OUTCOME_UNKNOWN`; the plan is retained but permanently blocked from replay.
- **Sequence safety.** Inserts using cycling, non-increasing, unowned, or non-integer-valued sequences
  are blocked. Advancement uses `pg_sequence_last_value()` and never moves a sequence backwards.
  Non-transactional gaps and the concurrent `nextval()` race are documented.
- **Accurate TLS reporting.** Connection tests report `enabled-verified`, `enabled-unverified`,
  `disabled`, or `unknown` based on `pg_stat_ssl` and the configured TLS mode instead of claiming SSL
  from an unsupported function.
- **Packaged proof.** `npm run verify:vsix` now plans and applies a promotion to a second database
  through the extracted production bundle and rejects a replay.

### Added (Milestone 2)

- **Provider contract.** The agent provisions sandboxes through `SandboxProvider` / `SandboxSession`.
  The default `PgliteSandboxProvider` wraps the worker; reset re-provisions through the provider.
- **Declared fidelity.** `hello` and `sandbox.create` report a validated provider descriptor: engine,
  observed server version, isolation model, native-server flag, timeout enforcement, catalog parity,
  wire protocol, and known gaps.
- **Shared session engine.** `SessionSandboxProvider` runs the same snapshot, capture, and limit code
  over any executor. It is the path the experimental native provider uses.
- **Experimental native provider.** `NativeSandboxProvider` fails closed unless the database is empty,
  named `sequelflow_sandbox_*`, writable, non-PGlite, and grants `CREATE` on the database and `public`.
  It is not wired into the agent and was not executed against a native server here.
- **Conformance suite.** A provider-agnostic harness runs twelve real-SQL checks (provision, bounded
  read, read limit, user-defined types, insert/update/delete capture, capture cap, sequence, schema
  mutation/refresh, close) and reports PASS/FAIL evidence. It passes through the PGlite worker and the
  session executor; the native run is skipped without `SEQUELFLOW_NATIVE_PG_URL`.
- **Packaged descriptor proof.** `npm run verify:vsix` now asserts that the packaged agent reports its
  provider, server version, and non-native fidelity.

### Hardened (Milestone 3)

- **Result contracts.** `src/protocol/agent.ts` now declares a Zod result schema for every method. The
  extension's `AgentClient` validates each successful result before resolving it and rejects a
  mismatch with `INVALID_RESPONSE`, so malformed metadata, execution results, change records, or
  promotion results cannot be cast and rendered by the webview.
- **Forward-compatible enforcement.** Result schemas require declared fields and types but allow
  additive unknown fields, except the strict provider descriptor; validation does not strip data the
  caller may still use.
- **Provider descriptor coverage.** The `hello` provider descriptor is validated as part of the
  `hello` result contract rather than by a separate ad-hoc check.
- **Real-output coverage.** The agent end-to-end test now validates the live result of every exercised
  method (`hello`, `connection.test`, `connection.open/close`, `schema.introspect`, `sandbox.create`,
  `sandbox.execute`, `sandbox.refresh`, `sandbox.reset`, `sandbox.destroy`, `promotion.plan`,
  `promotion.apply`, and `cancel`) against the declared contracts.

### Added (Milestone 4)

- **User-defined type fidelity.** The sandbox now recreates `enum`, `domain`, and composite types
  before dependent tables. Enum labels are read as an array (so a label may contain a comma), domains
  keep their base type, default, `NOT NULL`, explicit collation, and check constraints, and composite
  attributes keep their order, types, and collations.
- **Dependency ordering.** Types are topologically sorted by the types they reference, and a cycle is
  rejected with a clear error instead of producing DDL that fails in catalog order.
- **Search-path independence.** Table columns that use a non-`pg_catalog` type are schema-qualified
  from the catalog namespace, so provisioning does not depend on the sandbox `search_path`.
- **Fail-closed range handling.** A table or supported type that depends on a range/multirange type is
  rejected before any snapshot DDL is applied.
- **Fingerprint v4.** The canonical fingerprint now covers column type namespaces, domain base
  namespaces and check constraints, and composite attribute types and collations.
- **Fail-closed composite promotion.** A table that contains a composite column is not promotable in
  this release. Captured composite values arrive as JSON objects while the driver returns composite
  text, so the before-image comparison and binding cannot yet be made exact. Planning blocks such
  tables with an explicit reason instead of reporting a false stale row.
- **Conformance coverage.** The shared conformance fixture uses an enum, a domain with a check, and a
  composite type, and a new check verifies value round-trips and domain enforcement.

### Added (Milestone 5)

- **Typed protocol boundary.** `MethodName` is derived from the result-schema map, and `MethodResult<M>` /
  `MethodParams<M>` are inferred from the declared Zod schemas. `methodSchemas` is checked with
  `satisfies`, so request and result coverage cannot drift.
- **Typed client overloads.** `AgentClient.request` and `send` return the result type for a known method
  and its params; an explicit untyped overload remains for unknown methods.
- **Cast-free controller.** The controller's request wrapper is generic over `MethodName`; local response
  interfaces, inline result casts, and the redundant `promotion.plan` re-parse are removed.
- **Type-level test.** `test/protocol-types.test.ts` asserts schema key parity and per-method inference.

### Added (Milestone 6)

- **Native conformance CI job.** `.github/workflows/ci.yml` now has a `native-conformance` job that starts
  a `postgres:16` service, creates an empty `sequelflow_sandbox_conformance` database, and runs the
  provider conformance suite with `SEQUELFLOW_NATIVE_PG_URL`.
- **No silent skip.** When `SEQUELFLOW_REQUIRE_NATIVE=1` is set, the conformance test fails at collection
  if the URL is missing, so a CI job cannot report green while the native test was skipped.
- **Convenience script.** `npm run test:native` runs the provider conformance file.

### Added (Milestone 7)

- **Client-side request validation.** `AgentClient` validates params with the declared per-method schema
  before writing to the agent and rejects a mismatch with `INVALID_REQUEST`. An invalid request never
  crosses the process boundary, and the error never echoes param values.
- **Shared validator.** `validateMethodParams` mirrors `validateMethodResult`; unknown methods stay
  allowed because the agent owns the method table.
- **Request/response test parity.** `test/response-contract.test.ts` now covers strict request validation,
  a pre-send rejection, and a no-leak assertion for secret-looking values.

### Added (Milestone 8)

- **Bounded IPC in both directions.** A shared `BoundedLineReader` (`src/protocol/lines.ts`) replaces
  `readline` on the client and agent sides. It counts bytes as data arrives, caps every line at 16 MiB,
  drops the rest of an oversized line, and resumes at the next newline, so neither process can be made
  to buffer without bound.
- **Client fails closed.** An oversized agent line rejects pending requests with `MESSAGE_TOO_LARGE`,
  stops the reader, kills the child, and rejects later requests with `AGENT_STOPPED`. An oversized
  outgoing request is rejected before the agent is started.
- **Agent answers instead of dying.** An oversized inbound line gets one `MESSAGE_TOO_LARGE` reply and
  the agent keeps serving. A response that would exceed the cap is replaced with a `MESSAGE_TOO_LARGE`
  error, so a large result is a clean limit failure rather than a transport kill.
- **Bounded id echo.** The agent truncates the echoed request id to the protocol's 200-byte maximum so a
  malformed peer cannot amplify a request into an equally large reply.
- **Tests and packaged proof.** `test/ipc-lines.test.ts` and `test/ipc-robustness.test.ts` cover the
  boundary cases, and `npm run verify:vsix` now sends a real 16 MiB + 4 KiB line to the packaged agent,
  asserts the rejection, and asserts the process still answers.

### Added (Milestone 9)

- **Exact `bigint`/`numeric` capture.** Captured change rows are stored through `to_jsonb`, and the
  driver's JSON parser rounded numbers beyond 2^53. The agent now reads every scalar `bigint`/`numeric`
  column (including domains over them) again as exact text and replaces the parsed number before
  `changedColumns` is computed, so promotion writes the digits that were actually in the sandbox.
- **No false stale rows.** `canonicalValue` is now type-aware: aliases (`int8`, `decimal`, `float8`,
  `timestamptz`, …) and modifiers anywhere in the type name resolve to one base; exact decimals compare
  as strings with exponent expansion done without float arithmetic; `interval` text and the
  node-postgres interval object shape compare consistently.
- **`BigInt` serialization fix.** Reading a `bigint` column, or seeding a snapshot row with one, no
  longer throws: values are normalized to decimal text at the result and snapshot boundaries.
- **Fail-closed numerics.** Tables with `bigint[]`/`numeric[]` columns are blocked because their
  captured elements are JSON numbers. A `json`/`jsonb` value containing an integer outside the safe
  range is blocked as already rounded; other JSON values promote with a rounding warning.
- **Conformance and type-matrix tests.** A new `exact-numeric` conformance check seeds a 39-digit
  `numeric` and a `bigint` beyond 2^53, and `test/value-fidelity.test.ts` plus new promotion and snapshot
  tests prove the exact read, capture, plan, and apply path.

### Added (Milestone 10)

- **Exact numeric arrays.** `bigint[]`/`numeric[]` columns are no longer a promotion blocker. The
  sandbox re-reads each array with `jsonb_array_elements_text(...) WITH ORDINALITY` and replaces the
  parsed numbers with exact element text, keeping `NULL` elements, empty arrays, and the changed-column
  diff.
- **Domain-wrapped arrays.** Type resolution now follows a domain to its resolved base, so
  `CREATE DOMAIN app.amounts AS numeric[]` is captured exactly instead of slipping through as an
  unrepairable scalar.
- **Portable array binding.** `bindValue` emits a quoted PostgreSQL array literal, so binding works for
  arrays and for domains whose parameter type the driver cannot infer from a JavaScript array.
- **`BigInt` arrays in snapshots.** Snapshot normalization recurses, so `bigint[]` source rows seed the
  sandbox without a serialization failure.
- **Multidimensional arrays fail closed.** A numeric array whose captured element text is not a decimal
  (for example a nested `[1.5, 2.5]`) is blocked with an explicit reason rather than bound as malformed
  elements.

### Verified (Milestone 11)

- **A real over-cap result is rejected end to end.** `test/ipc-response-limit.test.ts` spawns the real
  agent entry point, creates a sandbox, inserts 20 x 1 MB rows, and proves the resulting ~20 MB result is
  answered with one small `MESSAGE_TOO_LARGE` reply. It also asserts no line written by the agent
  exceeds 16 MiB, the sandbox mutation is still observable, the process keeps serving, and a second
  over-cap result is rejected the same way.
- **The packaged artifact is proven too.** `npm run verify:vsix` now forces the same oversized result
  through the extracted production bundle and reports `oversize=ok`.
- **The documented trigger was corrected.** The previous note said the response path required raising
  `maxResultBytes`; the protocol caps that value below 16 MiB. The real unbounded surface is change
  records, which are limited by record count rather than bytes.

### Added (Milestone 12)

- **Change capture is bounded by bytes, not only by record count.** `SandboxLimits.maxChangeBytes` (default
  5 MiB, protocol ceiling 12 MiB) is enforced inside the capture trigger with a `change_bytes` counter in
  `sequelflow_internal.change_set_state`. The trigger accounts for each row image and primary key in the
  same atomic upsert that counts records, then stops recording and marks the set truncated when either cap
  is crossed. A wide mutation therefore returns a bounded result instead of a multi-megabyte reply, and
  its truncated change set is blocked from promotion.
- **Byte-limit warnings name the limit that was hit** (`records`, `bytes`, or an incomplete set), and a
  redundant assembly-side budget re-checks what the agent retains before replying.
- **The 16 MiB backstop still applies at explicit limits.** Rows and changes are capped independently, so
  a caller that raises both to 12 MiB can still produce a reply above 16 MiB; `MESSAGE_TOO_LARGE` remains
  the answer, proven at the process boundary and through the packaged VSIX.

### Added (Milestone 13)

- **Plans now prove they contain every affected row.** Each captured execution retains its parsed
  statement (AST and deparsed SQL, in agent memory only). A read-only coverage selector is derived from
  the AST: `UPDATE`/`DELETE` become `SELECT <pk> FROM ... WHERE ...`; `INSERT ... SELECT` is re-run and
  compared as a row multiset; `INSERT ... VALUES` needs no selector. `ON CONFLICT`, `WHERE CURRENT OF`,
  `SELECT INTO`, and other non-derivable shapes are blocked with a named reason.
- **Coverage is checked twice.** `promotion.plan` runs it read-only against the target and reports
  `missing`/`extra` counts as a blocker. `promotion.apply` re-runs it after locking with
  `SHARE ROW EXCLUSIVE` and rolls back with `PLAN_COVERAGE_MISMATCH` before the first write. The lock set
  includes every relation a selector reads, so `INSERT ... SELECT` sources cannot drift mid-apply.
- **Limited snapshots are explicitly partial.** Hitting the row, byte, per-row-byte, or duration limit no
  longer aborts the snapshot. The artifact, `sandbox.create` result, UI, and plan warnings mark
  `partial` with reasons, and promotion is gated by the coverage check instead of assuming the copy was
  complete.
- The selector is deparsed from the validated AST with `pgsql-deparser` (pinned 18.5.9), parsed again,
  and run through the same policy engine as user SQL.

### Added (Milestone 14)

- **Promotion attempts are durable.** Before the target transaction starts, the agent writes and
  fsyncs a `pending` record to a local append-only JSON Lines ledger
  (`<globalStorage>/promotion-ledger.jsonl`, overridable with `SEQUELFLOW_LEDGER_PATH`). The apply
  transaction records its `pg_current_xact_id()` before any lock or row write, and the outcome is
  recorded as committed or rolled back. The ledger stores identifiers, hashes, and counts only.
- **`promotion.status` resolves an interrupted attempt.** Given a plan id and, when needed, the target
  connection, it returns `pending`, `committed`, `aborted`, `unknown`, `resolved-committed`,
  `resolved-aborted`, or `not-found`. A `pending`/`unknown` entry is resolved with `pg_xact_status(xid8)` only when the target identity
  matches the one recorded at attempt time; errors and mismatches stay `unknown`, never a rollback.
- **A second attempt is refused while one is active, committed, or unresolved**
  (`PLAN_ALREADY_ATTEMPTED`), closing a concurrent-apply race. A recorded rollback still allows a
  retry.
- **Fail closed:** an unwritable or corrupt ledger stops the apply before the target is touched. A
  committed promotion whose local finish write fails is still reported as success, with
  `ledgerRecorded: false`, the transaction id, and a warning.
- `promotion.apply` results now include `xid` and `ledgerRecorded`.

### Added (Milestone 15)

- **A review history.** Each review step is appended to a local, fsynced JSON Lines journal separate from
  the promotion ledger: `sandbox.created` (provider, engine, fingerprint, partial flag and reasons, row
  and table counts), `statement.executed` (statement text, risk level, statement family, change count,
  truncation and promotion-retention flags, duration), `plan.created` and `plan.blocked` (digest,
  expiry, step counts, coverage, and up to 20 blocker reasons), `plan.applied` (transaction id,
  fingerprints, step counts), `plan.rejected` (error code and reason), and `plan.expired`.
- **Privacy by default.** Row values and parameter values are never recorded unless the operator opts
  in; statement text is recorded because it is the audit trail. `sequelflow.history.storeImages`
  (default `false`) stores captured before/after images only when they fit a 64 KiB per-statement budget
  and records `imagesOmitted: "over-budget"` otherwise.
- **Retention.** `sequelflow.history.retentionDays` (default 90, `0` keeps everything) prunes the journal
  atomically when the agent loads it. The promotion ledger is never pruned, because deleting an
  unresolved attempt would destroy the only evidence of a possibly-committed transaction. A 64 MiB size
  cap trims the oldest history events instead of refusing work.
- **`history.export`** returns the events, the promotion ledger entries, the active retention/image
  settings, and diagnostics (dropped events, corrupt archives, pruned events), bounded by count and
  bytes. `SequelFlow: Export Review History` writes it through a save dialog.
- **Journaling never fails the audited operation.** A write error, an unserializable event, or an
  oversized line is counted, surfaced as a warning on the sandbox/execute/plan/apply result, and
  reported in the export. A damaged journal is preserved as `review-history.jsonl.corrupt-<timestamp>`
  and a fresh one starts.

### Added (Milestone 16)

- **A read-only History view.** The workbench now shows the review journal with event filters (type,
  UTC day range, sandbox/context, plan), newest-first pages, a load-older cursor, a per-event detail
  view, and journal diagnostics. Statement text is rendered as text and bounded; rejected and failed
  statements explain that their SQL was not recorded.
- **`history.list`.** A bounded page method (50 by default, 100 maximum) with a stable `(at, id)` cursor,
  `hasMore`/`nextCursor`, explicit `staleCursor` when retention removed the anchor, kind/date/context/plan
  filters, and per-process diagnostics. Every page is validated against a Zod result contract.
- **Lifecycle and refusal audit events.** `connection.opened|failed|closed`,
  `sandbox.reset|destroyed|failed`, and `statement.rejected|failed` join the journal under a `v: 2`
  envelope. Legacy v1 lines remain readable. Rejected and failed statements record a SQL fingerprint,
  length, stage, and bounded codes — not the SQL text.
- **Read-only Promotion Status.** A card reuses `promotion.status` to show the ledger's exact fields for a
  history event's plan. An `unknown` outcome is shown with a reconciliation warning and no retry or
  replay; the status lookup never applies or infers a promotion.
- **Export from the view.** The History card's Export button routes through the extension host's save
  dialog. The webview cannot supply a destination path, and the message contract rejects one.
- **Non-fatal audit writes stay non-fatal.** All new events use the existing queue, size and retention
  path; a failed append increments diagnostics and returns a warning instead of failing the operation.

### Added (Milestone 17)

- **Real VS Code Extension Host suite.** `npm run test:vscode` bundles `test/vscode/run.ts` and runs it
  in VS Code 1.96.4 with no mocked `vscode` module. It covers activation, all 12 commands, the workbench
  panel and CSP, webview message validation, diagnostics, debounce/stale analysis, history
  filters/paging/stale cursors, read-only promotion status, export success/cancel/failure/privacy,
  agent crash/restart, and shutdown. Under `SEQUELFLOW_E2E=1`, activation returns a typed test API;
  production activation is unchanged. Only the native save-dialog destination is substituted.
- **Docker PostgreSQL sandbox provider.** Opt-in (`sequelflow.sandbox.provider = "docker"`, explicit
  consent), digest-pinned image, non-privileged container with `--cap-drop ALL`,
  `no-new-privileges`, read-only root, non-root user, isolated network, loopback-only random port, and
  CPU/memory/swap/PID/storage limits with size-limited tmpfs PGDATA and runtime directories.
  Credentials pass through a mode-0600 temporary env file; the container, tmpfs data, network and
  credential directory are removed on close and on failure. Docker
  failures fail closed and are never replaced by PGlite.
- **`hello.features.dockerSandbox`** and descriptor kinds `docker-postgres` / isolation
  `docker-container`.
- **CI matrix.** Native conformance, native integration and ambiguous-`COMMIT` faults on PostgreSQL
  14–18; a real Docker provisioning job that then asserts no labelled resource remains; the Extension
  Host suite under `xvfb`; a split production/development audit; a weekly schedule; artifact byte and
  SHA-256 reporting.
- **Release workflow.** A `v*` tag runs the same gates, packages, verifies, hashes and publishes the
  VSIX with its `.sha256` file.
- **`npm run bench`.** A performance gate with pre-declared budgets for analysis throughput, durable
  history append, history paging, journal size, ledger append and ledger read.

### Changed (Milestone 17)

- **Diagnostics carry policy codes** and surface warning-severity reasons. An unbounded `DELETE` now
  appears in the Problems panel instead of looking as clean as a `SELECT`.
- **`history.list` failures keep their code across IPC.** An invalid cursor reaches the UI as
  `HISTORY_CURSOR_INVALID` instead of `AGENT_FAILURE`.
- **Native exact arrays.** The `pg` driver's rounding of `int8[]`/`numeric[]` elements past 2^53 is
  repaired by a native-only type parser; the native suites fail without it.
- **Native conformance is repeatable.** The suite resets and drops its own disposable
  `sequelflow_sandbox_*` database.
- **Settings:** `sequelflow.sandbox.provider`, `sequelflow.sandbox.docker.consent`,
  `sequelflow.sandbox.docker.image`, `.cpus`, `.memoryMb`, `.pids`, `.dataVolumeMb`.

### Fixed (Milestone 17)

- A Docker image tag can no longer be used in place of a digest.
- A Docker sandbox cannot provision before consent is explicitly granted.
- A failed Docker provision removes its container, network and credential file.
- The Docker sandbox runs as the pinned Alpine image's real `postgres` user (70:70) and uses
  size-limited tmpfs mounts for PGDATA instead of an unsupported local-volume `size` option.
- The ambiguous-`COMMIT` native fault test passes the parsed connection password to the source
  connection, so it works under SCRAM authentication in CI as well as local trust auth.
- Debounced analysis analyzes the document carried by the edit event instead of re-reading the active
  editor, so an edit is not dropped if focus moves while the timer is pending.

### Verified (Milestone 17)

- Hosted CI run `52531021570` (attempt 2, commit `5df6454`) passed all nine jobs: verify/test/package,
  VS Code Extension Host, real Docker sandbox provisioning, native PostgreSQL 14–18, and dependency
  audit. The tag-triggered release workflow has not run because no `v*` tag has been pushed.

### Added (Milestone 18.1)

- **Cross-process file lock** for the promotion ledger and review history (`src/core/util/file-lock.ts`).
  Uses an atomic `mkdir`-based mutex with owner-ID verification. Prevents concurrent agents from
  corrupting the ledger/history tail. Unit and e2e tests confirm correct serialization and graceful
  degradation when the lock path is blocked.

### Known limitations

See [docs/LIMITATIONS.md](docs/LIMITATIONS.md). Notable: no schema promotion, no `MERGE`/CTE
promotion, one agent per history file, and Docker is not a hard security boundary. Real Docker
provisioning passed in hosted CI but was not executed locally (no daemon); the release workflow has
not run. The extension was run in a real VS Code host, against native PostgreSQL 17.12 locally and
14–18 in hosted CI.
