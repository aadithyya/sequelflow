# SequelFlow

SequelFlow is a VS Code extension for **safe PostgreSQL experimentation**. It gives you a disposable
local PostgreSQL sandbox, analyzes SQL with the real PostgreSQL parser, captures the row changes your
sandbox statements make, and lets you promote a reviewed subset to a real database.

> **Status: 0.1.0, pre-release.** The build, typecheck, lint, and test suite pass. The extension has
> been exercised inside a real VS Code 1.96.4 Extension Host, against native PostgreSQL 14–18 on hosted
> CI (17.12 locally), and through real lost-`COMMIT` faults. The Docker sandbox provider provisions and
> cleans up a real container in hosted CI. Hosted CI is green; the tag-triggered release workflow has
> not run and no release has been published. See [docs/STATUS.md](docs/STATUS.md) for the verification matrix,
> [docs/MILESTONE-17.md](docs/MILESTONE-17.md) for production-qualification evidence, and
> [docs/LIMITATIONS.md](docs/LIMITATIONS.md) for known gaps. Do not treat this as a general-purpose
> migration tool.

## Why it exists

Changing production PostgreSQL data from a SQL editor is risky: a typo can touch every row, a
`SELECT` can hide a data-modifying CTE, and "I tested it locally" often means testing against a
different schema. SequelFlow makes the experiment disposable and the promotion explicit:

1. Copy the source schema (and optionally data) into a local sandbox.
2. Run one statement at a time in the sandbox, with analysis and policy checks.
3. Review the exact row changes that were captured.
4. Build a promotion plan against a target profile and apply it transactionally.

## Safety model at a glance

- **Real parser.** SQL is parsed with `libpg-query` 18.3.0, the PostgreSQL 18 grammar compiled to
  WebAssembly. SequelFlow does not use regexes or a SQLite stand-in.
- **Fail closed.** Unsupported statement types, unverified functions, unverified operators, oversized
  ASTs, and parse failures are blocked rather than assumed safe.
- **One statement at a time.** Multi-statement batches cannot be executed as a unit. Writes require an
  explicit `Run in Sandbox` confirmation.
- **Separate roles.** Source profiles are forced read-only at the session level. Targets are only used
  by the promotion apply path.
- **Agent-side plans.** A promotion plan is stored in the local agent. Apply accepts only a plan ID, so
  a compromised webview cannot inject arbitrary target SQL. Plans also carry a content digest, a
  15-minute expiry, and a hash of the reviewed target endpoint.
- **Transactional apply.** Promotion runs in a target transaction, locks affected tables in
  deterministic order, re-checks the target schema fingerprint and the before-image of every changed
  row, and rolls back on any mismatch. A `COMMIT` whose outcome cannot be determined is reported as
  unknown and the plan can never be replayed automatically.
- **Bounded capture.** The per-execution change cap is enforced inside the database trigger, not after
  the fact, so a statement cannot accumulate an unbounded audit backlog.
- **Secrets stay out of the UI.** Passwords are stored in VS Code `SecretStorage` and sent only to the
  local agent over its stdin pipe. They are never written to settings, logs, or the webview.
- **Declared sandbox fidelity.** The agent reports which sandbox provider is active and what it does
  and does not reproduce (native server, timeout enforcement, catalog parity, wire protocol). An
  embedded engine is never presented as a native PostgreSQL server. The provider contract and
  conformance suite are described in
  [docs/MILESTONE-2.md](docs/MILESTONE-2.md).

## Requirements

- VS Code 1.90 or newer.
- Node.js 20.11 or newer for development and packaging.
- A PostgreSQL server for the source and/or target profiles. The default sandbox is embedded (PGlite)
  and needs no server. A Docker sandbox is optional: PostgreSQL 17.6 container, Docker daemon, and
  explicit consent (`sequelflow.sandbox.docker.consent`). See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Getting started (development)

```bash
npm ci
npm run build
```

Then start an Extension Development Host (in VS Code: **Run > Start Debugging** with the provided
launch configuration, or run `code --extensionDevelopmentPath=$(pwd)`). The extension contributes a
`SequelFlow: Open Workbench` command and SQL editor actions.

