# Milestone 8 acceptance report

Status: **bounded IPC in both directions PASS; packaged-agent verification recorded below.**
Date: 2026-12-10.
Scope: make the extension ↔ agent message channel bounded and fail-closed in both directions, so neither
side can be made to buffer an arbitrary amount of data or emit a message the other side is required to
reject.

This report records what was changed and what was executed. It does not claim a native PostgreSQL run,
Docker support, or a VS Code host check that was not available here.

## Environment

- macOS (darwin), Node.js 26.13.1, npm 11.20.0.
- No native PostgreSQL server, `psql`, `pg_isready`, `docker`, or `code` binary.
- Runtime tests use PGlite 0.6.1 (`PostgreSQL 19.0 (PGlite 0.6.1)`).
- Repository state: no commits; all files are working-tree files.

## Problem

The protocol already declared a 16 MiB message cap (`MAX_IPC_MESSAGE_BYTES`), but only one half of it
was enforced:

- The agent checked a request line's size **after** `readline` had assembled the whole line. A peer
  that wrote 100 MiB without a newline would be buffered in the agent's heap before the check ran.
- The extension client read agent stdout with `readline` and had no cap at all. A buggy or hostile agent
  could grow the extension host's memory without bound.
- The agent could produce a result larger than 16 MiB (the sandbox result limit is configurable up to
  50 MiB) and write it. The client is required to reject such a line, so a legitimate large result
  would have killed the agent instead of returning an error.
- The agent echoed the request `id` verbatim into every response, so a non-conforming peer could turn a
  16 MiB request into a 16 MiB response.

## What changed

### Shared bounded line reader

`src/protocol/lines.ts` (new):

- `BoundedLineReader` decodes a byte stream incrementally with `StringDecoder`, splits on `\n`, strips a
  trailing `\r`, ignores empty lines, and counts bytes as data arrives.
- A line that exceeds `maxBytes` is reported once to `onOverflow`, its remaining bytes are discarded,
  and reading resumes at the next newline. A peer that never sends a newline is cut off at the cap
  instead of growing the buffer.
- `stop()` releases the buffer and ignores further writes.
- `encodeLine(value, maxBytes)` serializes one message and reports `too-large` or `not-serializable`
  instead of returning a line the peer must drop. Size is measured in UTF-8 bytes, without the newline,
  matching the reader's per-line rule.

Both ends now use the same implementation, so the two sides cannot drift.

### Extension client

`src/extension/agent-client.ts`:

- `readline` is gone. Agent stdout feeds `BoundedLineReader` with the same 16 MiB cap.
- An oversized agent line sets a sticky protocol failure: every pending request rejects with
  `MESSAGE_TOO_LARGE`, the reader stops, the child is killed, and later `send` calls fail with
  `AGENT_STOPPED` instead of writing to a process that violated the protocol. This is only reachable by
  a non-conforming or compromised agent, because the agent now refuses to emit such a line itself.
- An outgoing request is serialized once with `encodeLine`; an over-cap request rejects with
  `MESSAGE_TOO_LARGE` before the agent is started or written to, and an unserializable one rejects with
  `INVALID_REQUEST`.

### Agent process

`src/agent/main.ts`:

- `readline` is gone. `process.stdin` feeds the same `BoundedLineReader`. A line over the cap is dropped
  after a single `MESSAGE_TOO_LARGE` reply and the agent keeps serving the next line; it does not buffer
  the oversized request.
- A successful response is serialized once and checked against the cap. If it would exceed it, the agent
  answers normally with `MESSAGE_TOO_LARGE` and a message to reduce the result size or row limit, so a
  large result is a clean limit error instead of a transport kill.
- The echoed request `id` is truncated to 200 bytes, which is the protocol's own request-id maximum, so
  a malformed peer cannot amplify a request into an equally large response.
- Stdin close still triggers a clean shutdown; `end` and `close` both route to one guarded handler.

### Tests

- `test/ipc-lines.test.ts` (new, 10 tests): line splitting across chunks, CRLF and empty lines, a
  multi-byte character split across chunks, a never-ending line that overflows once and resumes, an
  over-cap line delivered with its newline, `stop()`, and `encodeLine` size/byte/error behavior.
