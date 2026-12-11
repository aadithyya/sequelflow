# Milestone 12 acceptance report

Status: **change capture is now bounded by bytes as well as by record count, inside the capture
trigger. A wide mutation is truncated and blocked from promotion instead of producing a multi-megabyte
reply. The 16 MiB IPC backstop still applies when a caller raises both byte limits to their ceilings.
Native PostgreSQL and the VS Code runtime remain NOT TESTED.**
Date: 2026-12-11.
Scope: close the Milestone 11 residual gap that a single captured change set was materialized before
the IPC encoder measured it, so the 16 MiB cap protected the channel but not process memory.

This report records what was executed. It does not claim that native PostgreSQL was run, that the VS
Code webview was exercised, or that a mutation reply can never exceed 16 MiB under any configuration.

## Environment

- macOS (darwin), Node.js 26.13.1, npm 11.20.0.
- No native PostgreSQL server, `psql`, `pg_isready`, `docker`, or `code` binary.
- Runtime tests use PGlite 0.6.1 (`PostgreSQL 19.0 (PGlite 0.6.1)`).
- Repository state: no commits; all files are working-tree files.

## The gap

Milestone 11 proved that a genuine result above the 16 MiB IPC cap becomes one small
`MESSAGE_TOO_LARGE` reply at the process boundary. It also documented the residual gap honestly: the
cap was a delivery backstop, not a memory bound.

- `maxResultBytes` bounded only `rows` (default 5 MiB, protocol ceiling 12 MiB).
- Change records were bounded by `maxChangeRecords` (a count, default 5,000), never by bytes.
- Each change carries full `before` and `after` images, so 20 rows x 1 MB produced a genuine
  20,005,967-byte result.
- That result was assembled in the agent, then rejected by `encodeLine`. The sandbox mutation had
  committed, but the caller never received the execution id, so the change set could not be planned or
  promoted.

A count cap cannot bound memory when a single row can hold megabytes. The fix had to count bytes where
the rows are recorded, not where the reply is encoded.

## What changed

### A byte budget in the provider limits

- `SandboxLimits.maxChangeBytes` (new): default **5 MiB**, validated to 1 KiB–12 MiB.
- `sandboxLimitsSchema` accepts `maxChangeBytes` with the same 1 KiB–12 MiB range, so the protocol and
  the sandbox agree and the request schema is not narrower than the implementation.
- The default is deliberately equal to `maxResultBytes`: rows plus change records plus the envelope stay
  under the 16 MiB IPC cap for a caller that leaves the defaults alone.

### Enforcement where rows are recorded

`sequelflow_internal.change_set_state` gained a `change_bytes` counter, and the capture trigger now
accounts for the payload in the same atomic upsert that counts records:

```
v_bytes := 256
  + octet_length(coalesce(old_row::text, ''))
  + octet_length(coalesce(new_row::text, ''))
  + octet_length(old_pk::text)
  + octet_length(new_pk::text);
```

- `old_row`/`new_row` are now built before the counter, because the counter needs them.
- The single `INSERT ... ON CONFLICT DO UPDATE ... RETURNING change_count, change_bytes` increments both
  counters and returns them.
- If either cap is crossed, the set is marked `truncated`, the transaction-local
  `sequelflow.change_set_truncated` flag is set, and the trigger returns without inserting the record.
  Later rows short-circuit at the flag, so a wide mutation does not keep paying counter cost.
- The row that crosses the budget is counted but not stored. That preserves the existing invariant that
  a mismatch between the counter and the stored rows marks the set incomplete.
- `configureTransaction` sets `sequelflow.max_change_bytes` alongside `sequelflow.max_change_records`;
  the trigger falls back to 5 MiB if the setting is absent.

`installChangeCapture` also runs `ALTER TABLE ... ADD COLUMN IF NOT EXISTS change_bytes bigint NOT NULL
DEFAULT 0` after the `CREATE TABLE IF NOT EXISTS`, so a sandbox whose audit table predates this
milestone still gets the column.

### Reading the counter

`readChanges` now:

- reads `change_count`, `change_bytes`, and `truncated` from the state table,
- reports why the set is incomplete (`truncatedBy: 'records' | 'bytes' | undefined`), so the warning
  names the limit that was hit,
- re-applies the byte budget while assembling records as a redundant guard against a stale or buggy
  capture function. This layer is normally unobservable because the trigger already enforces the same
  budget; that is intentional defence in depth, not dead code with a separate behavior contract.

The user-visible warning is now one of:

- `Only the first N changed rows are shown. Promotion is disabled for this change set.`
- `The captured change set exceeded the N-byte change limit. Promotion is disabled for this change set.`
- `The captured change set is incomplete. Promotion is disabled for this change set.`

### Tests

- `test/hardening.test.ts`, `enforces the change byte budget inside the capture trigger`: 20 rows x
  1 MB inserted at a 16 KiB budget returns a normal result, `changesTruncated === true`, fewer than 20
  records, and a warning that names the byte limit. The audit table is empty afterwards, as before.
- `test/hardening.test.ts`, `stops recording inside the capture trigger once the byte budget is spent`:
  drives the trigger directly inside one transaction so the audit table is still intact when inspected.
  It asserts the set is truncated, the stored record count is less than the affected row count, the
  counter equals stored records + the crossing record, and the counter itself exceeds the budget.
