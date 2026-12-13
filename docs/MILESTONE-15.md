# Milestone 15 acceptance report

Status: **every review step is now written to a local, append-only review history — the sandbox that was
created, each statement that ran, each plan that was built or blocked, and each plan that was applied,
rejected or expired — with row values off by default, an opt-in image setting, a 90-day retention
policy, and a `SequelFlow: Export Review History` command that writes the journal plus the promotion
ledger as JSON. Native PostgreSQL, the VS Code host, and a shared-state multi-window setup remain NOT
TESTED.**
Date: 2026-12-12.
Scope: turn the Milestone 14 promotion ledger into a review history a reviewer or auditor can read,
without weakening any existing safety guarantee and without turning the extension into a row-value
logger by accident.

This report records what was executed here. The history is a local audit journal, not a compliance
record; the section "What is and is not recorded" is part of the deliverable.

## Environment

- macOS (darwin), Node.js 26.13.1, npm 11.20.0.
- No native PostgreSQL server, `psql`, `pg_isready`, `docker`, or `code` binary.
- Runtime tests use PGlite 0.6.1 (`PostgreSQL 19.0 (PGlite 0.6.1)`).
- Milestone 14 commit: `8cfc509`.

## The gap

Milestone 14 answered one question: "did this promotion commit, and may I retry it?" That record is
deliberately minimal, identifier-only, and never pruned, because deleting an unresolved attempt would
destroy the only evidence of a possibly-committed transaction. It says nothing about the review that
produced the plan: which sandbox was used, what statements ran, what was blocked and why, what expired.
An operator who wants to answer "what did we change last Tuesday?" had to reconstruct it from memory.

The review history fills that gap as a **second, separate** journal. Separating them is what makes the
age-based retention policy safe: pruning must never be able to delete a promotion record whose outcome
is still unknown.

## What changed

### Review history journal (`src/agent/history.ts`)

- Location: `SEQUELFLOW_HISTORY_PATH`, else `review-history.jsonl` beside the promotion ledger
  (`<globalStorage>/review-history.jsonl` in the extension).
- Format: JSON Lines, one event per line, each append `fsync`ed, each line capped at 128 KiB. The
  journal is capped at 64 MiB; reaching the cap trims the oldest events to 75% of that bound instead of
  refusing new work, because history is the disposable record (the ledger is the one that refuses).
- Crash handling: an incomplete final line is truncated before the next append. A line that cannot be
  parsed is treated as damaged evidence: the whole file is renamed to
  `review-history.jsonl.corrupt-<timestamp>` and a fresh journal starts. This is the opposite of the
  ledger's fail-closed behaviour and is deliberate — a damaged audit trail must not stop a reviewer
  from working, and it must not be silently overwritten either.
- Retention: `sequelflow.history.retentionDays` (default **90**, `0` keeps everything). Pruning runs when
  the agent loads the journal, so it happens at agent start rather than mid-session. It rewrites the
  file atomically (temp file, fsync, rename) and reports how many events it removed.
- Best effort by contract: recording an event never fails the operation being audited. A disk error, an
  unserializable event, or an over-size line increments a dropped-event counter and returns a warning
  string that the caller appends to its own `warnings`; the sandbox, execute, plan and apply results are
  never turned into errors by the audit log.

### Events

