# Milestone 17 — Production qualification

M17 does not add a feature to the review workflow. It answers a narrower and harder question: does the
extension work when it is not being tested against mocks — in a real VS Code Extension Host, against a
real PostgreSQL server, through a real lost `COMMIT`, and inside a real Docker container — and can a
release be produced reproducibly from a clean checkout?

Where an environment was not available here, this document says so and names the exact command that
must be run in that environment. It never turns a skip into a pass.

## 1. Scope and non-goals

In scope:

- a real `@vscode/test-electron` Extension Host suite with no mocked `vscode` module;
- native PostgreSQL 14–18 conformance, using a disposable database with a hard safety guard;
- genuine TCP-level `COMMIT` fault injection, including a commit that succeeded but whose
  acknowledgement was lost;
- a Docker PostgreSQL sandbox provider with pinned image, resource limits, consent, and cleanup;
- a CI and release pipeline on hosted runners, including artifact hashing;
- pre-declared performance budgets and a failure-recovery matrix.

Out of scope: schema promotion, `MERGE`/CTE promotion, Marketplace publication, and multi-user
operation. Those remain documented limitations.

## 2. Environment and baseline

- Baseline commit: `f274e0b` (M16), clean tree, branch `m17-production-integration`.
- macOS (darwin arm64), Node.js 26.13.1, npm 11.20.0.
- PostgreSQL **17.12** (Homebrew), disposable cluster at `test/.tmp/native-pg`, port 55432, socket
  `test/.tmp`; started with `LC_ALL=en_US.UTF-8`.
- VS Code **1.96.4** (darwin-arm64) downloaded by `@vscode/test-electron` into `.vscode-test/`.
- Docker daemon **not available** in this environment. The Docker provider is implemented and
  CI-configured, but real provisioning is marked NOT TESTED here.
- No GitHub Actions runner was available; workflow execution is NOT TESTED here.

Disk was inspected before and after the large downloads. Only regenerable data
(`.vscode-test`, `test/.tmp`, build output, `node_modules` caches) was removed; no source, ledger,
history, or user file was deleted.

## 3. What changed

**Real-host testability.** `activate()` returns a typed test API only when `SEQUELFLOW_E2E=1`, and
`deactivate()` and `api.dispose()` share one shutdown path. The test API exposes the real controller
and agent client — panel HTML, received host messages, webview-received message count, agent PID, and
agent requests — and never bypasses production code. The only seam is the native save dialog, which
cannot be automated headlessly: under E2E the controller reports the default URI and uses a test-chosen
destination. Real dialog interaction remains a manual check.

**Two real defects found by running in a host.**

1. `history.list` errors crossed the IPC boundary through a path that flattened them to
   `AGENT_FAILURE`. An invalid cursor now reaches the UI as `HISTORY_CURSOR_INVALID`; the existing
   agent end-to-end test already asserted the code on the agent side, and the host test proved the
   client-facing contract was broken.
2. Diagnostics carried a message but no stable code, and a statement that was allowed in the sandbox
   but risky (an unbounded `DELETE`) produced no diagnostic at all. Diagnostics now carry the policy
   reason code and surface warning-severity reasons, so a destructive statement cannot look as clean
   as a `SELECT`.

**Native-only defect fixed earlier in M17.** The `pg` driver rounds `int8[]`/`numeric[]` elements past
2^53. A native-only type parser (`src/agent/postgres/pg-type-parsers.ts`) keeps exact element text and
is installed by `PgExecutor`. The native conformance and promotion suites fail without it; PGlite never
showed the defect because it returns `BigInt`.

**Docker provider.** `src/agent/sandbox/docker-provider.ts` adds a `SandboxProvider` that:

- accepts only an image pinned by `@sha256:` digest (default
  `postgres:17.6-alpine@sha256:ef257d85…ee94`, resolved from the registry during this milestone);
- requires explicit consent (`sequelflow.sandbox.docker.consent`) and fails before touching the daemon
  without it;
- runs the container non-privileged with `--cap-drop ALL`, `no-new-privileges`, a read-only root,
  a non-root user (70:70, the `postgres` uid/gid of the pinned Alpine image), an isolated network, a
  loopback-only random host port, and CPU, memory/swap, PID and storage limits. PGDATA and the
  runtime/socket directories are size-limited tmpfs mounts, so no host volume is created;
- passes credentials through a mode-0600 temporary env file, never argv or a shell string;
- removes the container (with its tmpfs data), the network, and the credential directory on failure
  and on close;
- reports a descriptor with `kind: docker-postgres`, `isolation: docker-container`, native server
  fidelity, and explicit gaps.

