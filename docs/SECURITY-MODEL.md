# Security model

This document describes the trust boundaries and the controls SequelFlow relies on. It is a design
description, not a certification. See `docs/LIMITATIONS.md` for residual gaps.

## Assets

- Database credentials (passwords, and any privileges the configured roles hold).
- Source and target database contents.
- The integrity of the target database: only reviewed changes should reach it.
- The integrity of the extension and agent code.

## Trust boundaries

1. **Webview ↔ extension host.** The webview runs untrusted-by-default HTML/JS. It receives state and
   sends typed messages; it has no Node.js access. It never receives passwords.
2. **Extension host ↔ agent process.** The agent is a separate Node process. Communication is NDJSON
   over stdin/stdout, validated by Zod. The extension host is trusted to start the agent; the agent
   does not trust webview-supplied SQL for targets.
3. **Agent ↔ source/target servers.** The agent holds live sessions. Source sessions are forced
   read-only. Target sessions are used only by the promotion apply path.
4. **Agent ↔ sandbox worker.** The worker runs PGlite in a thread. It receives a snapshot and
   execution requests and cannot reach the target database.

## Controls

### Credentials

- Passwords are written to VS Code `SecretStorage`, keyed per profile.
- Passwords are sent to the agent only with the specific `connection.open`/`connection.test` request
  that needs them, over the agent's stdin pipe.
- Passwords are excluded from webview state, settings, error payloads, and log lines.
- Removing a profile deletes its secret.

### Protocol messages

- Every outgoing method request is validated by the extension client against a per-method Zod schema
  before it is written to the agent. A mismatch rejects with `INVALID_REQUEST` and never spawns or writes
  to the agent. The error reports the method and failing path, not the param values, so a password cannot
  be echoed into a notification or log.
- Every successful method result is validated by the extension client against a per-method Zod schema
  before it is returned to the controller or posted to the webview. A mismatch rejects with
  `INVALID_RESPONSE`; the payload is never cast and rendered unchecked.
- The contracts cover connection information, schema/table metadata, sandbox creation and execution
  results, captured change records, refresh/reset/destroy results, and promotion plans and apply
  results, including the provider descriptor.
- Result schemas require the declared fields and types but allow additive unknown fields, except the
  strict provider descriptor, so an additive agent change stays forward-compatible without silently
  dropping data. Request schemas are strict, so an unexpected field is rejected rather than ignored.
- Client validation is defense in depth, not a replacement: the agent still re-validates every request,
  re-analyzes every statement, and never accepts the webview's policy verdict.

### Analysis and policy

- Parsing uses the real PostgreSQL 18 grammar (`libpg-query`).
- The policy engine records statement family, risk, sandbox allow/deny, promotion allow/deny, and
  reasons. It blocks unsupported statements, dangerous/unknown functions, unverified operators,
  privilege changes, transaction control, maintenance operations, and AST-limit overruns.
- Execution is limited to one statement. Writes require an explicit run.
- The agent re-analyzes every execution; it does not accept the webview's policy verdict.

### Sandbox isolation

- The default sandbox is an embedded PGlite instance in a worker thread, not a connection to the
  target. The agent reports the active sandbox provider and its declared fidelity in `hello` and
  `sandbox.create`.
- The experimental native sandbox provider is not exposed through the agent protocol. Its preflight
  refuses a database that is not empty, not named with the `sequelflow_sandbox_` prefix, read-only, or
  reachable only through a PGlite endpoint.
- The worker is terminated on timeout or cancellation; a terminated worker is not reused.
- Snapshot schema, rows, and sequence state are read in one `REPEATABLE READ, READ ONLY` transaction.
- Snapshot copy is bounded by row, total-byte, per-row-byte, and duration limits; full-data copy
  requires explicit acknowledgement.
- The change-capture cap is enforced inside the database trigger, so a change set cannot grow without
  bound before the agent sees it.
- User-defined `enum`, `domain`, and composite type DDL is generated from catalog metadata. Identifiers
  are quoted, labels/defaults/check expressions come from the source catalog rather than the webview,
  and a type that cannot be reproduced (range/multirange) aborts the snapshot before DDL is applied.
- Destructive and schema statements are permitted only in the disposable sandbox and are never
  promotable.

### Promotion integrity

- A plan is built and stored in the agent. `promotion.apply` accepts only `planId`.
- Plans are single-use, expire after 15 minutes, and carry a SHA-256 digest over their full contents.
  A tampered or expired plan is rejected before any target work.
- Plans are bound to a sandbox and to a hash of the reviewed target endpoint (host, port, database,
  user, TLS mode, server version). Applying to a different endpoint is rejected.
- Apply runs in one transaction with `statement_timeout`, `lock_timeout`, and
  `idle_in_transaction_session_timeout` set locally.
- Every affected table is locked deterministically in `SHARE ROW EXCLUSIVE` mode before verification,
  closing the window between the fingerprint check and row changes.
- After locking, the target fingerprint is recomputed and must match the plan; it is recomputed again
  before commit.
- Each update/delete re-checks the affected row count and (where captured) the before-image, so a
  concurrent change causes `STALE_ROW` and a rollback.
- Primary-key, unique-key, and referenced foreign-key columns cannot be changed.
- Cascading deletes, RLS, user rewrite rules, and triggers on affected tables block promotion.
- Plans require source and target schema fingerprints to match.
- A connection-level failure during `COMMIT` is reported as `COMMIT_OUTCOME_UNKNOWN`; the plan is
  retained for inspection but permanently blocked from replay.

### Sequence advancement

- Inserts whose sequence is cycling, non-increasing, unowned, or paired with a non-integer value are
  blocked before apply.
- `setval()` runs only after all other checks, never moves a sequence backwards, and is accompanied by
  a warning that sequence values are not transactional.
- Sequence advancement is not serialized against concurrent `nextval()` callers. This is a documented
  residual risk, not a guarantee.

### Protocol hardening

- Versioned envelope and per-method Zod schemas with bounds on strings, arrays, and message size.
- The 16 MiB line cap is enforced while data is read, on both sides, by one shared reader: a peer that
  sends an unterminated or oversized line is cut off instead of growing the other process's memory.
- The extension treats an oversized agent line as a protocol violation and stops the agent. The agent
  never writes a line over the cap; it answers `MESSAGE_TOO_LARGE` instead. Echoed request ids are
  bounded to the protocol's 200-byte maximum.
- Unknown methods and invalid params are rejected.
- The agent's error responses carry a code and message; secrets are not attached.

## Residual risks and assumptions

- The extension host and the agent run with the privileges of your VS Code process and your database
  roles. Use least-privilege roles.
- The sandbox is not a security boundary against a malicious database _server_; it is a disposable
  environment for your own experimentation.
- PGlite is single-user and does not enforce every server feature; behavior can differ from a real
  PostgreSQL server.
- The experimental native provider has not been executed against a native server here. It is not
  exposed to extension users, but it must pass native conformance and receive an explicit credential
  and lifecycle design before that changes.
- Live native-PostgreSQL behavior is not yet verified in this environment (see `docs/STATUS.md`).
  This includes TLS negotiation and `pg_stat_ssl`, commit-failure classification, and concurrent
  sequence advancement.
- A promotion plan can be applied while other writers are active. Row changes are protected by table
  locks and before-image checks, but sequence advancement is not serialized against `nextval()`.
  Run promotions while writers that use the affected sequences are quiescent.
- The webview is same-origin isolated via a nonce-based CSP, but it is still code you should review
  before installing a third-party build.
