# Milestone 16 acceptance report

Status: **the review history is now readable in the workbench, and an operator can see whether a plan's
promotion committed — both read-only.** The journal gained connection, sandbox lifecycle, and
rejected/failed-statement events; `history.list` pages it newest-first with a stable cursor and
type/date/context/plan filters; the History view can load older pages, inspect one event, and export
through the host's save dialog; the Promotion Status card reuses `promotion.status` without retrying or
inferring anything. Native PostgreSQL and the VS Code host remain NOT TESTED.

Date: 2026-12-13.
Scope: surface the Milestone 15 journal safely, close the lifecycle audit gaps an investigator would
notice first, and make promotion status visible without turning the view into a retry control.

This report records what was executed here. The History and Promotion Status views are bundled and
typechecked, but no VS Code binary was available; that distinction is kept explicit below.

## Environment

- macOS (darwin), Node.js 26.13.1, npm 11.20.0.
- No native PostgreSQL server, `psql`, `pg_isready`, `docker`, or `code` binary.
- Runtime tests use PGlite 0.6.1 (`PostgreSQL 19.0 (PGlite 0.6.1)`).
- Milestone 15 commit: `e3b8c5f`.

## The gap

Milestone 15 wrote the journal but left it on disk: the webview had no History view, no filters, and no
detail. It also recorded only events that produced a result. A connection that failed to open, a policy
refusal, a statement that failed inside the sandbox, and a sandbox reset or destroy left no trace, so
"what did we try last Tuesday?" was still partly unanswerable. The ledger had a `promotion.status`
method, but the workbench never showed it, so an operator had to call the agent to learn whether an
attempt committed.

The obvious fixes carry safety risks: a history endpoint could leak SQL text or row values, pagination
could duplicate or skip events while the journal grows, and a status view could be mistaken for a retry
button. This milestone treats those as the design constraints, not as afterthoughts.

## What changed

### `history.list` (protocol v1, additive)

Request:

- `limit?: number` — 1–100, default 50; the agent clamps again in case a caller bypasses the schema.
- `cursor?: string` — an opaque base64url anchor `{ at, id }`, at most 512 characters.
- `kinds?: EventKind[]` — 1–15 declared kinds; an unknown kind is rejected by the request schema.
- `from?: 'YYYY-MM-DD'`, `to?: 'YYYY-MM-DD'` — UTC calendar days, with `from <= to` enforced by a
  schema refinement.
- `contextId?: string`, `planId?: string` — exact matches; `contextId` matches a sandbox id or an
  execution context id.

Result: `events[]`, `hasMore`, `nextCursor?`, `staleCursor`, `totalEvents`, `scanned`,
`retentionDays`, `storeImages`, `oldestEventAt?`, `newestEventAt?`, and `diagnostics`
(`droppedEvents`, `corruptArchives`, `prunedEvents`, `lastError?`). The result schema does not accept
unknown kinds and rejects a page missing `staleCursor` or `retentionDays`; unknown additional fields
remain forward-compatible, matching the rest of the protocol.

### Cursor and ordering

- Events are ordered by `(at, id)` ascending in a lazily built sorted view; a page scans that view
  backwards, so it is newest-first even when a legacy line was appended out of order.
- The cursor is an anchor, not an offset. The next page continues strictly older than `(at, id)`, so an
  event appended between pages cannot shift the window and duplicate or skip an entry. A unit test
  appends a newer event between two pages and asserts the second page contains neither the new event
  nor a repeat.
- `staleCursor` is true only when the cursor's anchor is absent from the journal **and** the page is
  empty. That happens when retention, applied on load, pruned the anchor and everything older than it.
  The UI shows "reload from newest" instead of silently presenting an empty page as the end.
- A malformed cursor returns `HISTORY_CURSOR_INVALID`; an inverted range that reaches the handler
  returns `HISTORY_FILTER_INVALID`. Through the protocol, the request schema rejects the inverted range
  first with `INVALID_REQUEST`. Both paths are tested.

### Journal schema v2 and new events

Missing `v` means a Milestone 15 v1 line. The reader accepts both and never rewrites a legacy line on
read. New writes are stamped `v: 2`. Added kinds:

