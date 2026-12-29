# Architecture

SequelFlow is split into an extension host UI, a local agent process, and an embedded sandbox. The
split exists so that database credentials and SQL execution never live in the webview, and so that a
runaway sandbox query can be terminated without taking down the editor.

## Process and module map

```
VS Code extension host (Node)
  src/extension/extension.ts        activation, command registration, lifecycle
  src/extension/controller.ts       workflow orchestration, diagnostics, webview state
  src/extension/agent-client.ts     spawns the agent, NDJSON request/response, timeouts
  src/extension/profile-store.ts    profile metadata + SecretStorage passwords
  src/webview/main.ts               webview UI (no Node access)
  src/protocol/webview.ts           webview <-> extension message schema
  src/core/sql/parser.ts            libpg-query adapter (PostgreSQL 18 grammar, WASM)
  src/core/policy/analyze.ts        fail-closed policy engine

Local agent child process (Node, ELECTRON_RUN_AS_NODE)
  src/agent/main.ts                 stdin/stdout NDJSON loop
  src/agent/agent-server.ts         method dispatch, sandbox/plan registries
  src/agent/connections.ts          source/target sessions (pg), source is read-only
  src/agent/postgres/*              executor abstraction, pg + PGlite executors, introspection
  src/agent/sandbox/snapshot.ts     schema/data snapshot generation
  src/agent/sandbox/provider.ts     provider/session contract, default PGlite worker provider
  src/agent/sandbox/session-provider.ts  shared session provider over any SqlExecutor
  src/agent/sandbox/native-provider.ts   experimental native PostgreSQL provider + preflight
  src/agent/sandbox/conformance.ts  provider-agnostic conformance harness
  src/agent/postgres/column-types.ts         declared type -> concrete base (capture decisions)
  src/agent/sandbox/sandbox-worker-client.ts  worker lifecycle, timeout, cancellation
  src/agent/promotion/plan.ts       eligibility, ordering, SQL step generation
  src/agent/promotion/coverage.ts   statement retention, selector derivation, coverage checks
  src/agent/promotion/apply.ts      transactional, re-verified apply
  src/agent/promotion/ledger.ts     durable attempt ledger, transaction-outcome resolution
  src/agent/history.ts              review-history journal, retention pruning, export
  src/protocol/agent.ts             versioned Zod IPC schemas, provider descriptor
  src/protocol/lines.ts             bounded line reader + bounded message encoder

Sandbox worker thread
  src/agent/sandbox/sandbox-worker.ts        PGlite lifecycle + execution
  src/agent/sandbox/sandbox-database.ts      snapshot install, exact change capture, limits
  src/agent/sandbox/worker-protocol.ts       parent <-> worker message schema
```

## Protocol

The extension host and agent speak newline-delimited JSON over the agent process's stdin/stdout.
Every request is `{ v: 1, id, method, params }`; every response is `{ v: 1, id, type: 'response',
ok, result | error }`. `src/protocol/agent.ts` defines Zod schemas for the envelope, each method's
params, and each method's successful result. The agent validates the envelope and params; the
extension client validates the envelope and then the result against the method contract before
resolving it. A mismatched result rejects with `INVALID_RESPONSE` instead of being cast and rendered by
the webview. Result schemas accept unknown extra fields, except the strict provider descriptor, so an
additive agent change stays forward-compatible. A 16 MiB cap is enforced on every line at **both** ends
by a shared `BoundedLineReader` (`src/protocol/lines.ts`): an oversized line is dropped after one
overflow error instead of being buffered, the client treats an oversized agent line as a protocol
violation and stops the agent, and the agent refuses to write a response over the cap.

The same schema map types the TypeScript boundary. `MethodName` is `keyof` the result map,
`MethodResult<M>` and `MethodParams<M>` are inferred from the schemas, and `methodSchemas` is declared
with `satisfies Record<MethodName, z.ZodTypeAny>` so a method cannot have a request contract without a
result contract (or the reverse). `AgentClient.request` and `send` are overloaded: a known method and its
params produce that method's validated result type, and an untyped overload remains for unknown methods.
The controller's request wrapper is generic over `MethodName`, so no call site casts a result.

At runtime the client also validates outgoing params with `validateMethodParams` before writing to the
agent, rejecting a mismatch with `INVALID_REQUEST` without echoing param values. The agent still
re-validates every request; client validation is an early, local failure, not the authority.

Methods (protocol v1):

| Method                                                  | Purpose                                                       |
| ------------------------------------------------------- | ------------------------------------------------------------- |
| `hello`                                                 | Version/feature handshake                                     |
| `connection.test`                                       | Validate a profile                                            |
| `connection.open` / `connection.close`                  | Open a source or target session                               |
| `schema.introspect`                                     | Return tables, constraints, indexes, sequences, fingerprint   |
| `sandbox.create`                                        | Snapshot the source and provision a sandbox                   |
| `sandbox.execute`                                       | Analyze, policy-check, execute one statement, capture changes |
| `sandbox.refresh` / `sandbox.reset` / `sandbox.destroy` | Sandbox lifecycle                                             |
| `promotion.plan`                                        | Build and store a plan from selected executions               |
| `promotion.apply`                                       | Apply a stored plan by ID                                     |
| `promotion.status`                                      | Resolve a recorded attempt, optionally via the target xid     |
| `history.list`                                          | Bounded, newest-first page of the review history              |
| `history.export`                                        | Return the review history and the promotion ledger as JSON    |
| `cancel`                                                | Cancel the in-flight sandbox execution                        |
| `shutdown`                                              | Dispose sessions and sandboxes                                |