Provider selection is explicit (`sequelflow.sandbox.provider`: `pglite` or `docker`). A Docker failure
is never silently replaced by PGlite.

**CI.** `.github/workflows/ci.yml` now has: verify + package + artifact hash; a native matrix over
PostgreSQL 14, 15, 16, 17 and 18 running conformance, native integration and ambiguous-COMMIT fault
tests; a Docker job that provisions a real container and then asserts no labelled container or network
was left behind; an Extension Host job under `xvfb`; and a split audit where production advisories
block and development-only advisories are reported. A weekly schedule re-runs the jobs so a new
advisory or a moved upstream image is noticed without a commit. `.github/workflows/release.yml` builds,
verifies, hashes and publishes a VSIX for a `v*` tag.

**Performance gate.** `npm run bench` runs the real parser, history log and promotion ledger against
pre-declared budgets and fails when a budget is exceeded.

## 4. VS Code Extension Host proof

Command: `npm run test:vscode` (builds first with `npm run build`); it bundles
`test/vscode/run.ts` with esbuild, launches VS Code 1.96.4 with a SQL workspace fixture, and runs the
suite inside the real Extension Host. `vscode` is external and provided by the host — it is never
mocked or bundled.

Result: **PASS**, 11/11 checks:

1. activation and agent startup (agent PID, `hello`);
2. command registration (all 12 contributed commands);
3. workbench panel and CSP (single nonce-bearing script, `default-src 'none'`, only webview-origin
   resources, no SQL leak);
4. webview message validation (unknown type, oversized limit, inverted range, injected `path`, `null`
   are ignored; no save dialog is opened for a webview-supplied path);
5. SQL analysis diagnostics and multiple editors (coded diagnostics, per-document isolation, clean
   `SELECT`);
6. debounce and stale analysis prevention (edit-triggered analysis, version guard);
7. history filters, pagination and stale cursors (real agent, real journal, `HISTORY_CURSOR_INVALID`);
8. promotion status is read-only and never retries (missing and `unknown` plans, ledger bytes
   unchanged);
9. export success, cancellation, invalid destination and privacy (real file written, cancel writes
   nothing, a failing destination is a visible error, no credentials in the export);
10. agent crash and restart (SIGKILL, new PID, durable history survives);
11. shutdown releases the agent process and closes the panel.

The earlier assertion failures were test assumptions about VS Code (webview URI scheme, asynchronous
`state` messages, diagnostic codes that did not exist) plus the two real defects listed in section 3.
The suite also exposed a teardown crash (SIGSEGV) in an early run; the final suite exits 0 consistently.

Not covered: the native save dialog itself, `SecretStorage` prompts, and window reload/multi-root
workspaces. Those are manual checks, listed in section 14.

## 5. Native PostgreSQL conformance

Command:

```sh
SEQUELFLOW_NATIVE_PG_URL='postgresql://postgres@127.0.0.1:55432/sequelflow_sandbox_conformance' \
SEQUELFLOW_REQUIRE_NATIVE=1 npm run test:native
```

Result: **PASS**, 13/13 on PostgreSQL 17.12, repeatable (run twice; the suite resets and drops its
disposable database). The guard refuses a database whose name does not start with
`sequelflow_sandbox_` and refuses a non-empty database, so the suite cannot run against an application
database by accident.

Covered: provider conformance through the native provider; empty-database guard; introspection;
repeatable-read snapshot under concurrent writes; `INSERT`/`UPDATE`/`DELETE`; rollback on constraint
violation; stale, duplicate, tampered, expired, target-mismatched, RLS-blocked and unknown-xid
promotion refusal; durable ledger with duplicate-apply refusal; exact `int8[]`/`numeric[]` elements.

The 14–18 range is exercised by the CI matrix. Only 17.12 was executed here.

## 6. Ambiguous COMMIT fault injection

`test/native-fault.test.ts` places a TCP proxy between the agent's `pg` connection and PostgreSQL. The
proxy is a real socket-level fault, not a driver stub. It covers:

- `drop-after-commit`: the server committed, the client never receives the acknowledgement;
- `drop-before-commit`: the connection dies before the server commits;
- delayed reconciliation: the status is checked again after the outcome becomes resolvable.

Assertions are made independently of the agent's own claims: the test queries the target rows, reads
the ledger file, and checks `planId`/`xid`/status. A committed-but-lost acknowledgement must not produce
`plan.applied`, must not be replayed, and must remain `unknown` until `pg_xact_status` resolves it; the
ledger must record exactly one attempt. Result: **PASS** (3/3).