| Kind                 | When                                   | Recorded fields                                                                                         |
| -------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `connection.opened`  | a source or target session opens       | connection id, purpose, host, port, database, server version, read-only, TLS-in-use                     |
| `connection.failed`  | a test/open/close fails                | optional connection id, purpose, host, port, database, stage (`test`/`open`/`close`), code, duration    |
| `connection.closed`  | an open session closes                 | connection id, purpose, host, database, session duration                                                |
| `sandbox.reset`      | reset fails or succeeds                | provider, engine, outcome, code on failure, fingerprint on success, duration                            |
| `sandbox.destroyed`  | destroy fails or succeeds              | provider, engine, outcome, code on failure, duration                                                    |
| `sandbox.failed`     | snapshot/provision fails               | provider, engine, stage (`snapshot`/`provision`), data mode, code, duration                             |
| `statement.rejected` | parsing or policy blocks a statement   | SQL fingerprint, SQL length, stage (`parse`/`policy`), code, optional type/risk/category/codes/duration |
| `statement.failed`   | the sandbox rejects or fails execution | SQL fingerprint, SQL length, stage (`policy`/`limit`/`database`/`sandbox`), code, optional fields       |

`sqlFingerprint` is the first 32 hex characters of SHA-256 over the statement text. The text itself is
never placed in a rejected or failed event. Codes and blocker reason codes are truncated and capped
(20 codes, 2,000-character labels), so a hostile statement cannot inflate a journal line past the
existing 128 KiB cap; the size backstop is retested with the new kinds.

### Lifecycle instrumentation

The agent records an event at the operation that actually failed, not in a generic error wrapper:

- `connection.test` failure is a `connection.failed` with stage `test` and no connection id, because no
  session exists. The password is never passed to the event builder.
- `connection.open` records `connection.opened` on success (after the read-only check) and
  `connection.failed` with stage `open` on failure. A journal write failure is returned as a warning on
  the successful result; it does not turn a successful open into an error.
- `connection.close` records `connection.closed` only after the close succeeds; a close failure is a
  `connection.failed` with stage `close`.
- `sandbox.create` records `sandbox.failed` at stage `snapshot` when the snapshot or limit validation
  fails before provisioning, and stage `provision` when the provider fails.
- `sandbox.reset` records `sandbox.reset` with outcome `ok` after re-provisioning, and outcome `failed`
  for a close or re-provision failure. `sandbox.destroy` records `sandbox.destroyed` with the same
  outcome split. A failed lifecycle event does not replace the error the caller sees.
- `sandbox.execute` records `statement.rejected` for a parse error, a policy refusal, a
  multiple-statement request, and an explicit-run requirement; it records `statement.failed` when the
  sandbox execution throws. `statement.executed` retains its Milestone 15 behaviour (SQL text included).

Every new write goes through the existing `HistoryLog.record` queue: fsync, line and file caps,
retention, corruption archiving, and the non-fatal warning path are unchanged.

### Promotion Status, read-only

The History detail offers "Check promotion status" when an event has a `planId`. The host calls
`promotion.status` with the plan id only — no target connection — and posts the exact result to the
webview. The controller does not apply, retry, or infer anything. Consequences:

- A committed/aborted entry is shown with its recorded fields and `resolvedAgainstTarget: false`.
- An `unknown` entry stays `unknown`. With no target connection supplied, the agent cannot re-confirm a
  transaction, so the view shows a reconciliation warning: do not replay; the commit may have succeeded.
- `not-found` is shown as such. The lookup is idempotent: an end-to-end test reads the ledger file
  before and after two status calls and asserts it is byte-identical, the target rows are unchanged, and
  no second `plan.applied` event appeared.
- The existing `promotion.status` capability to resolve an unknown entry against the target's
  transaction log is not removed; it remains an explicit call with a target connection, and is covered
  by the Milestone 14 test. The webview path deliberately does not use it.

### Extension and webview

- New webview → host messages: `historyList` (bounded, strict, no path), `exportHistory` (no fields),
  and `promotionStatus` (plan id only). A path field, an unknown field, an out-of-range limit, an
  oversized cursor, an unknown kind, or an inverted range is rejected by `webviewMessageSchema`.
- New host → webview messages: `historyPage` (echoes the request cursor so the UI can tell an append
  from a refresh), `historyError`, and `promotionStatus`.
- `history.export` is invoked by the existing export path, which opens the extension host's save dialog.
  The webview never chooses a destination. The Export button posts `exportHistory` and nothing else.
- The History card shows event totals, retention, the image setting, the newest timestamp, journal
  warnings, five filters (kind, from, to, context, plan), Apply/Refresh/Reset/Export actions, a
  newest-first list, "Load older events" while `hasMore`, empty/loading/error/stale states, and a detail
  panel. An "Apply filters before loading older events" guard prevents mixing a stale cursor with new
  filters.
- All untrusted event content is rendered through `textContent`. Statement text is shown in a `<pre>`
  only for `statement.executed`, truncated at 4,000 characters, with a warning that it may contain
  literals. Rejected/failed events state that SQL text is not recorded. Detail values are truncated.
