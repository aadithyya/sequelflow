# Contributing

Thanks for helping improve SequelFlow. This is a pre-release project; small, well-tested changes are
easiest to review.

## Development setup

```bash
npm ci
npm run build
```

Node.js 20.11+ is required. There is no Docker or native PostgreSQL requirement for the default test
suite; the sandbox tests run the embedded PGlite engine, and the agent end-to-end tests use the PGlite
wire-protocol socket server.

## Before opening a pull request

Run the same gate CI uses:

```bash
npm run check
```

This runs `tsc --noEmit`, ESLint, Prettier, the Vitest suite, and a build. If you change packaging,
also run:

```bash
npm run package
```

and check the resulting `.vsix` includes `dist/` and the runtime dependencies.

## Code guidelines

- Keep the TypeScript strict settings on. Avoid `any`; prefer `unknown` plus validation.
- New protocol methods and parameters must be added to the Zod schemas in `src/protocol/agent.ts` and
  to the method table, with tests.
- Policy changes belong in `src/core/policy/analyze.ts` with adversarial tests in
  `test/policy.test.ts`. Do not weaken a check to make a statement pass.
- Anything that can touch a target database belongs behind the agent-side promotion path. Do not add
  a webview or extension-host path that sends arbitrary SQL to a target.
- Never log or render passwords.
- Update docs when behavior, limits, or security assumptions change.

## Tests

- `test/parser.test.ts` — parser behavior.
- `test/policy.test.ts` — fail-closed analysis and adversarial cases.
- `test/sandbox.test.ts` — snapshot generation, sandbox provisioning, change capture, limits.
- `test/promotion.test.ts` — plan eligibility, transactional apply, staleness and drift.
- `test/agent-e2e.test.ts` — full protocol flow over the PostgreSQL wire protocol.

Tests must be deterministic and must not require secrets or a pre-existing database.

## Commit and review

- Keep commits focused and messages descriptive.
- Describe user-visible behavior and any new limitation in the PR.
- Security-sensitive changes should call out the threat model impact.

By contributing you agree your contributions are licensed under the project's MIT license.
