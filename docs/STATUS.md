# Status and verification

Last verified: **2026-12-29**. Local environment: macOS (darwin-arm64), Node.js 26.13.1, npm 11.20.0,
PostgreSQL **17.12** (Homebrew, disposable cluster), VS Code **1.96.4** via `@vscode/test-electron`. No
Docker daemon was available locally; Docker real provisioning was executed by the hosted CI runner
instead. Hosted CI run
[`52531021570`](https://github.com/aadithyya/sequelflow/actions/runs/52531021570) (attempt 2, commit
`5df6454`) passed all nine jobs: verify/test/package, VS Code Extension Host, Docker sandbox provider,
native PostgreSQL 14, 15, 16, 17 and 18, and dependency audit. Results below distinguish local runs
from hosted runs.

This page separates what was actually executed from what was not. A green check means the command ran
here and passed; it does not imply a marketplace-ready release.

## Gate summary

| Gate                            | Status             | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Strict TypeScript typecheck     | **PASS**           | `npx tsc --noEmit` — no errors                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ESLint                          | **PASS**           | `npm run lint` — no errors or warnings                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Prettier                        | **PASS**           | `npx prettier --check .` — clean                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Production build                | **PASS**           | `npm run build:prod` — `agent.js`, `extension.js`, `sandbox-worker.js`, `webview.js`, `webview.css`                                                                                                                                                                                                                                                                                                                                                                                                    |
| Unit/integration tests          | **PASS**           | `npx vitest run` — 23 files (20 passed, 3 skipped), 252 passed, 12 skipped (native suite and real-Docker suite, run separately below)                                                                                                                                                                                                                                                                                                                                                                  |
| Milestone 1 hardening tests     | **PASS**           | `test/hardening.test.ts` — 24 regression tests for the critical defects and capture limits                                                                                                                                                                                                                                                                                                                                                                                                             |
| Response-contract tests         | **PASS**           | `test/agent-e2e.test.ts` and `test/response-contract.test.ts` — every exercised live result matches its per-method schema; malformed results reject with `INVALID_RESPONSE`; malformed requests reject with `INVALID_REQUEST` before the agent sees them                                                                                                                                                                                                                                               |
| Typed protocol boundary         | **PASS**           | `test/protocol-types.test.ts` and `tsc --noEmit` — request/result schemas cover the same methods, results are typed per method, and controller casts are gone                                                                                                                                                                                                                                                                                                                                          |
| IPC bounds                      | **PASS**           | `test/ipc-lines.test.ts`, `test/ipc-robustness.test.ts`, and `test/ipc-response-limit.test.ts` — both ends cap a line at 16 MiB; a wide mutation is byte-bounded, and a genuine ~22 MB result at explicit ceilings becomes one small `MESSAGE_TOO_LARGE` reply while the agent keeps serving                                                                                                                                                                                                           |
| Snapshot type fidelity          | **PASS**           | `test/sandbox.test.ts` — enum, domain, and composite types recreated in dependency order, domain checks enforced, range types rejected before provisioning                                                                                                                                                                                                                                                                                                                                             |
| Exact numeric capture           | **PASS**           | `test/value-fidelity.test.ts` and `test/promotion.test.ts` — `bigint`/`numeric` digits beyond 2^53 survive read, capture, plan, and apply; rounded captures cannot compare equal to exact values                                                                                                                                                                                                                                                                                                       |
| Exact numeric array capture     | **PASS**           | `test/promotion.test.ts` and `test/sandbox.test.ts` — `bigint[]`/`numeric[]` elements, domains over arrays, and snapshot seeding keep every digit; multidimensional arrays are blocked                                                                                                                                                                                                                                                                                                                 |
| Numeric fail-closed blockers    | **PASS**           | `test/promotion.test.ts` — multidimensional `bigint[]`/`numeric[]` values and JSON documents with an unrepresentable integer are blocked with explicit reasons                                                                                                                                                                                                                                                                                                                                         |
| Composite promotion fail-closed | **PASS**           | `test/hardening.test.ts` — a table with a composite column is ineligible with an explicit blocker                                                                                                                                                                                                                                                                                                                                                                                                      |
| Change-capture byte budget      | **PASS**           | `test/hardening.test.ts` and `test/ipc-response-limit.test.ts` — the trigger stops recording once `maxChangeBytes` is spent and marks the set truncated, so 20 x 1 MB is a bounded, non-promotable result instead of an over-cap reply                                                                                                                                                                                                                                                                 |
| Plan coverage and partial data  | **PASS**           | `test/coverage.test.ts` and `test/agent-e2e.test.ts` — a deparsed selector is re-run at plan time and inside apply, drift is reported as `missing`/`extra` and blocks with `PLAN_COVERAGE_MISMATCH`, `INSERT ... SELECT` is compared as a multiset, `ON CONFLICT` is blocked, and limited snapshots are marked `partial`                                                                                                                                                                               |
| Durable promotion ledger        | **PASS**           | `test/ledger.test.ts` and `test/agent-e2e.test.ts` — the attempt is fsynced before target work, the apply transaction records `pg_current_xact_id()` before any write, `promotion.status` confirms committed/aborted (`resolved-committed`/`resolved-aborted`) from `pg_xact_status` only for the same target identity, and a corrupt/unwritable ledger fails closed with no target change                                                                                                             |
| Review history                  | **PASS**           | `test/history.test.ts`, `test/agent-e2e.test.ts`, `npm run verify:vsix` — sandbox, statement, connection and plan events are fsynced to a separate journal; rejected/failed statements store a SQL fingerprint, length, stage and bounded codes but no SQL text; no row value is recorded by default; opt-in images are budgeted and omitted with a reason; retention prunes by age on load; a corrupt journal is archived and never blocks work; and the packaged agent pages and exports the history |
| Bounded history pagination      | **PASS**           | `test/history.test.ts` and `test/agent-e2e.test.ts` — newest-first pages of 50 by default and 100 maximum, a stable `(at, id)` cursor that does not duplicate or skip events when the journal gains a newer event, explicit `staleCursor` after retention removes the anchor, and kind/date/context/plan filters                                                                                                                                                                                       |
| History and status UI wiring    | **PASS**           | `test/webview-protocol.test.ts`, `npx tsc --noEmit`, and the production build — the webview may request a bounded page, export through the host save dialog (no path is accepted from the webview), and look up a promotion status; every request is strict and validated again by the agent                                                                                                                                                                                                           |
| History and status in the host  | **PASS**           | `npm run test:vscode` — the real VS Code 1.96.4 Extension Host runs history paging/filters/stale cursors, the read-only Promotion Status card, and the export success/cancel/failure paths                                                                                                                                                                                                                                                                                                             |
| Provider conformance            | **PASS**           | `test/provider-conformance.test.ts` — all checks through the PGlite worker and the session executor path, including exact numeric capture; run with the native suites below                                                                                                                                                                                                                                                                                                                            |
| Native preflight fail-closed    | **PASS**           | `test/native-provider.test.ts` — rejects a PGlite endpoint and a mismatched database, and aborts provisioning before snapshot DDL                                                                                                                                                                                                                                                                                                                                                                      |
| Native PostgreSQL 17.12         | **PASS**           | `SEQUELFLOW_NATIVE_PG_URL=… SEQUELFLOW_REQUIRE_NATIVE=1 npm run test:native` — 13/13 in 10.89 s on PostgreSQL 17.12: native integration (7), real TCP lost-`COMMIT` faults (3), and native provider conformance (3)                                                                                                                                                                                                                                                                                    |
| Ambiguous `COMMIT` faults       | **PASS**           | `test/native-fault.test.ts` — real TCP proxy drops the connection after commit and before commit; commit-succeeded/lost-ack, commit-never-succeeded, and delayed reconciliation stay `unknown`/`resolved-*` with independent target rows, no `plan.applied`, no replay, and one attempt                                                                                                                                                                                                                |
| Native PostgreSQL 14–18 matrix  | **PASS** (hosted)  | GitHub Actions run `52531021570` (attempt 2): jobs `Native PostgreSQL 14`, `15`, `16`, `17` and `18` all **PASS** (SCRAM password auth). Locally only 17.12 was available; the local 17.12 PASS is in the row above                                                                                                                                                                                                                                                                                    |
| VS Code Extension Host          | **PASS**           | `npm run test:vscode` — 11/11 locally in real VS Code 1.96.4: activation, commands, workbench panel/CSP, message validation, diagnostics, debounce/stale analysis, history filters/paging/stale cursors, read-only promotion status, export success/cancel/failure/privacy, crash/restart, shutdown; also **PASS** in hosted CI run `52531021570` (attempt 2 after a transient VS Code download timeout)                                                                                               |
| Docker provider policy/unit     | **PASS**           | `test/docker-provider.test.ts` — 15/15: digest-pinned image, consent fail-closed before any command, daemon-unavailable error, non-privileged `--cap-drop ALL` limits, numeric uid/gid validation, tmpfs storage ceiling, no shell strings, cleanup of container/network/credential file on failure and close                                                                                                                                                                                          |
| Docker real provisioning        | **PASS** (hosted)  | Hosted CI job `Docker sandbox provider` **PASS** in run `52531021570` (attempt 2): real container provisioning, read/captured write, and no leftover labelled container/network. Not run locally (no Docker daemon); local unit suite is 15/15 above                                                                                                                                                                                                                                                   |
| Performance budgets             | **PASS**           | `npm run bench` — 6/6 pre-declared budgets: analysis ≈25.1 ms for 80 statements (≈3,182 statements/s vs ≥400), history append 2,000 events 8,532 ms vs ≤15,000, history page 100 events 2.6 ms vs ≤250, history file 828,670 bytes vs ≤4 MiB, ledger append 500 plans 2,259 ms vs ≤8,000, ledger list 500 plans 0.3 ms vs ≤400                                                                                                                                                                         |
| Production dependency audit     | **PASS**           | `npm audit --omit=dev` — 0 vulnerabilities                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Development dependency audit    | **NOT APPLICABLE** | `npm audit` — 16 advisories (6 moderate, 8 high, 2 critical) confined to development-only packages (`vitest`/`tinypool`, `cheerio` chain) that are not shipped in the VSIX; reported separately and not a production gate                                                                                                                                                                                                                                                                              |
| VSIX packaging                  | **PASS**           | `npm run package` — 426 files, 8.50 MB (8,909,160 bytes)                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Packaged runtime smoke test     | **PASS**           | `npm run verify:vsix` — packaged agent reports its provider descriptor, opens a source, creates a sandbox, rejects a genuine ~20 MB result with `MESSAGE_TOO_LARGE`, captures a write, plans, **applies a promotion to a second database**, records it in the ledger, reports `promotion.status` as committed, and rejects a replay, and exports the review history with no captured row images                                                                                                        |
| Hosted CI workflow              | **PASS**           | `.github/workflows/ci.yml` — hosted run `52531021570` attempt 2 on commit `5df6454`: all 9 jobs **PASS** (verify/package, Extension Host, Docker, native 14–18, dependency audit)                                                                                                                                                                                                                                                                                                                      |
| Release workflow                | **NOT TESTED**     | `.github/workflows/release.yml` is implemented, but no `v*` tag has been pushed, so no release run has executed                                                                                                                                                                                                                                                                                                                                                                                        |
| Marketplace publish             | **NOT APPLICABLE** | Pre-release; publisher must be confirmed                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