- The Promotion Status card renders the ledger's fields directly (status, xid, target identity, sandbox,
  timestamps, error code, change summary) and shows the reconciliation block only for `unknown`.
- The CSP is unchanged: `default-src 'none'`, nonce-based script, extension-host styles and images only.

## What is and is not recorded

Newly recorded: connection test/open/close outcomes, sandbox reset/destroy/failure, and statements that
were refused or failed (fingerprint, length, stage, code, bounded codes — not text). Existing events are
unchanged.

Still not recorded:

- **Row values** by default. `sequelflow.history.storeImages` remains opt-in with the 64 KiB
  per-statement budget and an omission reason.
- **Parameter values**, passwords, or connection strings, in any mode. Connection events store host,
  port, database, purpose and ids; a driver error message is never journaled, only its code.
- **The SQL text of a rejected or failed statement.** This is deliberate: a refused statement can be an
  attempted destructive operation, and the journal should not become a copy of every rejected query.
  The fingerprint lets an operator correlate repeated attempts.
- **UI-only actions** (analysis keystrokes, selection changes) and statements that never reached the
  agent. The history is an agent-side audit trail, not a UI activity log.
- **Anything about another machine.** The journal and ledger are local files.

## Proof

`npm run check` passed: `tsc --noEmit`, ESLint, Prettier, **19 test files, 237 passed, 1 skipped**
(native conformance), and the production build.

New `test/webview-protocol.test.ts` (10 tests):

1. a bounded `historyList` with every filter validates;
2. limit 101, limit 0, a 513-character cursor, and an empty kind list are rejected;
3. an unknown kind, a malformed day, and an inverted range are rejected;
4. `historyList`/`exportHistory` reject a webview-supplied path and any unknown field;
5. `promotionStatus` requires a plan id and rejects a `retry` field;
6. the webview kind list equals the agent's declared kinds;
7. a complete `history.list` page validates and unknown extra fields remain allowed;
8. a page missing `staleCursor` or `retentionDays` is rejected;
9. an undeclared event kind is rejected;
10. unbounded/malformed `history.list` params are rejected by the protocol schema.

`test/history.test.ts` grew to 24 tests. New coverage:

- v1 legacy lines are read as version 1 without being rewritten; new events carry `v: 2`;
- the eight new lifecycle/statement builders serialize under the v2 envelope;
- rejected and failed statements contain a 32-hex fingerprint and length but neither the secret text
  nor a table name; reason codes and labels are bounded;
- `history.list` returns an empty page for a missing journal; newest-first pages with a stable cursor;
  no duplicate/skip when a newer event arrives between pages; timestamp ties broken by id; out-of-order
  appends ordered by timestamp; `staleCursor` after retention removes the anchor; kind/date/context/plan
  filters; a 100-event page cap; malformed cursor and inverted range errors;
- the size backstop still trims new event kinds and the file stays under the cap.

`test/agent-e2e.test.ts` grew from 10 to 19 protocol-level tests. New coverage against PGlite:

- `history.list` pages a full sandbox → execute → plan → apply run, includes `connection.opened`,
  `connection.closed`, `sandbox.destroyed`, and the plan events, is newest-first, and stamps `v: 2`;
- policy-refused, parse-failed, and database-failed statements produce `statement.rejected` (stages
  `policy`/`parse`, codes `POLICY_BLOCKED`/`PARSE_FAILED`) and `statement.failed` (stage `database`)
  with a fingerprint and no statement text;
- a snapshot failure is `sandbox.failed` at stage `snapshot` with the data mode;
- simulated close failures produce failed `sandbox.reset` and `sandbox.destroyed` events and still
  reject the call;
- a failed `connection.test` journals no password;
- an unwritable journal returns a warning on a successful `connection.open`, and the page reports a
  dropped event and a last error instead of failing the open;
- two `promotion.status` calls are identical, do not change the ledger bytes or target rows, and add no
  `plan.applied` event;
- an `unknown` ledger entry stays `unknown`, carries no xid, and explains that it cannot be confirmed;
- an invalid cursor returns `HISTORY_CURSOR_INVALID`, an inverted range is rejected as
  `INVALID_REQUEST`, and the agent still serves the next page.

`npm run verify:vsix` now also pages the packaged journal: it asserts a three-event first page with
`hasMore` and a cursor, newest-first timestamps, no repeated id on the next page, a filtered
`connection.opened` result, and that every returned event carries the v2 envelope. The smoke test
reports `PACKAGED_AGENT_OK … promotion=applied types=ok ipc=ok oversize=ok`.

### Mutation checks

Each mutation was applied, the named test was observed to fail, and the file was restored before the
final gate.

