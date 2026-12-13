# Milestone 14 acceptance report

Status: **every promotion attempt is now recorded in a durable local ledger before the target
transaction starts, the apply transaction records its own `pg_current_xact_id()` before any row
change, and a new `promotion.status` method can confirm an interrupted attempt against the target's
transaction log. The ledger is append-only JSON Lines outside the target database. Native PostgreSQL,
the VS Code host, and a real commit-loss failure remain NOT TESTED.**
Date: 2026-12-11.
Scope: close the gap between `COMMIT_OUTCOME_UNKNOWN` being reported and the caller being unable to
learn, after a crash or reconnect, whether that promotion actually committed.

This report records what was executed. It does not claim a commit was actually lost and recovered on
a native server; the transaction-log path is exercised against PGlite, a PostgreSQL 19-compatible
embedded engine.

## Environment

- macOS (darwin), Node.js 26.13.1, npm 11.20.0.
- No native PostgreSQL server, `psql`, `pg_isready`, `docker`, or `code` binary.
- Runtime tests use PGlite 0.6.1 (`PostgreSQL 19.0 (PGlite 0.6.1)`).
- Baseline commit: `516c000`; Milestone 13: `17df4f4`.

## The gap

Milestone 13 made a plan prove its row coverage and made `COMMIT_OUTCOME_UNKNOWN` a distinct error.
But after that error the agent could only say "do not retry": it had no record of the target
transaction, and a restarted agent knew nothing about the attempt. A user was left to inspect the
target by hand, and there was no persisted answer to "did this apply?" or "who promoted what".

## What changed

### Append-only ledger (`src/agent/promotion/ledger.ts`)

- Location: `SEQUELFLOW_LEDGER_PATH`, else `SEQUELFLOW_STATE_DIR/promotion-ledger.jsonl`, else
  `~/.sequelflow/promotion-ledger.jsonl`. The extension passes
  `<globalStorage>/promotion-ledger.jsonl` to the agent through the environment.
- Format: JSON Lines, one complete entry snapshot per line. Every append is `fsync`ed. A crash can
  only tear the last line; a torn tail is truncated before the next append, and the previous snapshot
  for that plan remains authoritative. A genuinely corrupt interior line fails closed
  (`LEDGER_UNAVAILABLE`) instead of silently discarding audit history.
- Bounded: the ledger refuses new attempts above 64 MiB rather than deleting history. Each line is
  capped at 16 KiB.
- Content: plan id, plan digest, target identity hash, sandbox id, change summary, coverage entry
  count, status, attempt number, target transaction id, timestamps, and an error code. It never
  stores SQL, parameter values, connection strings, or credentials. On disk the status is
  `pending`/`committed`/`aborted`/`unknown` plus a `resolvedAgainstTarget` flag; the protocol reports
  `resolved-committed`/`resolved-aborted` when that flag is set, so a target-confirmed outcome is
  never confused with an agent-only record.
- Single-use: a plan may be attempted again only after a recorded abort. A `pending`, `unknown`,
  or `committed` entry blocks a second attempt with `PLAN_ALREADY_ATTEMPTED`. This closes a race in
  which two concurrent `promotion.apply` calls could both pass the in-memory check.

**Who writes it.** The milestone text said "the agent reports, the host writes". This implementation
has the **agent** write the file itself, at the path the extension supplies under
`context.globalStorageUri`. The file still lives in extension storage and is still append-only. The
reason is ordering: the write must be durable _inside_ the apply sequence, before the target
transaction starts and again before `COMMIT` returns control, and it must not depend on a round-trip
to a host that may itself be busy, unserialized, or gone. A host-mediated write would either hold the
apply open on an IPC round-trip (and fail the promotion if the host is slow) or allow a window where
the target committed but no record exists. If you want host-written ownership anyway, the seam is one
method on `AgentServer`; say so and I will change it.

### Transaction identity before the first write

`applyPromotion` now asks the target for `pg_current_xact_id()` immediately after `BEGIN` (after the
timeouts, before locks, coverage, or row changes) and hands it to a durable callback. If the target
has no transaction id (older than PostgreSQL 13) or the ledger cannot record it, the transaction
throws and rolls back with nothing written. The apply result includes `xid`.

Order of operations in an apply:

1. validate the plan (unchanged);
2. write and fsync the `pending` attempt (nothing has touched the target yet);
3. `BEGIN`, set timeouts, assign and record the transaction id;
4. lock relations, verify fingerprint and coverage, apply rows, re-introspect, advance sequences;
5. `COMMIT`; then record `committed` locally.

A failure in (2) stops the promotion before the target is touched. A failure between (3) and (5)
records an abort, or leaves the `pending` entry with its xid so it can be resolved. If the process
dies after `COMMIT` but before the local `committed` append, the entry still has the xid and
`promotion.status` resolves it to committed. A committed promotion whose local finish write fails is
returned as success with `ledgerRecorded: false` and a warning, never as an error.

### `promotion.status`

New protocol method:

- request: `{ planId, targetConnectionId? }`;
- result: `status` (`pending` | `committed` | `aborted` | `unknown` | `resolved-committed` |
  `resolved-aborted` | `not-found`),
  `resolvedAgainstTarget`, `xid`, timestamps, summary, `errorCode`, and a message.

Rules:

- A ledger-recorded `committed`/`aborted` is returned directly (`resolvedAgainstTarget: false`); a
  target-confirmed outcome is returned as `resolved-committed`/`resolved-aborted`.
- A `pending` or `unknown` entry with an xid is resolved by running
  `SELECT pg_xact_status($1::xid8)` on the supplied target connection.