## Test breakdown

| File                                | Tests | What it covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/parser.test.ts`               | 6     | PostgreSQL grammar adapter, statement ranges, parse failures                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `test/policy.test.ts`               | 55    | Recursive analysis, fail-closed rules, adversarial SQL                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `test/sandbox.test.ts`              | 9     | Snapshot DDL and type ordering, consent, enum/domain/composite recreation, range rejection, provisioning, limits, change capture, exact `bigint`/`numeric` scalar and array seeding                                                                                                                                                                                                                                                                                                   |
| `test/promotion.test.ts`            | 12    | Plan ordering, transactional apply, staleness, drift, blocked keys/cascades, exact numerics and arrays beyond 2^53, domain arrays, multidimensional blocking, JSON rounding guard                                                                                                                                                                                                                                                                                                     |
| `test/hardening.test.ts`            | 24    | Trigger identity, fingerprint coverage, bounded snapshot, DB-side record and byte capture caps, trigger-level byte probe, plan integrity, sequences, unknown commit, composite promotion blocking                                                                                                                                                                                                                                                                                     |
| `test/agent-e2e.test.ts`            | 19    | Full protocol over the PostgreSQL wire protocol, including agent-side policy blocking, provider descriptors, every result contract, plan/apply coverage drift, durable ledger persistence, crash recovery via `pg_xact_status`, ledger fail-closed, the recorded review history (order, no row values, opt-in images, blocked/refused/expired plans), bounded `history.list` paging, lifecycle events, statement rejections without SQL text, and a read-only promotion-status lookup |
| `test/response-contract.test.ts`    | 13    | Client-side request/result validation: valid payloads resolve unchanged, malformed requests reject with `INVALID_REQUEST`, malformed results reject, unknown fields remain forward-compatible                                                                                                                                                                                                                                                                                         |
| `test/protocol-types.test.ts`       | 3     | Per-method request/result typing: schema key parity, `MethodResult`/`MethodParams` inference, plan-result assignability                                                                                                                                                                                                                                                                                                                                                               |
| `test/ipc-robustness.test.ts`       | 6     | Client line cap and protocol failure, unknown/duplicate/malformed responses, timeout, mid-request exit, oversized outgoing request                                                                                                                                                                                                                                                                                                                                                    |
| `test/ipc-lines.test.ts`            | 10    | Shared bounded line reader: chunk splitting, CRLF, multi-byte split, overflow and resume, `stop()`, and `encodeLine` size/serialization rules                                                                                                                                                                                                                                                                                                                                         |
| `test/provider-conformance.test.ts` | 3     | Provider-agnostic conformance through the PGlite worker and session executor, including exact numeric scalar and array capture; 1 native run skipped                                                                                                                                                                                                                                                                                                                                  |
| `test/value-fidelity.test.ts`       | 16    | Capture/observe type matrix, exact decimal and array canonicalization, aliases/domains/modifiers, domain-over-array resolution, array literal quoting, interval shapes, temporal shapes, JSON key order, driver binding                                                                                                                                                                                                                                                               |
| `test/native-provider.test.ts`      | 5     | Native fidelity declaration and fail-closed preflight/provisioning against a non-native/mismatched endpoint                                                                                                                                                                                                                                                                                                                                                                           |
| `test/manifest.test.ts`             | 3     | Command contribution/registration parity and entry-point wiring                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `test/ipc-response-limit.test.ts`   | 2     | Real agent process: a wide mutation is bounded at default limits, and a genuine ~22 MB result at explicit ceilings becomes one small `MESSAGE_TOO_LARGE` reply while the process keeps serving                                                                                                                                                                                                                                                                                        |
| `test/coverage.test.ts`             | 7     | Selector derivation for UPDATE/DELETE, INSERT ... VALUES, and INSERT ... SELECT; plan- and apply-time drift (extra/missing rows); partial snapshots; ON CONFLICT blocked; exact match applied                                                                                                                                                                                                                                                                                         |
| `test/ledger.test.ts`               | 11    | Durable append-only ledger persistence, torn-tail repair, corruption fail-closed, single-use attempts with abort retry, and `pg_xact_status` resolution including identity mismatch and unknown xids                                                                                                                                                                                                                                                                                  |
| `test/history.test.ts`              | 24    | Review-history persistence, schema v1 compatibility, default-no-row-values, SQL fingerprints for rejected/failed statements, opt-in image budget, retention pruning, corruption archiving, a single load under concurrent access, torn-tail repair, write-failure warnings, bounded export, and the full `history.list` cursor/filter matrix                                                                                                                                          |
| `test/webview-protocol.test.ts`     | 10    | Webview request contract: bounded history pages, strict rejection of paths/unknown fields/bad kinds/inverted ranges, kind-list parity with the agent, and validated `history.list` result shapes                                                                                                                                                                                                                                                                                      |
| `test/native-integration.test.ts`   | 7     | Real PostgreSQL: empty-database guard, introspection, repeatable-read snapshot under concurrent writes, INSERT/UPDATE/DELETE, rollback, refusal matrix, durable ledger with duplicate-apply refusal, exact native `int8[]`/`numeric[]`                                                                                                                                                                                                                                                |
| `test/native-fault.test.ts`         | 3     | Real TCP fault proxy: commit-succeeded/lost-ack, commit-never-succeeded, delayed reconciliation; independent target rows, ledger xid/`unknown`, no `plan.applied`, no replay, exactly one attempt                                                                                                                                                                                                                                                                                     |
| `test/docker-provider.test.ts`      | 15    | Docker argument vector and security flags, exact limits, numeric uid/gid validation, tmpfs storage ceiling, digest-only image, consent fail-closed before any command, daemon unavailable, no mutable-tag pull, cleanup of container/network/credential file on failure, descriptor gaps                                                                                                                                                                                              |
| `test/docker-integration.test.ts`   | 1     | Real-daemon provisioning, read and captured write, and no leftover labelled container/network. Skipped unless `SEQUELFLOW_REQUIRE_DOCKER=1`; PASS in hosted CI, NOT TESTED locally (no daemon)                                                                                                                                                                                                                                                                                        |
| `test/vscode/run.ts` (host suite)   | 11    | Runs inside VS Code 1.96.4, not Vitest: activation, commands, panel/CSP, message validation, diagnostics, debounce/stale analysis, history, promotion status, export, crash/restart, shutdown                                                                                                                                                                                                                                                                                         |

## Packaging contents

The VSIX contains `dist/` plus the runtime dependencies required by the externalized imports:
`@electric-sql/pglite`, `libpg-query`, `pg`, and `pg`'s transitive dependencies. Zod is bundled into
`extension.js` and `agent.js`, so its package is excluded from the VSIX. The production bundle has no
source maps and no project tests; a few upstream `pg-types/test/*.js` files are included by the
dependency, not by SequelFlow. The current artifact is `sequelflow-0.1.0.vsix` (8,909,160 bytes, 8.50 MB,
SHA-256 `ef12b78e74fa80fbc05c2bf962de94e8e72d7f5095d2cab62b41c2ef1d7ae1c1`).

`npm run verify:vsix` extracts the VSIX and drives the packaged `dist/agent.js` against two real
PostgreSQL wire-protocol endpoints (PGlite socket servers). It asserts:

- the agent answers `hello` and reports the sandbox feature and provider descriptor,
- a source session opens read-only,
- the sandbox provisions with a matching schema fingerprint, copied data, and a reported server version,
- a read returns the expected row,
- a write is captured as a row change,
- a promotion plan is eligible, carries a per-execution coverage requirement, and applies exactly one
  update to a second database; the coverage selector is executed read-only at plan time and again
  inside the apply transaction,
- the applied plan cannot be replayed,
- the review history contains the sandbox, statement, plan, and applied events, exports the promotion
  ledger beside them, and carries no captured row images at the default settings,
- `history.list` pages the packaged journal newest-first, refuses to repeat an event across pages, and
  returns a filtered lifecycle event with the current schema version,
- a raw 16 MiB + 4 KiB request line is answered with `MESSAGE_TOO_LARGE` and the same process still
  answers the next request,
- a wide mutation at the default byte caps is truncated to a bounded result whose plan is blocked,
- a genuine ~22 MB result at explicit ceilings (12 MiB rows + 12 MiB changes) is answered with one
  small `MESSAGE_TOO_LARGE` reply, no written line exceeds 16 MiB, the sandbox mutation is still
  observable, and the same process keeps serving,
- the sandbox and agent shut down cleanly.

## Milestone 1 evidence

The detailed acceptance report is in [MILESTONE-1.md](MILESTONE-1.md). The verified fixes are:
trigger detection by function identity, a versioned schema fingerprint covering triggers/rules/RLS/
policies/relations/functions/types, a repeatable-read/read-only snapshot with cursor-bounded reads, a
database-enforced change-capture cap, plan digest/expiry/target-identity binding with deterministic
table locks, unknown-commit classification, and safe sequence blocking/advancement.

## Milestone 2 evidence

The detailed acceptance report is in [MILESTONE-2.md](MILESTONE-2.md). The sandbox is now behind a
provider/session contract. The default PGlite worker reports its descriptor and fidelity in `hello`
and `sandbox.create`. A provider-agnostic conformance suite passes through the PGlite worker and
through the shared session executor path. An experimental native provider exists but is not wired
into the agent; its preflight rejects a PGlite endpoint and a mismatched database. Native PostgreSQL
execution and Docker remain unverified/not implemented.

## Milestone 3 evidence

The detailed acceptance report is in [MILESTONE-3.md](MILESTONE-3.md). Every successful agent method
result is now declared as a Zod schema and validated by `AgentClient` before the controller or webview
can use it. A malformed result rejects with `INVALID_RESPONSE`; unknown additive fields remain
allowed. The live agent end-to-end test validates every exercised result against the contract, and a
separate fixture test drives the real client line protocol to prove valid payloads resolve and
malformed payloads reject.

## Milestone 4 evidence

The detailed acceptance report is in [MILESTONE-4.md](MILESTONE-4.md). The sandbox now recreates
user-defined `enum`, `domain`, and composite types from catalog metadata before dependent tables,
ordering them by inter-type dependencies. Domain defaults, `NOT NULL`, explicit collations, and check
constraints are reproduced. Table columns carrying a user-defined type are schema-qualified so they
resolve regardless of the sandbox `search_path`. A table that uses a range or multirange type is
rejected before provisioning instead of failing later inside the sandbox. The canonical fingerprint is
now `v: 4` and covers composite attributes, domain constraints, domain base namespaces, and column type
namespaces.

## Milestone 5 evidence

The detailed acceptance report is in [MILESTONE-5.md](MILESTONE-5.md). The protocol now has one source of
truth for method names: `MethodResult<M>` and `MethodParams<M>` are inferred from the declared schemas,
and `methodSchemas` is checked against the result map with `satisfies`, so a method cannot gain a result
contract without a request contract. `AgentClient.request`/`send` are overloaded: a known method and its
params return that method's validated result type, while an unknown method keeps the explicit generic
escape hatch the runtime validator already permits. The controller's `runAgentRequest` is generic over
`MethodName`, so the previous `as` casts, local response interfaces, and redundant `promotionPlanSchema`
parse are gone. A type-level test asserts key parity and inference.

## Milestone 6 evidence

The detailed acceptance report is in [MILESTONE-6.md](MILESTONE-6.md). CI now has a second job that starts
a `postgres:16` service, creates a fresh empty `sequelflow_sandbox_conformance` database, and runs the
provider conformance suite with `SEQUELFLOW_NATIVE_PG_URL`. `SEQUELFLOW_REQUIRE_NATIVE=1` makes the test
fail at collection if the URL is missing, so the job cannot pass while silently skipping the native run.
The workflow YAML parses and the guard was exercised locally (it exits non-zero without a URL); the job
itself has **not** been executed on a GitHub Actions runner here.

## Milestone 7 evidence

The detailed acceptance report is in [MILESTONE-7.md](MILESTONE-7.md). The client now validates request
params against the same per-method schemas the agent uses, **before** the process boundary. A malformed
request rejects with `INVALID_REQUEST` and never spawns or writes to the agent; the error reports the
method and failing path but never the params, which may contain a password. Unknown methods remain
allowed because the agent owns the method table. Compile-time typing (Milestone 5) and runtime validation
now agree.

## Milestone 8 evidence

The detailed acceptance report is in [MILESTONE-8.md](MILESTONE-8.md). The IPC channel is now bounded in
both directions through one shared line reader. The client reads agent stdout with a byte-counting
splitter and enforces the 16 MiB cap the agent applies to requests: an oversized agent line fails every
pending request with `MESSAGE_TOO_LARGE`, kills the child, and leaves the client fail-closed instead of
buffering without bound. An oversized outgoing request is rejected before the agent is started. The agent
replaced `readline` with the same reader, so an oversized request line is discarded after one
`MESSAGE_TOO_LARGE` reply and the agent keeps serving. The agent also refuses to write a response over
the cap, answering `MESSAGE_TOO_LARGE` instead, and truncates an echoed request id to the protocol's
200-byte maximum. Tests cover unknown/duplicate/malformed response lines, a request timeout, an agent
exit mid-request, the reader's boundary cases, and the packaged agent rejecting a real 16 MiB + 4 KiB
line.

## Milestone 9 evidence

The detailed acceptance report is in [MILESTONE-9.md](MILESTONE-9.md). Change capture no longer rounds
`bigint`/`numeric`: the sandbox reads every scalar exact-numeric column again as text and replaces the
driver-parsed number before `changedColumns` is computed, so a promoted value has the digits the sandbox
stored. `canonicalValue` now resolves type aliases and modifiers, compares exact decimals as strings
with exact exponent expansion, and normalizes interval text and node-postgres interval objects, so a
correct target row is not reported stale. `BigInt` results and snapshot rows are serialized as decimal
text instead of throwing. A table with a `bigint[]`/`numeric[]` column and a JSON document containing an
integer beyond the safe range are blocked with explicit reasons. The provider conformance suite now
includes an `exact-numeric` check, and the type matrix is exercised by unit and end-to-end promotion
tests. Native PostgreSQL execution remains **NOT TESTED**.

## Milestone 10 evidence

The detailed acceptance report is in [MILESTONE-10.md](MILESTONE-10.md). `bigint[]`/`numeric[]` columns
are no longer a promotion blocker: the sandbox re-reads each array with
`jsonb_array_elements_text(...) WITH ORDINALITY` and replaces the parsed numbers with exact element
text (keeping `NULL` elements and empty arrays). Array detection now follows domains to their resolved
base, so a domain over `numeric[]` is captured exactly instead of slipping through as an unrepairable
scalar. `bindValue` emits a quoted PostgreSQL array literal, which makes binding work for arrays and for
domains the driver cannot infer, and the snapshot normalizer converts `BigInt` recursively. A
multidimensional numeric array is blocked with an explicit reason because its element text cannot be
bound back as a numeric. The conformance `exact-numeric` check and the promotion/value-fidelity tests
cover the array path on PGlite. Native PostgreSQL execution remains **NOT TESTED**.

## Milestone 11 evidence

The detailed acceptance report is in [MILESTONE-11.md](MILESTONE-11.md). The Milestone 8 residual gap is
closed at the real process boundary: `test/ipc-response-limit.test.ts` spawns the agent entry point,
inserts 20 x 1 MB rows, and proves the resulting ~20,005,967-byte result is replaced with one small
`MESSAGE_TOO_LARGE` reply. The test also asserts that no line the agent writes exceeds 16 MiB, that the
sandbox mutation still took effect, that the process keeps serving, and that a second over-cap result is
rejected the same way. `npm run verify:vsix` performs the same proof through the extracted production
bundle (`oversize=ok`). The documentation now names the real trigger: change records are limited by
record count, not bytes, so a wide mutation can exceed the IPC cap even at the default
`maxResultBytes`. The agent still materializes the large result before rejecting it; that memory
characteristic is documented as a residual gap.

## Milestone 12 evidence

The detailed acceptance report is in [MILESTONE-12.md](MILESTONE-12.md). Change capture is now bounded by
bytes as well as record count, enforced by the trigger with a byte counter in
`sequelflow_internal.change_set_state`. At the defaults (5 MiB rows, 5 MiB changes) a 20 x 1 MB insert
returns a bounded result marked truncated, its change set is blocked from promotion, and no over-cap
line is written. Rows and changes are still capped independently, so a caller that raises both to the
protocol ceiling can exceed 16 MiB; that case remains handled by the proven IPC backstop. A
trigger-level probe asserts the trigger itself stops recording and marks the set, and the byte-check
removal is caught by that test. The assembly-side byte guard is redundant defence in depth and is not
independently observable while the trigger is correct.

## Milestone 13 evidence

The detailed acceptance report is in [MILESTONE-13.md](MILESTONE-13.md). Every captured execution now
retains its parsed statement (AST and deparsed SQL) in agent memory. `promotion.plan` derives a
read-only coverage selector from the AST — `UPDATE`/`DELETE` become a primary-key `SELECT`,
`INSERT ... VALUES` needs none, and `INSERT ... SELECT` is re-run and compared as a row multiset — runs
it through the policy engine, and executes it read-only against the target. A mismatch is a blocker with
`missing`/`extra` counts. `promotion.apply` re-runs the same queries after locking the affected and
selector-read relations with `SHARE ROW EXCLUSIVE` and rolls back with `PLAN_COVERAGE_MISMATCH` before
any write. `ON CONFLICT`, `WHERE CURRENT OF`, and other non-derivable shapes are blocked by name.
Snapshots that hit a row, byte, per-row-byte, or duration limit are marked `partial` with reasons in the
artifact, `sandbox.create`, the UI, and plan warnings instead of failing or silently truncating;
promotion from a partial sandbox is gated by the coverage check. The drift, partial-snapshot,
`INSERT ... SELECT`, and `ON CONFLICT` cases are tested against PGlite, and the packaged VSIX still
applies a promotion end to end. Native PostgreSQL coverage remains **NOT TESTED**.

## Milestone 14 evidence

The detailed acceptance report is in [MILESTONE-14.md](MILESTONE-14.md). Every promotion attempt is
now recorded in a durable, append-only JSON Lines ledger outside the target database and fsynced before
the transaction starts. The apply transaction assigns and records `pg_current_xact_id()` before any
lock or row change, and the new `promotion.status` method answers `pending`, `committed`, `aborted`,
`unknown`, `resolved-committed`, `resolved-aborted`, or `not-found`; an uncertain entry is resolved by `pg_xact_status` only when
the target connection identity matches the recorded one. A plan may be attempted again only after a
recorded rollback, closing a concurrent-apply race. A corrupt or unwritable ledger fails closed before
the target is touched, and a committed promotion whose local ledger finish fails is still reported as
success, with a warning and the transaction id. Persistence across a new agent instance, a simulated
crash between `COMMIT` and the local finish, target-log confirmation, identity refusal, and the
fail-closed path are tested against PGlite and the packaged VSIX. A real lost `COMMIT` and native
`pg_xact_status` remain **NOT TESTED**.

## Milestone 15 evidence

The detailed acceptance report is in [MILESTONE-15.md](MILESTONE-15.md). A second append-only JSON Lines
journal, `review-history.jsonl`, now records the review itself: sandbox creation (provider, engine,
fingerprint, partial flag and reasons, row/table counts), each executed statement (text, risk level,
statement family, change count, truncation and retention flags, duration), each plan as created or
blocked with up to 20 reasons, each apply with its transaction id and fingerprints, and each rejection or
expiry with its code. It is deliberately separate from the promotion ledger so the 90-day retention
policy (`sequelflow.history.retentionDays`, `0` keeps everything) can never prune an unresolved
promotion. Row values and parameter values are not recorded by default; `sequelflow.history.storeImages`
opts in, and a change set over 64 KiB is omitted with a recorded reason, while statement text is recorded
because it is the audit trail. `history.export` returns the events plus the ledger entries and
diagnostics, and `SequelFlow: Export Review History` writes it through a save dialog. Journaling is
best-effort: a write failure is counted and returned as a warning, and a damaged journal is preserved as
`.corrupt-<timestamp>` with a fresh one started. The export command, save dialog, and settings notice
were not exercised in a VS Code host; native PostgreSQL remains **NOT TESTED**.

## Milestone 16 evidence

The detailed acceptance report is in [MILESTONE-16.md](MILESTONE-16.md). The review history is now
readable in the workbench: a bounded, newest-first `history.list` (50 events by default, 100 maximum, a
stable `(at, id)` cursor, explicit `staleCursor` after retention removes the anchor, and
type/date/context/plan filters) feeds a read-only History card with filters, load-older paging, a
per-event detail view, journal diagnostics, and an Export button that goes through the extension host's
save dialog. The webview never supplies a file path. A read-only Promotion Status card reuses
`promotion.status` and shows the ledger's exact fields; an `unknown` outcome is shown with a
reconciliation warning and no retry or replay. The journal gained `connection.opened|failed|closed`,
`sandbox.reset|destroyed|failed`, and `statement.rejected|failed` events under a v2 envelope; legacy v1
lines stay readable. Rejected and failed statements record a SQL fingerprint, length, stage, and bounded
codes, never the SQL text. All new writes use the existing non-fatal journal path, so an unwritable
journal still returns a warning and never fails the audited operation. The History and Promotion Status
views were wired and typechecked in M16; they were later exercised inside a real VS Code host in M17 (11/11).

## Milestone 17 evidence

The detailed acceptance report is in [MILESTONE-17.md](MILESTONE-17.md). M17 proves the extension in the
environments the earlier milestones could not exercise locally. A real VS Code 1.96.4 Extension Host
(`npm run test:vscode`) runs 11 checks with no mocked `vscode` module: activation and agent startup,
commands, workbench panel and CSP, message validation, coded diagnostics across multiple editors,
debounce with a stale-analysis version guard, history paging/filters/stale cursors, read-only promotion
status, export success/cancel/failure and privacy, crash/restart, and shutdown. That run found and fixed
two real host defects: `history.list` errors were flattened to `AGENT_FAILURE` instead of reaching the UI
with `HISTORY_CURSOR_INVALID`, and diagnostics lacked stable policy codes and hid allowed-but-risky
statements such as an unbounded `DELETE`. Native PostgreSQL 17.12 conformance (`npm run test:native`)
passes 13/13, including a native-only `int8[]`/`numeric[]` rounding defect fixed in
`pg-type-parsers.ts`; real TCP fault injection proves a lost `COMMIT` acknowledgement stays `unknown`
until `pg_xact_status` resolves it, with no false success, no replay, and one attempt. A Docker PostgreSQL
provider is implemented with a digest-pinned image, explicit consent, non-privileged container,
`--cap-drop ALL`, read-only root, isolated network, CPU/memory/PID/storage limits, temporary credentials
and cleanup; its policy and lifecycle are unit-tested (15/15). Real provisioning is **NOT TESTED**
locally because no Docker daemon was available, but the hosted CI job `Docker sandbox provider` passed
real provisioning and cleanup (`SEQUELFLOW_REQUIRE_DOCKER=1 npm run test:docker`) in run `52531021570`.
Performance budgets pass 6/6 (`npm run bench`). `.github/workflows/ci.yml` runs the native 14–18
matrix, real Docker job, Extension Host job under `xvfb`, split production/development audit and hashed
VSIX; hosted run `52531021570` attempt 2 (commit `5df6454`) passed all nine jobs. That run and its
predecessors found and fixed real defects: native fault tests now pass the parsed password under
SCRAM auth, the Alpine image's `postgres` user is 70:70 with size-limited tmpfs PGDATA, the Docker
integration test uses the real `app.users` fixture, and debounced analysis no longer re-reads the
active editor. `.github/workflows/release.yml` is implemented but no `v*` tag has been pushed, so the
release workflow is **NOT TESTED**.

## What remains before a real release

1. Run `.github/workflows/release.yml` on a `v*` tag and confirm the release assets and SHA-256 file.
   The CI workflow is green on hosted run `52531021570`; the release workflow has not executed.
2. Repeat `SEQUELFLOW_REQUIRE_DOCKER=1 npm run test:docker` on a local Docker host; real provisioning
   passed in hosted CI, but this machine has no daemon.
3. Include TLS modes and authentication methods beyond local trust and CI's SCRAM password auth in
   future native runs; PostgreSQL 14–18 passed in hosted CI with password auth.
4. Verify concurrent sequence behavior against a native server (including whether a sequence table lock
   blocks `nextval()`); until then, run promotions while application writers are quiescent.
5. Exercise the native save dialog, `SecretStorage` input prompts, window reload, and multi-root
   workspaces manually; the Extension Host suite automates the save-dialog destination only under
   `SEQUELFLOW_E2E=1`.
6. Re-run the plan-coverage and partial-snapshot paths against a native server, where collation,
   `TimeZone`, TLS, and driver shapes can produce different selector results.
7. Cross-process lock for the promotion ledger and review history is implemented via
   atomic file-lock (mkdir-based mutex). The lock is per-file and uses a `.lock` sibling
   with owner verification. Agents on the same file now serialize correctly.
8. Confirm the Marketplace publisher ID and add an icon.
9. Resolve or explicitly accept the development-only dependency advisories reported by `npm audit`;
   the shipped production audit is clean.
10. Extend type support only if real-world schemas need it: range/multirange and extension-owned base
    types are still not recreated, composite values are not promotable, and `bigint[]`/`numeric[]` values
    are blocked only when they are multidimensional.

## Honest bottom line

The code builds, typechecks, lints, formats cleanly, and passes 252 unit/integration tests, 13 native
PostgreSQL 17.12 checks locally, 11 checks inside a real VS Code 1.96.4 Extension Host, 6 performance
budgets, and the packaged-agent smoke test. Hosted CI run `52531021570` (attempt 2, commit `5df6454`)
passed all nine jobs: PostgreSQL 14–18, real Docker provisioning and cleanup, the Extension Host under
`xvfb`, verify/package with artifact hashing, and the dependency audit. The extension runs against a
real editor, real PostgreSQL servers, genuine lost `COMMIT` faults, and a real Docker container.
Cross-process locking for the ledger and history is implemented and tested. The remaining unproven
claims are the tag-triggered release workflow, local real-Docker execution on this machine, TLS/auth
modes beyond trust and SCRAM password, and the manually driven VS Code surfaces.
Treat 0.1.0 as production-qualified on the tested paths; a release candidate still requires a green
tag-triggered release run.
