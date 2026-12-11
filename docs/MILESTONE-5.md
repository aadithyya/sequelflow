# Milestone 5 acceptance report

Status: **typed protocol boundary PASS; packaged-agent verification recorded below.**
Date: 2026-12-09.
Scope: make the agent protocol typed end to end so a call site cannot pair a method with the wrong
params or treat its result as an unrelated shape, and remove the controller's result casts.

This report records what was changed and what was executed. It does not claim a native PostgreSQL run,
Docker support, or a VS Code host check that was not available here.

## Environment

- macOS (darwin), Node.js 26.13.1, npm 11.20.0.
- No native PostgreSQL server, `psql`, `pg_isready`, `docker`, or `code` binary.
- Runtime tests use PGlite 0.6.1 (`PostgreSQL 19.0 (PGlite 0.6.1)`), both embedded and as a PostgreSQL
  wire-protocol socket server.
- Repository state: no commits; all files are working-tree files.

## Problem

The protocol already declared a Zod result schema per method (Milestone 3) and validated every result at
the `AgentClient` boundary. The TypeScript side did not use that declaration:

- `AgentClient.request<T>` accepted any method string and any params, and returned whatever `T` the
  caller supplied.
- The controller called it with `unknown` and then cast results through local interfaces
  (`SandboxCreateResponse`, `PromotionApplyResponse`) or inline object types.
- `promotion.plan` was re-parsed from `unknown` and cast to `PromotionPlan` after the client had already
  validated the same payload.
- Nothing made a new method with a result schema fail to compile if its request schema, or the reverse,
  was missing.

A cast is not a contract. A wrong local interface or a stale response field would compile and only fail
at runtime, after the boundary check had already done the work.

## What changed

### One source of truth for method names

`src/protocol/agent.ts`:

- `MethodName` is now `keyof typeof methodResultSchemas`.
- `MethodResult<M>` is `z.infer` of that method's result schema.
- `methodSchemas` is declared `as const satisfies Record<MethodName, z.ZodTypeAny>`, so it must contain
  exactly the methods in the result map with a valid Zod validator. A missing or extra request schema is
  a compile error, and excess entries are rejected by `satisfies`.
- `MethodParams<M>` remains `z.infer` of the request schema.

Runtime behavior is unchanged: the agent still validates request params, and `AgentClient` still
validates every successful result and rejects a mismatch with `INVALID_RESPONSE`.

### Overloaded client

`src/extension/agent-client.ts`:

- `request<M extends MethodName>(method: M, params: MethodParams<M>, timeoutMs?)` returns
  `Promise<MethodResult<M>>`.
- `send<M>` has the same typed overload and still returns the request id plus the pending promise, which
  the controller needs for cancellation.
- An untyped overload remains for a genuinely unknown method; the runtime validator already accepts
  unknown methods because the agent owns the method table. The escape hatch is explicit, not the default.
- `hello()` and `cancel()` use the typed overload instead of an explicit generic.

### Controller

`src/extension/controller.ts`:

- `runAgentRequest<M extends MethodName>(method: M, params: MethodParams<M>, ...)` returns
  `Promise<MethodResult<M>>`.
- The local `SandboxCreateResponse` and `PromotionApplyResponse` interfaces are deleted; results come from
  the schema.
- Inline casts for `connection.test`, `connection.open`, `schema.introspect`, `sandbox.execute`,
  `sandbox.create`, `sandbox.reset`, `sandbox.refresh`, `promotion.plan`, and `promotion.apply` are gone.
- The redundant `promotionPlanSchema.parse(result) as PromotionPlan` is removed; the result is already
  validated and typed by `AgentClient`, and the inferred type is assignable to `PromotionPlan`.
- Readonly lists are copied into the mutable arrays the request schemas declare
  (`tables: [...options.tables]`, `executionIds: [...executionIds]`), so the boundary is explicit rather
  than papered over with a cast.

### Type-level test

`test/protocol-types.test.ts` asserts:

- `methodSchemas` and `methodResultSchemas` have exactly the same keys at runtime;
- `MethodResult<'sandbox.destroy'>` is `{ destroyed: true }`, `MethodResult<'sandbox.refresh'>` carries the
  declared table list, and `MethodResult<'promotion.plan'>` is assignable to `PromotionPlan`;
- `MethodParams<'sandbox.destroy'>` and `MethodParams<'promotion.plan'>` infer the declared shapes.

Because the assertions run through `tsc --noEmit`, a drift between the schemas and the call sites fails
the gate, not just the test.

## Evidence

Commands were run from the repository root with Node on `PATH`:

- `npx tsc --noEmit` — **PASS**, no errors. This is the proof that the typed boundary holds; a wrong
  params object or a stale result field would fail here.
- `npm run lint` — **PASS**, no errors or warnings.
- `npx prettier --check .` — **PASS**.
- `npx vitest run` — **PASS**, 11 files, 118 passed, 1 skipped (the native provider run).
- `test/protocol-types.test.ts` — **PASS**, 3 tests: key parity, result inference, params inference.
- `test/response-contract.test.ts` — **PASS**, 8 tests: the typed client still validates at runtime,
  rejects malformed payloads, and preserves unknown fields.
- `npm run package` — **PASS**, see the packaged hash below.
- `npm run verify:vsix` — **PASS**, the packaged agent still provisions user-defined types, captures a
  write, plans, and applies a promotion.
- `npm audit --omit=dev` — **PASS**, 0 vulnerabilities.

Packaged artifact: `sequelflow-0.1.0.vsix`, 8,649,189 bytes, SHA-256
`761af530e63920f7faa3d06b301ef329c6edaafcedd0ac295dd5d98c897a7aa2`.

## Honest scorecard

| Area                                                     | Result              |
| -------------------------------------------------------- | ------------------- |
| Known method + params infer the declared result type     | **PASS**            |
| Result type is derived from the validated schema         | **PASS**            |
| Request/result method coverage checked at compile time   | **PASS**            |
| Controller result casts removed                          | **PASS**            |
| Runtime result validation still enforced                 | **PASS**            |
| Unknown-method escape hatch remains explicit             | **PASS**            |
| Native PostgreSQL sandbox execution                      | **NOT TESTED**      |
| Docker sandbox provider                                  | **NOT IMPLEMENTED** |
| VS Code activation, webview, and `SecretStorage` runtime | **NOT TESTED**      |

## Residual gaps

- Client-side params are checked by TypeScript only. The agent remains the runtime authority for params;
  the client does not duplicate request-schema parsing.
- The untyped overload keeps an escape hatch for unknown methods. It is intentional, because the agent
  owns the method table, but a call using it gets no per-method result type.
- A TypeScript type is not a runtime guarantee across versions. The runtime result schemas remain the
  enforcement point for a mismatched or malicious agent.
- The `promotion.plan` result is inferred from the schema and assigned to `PromotionPlan` structurally.
  A future schema field that the domain type cannot represent would fail `tsc` rather than silently pass.
- Native PostgreSQL execution, Docker, and the VS Code runtime remain unverified here.

## Next milestone candidates

1. Run the full source/target and sandbox flow against a native PostgreSQL server, including TLS modes.
2. Add a CI job that provides PostgreSQL and runs `npm run check`, `npm run package`, `npm run verify:vsix`,
   and the native conformance suite on every change.
3. Exercise the extension, webview, and `SecretStorage` in a VS Code Extension Development Host.
4. Add a runtime request-schema check in the client for defense in depth (today the agent validates).