To build an installable package:

```bash
npm run package          # builds production bundles and writes a .vsix
```

Before publishing, replace or confirm the `publisher` in `package.json` (currently `aadithyya`) with
the Marketplace publisher ID you control, and review [docs/STATUS.md](docs/STATUS.md).

## Using the workbench

1. **Add a source profile.** Host, port, database, user, TLS mode, and password. Profiles are tagged
   as `source` or `target`.
2. **Choose a source and create a sandbox.** The sandbox copies the schema, keys, indexes, sequences,
   and constraints. Data is optional: schema only, selected tables, or all tables (with an explicit
   confirmation and row/byte caps).
3. **Open a `.sql` document.** Analysis runs as you type. Diagnostics show the statement category,
   risk, and blockers.
4. **Run one statement.** Reads run immediately; writes require an explicit run. The sandbox executes
   the statement and captures inserted, updated, and deleted rows through audit triggers.
5. **Review captured changes.** The workbench shows the operation, table, row key, and a before/after
   diff per change.
6. **Review a promotion.** Select one or more captured executions, pick a target profile, and generate
   a plan. The plan lists blockers and warnings before anything touches the target, including a
   plan-time coverage check: SequelFlow re-runs a read-only selector derived from each statement and
   reports `missing`/`extra` rows if the target no longer matches the reviewed change set.
7. **Apply.** Applying consumes the plan, advances owned sequences for inserts, and removes the plan so
   it cannot be replayed. Every attempt is recorded in a durable local ledger before the target is
   touched; if the commit outcome is ever unknown, `promotion.status` can confirm it against the
   target's transaction log instead of guessing.
8. **Audit what happened.** Every review step is appended to a local review history: the sandbox that was
   created, each statement that ran with its risk class and change count, connection lifecycle, each
   plan that was built or blocked (with reasons), and each plan that was applied, rejected or expired.
   Statements that were refused or failed are recorded with a fingerprint and stage, not their SQL text.
   Row values are **not** recorded unless you enable `sequelflow.history.storeImages`. Open the
   **Review history** card to filter and page through the journal, inspect one event, export it through
   a save dialog, or check a plan's read-only promotion status. An unknown commit outcome is shown with
   a reconciliation warning; the view never retries or replays a promotion.

## What can be promoted

Promotion is deliberately narrow in this release:

- `INSERT`, `UPDATE`, and `DELETE` against existing tables.
- Writes whose target rows can be identified by a primary key and whose captured changes are complete.
- Plans whose coverage selector selects exactly the planned rows on the target, checked at plan time and
  again inside the apply transaction after locking.
- Columns that are not part of a primary key, unique constraint, or referenced foreign-key key.

A snapshot that hits a row, byte, per-row-byte, or duration limit is reported as `partial` instead of
silently truncating. Promotion from a partial snapshot is allowed only when the coverage check proves the
reviewed statement still affects exactly the captured rows.

Promotion is blocked for schema changes, `MERGE`, data-modifying CTEs, statements that write through
more than one mutation, function calls with unverified side effects, destructive operations, cascading
deletes, row-level security, user rewrite rules, triggers, and truncated or oversized change sets.

## Architecture