| Kind                 | When                                          | Recorded fields (default)                                                                                                                                                            |
| -------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sandbox.created`    | after a sandbox is provisioned                | provider kind, engine, server version, sandbox fingerprint, source fingerprint, `partial` + reasons, row count, table count, data mode                                               |
| `statement.executed` | after every statement the sandbox executed    | SQL text (truncated at 16,384 chars with `sqlTruncated`), statement type, risk level, statement family, `readOnly`, change count, `truncated`, `schemaChanged`, `retained`, duration |
| `plan.created`       | an eligible plan was produced                 | plan id, sandbox id, digest, target identity, expiry, insert/update/delete counts, coverage entry count, warning count                                                               |
| `plan.blocked`       | a plan was produced but is ineligible         | the same fields plus up to 20 blocker messages (each truncated at 500 chars) and `blockersTruncated`                                                                                 |
| `plan.applied`       | the target committed                          | plan id, sandbox id, target identity, transaction id, duration, before/after target fingerprints, `ledgerRecorded`, step counts                                                      |
| `plan.rejected`      | apply refused before or without touching rows | plan id, error code, reason (truncated at 2,000 chars), and the sandbox/target identity when the plan is known                                                                       |
| `plan.expired`       | apply refused because the plan expired        | plan id, sandbox id, digest, expiry, target identity                                                                                                                                 |

Every event carries `id`, `kind`, `at`, and the relevant `sandboxId`/`planId`/`executionId`/
`targetIdentity`. All values pass through the existing `JsonSafe` boundary, so a `bigint` in a captured
image cannot make an append throw.

### Privacy defaults and the image setting

- **Row values are not recorded by default.** A `statement.executed` event contains counts, flags and
  the statement text — never a before/after image.
- `sequelflow.history.storeImages` (default **false**) opts in. When enabled, the captured images for
  that execution are serialized and stored only if they fit a 64 KiB budget; a larger set is omitted
  with `imagesOmitted: "over-budget"` and `imagesBytes` recording how large it would have been. The
  reason has to be recorded, not guessed, so the gap is visible in the export.
- Statement text **is** recorded by default, because it is the audit trail. That text can contain
  literals (`update users set name = 'Augusta'`). This is stated in the report, in
  `docs/LIMITATIONS.md`, and in the note written into every export file. Turning it off would leave a
  history of "an update happened", which is not worth exporting; the honest position is to record it and
  say so.
- The export never contains connection strings, passwords, or parameter values. Parameter _values_ are
  not recorded at all, in either mode.

### `history.export`

New protocol method:

- request: `{ limit?: number }` (1–50,000);
- result: `exportedAt`, `retentionDays`, `storeImages`, `totalEvents`, `events[]`, `truncated`,
  `promotions[]`, `diagnostics` (`droppedEvents`, `corruptArchives`, `prunedEvents`, `lastError`).

`promotions` is the Milestone 14 ledger, mapped to the same export document so one file answers both
"what happened" and "did it commit". An unreadable ledger yields an empty `promotions` array rather than
failing the export; the history is still exported. An export is bounded by event count and by 8 MiB and
sets `truncated` when it hits either bound, so exporting a large journal cannot exceed the IPC ceiling.

### Extension wiring

- `AgentClient` passes `SEQUELFLOW_HISTORY_PATH`, `SEQUELFLOW_HISTORY_RETENTION_DAYS`, and
  `SEQUELFLOW_HISTORY_STORE_IMAGES` to the spawned agent; `extension.ts` sets the path under
  `context.globalStorageUri` and forwards both settings.
- New command `sequelflow.exportHistory` — `SequelFlow: Export Review History` — requests
  `history.export`, opens a save dialog (the extension never writes to an implicit path), and writes the
  pretty-printed JSON with a `note` describing what is and is not included. An empty journal reports
  "nothing has been reviewed" instead of writing a file.
- Both settings are read when the agent process starts, so a change shows an information message saying
  it applies after a restart. That is honest about the mechanism rather than silently ignoring the edit.

## What is and is not recorded

Recorded: sandbox creation and its fidelity/partial flags, every statement the sandbox executed, plan
creation, plan blocking with reasons, apply success, apply refusal, plan expiry, and the promotion
ledger entries themselves.

Not recorded, on purpose or by current scope:

- **Row values**, unless `history.storeImages` is on and the images fit the budget. Even then, a large
  change set is recorded as omitted-with-reason.
- **Parameter values** and **connection strings/credentials**, in any mode.
- **Statements that did not execute.** A statement refused by the policy engine, or one that failed
  inside the sandbox, has no `statement.executed` event; only statements that ran and returned a result
  are journaled. The refusal or error is still reported to the user, but it is not in the journal.
  Adding it would be a new event kind (an additive protocol change) and is listed as a residual gap
  rather than quietly claimed.
- **Connection open/close/test**, `sandbox.destroy`, `sandbox.reset`, schema refreshes, and UI-only
  actions such as analysis keystrokes and replay cancellation.
- **Anything about another machine.** The journal is local to the agent's machine.

## Proof

`npm run check` passed: `tsc --noEmit`, ESLint, Prettier, **18 test files, 204 passed, 1 skipped**
(native conformance), and the production build.

New `test/history.test.ts` (10 tests):

1. events persist and read back in order across a new `HistoryLog` instance;
2. no row values are written unless images are enabled, and an enabled log does contain them;
3. oversized images are omitted with `imagesOmitted: "over-budget"` instead of being written;
4. events older than the retention window are pruned, newer ones kept, and the file itself shrinks;
5. retention `0` keeps an old event and reports `retentionDays: 0`;
6. a corrupt journal is archived as evidence, work continues, and `corruptArchives` counts it;
7. a corrupt journal is loaded exactly once when reads and writes race (one archive, not two);
8. a torn final append is repaired and later events still append;
9. an unwritable journal makes `record` return a warning and increments `droppedEvents` instead of
   throwing;
10. an export is bounded by count, reports `totalEvents`, and sets `truncated`.

`test/agent-e2e.test.ts` gained four protocol-level tests against PGlite:

- a full sandbox → execute → plan → apply run produces the events in lifecycle order, no image and no
  row value appears in the default export, and the promotion appears in `promotions` as `committed`;
- with `historyStoreImages: true`, the same run stores the images;
- an apply of an unknown plan is recorded with `plan.rejected`/`PLAN_NOT_FOUND`, an expired plan with
  `plan.expired`, the target keeps its original rows, and `promotion.status` still reports `not-found`;
- an ineligible plan is recorded as `plan.blocked` with its blocker messages.

`npm run verify:vsix` drives the packaged production agent with an explicit, not-yet-existing nested
history path and asserts that `sandbox.created`, `statement.executed`, `plan.created` and `plan.applied`
are present, that the promotion ledger is exported alongside them, and that **no** event carries an
`images`/`imagesBytes` field at the default settings.

### Mutation checks

Each mutation was applied, the named test was observed to fail, and the code was restored before the
final gate.

- Dropping the `storeImages` guard in `statementExecutedEvent` made the "records no row values unless
  images are enabled" test fail.
- Removing the retention filter in `load()` made the "prunes events older than the retention window" test
  fail.
- Making every plan event `plan.created` (never `plan.blocked`) made the end-to-end "records a blocked
  plan with its reasons" test fail.
- Removing the pre-target `recordApplyFailure` call made the end-to-end "records a refused apply and an
  expired plan" test fail.
- Replacing the shared in-flight load with a direct `load()` call made the "loads a corrupt journal once
  when reads and writes race" test fail (the second caller tried to archive the already-moved file).

## Residual gaps

- Retention is applied when the journal is loaded (agent start). A long-running agent keeps events past
  the window until it restarts; the 64 MiB size backstop is what bounds that session. Both facts are
  documented rather than implied.
- Diagnostics (`droppedEvents`, `corruptArchives`, `prunedEvents`) are per process. They are accurate for
  the running agent and reset when it restarts; the archive files themselves remain on disk.
- One agent process per history file is assumed. A single `O_APPEND` write of one line is atomic, so two
  agents will not interleave lines, but concurrent tail repair or a concurrent retention rewrite is not
  locked. Do not open the same window's storage from two agents while both are active.
- The history is not shown in the webview. It is available on the agent protocol and through the export
  command; a history panel is future work. (Superseded by Milestone 16, which added the History view,
  filters, paging, detail, and the read-only Promotion Status card.)
- Statements that do not execute (policy-refused or failed) are not journaled (see "What is and is not
  recorded").
- The export is capped at 50,000 events / 8 MiB and flags `truncated`; there is no chunked export yet.
- The command, the save dialog, and the settings notice have **not** been exercised in a VS Code host
  here: no `code` binary is available. The command is wired and typechecked, and its agent method is
  proven end to end.
- Native PostgreSQL, TLS/SCRAM, the VS Code host, Docker, and the CI runner remain NOT TESTED.

### Correction to earlier documentation

`docs/LIMITATIONS.md` stated that "the extension does not persist a review history or an audit log".
That was accurate through Milestone 14 and is false as of this milestone; the line has been replaced in
place. No earlier milestone report is being rewritten beyond that factual sentence.

## Scorecard

| Claim                                                          | Result                                   |
| -------------------------------------------------------------- | ---------------------------------------- |
| Sandbox creation is journaled with engine and partial flags    | **PASS** (`test/agent-e2e.test.ts`)      |
| Each executed statement is journaled with text, risk, counts   | **PASS**                                 |
| Plans are journaled as created or blocked, with reasons        | **PASS**                                 |
| Apply success, refusal and expiry are journaled                | **PASS**                                 |
| Promotion ledger records appear in the export                  | **PASS**                                 |
| No row values by default                                       | **PASS** (unit, e2e, packaged VSIX)      |
| Opt-in images are stored, oversized images omitted with reason | **PASS** (`test/history.test.ts`)        |
| 90-day retention default, `0` disables, pruning is durable     | **PASS**                                 |
| Corrupt history never blocks a review and is preserved         | **PASS**                                 |
| Damaged history is loaded once under concurrent access         | **PASS**                                 |
| History failure never fails sandbox/execute/plan/apply         | **PASS**                                 |
| Packaged agent exports the history                             | **PASS** (`npm run verify:vsix`)         |
| Export command, save dialog and settings notice in a real host | **NOT TESTED** (no `code` binary)        |
| History panel in the webview                                   | **NOT IMPLEMENTED** at M15; added in M16 |
| Mutation checks                                                | **PASS** (recorded above)                |