`pg_xact_status` is only consulted when the target identity matches the identity recorded at attempt
time. Errors, mismatches and ancient/future xids stay `unknown`. Missing evidence is never treated as a
rollback.

## 7. Docker sandbox provider

Implemented as described in section 3. `test/docker-provider.test.ts` (15 tests) runs without a daemon
and pins the security-relevant facts: the exact argument vector, `--cap-drop ALL`,
`no-new-privileges`, read-only root, non-root user, loopback-only port, limits, digest-only image,
temporary env file, consent refusal before any command, daemon-unavailable fail-closed, no pull of a
mutable tag, and cleanup of container/network/credential directory on failure.

`test/docker-integration.test.ts` is a real-daemon test gated by `SEQUELFLOW_REQUIRE_DOCKER=1`. It
builds a snapshot from PGlite, provisions a real container, executes a read and a captured write,
closes the session, and proves no labelled container or network remains. It runs in CI.

**NOT TESTED here:** this machine has no Docker daemon, so the real-daemon test and the CI Docker job
were not executed. They are implemented and CI-configured; the exact commands are in section 14.

## 8. CI and release pipeline

See `.github/workflows/ci.yml` and `.github/workflows/release.yml`.

- `verify`: `npm run check`, package, `npm run verify:vsix`, SHA-256 + byte report, upload.
- `native-conformance`: matrix 14–18, health-checked service, disposable database created per job,
  `SEQUELFLOW_REQUIRE_NATIVE=1` so a skipped native test fails the job.
- `docker-sandbox`: real provisioning and a post-job assertion that nothing labelled remains.
- `vscode-extension-host`: `xvfb-run` + the same suite run here.
- `audit`: production audit blocking; development audit reported in the job summary.
- `release`: same gates on a tag, artifact hash, GitHub release assets.

**NOT TESTED here:** neither workflow has been executed on a GitHub Actions runner. The YAML is
committed and reviewed; it is not evidence of a green remote run.

## 9. Performance budgets

`npm run bench` (real modules, not copies) with pre-declared budgets:

| Metric                               | Measured                     | Budget            | Result |
| ------------------------------------ | ---------------------------- | ----------------- | ------ |
| Analysis, 80 statements              | 25.1 ms (≈3182 statements/s) | ≥400 statements/s | PASS   |
| History append, 2,000 fsynced events | 8,532 ms                     | ≤15,000 ms        | PASS   |
| History page, 100 events             | 2.6 ms                       | ≤250 ms           | PASS   |
| History file, 2,000 events           | 828,670 bytes                | ≤4 MiB            | PASS   |
| Ledger append, 500 plans             | 2,259 ms                     | ≤8,000 ms         | PASS   |
| Ledger list, 500 plans               | 0.3 ms                       | ≤400 ms           | PASS   |

The append budgets are dominated by one `fsync` per event, which is deliberate for an audit journal.
They guard against losing durability silently, not against a fast disk.

## 10. Failure-recovery matrix

| Failure                              | Expected behaviour                                               | Evidence                          |
| ------------------------------------ | ---------------------------------------------------------------- | --------------------------------- |
| Agent process killed                 | host notices, restarts on next request, durable journal survives | Extension Host check 10           |
| Webview sends malformed/path message | ignored, no dialog, no agent call                                | Extension Host check 4            |
| Stale analysis after edit            | newest version wins, stale result not applied                    | Extension Host check 6            |
| Save dialog cancelled                | nothing written                                                  | Extension Host check 9            |
| Export destination invalid           | visible error, not silent success                                | Extension Host check 9            |
| `history.list` bad cursor            | `HISTORY_CURSOR_INVALID`, agent keeps serving                    | Extension Host check 7            |
| Docker daemon missing                | `DOCKER_UNAVAILABLE`, no container side effects                  | unit test                         |
| Docker provisioning fails            | container/network/credentials removed                            | unit test                         |
| Docker consent absent                | fails before any `docker` command                                | unit test                         |
| COMMIT ack lost (committed)          | ledger `unknown` with xid, no replay                             | native fault test                 |
| COMMIT never reached server          | ledger `unknown`, no replay, rows absent                         | native fault test                 |
| Outcome resolvable later             | `resolved-committed`/`resolved-aborted` via `pg_xact_status`     | native fault test                 |
| Target identity differs              | stays `unknown`; not treated as confirmation                     | native integration + ledger tests |

## 11. Mutation checks

Each new safety check was removed, the test was run, and the failure was recorded:

| Check removed                            | Test that failed                                                                                                                                            |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Docker consent gate                      | `docker provider policy > refuses to provision without explicit consent…`                                                                                   |
| Digest-only image validation             | `docker provider policy > rejects an image that is not pinned by digest`                                                                                    |
| Container/network/credential cleanup     | `docker provider lifecycle > cleans up…`                                                                                                                    |
| `history.list` error mapping             | Extension Host `history filters, pagination and stale cursors`                                                                                              |
| Diagnostic policy codes                  | Extension Host `SQL analysis diagnostics and multiple editors`                                                                                              |
| Native exact `int8[]`/`numeric[]` parser | `test/provider-conformance.test.ts > sandbox provider conformance > passes against a native PostgreSQL sandbox database` ("numeric array read was rounded") |

## 12. Preserved invariants (M15/M16)

- The promotion ledger is append-only, fsynced before target work, and never pruned by history retention.
- A `pending`/`unknown` attempt is resolved only by `pg_xact_status` on the same target identity; no
  missing row is ever treated as rollback. No automatic replay exists.
- Review history remains a separate journal with the same retention, corruption archiving, non-fatal
  write path, and no-row-values default.
- `history.list` remains bounded (50 default, 100 maximum) with a stable `(at, id)` cursor and explicit
  `staleCursor`.
- The webview still cannot supply a file path; export goes through the host save dialog.
- Policy remains fail-closed and default-deny for unclear SQL.

## 13. Proof

All commands were run in this environment; exact output is quoted in the final report and summarized
here.

| Command                                             | Result                            |
| --------------------------------------------------- | --------------------------------- |
| `npx tsc --noEmit`                                  | PASS                              |
| `npm run lint`                                      | PASS                              |
| `npx prettier --check .`                            | PASS                              |
| `npm test`                                          | PASS (counts in the final report) |
| `SEQUELFLOW_REQUIRE_NATIVE=1 … npm run test:native` | PASS 13/13 on PostgreSQL 17.12    |
| `npm run test:vscode`                               | PASS 11/11 in VS Code 1.96.4      |
| `npm run bench`                                     | PASS 6/6 budgets                  |
| `npm audit --omit=dev`                              | PASS, 0 vulnerabilities           |
| `npm run package` + `npm run verify:vsix`           | PASS                              |
| Docker daemon                                       | NOT TESTED (absent)               |
| GitHub Actions                                      | NOT TESTED (no runner)            |

## 14. Residual gaps

1. **Docker real provisioning** — NOT TESTED here. Command on a Docker host:
   `SEQUELFLOW_REQUIRE_DOCKER=1 npm run test:docker`.
2. **Hosted CI** — NOT TESTED here. Command after pushing: open the Actions run for the branch and
   confirm the `native-conformance` matrix, `docker-sandbox`, `vscode-extension-host`, `audit` and
   `verify` jobs. The first remote run is the evidence.
3. **PostgreSQL 14, 15, 16, 18** — NOT TESTED here (only 17.12). CI covers the matrix.
4. **Native save dialog and `SecretStorage` prompts** — manual check; headless automation would
   require OS-level UI scripting, which is not part of this suite.
5. **One agent per history file** — still assumed; two agents on the same journal are not locked.
6. **Docker is not a security boundary against a hostile Docker administrator**, and the logical
   snapshot still omits grants, roles, extensions, publications, subscriptions and server processes.
7. **Large-result memory materialization** remains as documented in M11.
8. **Development dependencies currently report advisories** (see the audit split). None is shipped in
   the VSIX; the production audit is the blocking gate.

## 15. Scorecard

| Area                                       | Status                            |
| ------------------------------------------ | --------------------------------- |
| Real VS Code Extension Host                | PASS                              |
| Native PostgreSQL ≥17                      | PASS                              |
| Native PostgreSQL 14–18 matrix             | NOT TESTED locally, CI-configured |
| Real ambiguous COMMIT                      | PASS                              |
| Docker provider implementation             | PASS (unit)                       |
| Docker real provisioning                   | NOT TESTED locally, CI-configured |
| CI pipeline                                | NOT TESTED locally, implemented   |
| Release pipeline                           | NOT TESTED locally, implemented   |
| Performance budgets                        | PASS                              |
| Production dependency audit                | PASS                              |
| VSIX package and packaged-agent smoke test | PASS                              |

Honest summary: M17 turns the most important previously-unverified claims into executed evidence on
this machine — a real editor, a real server, real lost acknowledgements — and it removes the
“not implemented” status of the Docker provider. It does not prove hosted CI or a real container,
because neither environment exists here. Those two rows are the remaining gap between “verified
pre-release” and “production-qualified”.
