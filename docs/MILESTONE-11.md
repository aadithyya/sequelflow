# Milestone 11 acceptance report

Status: **a genuine result above the 16 MiB IPC cap is now proven to become one small
`MESSAGE_TOO_LARGE` reply at the real process boundary, on both the built agent and the packaged
VSIX. Native PostgreSQL and the VS Code runtime remain NOT TESTED.**
Date: 2026-12-10.
Scope: close the Milestone 8 residual gap that the agent's over-cap **response** path was only
unit-tested. No production behavior was changed; the existing encoder guard was driven end to end.

This report records what was executed. It does not claim that the change-capture memory profile is
bounded, that native PostgreSQL was run, or that the VS Code webview was exercised.

## Environment

- macOS (darwin), Node.js 26.13.1, npm 11.20.0.
- No native PostgreSQL server, `psql`, `pg_isready`, `docker`, or `code` binary.
- Runtime tests use PGlite 0.6.1 (`PostgreSQL 19.0 (PGlite 0.6.1)`).
- Repository state: no commits; all files are working-tree files.

## The gap and a correction to its stated cause

Milestone 8 added `encodeLine` and made the agent answer `MESSAGE_TOO_LARGE` instead of writing a line
the client must reject. Its report said the path was only unit-tested and that an end-to-end proof
"requires raising `maxResultBytes` to a value above the IPC cap."

That prescription is not possible, and the documentation was wrong about the real trigger:

- The protocol caps `maxResultBytes` at 12 MiB (`sandboxLimitsSchema`), below the 16 MiB IPC cap.
- `maxResultBytes` bounds only `rows` (a `SELECT` or a mutation's `RETURNING` rows) through
  `limitRowsToBytes`.
- The **change records** returned by a mutation are bounded by `maxChangeRecords` (a count), not by
  bytes. Each change carries the full `before` and `after` images.

Therefore a mutation over a small number of wide rows can produce a response far above 16 MiB at
default limits. A probe measured a single `INSERT ... SELECT` of 20 rows with a 1 MB `text` column at
**20,005,967 bytes in 127 ms** through `AgentServer.handle`. That is a genuine, realistic over-cap
result, not a synthetic string.

## What changed

### End-to-end test at the real process boundary

`test/ipc-response-limit.test.ts` (new):

- Bundles `src/agent/main.ts` and `src/agent/sandbox/sandbox-worker.ts` with esbuild into a temporary
  directory, exactly as the production build lays out `dist/agent.js` next to `dist/sandbox-worker.js`,
  and spawns the real entry point with stdio pipes.
- Drives the protocol with a byte-counting NDJSON client instead of `readline`, so it can assert the
  size of every line the agent actually writes.
- Seeds a source, opens it read-only, creates a sandbox with no copied data, then runs the 20 x 1 MB
  insert.
- Asserts the reply is a single `ok:false` envelope with `error.code = 'MESSAGE_TOO_LARGE'` whose
  message points at the 16 MiB IPC limit.
- Asserts no line written by the agent exceeds `MAX_IPC_MESSAGE_BYTES`.
- Asserts the sandbox mutation itself still succeeded (`SELECT count(*)` returns 20), so the limit is a
  delivery failure, not a silent rollback.
- Asserts the same process answers `hello` afterwards, then triggers a second over-cap result and
  confirms it is also rejected; the guard is not a one-shot flag.

The test was mutation-checked: with the `encodeLine` size rejection temporarily disabled, the test
fails (the over-cap result is accepted), so it is not vacuous. The source was restored immediately.

### Packaged-artifact proof

`scripts/verify-vsix.mjs` now seeds an empty `app.docs` table and, through the extracted
`dist/agent.js`:

- runs the same 20 x 1 MB insert and requires a `MESSAGE_TOO_LARGE` reply,
- tracks the largest line the packaged agent writes and requires it to stay within 16 MiB,
- confirms the sandbox mutation took effect and `hello` still answers,
- prints `oversize=ok` in the success line.

This is the same proof against the production bundle rather than the source-bundled test agent.

### Documentation correction

`docs/LIMITATIONS.md` now states the real trigger for an over-cap result (wide change records, not a
raised `maxResultBytes`) and records the observable consequence: the sandbox mutation commits, but the
caller never receives the execution id, so that change set cannot be planned or promoted.

## Evidence

Commands were run from the repository root with Node on `PATH`:

- `npx tsc --noEmit` — **PASS**, no errors.
- `npm run lint` — **PASS**, no errors or warnings.
- `npx prettier --check .` — **PASS**.
- `npm run check` — **PASS**, 15 files, 165 passed, 1 skipped (the native provider run), build OK.
- `test/ipc-response-limit.test.ts` — **PASS**, 1 test, ~3.3 s (test body ~1.9 s).
- `npm run package` — **PASS**, 396 files.
- `npm run verify:vsix` — **PASS**:
  `PACKAGED_AGENT_OK agent=0.1.0 vsix=sequelflow-0.1.0.vsix promotion=applied types=ok ipc=ok oversize=ok`.
- `npm audit --omit=dev` — **PASS**, 0 vulnerabilities.

Artifact at the time of this milestone: `sequelflow-0.1.0.vsix`, 8,655,397 bytes, SHA-256
`ffd23e2c379afc46ff7a9ba8fac06738e66b87731413b4a24b0c8f171e66959f`.

## Honest scorecard

| Area                                                                          | Result                |
| ----------------------------------------------------------------------------- | --------------------- |
| A genuine >16 MiB result is rejected with `MESSAGE_TOO_LARGE` (source agent)  | **PASS** (process)    |
| A genuine >16 MiB result is rejected with `MESSAGE_TOO_LARGE` (packaged VSIX) | **PASS** (packaged)   |
| The agent does not write an over-cap line                                     | **PASS** (both paths) |
| The agent keeps serving after the rejection                                   | **PASS** (both paths) |
| A second over-cap result is rejected the same way                             | **PASS** (process)    |
| The sandbox mutation is still observable after the rejection                  | **PASS** (both paths) |
| Oversized inbound request still rejected and recovered                        | **PASS** (packaged)   |
| Mutation check: test fails without the encoder guard                          | **PASS**              |
| Change-capture memory is bounded by bytes                                     | **NOT IMPLEMENTED**   |
| Native PostgreSQL sandbox execution                                           | **NOT TESTED**        |
| VS Code activation, webview, and `SecretStorage` runtime                      | **NOT TESTED**        |

## Residual gaps

> **Partly superseded by [Milestone 12](MILESTONE-12.md).** Change records are now bounded by bytes
> inside the capture trigger, so a wide mutation is truncated and blocked from promotion instead of
> reaching the IPC cap at default limits. The backstop below still applies when a caller raises both
> byte limits to their protocol ceilings.

- **The huge result is still materialized before it is rejected.** The DB-side capture stops at
  `maxChangeRecords` (default 5,000), but each row can be large (TOAST values are far above 1 MB), so a
  mutation can allocate a very large object before `encodeLine` measures it. Bounding captured change
  bytes needs a cumulative byte counter in the security-critical capture path; that was not attempted
  in this milestone. The 16 MiB IPC cap protects the channel, not process memory.
- **An over-cap execution is not promotable from the UI.** The mutation commits in the sandbox, but the
  response (including the execution id) is withheld. The user must refresh/re-run a smaller statement.
  This is fail-closed for promotion because no target is touched, but the user-visible state changed
  without a result.
- **`maxResultBytes` does not bound change records.** It only bounds `rows`. The protocol ceiling of
  12 MiB is therefore not a guarantee that an `sandbox.execute` response fits in 16 MiB.
- **Native PostgreSQL and the VS Code runtime remain unverified here.** The proof uses PGlite for the
  sandbox worker and PGlite socket servers for the source/target wire protocol.

## Next milestone candidates

1. ~~Bound captured change bytes (DB-side cumulative counter or a driver-side streaming cutoff) so a
   wide mutation cannot allocate an unbounded reply before the IPC guard runs.~~ **Done in
   [Milestone 12](MILESTONE-12.md)**: a trigger-side byte counter and a redundant assembly budget.
2. Exercise the extension, webview, and `SecretStorage` in a VS Code Extension Development Host.
3. Execute the CI native-conformance job on a real runner, now covering scalar and array exact numerics,
   and fix the first native driver-shape failures.
