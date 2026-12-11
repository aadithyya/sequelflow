# Milestone 2 acceptance report

Status: **provider abstraction and embedded-engine conformance PASS; native PostgreSQL execution NOT
TESTED; Docker NOT IMPLEMENTED.**
Date: 2026-12-08.
Scope: make the sandbox engine replaceable, declare its fidelity honestly, and prove the same
provision/read/capture/limit/sequence behavior through more than one provider path.

This report records what was changed and what was actually executed. It does not claim a native
PostgreSQL run, Docker support, or a VS Code runtime check that was not available here.

## Environment

- macOS (darwin), Node.js 26.13.1, npm 11.20.0.
- No native PostgreSQL server, `psql`, `pg_isready`, `docker`, or `code` binary.
- Runtime tests use PGlite 0.6.1, both embedded and as a PostgreSQL wire-protocol socket server.
- The native conformance test is skipped unless `SEQUELFLOW_NATIVE_PG_URL` points at a native server.
- Repository state: no commits; all files are working-tree files.

## What changed

### Provider contract

`src/agent/sandbox/provider.ts` defines the boundary the agent and the conformance harness use:

- `SandboxProvider.describe()` returns a static descriptor before any database work.
- `SandboxProvider.provision(artifact, limits?)` returns a `SandboxSession`.
- `SandboxSession` exposes `fingerprint`, `schemaMatchesSource`, `tables`, `warnings`, `execute`,
  `refresh`, optional `cancel`, and `close`.

The agent no longer stores a `SandboxWorkerClient`. It stores a provider and a session, so reset
re-provisions through the same provider and every other path depends only on the interface.

### Providers

| Provider                 | Path                                                                   | Status here                       |
| ------------------------ | ---------------------------------------------------------------------- | --------------------------------- |
| `PgliteSandboxProvider`  | One PGlite instance in a terminable worker thread (default agent path) | **PASS** conformance              |
| `SessionSandboxProvider` | Shared provisioning/execution over any `SqlExecutor`                   | **PASS** over the PGlite engine   |
| `NativeSandboxProvider`  | `PgExecutor` against a dedicated native database                       | **NOT TESTED** (no native server) |

`SessionSandboxProvider` is the shared engine for the experimental native provider. The embedded
session conformance run exercises that code path; it is not evidence of native server behavior.

### Declared fidelity

`hello` and `sandbox.create` now return a descriptor. The descriptor shape is a protocol schema, and
`AgentClient.hello` validates it before use:

```json
{
  "kind": "pglite-worker",
  "engine": "pglite",
  "serverVersion": "PostgreSQL 19.0 (PGlite 0.6.1) ...",
  "isolation": "worker-thread",
  "fidelity": {
    "nativeServer": false,
    "timeoutEnforcement": "worker-termination",
    "catalog": "partial",
    "wireProtocol": "embedded",
    "gaps": ["..."]
  }
}
```

`hello` reports `serverVersion: null` because no session exists yet. `sandbox.create` and
`sandbox.reset` report the version observed during provisioning. The descriptor is data only; it does
not grant extra privileges and the webview still receives no credentials or arbitrary target SQL.

### Native provider preflight

The experimental native provider fails closed unless all of the following are true:

1. The connection reaches the configured database.
2. The endpoint is not PGlite.
3. The database name starts with `sequelflow_sandbox_`.
4. The server is not a read-only standby.
5. No user relations, routines, enum/domain types, or non-public schemas exist.
6. The role has `CREATE` on the database and on `public`.

It is not wired into `AgentServer`, so an extension user cannot reach it in this release. The
conformance harness can opt in with `SEQUELFLOW_NATIVE_PG_URL`; the preflight itself is tested against
the PGlite socket server to prove it rejects a non-native endpoint and a mismatched database.

## Conformance suite

`src/agent/sandbox/conformance.ts` builds one canonical artifact (two tables, identity and serial
columns, a foreign key, and seed rows) and runs the same checks through any provider:

| Check             | What must hold                                                                 |
| ----------------- | ------------------------------------------------------------------------------ |
| `provision`       | Schema fingerprint equals the source; expected tables; server version reported |
| `read`            | Seeded rows read through a bounded cursor                                      |
| `read-limit`      | Row cap returns one row and reports truncation                                 |
| `insert-capture`  | One `INSERT` change; generated identity advances to 3                          |
| `update-capture`  | One `UPDATE` with correct before/after images and changed columns              |
| `delete-capture`  | One `DELETE` with a before-image and old primary key                           |
| `capture-limit`   | The database trigger stops at the cap and marks the set truncated              |
| `sequence`        | The owned serial sequence produces the next id                                 |
| `schema-mutation` | DDL reports `schemaChanged` and `refresh` sees the new table                   |
| `close`           | A closed session rejects further statements                                    |

Each check executes real SQL. A failure reports the observed value, not a fabricated pass.

## Evidence

Commands were run from the repository root with Node on `PATH`:

- `npx tsc --noEmit` — **PASS**, no errors.
- `npm run lint` — **PASS**, no errors or warnings.
- `npx vitest run` — **PASS**, 9 files, 104 passed, 1 skipped (the native run).
- `test/provider-conformance.test.ts` — **PASS** for the PGlite worker and the session executor path;
  **SKIPPED** for native PostgreSQL because no native URL was configured.
- `test/native-provider.test.ts` — **PASS**: the native descriptor is honest; preflight rejects a
  PGlite endpoint and a mismatched database; provisioning aborts before snapshot DDL is applied.
- `test/agent-e2e.test.ts` — **PASS**: `hello` and `sandbox.create` report the PGlite descriptor and a
  real server version; the existing promotion flow is unchanged.
- `npm run package` and `npm run verify:vsix` — the packaged agent reports the provider descriptor,
  provisions a sandbox, captures a change, and applies a promotion.
- `npm audit --omit=dev` — **PASS**, 0 vulnerabilities.
- Packaged VSIX: `sequelflow-0.1.0.vsix`, 8,642,909 bytes, SHA-256
  `45857b465a59eba595f3c5bdf0fc6df94f5022b1eccbda5626c3e502cf44e3cd`.

## Running native conformance

Native execution was not available here. To run it elsewhere:

1. Create an empty PostgreSQL database whose name starts with `sequelflow_sandbox_`.
2. Use a role that can create schemas/tables in that database and in `public`.
3. Run, with the password supplied only through the test environment:

   ```bash
   SEQUELFLOW_NATIVE_PG_URL='postgresql://user:password@host:5432/sequelflow_sandbox_conformance' \
     npx vitest run test/provider-conformance.test.ts
   ```

The native provider refuses to run if the database is not empty, is a standby, does not use the
prefix, reports PGlite, or lacks `CREATE` privileges. The test does not drop objects, so use a fresh
database for each run. A skipped native test means the URL was absent; it is not a pass.

## Honest scorecard

| Area                                           | Result                    |
| ---------------------------------------------- | ------------------------- |
| Provider interface and default PGlite provider | **PASS**                  |
| Descriptor and fidelity reporting              | **PASS**                  |
| Embedded conformance (worker and session)      | **PASS**                  |
| Native preflight fail-closed behavior          | **PASS** (against PGlite) |
| Native PostgreSQL sandbox execution            | **NOT TESTED**            |
| Docker sandbox provider                        | **NOT IMPLEMENTED**       |
| VS Code extension/webview runtime              | **NOT TESTED**            |

## Residual gaps

- The native provider has never executed against a native PostgreSQL server here. Its DDL/version
  compatibility, privilege assumptions, TLS behavior, timeout enforcement, and sequence behavior
  remain unverified.
- Native conformance requires an empty database named with the `sequelflow_sandbox_` prefix. It does
  not drop or clean objects, so reruns need a fresh database.
- The PGlite session path declares `timeoutEnforcement: "none"` because PGlite ignores
  `statement_timeout` and there is no worker to terminate. It exists to exercise the shared session
  code, not as a supported agent provider.
- Docker is still not implemented. The handshake therefore still reports `dockerSandbox: false`.
- A native provider should not be exposed to extension users until the conformance suite passes against
  a real server and the provider has an explicit credential/lifecycle design in the agent protocol.

## Next milestone candidates

1. Run the native conformance suite against PostgreSQL 14–18, including TLS modes and least-privilege
   roles, and record which checks pass per version.
2. Add a dedicated-database lifecycle design (create/verify/drop) before considering a native provider
   for the UI.
3. Decide whether Docker is still justified now that the provider contract exists.
4. Exercise the extension, webview, and `SecretStorage` in a VS Code Extension Development Host.
