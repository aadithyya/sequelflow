# Continuous integration and release

Two workflows live in `.github/workflows/`:

- `ci.yml` — every push to `main`, every pull request, and weekly on a schedule.
- `release.yml` — a `v*` tag.

The schedule matters because two of the inputs move without a commit: dependency advisories and the
upstream PostgreSQL image. A weekly run reports both.

> **Execution status.** `ci.yml` has run on GitHub Actions: run
> [`52531021570`](https://github.com/aadithyya/sequelflow/actions/runs/52531021570) attempt 2 on commit
> `5df6454` passed all nine jobs (verify/test/package, VS Code Extension Host, Docker sandbox provider,
> native PostgreSQL 14–18, dependency audit). Its earlier attempts exposed and fixed real native-SCRAM,
> Docker Alpine user/storage, Docker fixture and host-debounce defects, plus one transient VS Code
> download timeout. `release.yml` has **not** run because no `v*` tag has been pushed. See
> [STATUS.md](STATUS.md) and [MILESTONE-17.md](MILESTONE-17.md) for the honest matrix.

## Jobs

### `verify`

Runs `npm ci` and `npm run check` (typecheck, lint, Prettier, unit/integration tests, build), then
`npm run package` and `npm run verify:vsix`. It records the VSIX byte count and SHA-256, writes
`sequelflow.vsix.sha256`, and uploads both. The hash file is the artifact identity a downloader can
check.

Local equivalent:

```sh
npm run check
npm run package
npm run verify:vsix
shasum -a 256 *.vsix
```

### `native-conformance`

A matrix over PostgreSQL **14, 15, 16, 17 and 18**. Each job starts a health-checked `postgres:<n>`
service, creates one empty `sequelflow_sandbox_conformance` database, and runs:

```sh
SEQUELFLOW_NATIVE_PG_URL=postgresql://postgres:postgres@127.0.0.1:5432/sequelflow_sandbox_conformance \
SEQUELFLOW_REQUIRE_NATIVE=1 npm run test:native
```

`SEQUELFLOW_REQUIRE_NATIVE=1` makes a missing URL or a skipped native test fail the job, so a green run
cannot mean "never touched PostgreSQL". The suite resets and drops its own database; it refuses a name
that does not start with `sequelflow_sandbox_`.

Local equivalent (a disposable local cluster is enough):

```sh
SEQUELFLOW_NATIVE_PG_URL='postgresql://postgres@127.0.0.1:55432/sequelflow_sandbox_conformance' \
SEQUELFLOW_REQUIRE_NATIVE=1 npm run test:native
```

### `docker-sandbox`

Shows `docker version`, then runs:

```sh
SEQUELFLOW_REQUIRE_DOCKER=1 npm run test:docker
```

The real-daemon test provisions a container from a PGlite-built snapshot, runs a read and a captured
write, closes the session, and asserts that no labelled container or network was left behind. The job
repeats the leftover assertion after the suite, so cleanup is checked twice.

Local equivalent:

```sh
SEQUELFLOW_REQUIRE_DOCKER=1 npm run test:docker
docker ps -aq --filter label=sequelflow.sandbox=true
docker network ls -q --filter label=sequelflow.sandbox=true
```

Without a daemon, the test is skipped and the run is reported as NOT TESTED, never as a pass.

### `vscode-extension-host`

Installs `xvfb` and the GUI libraries the host needs, builds, and runs the same suite that was executed
locally:

```sh
xvfb-run --auto-servernum npm run test:vscode
```

The suite launches VS Code (default 1.96.4, override with `SEQUELFLOW_VSCODE_VERSION`) with
`@vscode/test-electron`, a SQL workspace fixture, and `SEQUELFLOW_E2E=1`. On failure the host log is
uploaded.

Local equivalent on macOS does not need `xvfb`:

```sh
npm run build
npm run test:vscode
```

### `audit`

Two steps, deliberately split:

- `npm audit --omit=dev --audit-level=low` — **blocking**. These packages ship in the VSIX.
- `npm audit --audit-level=low` — reported in the job summary, not blocking. Development tooling
  advisories do not ship, but they are visible and dated rather than ignored.

Local equivalent:

```sh
npm audit --omit=dev
npm audit
```

### `release`

A `v*` tag runs `npm run check`, `npm run package`, `npm run verify:vsix`, computes the byte count and
SHA-256, writes `<file>.vsix.sha256`, and publishes the VSIX plus the hash file as release assets. A
failed gate blocks the release; a tag does not bypass CI.

## Performance

`npm run bench` is not in CI by default: a shared runner's timing is noisy and the gate is meant to
catch an order-of-magnitude regression, not a 20% swing. Run it before a release, or enable it as a
separate non-blocking job if you want a trend. Budgets are declared in `test/bench/bench.ts`.

## Reproducing the artifact

```sh
npm ci
npm run package
npm run verify:vsix
shasum -a 256 *.vsix
```

`npm run package` uses `npm run build:prod`; the bundle is deterministic for a given lockfile and
source, but the VSIX is not bit-for-bit reproducible across `vsce` versions. The hash identifies the
file that was built, which is what a downloader needs. The CI artifact page and the release asset both
carry the same hash.

## Adding a job

Keep the rule that a missing environment is a failure, not a skip, when the job exists to prove that
environment. Use the `SEQUELFLOW_REQUIRE_*` flags for that; do not report a skipped test as a pass.