The worker uses a second, private message protocol over `worker_threads`; it is not exposed to the
extension host.

## Sandbox providers

The agent creates sandboxes through `SandboxProvider`, not through the worker client directly.

- `PgliteSandboxProvider` is the default. It provisions one PGlite instance in a worker thread and
  wraps `SandboxWorkerClient`.
- `SessionSandboxProvider` provisions `SandboxDatabase` over any `SqlExecutor`. It exists so the
  embedded engine and an experimental native engine share the same snapshot, capture, and limit code.
- `NativeSandboxProvider` is **not exposed by the extension**. It connects with `PgExecutor` and fails
  closed unless the database is empty, named with the `sequelflow_sandbox_` prefix, writable, not a
  PGlite endpoint, and grants `CREATE` on the database and `public`. It is used by the native
  conformance and integration tests against a disposable server.
- `DockerPostgresSandboxProvider` runs a real PostgreSQL container. It is selected explicitly with
  `SEQUELFLOW_SANDBOX_PROVIDER=docker` (the `sequelflow.sandbox.provider` setting) and fails closed
  unless `SEQUELFLOW_DOCKER_CONSENT=1` (`sequelflow.sandbox.docker.consent`) is set. The image must be
  pinned by `@sha256:` digest. The container is non-privileged: `--cap-drop ALL`,
  `no-new-privileges`, read-only root, non-root user, an isolated network, a loopback-only random host
  port, and CPU, memory/swap, PID and storage limits. PGDATA and the runtime/socket directories are
  size-limited tmpfs mounts owned by the non-root container user (70:70 on the pinned Alpine image),
  so the root filesystem stays read-only and no host volume is created. Credentials are passed in a
  mode-0600 temporary env file, never argv or a shell string. The container, its tmpfs data, the
  network and the credential directory are removed on failure and on close. A Docker failure is never
  replaced by PGlite.

`hello` and `sandbox.create` include a descriptor that declares the engine, reported server version,
isolation model, and fidelity (`nativeServer`, timeout enforcement, catalog parity, wire protocol, and
known gaps). `hello.features.dockerSandbox` is true only when the active provider is the Docker
provider. The descriptor has a protocol schema and is validated as part of the `hello` response
contract; it is informational and does not grant privileges. `src/agent/sandbox/conformance.ts` runs the
same twelve checks through any provider, including exact `bigint`/`numeric` scalar and array capture.

## Data flow

### Sandbox creation

1. The agent opens the source connection and forces `default_transaction_read_only = on`.
1. `introspectSchema` reads catalogs and computes a versioned (`v: 4`) schema fingerprint covering
   tables, columns, constraints, indexes, triggers (by function identity), rules, RLS policies,
   relations, sequences, functions, user-defined types (enum labels, domain base/constraints, composite
   attributes), extensions, and other safety-relevant objects.
1. `buildSnapshot` reads schema, rows, and sequence state in one `REPEATABLE READ, READ ONLY`
   transaction. Data is streamed with a cursor in batches under row, total-byte, per-row-byte, and
   duration limits. The artifact records those limits, its consistency mode, and `partial` plus the
   reasons when a limit stopped the copy. A partial artifact is still provisioned, but its data is
   visibly incomplete.
1. It emits ordered DDL (`preDataSql`), bounded `INSERT`s (`data`), post-data DDL (`postDataSql`), and
   sequence resets. `preDataSql` creates user-defined enum/domain/composite types in dependency order
   before tables; range and multirange types are rejected before provisioning.
1. The provider starts a PGlite instance (default) or a session executor, applies the DDL/data,
   installs audit triggers, and reports the resulting fingerprint and server version. The extension
   compares the fingerprint with the source fingerprint.

### Statement execution

1. The extension sends exactly one statement. The agent re-parses and re-applies policy; the UI
   decision is never trusted on its own.
1. Reads execute in a transaction with a result cursor and row/byte caps.
1. Writes require `explicitRun: true`. The worker runs the statement inside a transaction, reads the
   audit-trigger change log, and returns row changes plus warnings. The record-count and byte caps are
   enforced inside the trigger, which stops recording and marks the set truncated; a truncated set is
   flagged and cannot be promoted. A redundant assembly-side budget bounds what the agent retains.
1. Captured executions are retained in agent memory up to 100 executions / 50,000 changes. A change set
   that was truncated by either cap is returned but not retained for promotion.

### Promotion