- `test/ipc-robustness.test.ts` (new in this milestone, 6 tests): oversized agent line, unknown and
  duplicate response ids, malformed response line, request timeout, agent exit mid-request, and an
  oversized outgoing request that never starts the agent.
- `scripts/verify-vsix.mjs` now drives the **packaged** agent with a real 16 MiB + 4 KiB request line,
  asserts a `MESSAGE_TOO_LARGE` reply, and then asserts the same process still answers `hello`.

## Evidence

Commands were run from the repository root with Node on `PATH`:

- `npx tsc --noEmit` — **PASS**, no errors.
- `npm run lint` — **PASS**, no errors or warnings.
- `npx prettier --check .` — **PASS**.
- `npx vitest run` — **PASS**, 13 files, 139 passed, 1 skipped (the native provider run).
- `test/ipc-lines.test.ts` — **PASS**, 10 tests.
- `test/ipc-robustness.test.ts` — **PASS**, 6 tests.
- `npm run package` — **PASS**, 396 files.
- `npm run verify:vsix` — **PASS**,
  `PACKAGED_AGENT_OK agent=0.1.0 vsix=sequelflow-0.1.0.vsix promotion=applied types=ok ipc=ok`.
- `npm audit --omit=dev` — **PASS**, 0 vulnerabilities.

Packaged artifact: `sequelflow-0.1.0.vsix`, 8,651,421 bytes, SHA-256
`5c73dff918c9647523c2cc7c5759eb1d2b79c81bf7433da071e829c90506292e`.

## Honest scorecard

| Area                                                                   | Result              |
| ---------------------------------------------------------------------- | ------------------- |
| Client caps an oversized agent line and fails closed                   | **PASS**            |
| Client rejects an oversized outgoing request before starting the agent | **PASS**            |
| Agent caps an oversized inbound line without unbounded buffering       | **PASS** (packaged) |
| Agent answers an over-cap result with `MESSAGE_TOO_LARGE`              | **PASS** (unit)     |
| Agent keeps serving after an oversized inbound line                    | **PASS** (packaged) |
| Echoed request id is bounded                                           | **PASS** (review)   |
| Unknown / duplicate / malformed response lines do not corrupt state    | **PASS**            |
| Request timeout and mid-request agent exit reject pending work         | **PASS**            |
| Native PostgreSQL sandbox execution                                    | **NOT TESTED**      |
| Docker sandbox provider                                                | **NOT IMPLEMENTED** |
| VS Code activation, webview, and `SecretStorage` runtime               | **NOT TESTED**      |

## Residual gaps

- The agent's over-cap **response** path is unit-tested through `encodeLine` and reviewed, but no
  end-to-end test forces a genuine response above 16 MiB. The default sandbox result limit is 5 MiB, so
  this requires raising `maxResultBytes` to a value above the IPC cap.
- The agent's inbound cap was exercised on the packaged artifact with one 16 MiB + 4 KiB line. It was not
  fuzzed with many interleaved partial lines from multiple writers; the reader is single-threaded and
  processes one stream.
- Memory is bounded near the cap, not exactly at it: the reader can hold `maxBytes` plus the bytes of
  the chunk that trips the check (one stream chunk), and `StringDecoder` can hold up to three trailing
  bytes of an incomplete UTF-8 sequence. Both are small and constant.
- A line dropped by the agent's reader is answered with id `unknown` because the id may be inside the
  discarded data. A conforming client never sends such a line, so this reply is only for foreign peers.
- Client-side request validation (Milestone 7) is unchanged: a cap is a size rule, not a shape rule.
- Native PostgreSQL execution, Docker, and the VS Code runtime remain unverified here.

## Next milestone candidates

1. Execute the CI native-conformance job on a real runner and fix what the first run exposes.
2. Add a PostgreSQL 14–18 matrix and a native source → target promotion job.
3. Exercise the extension, webview, and `SecretStorage` in a VS Code Extension Development Host.