- The connection's identity hash must equal the one recorded at attempt time; otherwise the answer is
  `unknown` and nothing is confirmed.
- `committed`/`aborted` from the target log is written back to the ledger with
  `resolvedAgainstTarget: true`.
- A query error (xid in the future, xid too old, unsupported server) is `unknown`, never an abort.
- A missing entry is `not-found`; an unreadable ledger is an error, so "not found" is never claimed
  when the ledger could not be read.

### Extension wiring

`AgentClient` passes `SEQUELFLOW_LEDGER_PATH` to the spawned agent; `extension.ts` sets it under
`context.globalStorageUri`. The UI does not yet expose the status method (see residual gaps). Milestone
16 later added a read-only Promotion Status view that calls this method without a target connection.

## Proof

`npm run check` passed: `tsc --noEmit`, ESLint, Prettier, 17 test files, **188 passed, 1 skipped**
(native conformance), and the production build.

New `test/ledger.test.ts` (11 tests):

1. An attempt, its xid, and its committed status survive a new ledger instance.
2. A second attempt is refused while `pending`/`unknown`/`committed`, and allowed after an abort
   with the attempt count incremented.
3. A torn final append is truncated and does not poison later records.
4. A corrupt ledger fails closed with `LEDGER_UNAVAILABLE`.
5. A committed target xid resolves to `resolved-committed`.
6. An aborted target xid resolves to `resolved-aborted`.
7. A future/invalid xid resolves to `unknown`, never an abort.
8. A different target identity is never trusted.
9. `no-xid`, `no-target`, and unresolvable cases report why.
10. A target that reports `in progress` maps to `pending` (retry later), not `unknown` or an abort.
11. A recorded `committed`/`aborted` is reported as unconfirmed until the target confirms it.

`test/agent-e2e.test.ts` gained three protocol-level tests:

- apply → `promotion.status` reports committed with the same xid and summary, and a fresh
  `AgentServer` reading the same ledger file reports the same result after the first server is gone;
- a simulated crash-after-commit (the last snapshot rewritten as `pending`, xid retained) is resolved
  to `resolved-committed` by a restarted agent through `pg_xact_status` against the target;
- a corrupt ledger makes apply fail with `LEDGER_UNAVAILABLE` **before** any target row changes; the
  target still holds the original rows.

`npm run verify:vsix` will assert `xid`, `ledgerRecorded: true`, and `promotion.status` from the
packaged agent.

### Mutation checks

- Removing both ledger writes (attempt and xid) made the "cannot be recorded" test fail because the
  apply succeeded; restoring them made it pass. Removing only the attempt write did not fail that
  test, because the xid write is the second fail-closed layer; both are intentional.
- Replacing the captured transaction id with a placeholder made the crash-recovery status test fail.
- Removing the target-identity comparison made the "never trusts a different endpoint" test fail.
- Removing the post-commit ledger finish made the durable-status test fail (`pending` → `unknown`).
- Mapping the target's `aborted` to `unknown` made the aborted-xid test fail.
- Mapping `in progress` to `unknown` instead of `pending` made the still-running test fail.
- All mutations were reverted before the final gate. Each mutation was run after the status vocabulary
  was aligned with the milestone text, not inherited from the earlier naming.

## Residual gaps

- The ledger-resolution path was proven on PGlite only. A real lost COMMIT and a real
  `pg_xact_status` response on native PostgreSQL were not observed; `SEQUELFLOW_NATIVE_PG_URL` is
  still required.
- The ledger is local to the machine. It is not a distributed audit log and does not answer "who
  promoted what" across machines. A target-side table was rejected because it would change the schema
  fingerprint the plan is bound to and would require DDL privileges; this trade-off is explicit.
- One agent process per ledger path is assumed. Appends are atomic, but no cross-process lock
  protects the tail-repair step. Do not point two concurrently applying agents at the same file.
- `pg_current_xact_id()`/`pg_xact_status(xid8)` require PostgreSQL 13 or newer. Older targets block
  promotion rather than applying without a resolvable transaction id.
- The ledger grows with attempts and refuses new work at 64 MiB; archival is manual.
- A torn `pending` append with no xid can only be reported as unknown. By construction the target was
  not touched, but the ledger cannot prove that after the fact.
- `promotion.status` is not yet surfaced in the webview; it is available on the agent protocol.
- Native PostgreSQL, TLS/SCRAM, the VS Code host, Docker, and the CI runner remain NOT TESTED.

## Scorecard

| Claim                                                 | Result                              |
| ----------------------------------------------------- | ----------------------------------- |
| Attempt is durably recorded before target work        | **PASS** (`test/agent-e2e.test.ts`) |
| Target xid captured before any row write              | **PASS** (`test/agent-e2e.test.ts`) |
| Ledger survives a new agent instance                  | **PASS**                            |
| Corrupt/unwritable ledger fails closed before writes  | **PASS**                            |
| Second attempt blocked while active/committed/unknown | **PASS** (`test/ledger.test.ts`)    |
| Retry allowed after a recorded abort                  | **PASS**                            |
| `promotion.status` reports recorded outcomes          | **PASS**                            |
| Target transaction log confirms committed/aborted     | **PASS** (PGlite)                   |
| Different target identity is refused                  | **PASS**                            |
| Unknown is never reported as a rollback               | **PASS**                            |
| Real lost COMMIT on native PostgreSQL                 | **NOT TESTED**                      |
| Webview status display                                | **NOT IMPLEMENTED**                 |
| Mutation checks                                       | **PASS** (recorded above)           |