1. `promotion.plan` validates every selected execution, checks source/target fingerprint equality,
   rejects key/foreign-key-column changes, cascading deletes, RLS, rules, triggers, duplicate row
   changes, unsafe sequences, and unsupported shapes. For each execution it derives a read-only
   coverage selector from the retained AST (or treats literal `INSERT ... VALUES` rows as their own
   coverage), runs the selector through the policy engine, and executes it read-only against the target.
   A mismatch becomes a blocker with `missing`/`extra` counts. It produces an ordered set of
   `DELETE` → `UPDATE` → `INSERT` steps, computes a digest (including the coverage requirements), sets a
   15-minute expiry, binds the plan to the target endpoint identity, and stores the plan in the agent.
1. `promotion.apply` accepts only `planId`. It verifies the digest, expiry, target identity, and
   fingerprints, then writes and fsyncs a `pending` record to a local append-only ledger before the
   target is touched. Inside the transaction it assigns and records `pg_current_xact_id()`, locks every
   affected table plus every relation a coverage selector reads in deterministic order with
   `SHARE ROW EXCLUSIVE`, and re-introspects the target. It re-runs each selector and requires the
   selected primary keys (or `INSERT ... SELECT` rows) to equal the plan, failing with
   `PLAN_COVERAGE_MISMATCH` before any write. It then applies steps with parameter binding, verifies
   affected-row counts and before-images, re-checks triggers/rules/RLS per table, advances owned
   sequences, re-introspects before commit, and commits. The ledger is then marked `committed`. Any
   error rolls back and is recorded as a rollback; a lost connection during `COMMIT` is recorded as
   unknown and can be resolved by `promotion.status` through `pg_xact_status` after verifying the
   target identity. The ledger never contains SQL, parameter values, or credentials.
1. A connection-level failure during `COMMIT` becomes `COMMIT_OUTCOME_UNKNOWN`; the plan is retained
   but cannot be replayed. Otherwise the plan is marked applied and removed. Plans are single-use.

## Review history

`src/agent/history.ts` keeps a second append-only JSON Lines journal, deliberately separate from the
promotion ledger. The ledger answers a correctness question and is never pruned; the history answers an
audit question and follows a retention policy, so pruning one cannot destroy the evidence of an
unresolved commit in the other. Every append is fsynced, one event per line, capped at 128 KiB per line
and 64 MiB per file (the size cap trims the oldest events; the ledger refuses instead). `AgentServer`
records sandbox creation/reset/destroy/failure, connection open/failure/close, executed statements, and
every plan lifecycle, plus `statement.rejected`/`statement.failed` with a SQL fingerprint, length,
stage, and bounded codes — never the SQL text. Events written by Milestone 16 carry `v: 2`; a line
without `v` is a Milestone 15 v1 event and is read unchanged, never rewritten. A write failure is
counted and returned as a warning so the audited operation never fails because the audit log did; a
damaged journal is renamed to `.corrupt-<timestamp>` and a fresh one starts. Row images are recorded
only when `sequelflow.history.storeImages` is enabled and they fit a 64 KiB per-statement budget;
statement text is recorded by default.

`history.list` returns a bounded, newest-first page (50 by default, 100 maximum) ordered by `(at, id)`.
Its cursor is an opaque base64url anchor; the next page continues strictly older than the anchor, so an
append between pages cannot duplicate or skip an event. If retention removed the anchor and the page is
empty, the result sets `staleCursor` so the UI can restart from the newest events. Optional kind, UTC
day, context, and plan filters are applied in the same scan of the already-parsed journal. The webview
History card renders events with `textContent` only, pages with the cursor, and asks the extension host
to export through the save dialog; it cannot supply a path. A Promotion Status card calls the existing
`promotion.status` read-only and never retries or replays a promotion. `history.export` returns the events
plus the ledger entries, bounded by count and bytes, and `SequelFlow: Export Review History` writes it
through the host's save dialog.

## Key design decisions

- **Real parser, not a tokenizer.** Policy decisions depend on the actual PostgreSQL AST, including
  nested CTEs and expressions. The AST walk is bounded; exceeding the bound blocks the statement.
- **Plan coverage, not just before-images.** A plan must prove it contains every row the statement
  would affect on the target, not only that the rows it lists are unchanged. The proof is a deparsed
  read-only selector re-run under the same locks that block writers, so drift between the snapshot and
  the apply is detected instead of silently leaving rows behind.
- **Fail closed.** Unknown statement families, unknown functions, unknown operators, and statement
  shapes that cannot be reduced to a selector block. A missing rule is treated as unsafe.
- **Sandbox in a worker thread.** PGlite is synchronous-ish WASM; a worker lets the agent terminate a
  query that exceeds its deadline. Timeouts are enforced by worker termination, not by PostgreSQL.
- **Agent-side plan storage.** The webview never sends target SQL. It can only reference a plan the
  agent built and reviewed.
- **Separate credentials.** Source and target are distinct profiles with distinct purposes; a source
  session cannot be used as a promotion target.
- **Provider-abstracted sandbox.** The agent depends on a provider/session contract. PGlite remains
  the default because it makes the full flow testable without Docker or a server; a native provider is
  experimental and fail-closed until it passes conformance against a real server. Docker is a future
  addition, not a hidden fallback.
