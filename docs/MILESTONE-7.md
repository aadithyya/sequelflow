# Milestone 7 acceptance report

Status: **client-side request validation PASS; packaged-agent verification recorded below.**
Date: 2026-12-09.
Scope: reject a malformed method request locally, before it crosses the process boundary, using the same
per-method schemas the agent already uses; never echo param values in the error.

This report records what was changed and what was executed. It does not claim a native PostgreSQL run,
Docker support, or a VS Code host check that was not available here.

## Environment

- macOS (darwin), Node.js 26.13.1, npm 11.20.0.
- No native PostgreSQL server, `psql`, `pg_isready`, `docker`, or `code` binary.
- Runtime tests use PGlite 0.6.1 (`PostgreSQL 19.0 (PGlite 0.6.1)`).
- Repository state: no commits; all files are working-tree files.

## Problem

Milestone 5 made request params compile-time typed, and the agent re-validates every request. But the
client still serialized whatever it was given. A value that violates the type at runtime — a malformed
webview message, a configuration value of the wrong type, a future refactor with a cast — would be sent
to the agent and fail there, or worse, reach a handler that did not expect it. There was also no test that
a bad request stays on the client side, and no proof that request errors avoid echoing secret material.

## What changed

### Shared validator

`src/protocol/agent.ts`:

- Renamed the small validation result type to `MethodValidation` (it applies to requests and responses).
- Added `validateMethodParams(method, params)`, mirroring `validateMethodResult`. It parses against
  `methodSchemas`, reports the failing path and Zod message, and treats an unknown method as valid
  because the agent owns the method table and rejects unknown methods itself.
- The error text never contains the params. Only the method and the failing path are reported; Zod's
  messages describe the expected shape, not the supplied value.

### Client boundary

`src/extension/agent-client.ts`:

- `send` runs `validateMethodParams` before starting the agent or writing a line.
- A mismatch returns a promise rejected with `AgentClientError('INVALID_REQUEST', ...)` and details
  `{ method, path }`. The request id is still returned so the controller's cancellation bookkeeping is
  unchanged, but no message is sent and no child process is spawned for an invalid request.
- Known, valid requests take the existing path unchanged; unknown methods keep the untyped escape hatch.

Request schemas are strict, so an unexpected field is rejected instead of silently ignored. The agent
continues to re-validate every request; this is an early, local failure, not the authority.

### Tests

`test/response-contract.test.ts` grew from 8 to 13 tests. The fixture now varies its responses through
**valid** param values (`protocolVersion: 2`, `contextId: 'malformed'`, `connectionId: 'false'`) so the
result-contract tests still reach the fixture now that params are validated. New tests cover:

- `validateMethodParams` accepts an unknown method;
- a valid request passes and a wrong type is rejected with the expected path;
- an unexpected key is rejected by the strict schema;
- the validation result does not contain a secret-looking value;
- `AgentClient` rejects an invalid request with `INVALID_REQUEST` before sending it.

## Evidence

Commands were run from the repository root with Node on `PATH`:

- `npx tsc --noEmit` — **PASS**, no errors.
- `npm run lint` — **PASS**, no errors or warnings.
- `npx prettier --check .` — **PASS**.
- `npx vitest run` — **PASS**, 11 files, 123 passed, 1 skipped (the native provider run).
- `test/response-contract.test.ts` — **PASS**, 13 tests covering both directions of the boundary.
- `npm run package` — **PASS**, see the packaged hash below.
- `npm run verify:vsix` — **PASS**, `PACKAGED_AGENT_OK ... promotion=applied types=ok`.
- `npm audit --omit=dev` — **PASS**, 0 vulnerabilities.

Packaged artifact: `sequelflow-0.1.0.vsix`, 8,649,782 bytes, SHA-256
`df672dc168fbeb78b6c7fcacf2d046eea650174503be0839ef8d6b9825c5f816`.

## Honest scorecard

| Area                                                     | Result              |
| -------------------------------------------------------- | ------------------- |
| Invalid request rejected before the agent boundary       | **PASS**            |
| No child process / write on an invalid request           | **PASS**            |
| Error reports method and path, not param values          | **PASS**            |
| Strict request schemas reject unexpected fields          | **PASS**            |
| Unknown methods remain allowed                           | **PASS**            |
| Agent still re-validates requests                        | **PASS**            |
| Native PostgreSQL sandbox execution                      | **NOT TESTED**      |
| Docker sandbox provider                                  | **NOT IMPLEMENTED** |
| VS Code activation, webview, and `SecretStorage` runtime | **NOT TESTED**      |

## Residual gaps

- Client validation is only as current as the shared schema map. If an older extension talks to a newer
  agent that adds a method, the unknown-method path lets the request through; the agent rejects it or
  handles it.
- The error does not include params by design, so debugging a rejected request relies on the method,
  path, and Zod message. That is a deliberate trade for not leaking a password.
- The webview-to-controller message boundary is separate and already schema-validated; this milestone
  covers the controller-to-agent boundary.
- Native PostgreSQL execution, Docker, and the VS Code runtime remain unverified here.

## Next milestone candidates

1. Execute the CI native-conformance job on a real runner and fix what the first run exposes.
2. Add a PostgreSQL 14–18 matrix and a native source → target promotion job.
3. Exercise the extension, webview, and `SecretStorage` in a VS Code Extension Development Host.