- `test/ipc-response-limit.test.ts` is now two tests:
  1. at **default** limits, 20 x 1 MB insert is bounded: the reply is a normal result, marked
     truncated, smaller than the IPC cap, and the mutation still took effect;
  2. at **explicit ceilings** (12 MiB rows + 12 MiB changes), an `INSERT ... RETURNING` of 11 x 1 MB
     still produces a genuine ~22 MB reply, which becomes one small `MESSAGE_TOO_LARGE` reply. No
     written line exceeds 16 MiB, the mutation persists, the process keeps serving, and a second
     over-cap result is rejected the same way.
- `scripts/verify-vsix.mjs` proves both paths through the packaged bundle: the default-limits mutation is
  bounded and its plan is blocked as ineligible, then the explicit-ceiling mutation is rejected with
  `MESSAGE_TOO_LARGE` and the sandbox still holds 31 rows.

### Mutation checks

The new tests were mutation-checked against `src/agent/sandbox/sandbox-database.ts`:

| Change to the source                                 | Result                                  |
| ---------------------------------------------------- | --------------------------------------- |
| Remove the trigger byte check only                   | Trigger-level test **fails** (caught)   |
| Remove the assembly byte guard only                  | Tests still pass (trigger already caps) |
| Remove both the trigger check and the assembly guard | Byte-budget test **fails** (caught)     |

The second row is the honest reading of the design: the trigger is the enforcement point, and the
assembly guard is redundant defence in depth. It is not claimed that the assembly guard is independently
observable while the trigger is correct.

## Evidence

Commands were run from the repository root with Node on `PATH`:

- `npx tsc --noEmit` — **PASS**, no errors.
- `npm run lint` — **PASS**, no errors or warnings.
- `npx prettier --check .` — **PASS**.
- `npm run check` — **PASS**, 15 files, 168 passed, 1 skipped (the native provider run), build OK.
- `npm run package` — **PASS**, 396 files.
- `npm run verify:vsix` — **PASS**:
  `PACKAGED_AGENT_OK agent=0.1.0 vsix=sequelflow-0.1.0.vsix promotion=applied types=ok ipc=ok oversize=ok`.
- `npm audit --omit=dev` — **PASS**, 0 vulnerabilities.

Artifact: `sequelflow-0.1.0.vsix`, 8,656,187 bytes, SHA-256
`fadfa4a1b9bd211ea55e1079b1147e6eab4d68b6bb797ccba39f5933ace213a3`.

## Honest scorecard

| Area                                                                   | Result                                   |
| ---------------------------------------------------------------------- | ---------------------------------------- |
| Change capture is bounded by bytes inside the trigger                  | **PASS** (unit)                          |
| A wide mutation no longer produces an over-cap reply at default limits | **PASS** (process)                       |
| A wide mutation is marked truncated and blocked from promotion         | **PASS** (package)                       |
| The audit table stays bounded within the same transaction              | **PASS** (unit)                          |
| Reaching the 16 MiB backstop still works at explicit limits            | **PASS** (both)                          |
| Mutation check: trigger check removal is caught                        | **PASS**                                 |
| Mutation check: assembly guard removal is caught                       | **NOT OBSERVABLE** (redundant by design) |
| Native PostgreSQL sandbox execution                                    | **NOT TESTED**                           |
| VS Code activation, webview, and `SecretStorage` runtime               | **NOT TESTED**                           |
| Docker sandbox                                                         | **NOT IMPLEMENTED**                      |

## Residual gaps

- **Rows and change records are capped independently.** Each may be 12 MiB at the protocol ceiling, so a
  caller that raises both can still produce a reply above 16 MiB. That case is handled by the IPC
  backstop rather than by a composed limit. A composed total (rows + changes <= 16 MiB) would need a
  cross-field protocol rule and is not implemented.
- **The trigger builds one row image before it can measure it.** A TOASTed value is detoasted to compute
  `octet_length(...::text)`, so peak transient memory is the budget plus the image of the row being
  processed. The set is bounded; a single row is bounded only by PostgreSQL's own value limits.
- **The byte estimate is an approximation of the reply.** It counts the two row images, both primary-key
  objects, and a 256-byte envelope. The assembled record additionally carries ids, table/schema names,
  `changedColumns`, and a timestamp. The assembly guard covers the difference, so a set near the budget
  can be one or two records smaller than the counter suggests.
- **A truncated change set is not promotable.** A user who updates a very wide set must split the
  statement or narrow the affected columns. This matches the existing record-count behavior and is
  fail-closed, but it is a real usability limit.
- **Native PostgreSQL is still unverified here.** The trigger is plain PL/pgSQL, so no PGlite-specific
  behavior is relied on, but that has not been executed against a native server.

## Next milestone candidates

1. Add a composed response budget (rows + changes) so the protocol cannot express a request that
   necessarily exceeds 16 MiB.
2. Exercise the extension, webview, and `SecretStorage` in a VS Code Extension Development Host.
3. Execute the CI native-conformance job on a real runner, now including the byte-budget probe.