| Mutation                                                     | Failing test                                                            |
| ------------------------------------------------------------ | ----------------------------------------------------------------------- |
| Remove the cursor anchor filter (`isOlderThan`) in `list()`  | 4 pagination tests, including the concurrent-append duplicate/skip test |
| Replace the sorted `(at, id)` view with append order         | "orders by timestamp even when events are appended out of order"        |
| Force `staleCursor` to `false`                               | "reports a stale cursor when retention removed its anchor"              |
| Add `sql: input.sql` to rejected/failed events               | "never stores SQL text for rejected or failed statements"               |
| Make a journal append throw instead of returning a warning   | "does not fail a connection open when the journal cannot be written"    |
| Remove the `droppedEvents` increment on append failure       | same end-to-end test (diagnostics assertion)                            |
| Remove `.strict()` from `exportHistory` (allow a path field) | "rejects a webview-supplied path and any unknown field"                 |

## Residual gaps

- The History view, its filters, detail panel, Export button, and the Promotion Status card have **not**
  been exercised in a real VS Code host. There is no `code` binary here. The exact command for whoever
  has one: `code --extensionDevelopmentPath="$(pwd)"`.
- A page is computed by scanning the already-parsed journal in memory. The file is capped at 64 MiB and
  is parsed once at load, so a page never re-reads it, but a filter that matches nothing still scans
  every retained event. That is acceptable at the current bound and is stated rather than hidden.
- Diagnostics are per agent process and reset on restart. Retention runs when the journal loads, so a
  long-running agent can exceed the retention window until restart; the 64 MiB cap is the session bound.
- One agent process per history file is assumed. A single append is atomic, but concurrent tail repair
  or a retention rewrite from two agents is not locked.
- `promotion.status` from this view intentionally supplies no target connection, so an `unknown` entry
  cannot be re-confirmed from the History card. Confirm it through a separately reviewed call with the
  captured target; the warning says so.
- There is no history deletion or redaction UI. The retention setting prunes by age; removing the files
  is a manual operation documented in `PRIVACY.md`.
- The export remains capped at 50,000 events / 8 MiB with a `truncated` flag; there is no chunked
  export.
- Native PostgreSQL, TLS/SCRAM, a real lost `COMMIT`, the VS Code host, Docker, and the CI runner remain
  NOT TESTED.

### Corrections to earlier documentation

- `docs/SEQUELFLOW-REPORT.txt` said "all eleven commands"; the extension contributes **twelve**. It now
  says twelve, and the report carries a dated status note because its "no review history or audit trail"
  concern was resolved by Milestones 14–16.
- `CHANGELOG.md` said the conformance harness runs "eleven real-SQL checks"; it runs **twelve**. Fixed.
- `docs/STATUS.md` carried a stray `test/history.test.ts | 10` row inside the gate table, left by the
  previous milestone's edit. It was removed from the gate table; the file now appears, with its current
  count, in the test breakdown.

No earlier milestone report was rewritten beyond these factual corrections and annotations.

## Scorecard

| Claim                                                           | Result                                         |
| --------------------------------------------------------------- | ---------------------------------------------- |
| Bounded newest-first `history.list` with a stable cursor        | **PASS** (unit + end-to-end + packaged VSIX)   |
| No duplicate or skipped event when the journal grows mid-page   | **PASS** (unit, mutation-checked)              |
| Explicit stale cursor after retention prunes the anchor         | **PASS** (unit, mutation-checked)              |
| Kind/date/context/plan filters and a 100-event cap              | **PASS** (unit + end-to-end)                   |
| Legacy v1 lines readable; new lines stamped v2                  | **PASS** (unit + end-to-end)                   |
| Connection lifecycle events, no credentials                     | **PASS** (unit + end-to-end)                   |
| Sandbox reset/destroy/failure events                            | **PASS** (end-to-end, simulated close failure) |
| Rejected/failed statements store no SQL text                    | **PASS** (unit + end-to-end, mutation-checked) |
| Journal writes remain non-fatal                                 | **PASS** (end-to-end, mutation-checked)        |
| Read-only promotion status; no ledger or target mutation        | **PASS** (end-to-end)                          |
| Unknown outcome shows reconciliation, never an inferred commit  | **PASS** (end-to-end + view code)              |
| Webview cannot supply an export path or an unbounded request    | **PASS** (`test/webview-protocol.test.ts`)     |
| History view, filters, detail, export and status in a real host | **NOT TESTED** (no `code` binary)              |
| Native PostgreSQL                                               | **NOT TESTED** (no server/`psql`)              |
| Docker sandbox                                                  | **NOT IMPLEMENTED**                            |
| Mutation checks                                                 | **PASS** (seven mutations, recorded above)     |
