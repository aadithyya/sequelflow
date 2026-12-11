# Milestone 6 acceptance report

Status: **CI native-conformance job added; definition verified, runner execution NOT TESTED.**
Date: 2026-12-09.
Scope: make the native PostgreSQL conformance run repeatable in CI instead of relying on someone to
export `SEQUELFLOW_NATIVE_PG_URL` by hand, and make a missing URL fail the job instead of skipping.

This report records what was changed and what was executed. The workflow has not been run on a GitHub
Actions runner here, because this environment has no `docker`, `psql`, or native PostgreSQL server.

## Environment

- macOS (darwin), Node.js 26.13.1, npm 11.20.0.
- No native PostgreSQL server, `psql`, `pg_isready`, `docker`, or GitHub Actions runner.
- Workflow YAML was parsed by Prettier; the skip guard was executed locally.
- Repository state: no commits; all files are working-tree files.

## Problem

The provider conformance suite already contains a native PostgreSQL test, but it is `skipIf(!nativeUrl)`.
That is right for a laptop, where no server is available, and wrong for CI, where a skipped native test
looks exactly like a passing one. The existing `verify` job never set `SEQUELFLOW_NATIVE_PG_URL`, so the
native provider had no automated coverage at all.

## What changed

### `native-conformance` CI job

`.github/workflows/ci.yml` gains a second job, independent of the packaging job:

- runs on `ubuntu-latest`;
- starts a `postgres:16` service with a `pg_isready` health check and maps port 5432;
- installs Node.js 20 and runs `npm ci`;
- ensures a `psql` client exists (installing `postgresql-client` only if the image lacks it);
- drops and creates a fresh empty `sequelflow_sandbox_conformance` database, so a rerun on a persistent
  server does not trip the provider's "database must be empty" preflight;
- runs `npm run test:native` with `SEQUELFLOW_NATIVE_PG_URL` and `SEQUELFLOW_REQUIRE_NATIVE=1`.

### No silent skip

`test/provider-conformance.test.ts` now throws at collection time when `SEQUELFLOW_REQUIRE_NATIVE=1` and
`SEQUELFLOW_NATIVE_PG_URL` is absent. The native test is still `skipIf(!nativeUrl)` for local runs, but a
CI job that opts in cannot pass while skipping it. The error states exactly which variable is missing.

### Script

`package.json` adds `test:native`, which runs only `test/provider-conformance.test.ts`. It is the same
file the main suite runs; the script exists so the CI command is explicit and documented.

## Evidence

Commands were run from the repository root with Node on `PATH`:

- `npx prettier --check .github/workflows/ci.yml` — **PASS**: the workflow parses as YAML and is formatted.
- `npx vitest run test/provider-conformance.test.ts` — **PASS**, 2 passed, 1 skipped (the native test,
  because no URL is set here).
- `SEQUELFLOW_REQUIRE_NATIVE=1 npx vitest run test/provider-conformance.test.ts` — **EXPECTED FAILURE**:
  exit 1, file collection fails with "SEQUELFLOW_REQUIRE_NATIVE=1 requires SEQUELFLOW_NATIVE_PG_URL".
  This proves the guard prevents a false-green CI run.
- `npm run check` — **PASS**, typecheck, lint, Prettier, 11 files / 118 passed / 1 skipped, build.
- `npm run package` — **PASS**, see the packaged hash below.
- `npm run verify:vsix` — **PASS**, `PACKAGED_AGENT_OK ... promotion=applied types=ok`.
- `npm audit --omit=dev` — **PASS**, 0 vulnerabilities.

Packaged artifact: `sequelflow-0.1.0.vsix`, 8,649,466 bytes, SHA-256
`76bae25a3a5b5cae3ee0aa2e7911133599dd1117457e3588e356d7d6270a4972`.

## Honest scorecard

| Area                                                      | Result              |
| --------------------------------------------------------- | ------------------- |
| Workflow adds a PostgreSQL service and native conformance | **PASS (defined)**  |
| Workflow YAML parses and is formatted                     | **PASS**            |
| Missing URL fails instead of skipping                     | **PASS**            |
| Local suite still skips native without a URL              | **PASS**            |
| Job executed on GitHub Actions                            | **NOT TESTED**      |
| Native PostgreSQL conformance on PostgreSQL 14–18         | **NOT TESTED**      |
| Native source/target promotion flow in CI                 | **NOT TESTED**      |
| Docker sandbox provider                                   | **NOT IMPLEMENTED** |
| VS Code activation, webview, and `SecretStorage` runtime  | **NOT TESTED**      |

## Residual gaps

- The job is a definition only in this environment. Its first real run may reveal native-only DDL or
  privilege differences that the PGlite path does not exercise; that is exactly the evidence it exists
  to collect.
- It pins PostgreSQL 16. The product claims support for 14–18, so a version matrix and a native
  source/target promotion run are still needed.
- The conformance test provisions into the database and leaves objects behind. The job recreates the
  database each run; a long-lived shared database would need explicit cleanup.
- The workflow does not run the VS Code host or webview; those remain unverified.

## Next milestone candidates

1. Execute this workflow on a real runner and fix whatever the first native run exposes.
2. Add a PostgreSQL 14–18 matrix and a native source → target promotion job.
3. Exercise the extension, webview, and `SecretStorage` in a VS Code Extension Development Host.
4. Add client-side request-schema validation as defense in depth.
