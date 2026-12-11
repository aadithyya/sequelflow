# Milestone 3 acceptance report

Status: **agent response-contract enforcement PASS; packaged-agent and VS Code runtime checks recorded
below.**
Date: 2026-12-08.
Scope: stop the extension from trusting agent response payloads by shape. Every successful method result
is now validated against a declared schema before the controller or webview can use it.

This report records what was changed and what was executed. It does not claim a native PostgreSQL run,
Docker support, or a VS Code host check that was not available here.

## Environment

- macOS (darwin), Node.js 26.13.1, npm 11.20.0.
- No native PostgreSQL server, `psql`, `pg_isready`, `docker`, or `code` binary.
- Runtime tests use PGlite 0.6.1, both embedded and as a PostgreSQL wire-protocol socket server.
- Repository state: no commits; all files are working-tree files.

## Problem

The protocol already validated the request envelope and each method's parameters with Zod, but a
successful response carried `result: unknown`. The controller then used TypeScript casts (`as`) to
reach into fields such as `tables`, `source.fingerprint`, `snapshot.rowCount`, `rowCount`,
`changeSummary.total`, and the promotion apply totals. A malformed or version-skewed agent could
therefore deliver a payload that type-checked locally but failed or rendered incorrectly at runtime,
and the webview would receive it.

## What changed

### Per-method result schemas

`src/protocol/agent.ts` now exports:

- building-block schemas for columns, constraints, indexes, sequences, triggers, rules, policies,
  relations, user types, functions, extensions, other objects, incoming cascades, tables, and the full
  schema snapshot;
- `sandboxExecutionResultSchema` for execution metadata, columns, JSON-safe rows, change records, the
  change summary, schema-change flags, and warnings;
- `promotionApplyResultSchema` for the applied totals, target fingerprints, duration, warnings, commit
  outcome, and sequence adjustments;
- `methodResultSchemas`, keyed by every protocol method;
- `validateMethodResult(method, result)`, a pure helper that returns `ok` or the failing path and
  message.

The schemas require the declared fields and types. They intentionally do not reject unknown extra
fields, except for the provider descriptor, which stays strict because it is a security-relevant
declaration: an additive agent change remains forward-compatible, and validation never strips data the
caller may still use.

### Client enforcement

`AgentClient` records the method with each pending request. When a success response arrives it validates
the result before resolving. A mismatch rejects with `AgentClientError` code `INVALID_RESPONSE`, a
message naming the method and failing path, and `{ method, path }` details. The payload is not cast and
is not posted to the webview.

The previous ad-hoc provider-descriptor check in `hello()` is now part of the `hello` result contract.

### Coverage

The agent end-to-end test validates the live result of every method it exercises against
`methodResultSchemas`: `hello`, `connection.test`, `connection.open`, `connection.close`,
`schema.introspect`, `sandbox.create`, `sandbox.execute`, `sandbox.refresh`, `sandbox.reset`,
`sandbox.destroy`, `promotion.plan`, `promotion.apply`, and `cancel`. `shutdown` uses the same
validation path; the fixture client sends it during best-effort disposal.

`test/response-contract.test.ts` drives the real `AgentClient` line protocol against a small canned
agent. It proves:

- a valid `hello` resolves and unknown extra fields survive;
- a valid `sandbox.execute` result resolves unchanged;
- a malformed execution result rejects with `INVALID_RESPONSE`;
- an invalid provider descriptor in `hello` rejects;
- a `closed: false` result for `connection.close` rejects;
- an unknown method is accepted by the helper rather than inventing a contract;
- a malformed promotion plan reports a failing path;
- `sandbox.destroy` accepts only `destroyed: true`.

## Contract table

| Method                                                  | Result contract                                                       |
| ------------------------------------------------------- | --------------------------------------------------------------------- |
| `hello`                                                 | Protocol/agent/node versions, features, validated provider descriptor |
| `connection.test` / `connection.open`                   | Server version, user, database, superuser flag, TLS status            |
| `connection.close`                                      | `{ closed: true }`                                                    |
| `schema.introspect`                                     | Full schema snapshot and 64-hex fingerprint                           |
| `sandbox.create`                                        | Sandbox id, fingerprint, tables, provider, source, snapshot, data set |
| `sandbox.execute`                                       | Execution id, columns, JSON-safe rows, changes, summary, warnings     |
| `sandbox.refresh` / `sandbox.reset` / `sandbox.destroy` | Fingerprint/tables/provider or `{ destroyed: true }`                  |
| `promotion.plan`                                        | Full reviewed plan with digest, bindings, steps, blockers             |
| `promotion.apply`                                       | Applied totals, target fingerprints, commit outcome, sequence work    |
| `cancel`                                                | `{ cancelled, sandboxId? }`                                           |
| `shutdown`                                              | `{ shutdown: true }`                                                  |

## Evidence

Commands were run from the repository root with Node on `PATH`:

- `npx tsc --noEmit` — **PASS**, no errors.
- `npm run lint` — **PASS**, no errors or warnings.
- `npx prettier --check .` — **PASS**.
- `npx vitest run` — **PASS**, 10 files, 112 passed, 1 skipped (the native provider run).
- `test/agent-e2e.test.ts` — **PASS**: every exercised live result matched its declared contract.
- `test/response-contract.test.ts` — **PASS**: valid results resolve, malformed results reject.
- `npm run package` — **PASS**, 396 files, 8.25 MB.
- `npm run verify:vsix` — **PASS**, `PACKAGED_AGENT_OK agent=0.1.0
vsix=sequelflow-0.1.0.vsix promotion=applied`; the packaged agent still provisions, captures,
  plans, and applies a promotion.
- `npm audit --omit=dev` — **PASS**, 0 vulnerabilities.

Packaged artifact: `sequelflow-0.1.0.vsix`, 8,646,040 bytes, SHA-256
`c37967a373fa1fa7298c364dde6a908445c51d99e7b7c6f4a053c5520e7de6e9`.

## Honest scorecard

| Area                                                     | Result              |
| -------------------------------------------------------- | ------------------- |
| Per-method result schemas                                | **PASS**            |
| Client rejection of malformed results                    | **PASS**            |
| Live agent output matches every exercised contract       | **PASS**            |
| Unknown-field forward compatibility                      | **PASS**            |
| Native PostgreSQL sandbox execution                      | **NOT TESTED**      |
| Docker sandbox provider                                  | **NOT IMPLEMENTED** |
| VS Code activation, webview, and `SecretStorage` runtime | **NOT TESTED**      |

## Residual gaps

- Validation is structural. A result that matches the schema can still be semantically wrong; the
  server-side policy, fingerprint, lock, and before-image checks remain authoritative.
- Result validation runs in the extension host, not the agent. A different client must apply the same
  schemas; they are exported for that purpose.
- Validating large execution results walks every returned row and changes value. The snapshot and
  execution limits (`maxRows`, `maxResultBytes`) bound that work, but very large results cost more CPU
  in the extension host than an unchecked cast.
- Unknown methods are accepted by `validateMethodResult` because the agent already rejects them with
  `UNKNOWN_METHOD`. The helper does not invent contracts for future methods.
- Native PostgreSQL execution, Docker, and the VS Code runtime remain unverified here.

## Next milestone candidates

1. Add typed request/response overloads per method so callers no longer need explicit generic casts.
2. Run native conformance against PostgreSQL 14–18, including TLS modes and least-privilege roles.
3. Exercise the extension, webview, and `SecretStorage` in a VS Code Extension Development Host.
4. Revisit snapshot type fidelity (`enum`, `domain`, composite replication) with conformance evidence.