```
VS Code extension host
  └─ controller / webview / SecretStorage profiles
       │  NDJSON over stdio, versioned Zod protocol (v1)
       ▼
  local agent child process (Node, spawned with ELECTRON_RUN_AS_NODE)
       ├─ pg source/target sessions (source forced read-only)
       ├─ libpg-query parser + policy engine
       ├─ snapshot + introspection
       └─ sandbox provider (default: worker thread running PGlite)
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the module map, protocol, and data flow.

## Scripts

| Script                 | Purpose                               |
| ---------------------- | ------------------------------------- |
| `npm run build`        | Development bundles in `dist/`        |
| `npm run build:prod`   | Minified production bundles           |
| `npm run typecheck`    | `tsc --noEmit`                        |
| `npm run lint`         | ESLint                                |
| `npm run format:check` | Prettier check                        |
| `npm test`             | Vitest suite                          |
| `npm run test:native`  | Provider conformance, incl. native DB |
| `npm run check`        | Typecheck, lint, format, tests, build |
| `npm run package`      | Production build + `vsce package`     |
| `npm run verify:vsix`  | Smoke-test the packaged VSIX agent    |
| `npm run audit`        | `npm audit --omit=dev`                |

## Security and privacy

Read [SECURITY.md](SECURITY.md), [PRIVACY.md](PRIVACY.md), and
[docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md). Report vulnerabilities privately as described in
SECURITY.md.

The review history is local to your machine at `<globalStorage>/review-history.jsonl` and keeps 90 days
by default (`sequelflow.history.retentionDays`, `0` keeps everything). It records statement text for
statements that executed — which can contain SQL literals — and never parameter values, connection
strings, or credentials. Rejected and failed statements record a SHA-256 fingerprint, length, stage and
codes instead of their SQL. Connection events record the host, port, database and purpose, never a
password. Captured before/after row images are stored only when you opt in with
`sequelflow.history.storeImages`, and are omitted with a recorded reason when a change set exceeds the
per-statement budget. Export writes the journal and ledger to a JSON file you choose; SequelFlow does
not delete history files for you, so remove them from extension storage if you need them gone.

## Limitations

SequelFlow 0.1.0 is intentionally incomplete. The most important limitations:

- The default sandbox is **PGlite** (a single-user WASM build), not a real PostgreSQL server. Some
  server features, extensions, roles, and concurrency behavior differ.
- A **Docker PostgreSQL sandbox** provider is implemented and opt-in. It requires a Docker daemon,
  an explicit consent setting, and a pinned image; real provisioning and cleanup passed in hosted CI,
  but were not executed locally (no daemon on this machine). Docker is not a hard security boundary
  against a hostile Docker administrator.
- An experimental native PostgreSQL provider exists but is **not exposed** through the extension. The
  native _conformance_ path is exercised against PostgreSQL in tests, but the extension does not offer
  a native sandbox provider.
- PGlite does not enforce `statement_timeout`; the agent enforces timeouts by terminating the worker.
- Live behavior has been verified against PostgreSQL 17.12 locally and against PostgreSQL 14–18 in
  hosted CI (SCRAM password auth); TLS and other authentication modes remain untested.
- Sequence advancement is not transactional and is not serialized against concurrent `nextval()`
  callers. Gaps are safe, but run promotions while writers that use the sequence are quiescent.
- Schema changes are sandbox-only and cannot be promoted.
- Change capture relies on audit triggers and is limited to row changes; function side effects are not
  captured.
- User-defined `enum`, `domain`, and composite types are recreated, but range/multirange and
  extension-owned types are not; a table that uses a range type is rejected before provisioning.
- Agent responses are validated against a declared shape, not semantically proven; the server-side
  policy, fingerprint, lock, and before-image checks remain authoritative.

Full details: [docs/LIMITATIONS.md](docs/LIMITATIONS.md). The Milestone 1 hardening evidence is in
[docs/MILESTONE-1.md](docs/MILESTONE-1.md); provider fidelity and conformance evidence is in
[docs/MILESTONE-2.md](docs/MILESTONE-2.md); response-contract evidence is in
[docs/MILESTONE-3.md](docs/MILESTONE-3.md); user-defined type fidelity is in
[docs/MILESTONE-4.md](docs/MILESTONE-4.md); typed protocol evidence is in
[docs/MILESTONE-5.md](docs/MILESTONE-5.md); CI native-conformance evidence is in
[docs/MILESTONE-6.md](docs/MILESTONE-6.md); client request-validation evidence is in
[docs/MILESTONE-7.md](docs/MILESTONE-7.md); production-qualification evidence (real VS Code host,
native PostgreSQL, lost `COMMIT`, Docker provider, CI/release, performance) is in
[docs/MILESTONE-17.md](docs/MILESTONE-17.md).

## License

MIT. See [LICENSE](LICENSE).
