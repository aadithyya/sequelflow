# Privacy

SequelFlow is a local tool. It does not include analytics, telemetry, crash reporting, accounts, or a
hosted service.

## What is stored, and where

| Data                                                             | Location                                  | Notes                                                                                           |
| ---------------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Connection metadata (host, port, database, user, TLS mode, role) | VS Code workspace state                   | Not secret; used to render profiles.                                                            |
| Connection passwords                                             | VS Code `SecretStorage`                   | Encrypted by VS Code's secret storage backend. Never written to settings or logs by SequelFlow. |
| Selected source/target profile IDs                               | VS Code workspace state                   | Convenience only.                                                                               |
| Sandbox data (schema and copied rows)                            | In-memory inside the local agent / PGlite | Disposed when the sandbox or agent is closed.                                                   |
| Docker sandbox data                                              | A disposable container volume             | Destroyed with the container on close or failure; it does not survive a reset.                  |
| Docker sandbox credentials                                       | A temporary mode-0600 env file            | A random per-sandbox password, removed with its directory after provisioning.                   |
| Promotion plans and captured changes                             | In-memory inside the local agent          | Bounded and discarded after apply, reset, destroy, or agent exit.                               |
| Promotion ledger (`promotion-ledger.jsonl`)                      | VS Code extension storage                 | Append-only attempt records (plan id, digests, target identity, xid, status). Never pruned.     |
| Review history (`review-history.jsonl`)                          | VS Code extension storage                 | Append-only journal of sandboxes, statements, connections and plans. Pruned by age (90 days).   |
| A history export you request                                     | The file you choose in the save dialog    | Contains the journal and ledger, including statement text that may contain SQL literals.        |

## Network activity

- The extension talks to its local agent over the agent process's standard input/output.
- The agent connects to the PostgreSQL servers **you configure**. It makes no other network requests.
- The default embedded sandbox does not listen on a network port.
- The optional Docker sandbox publishes PostgreSQL on `127.0.0.1` only, on a random host port, on an
  isolated container network. It pulls the pinned image from the container registry when the image is
  not present locally; that is the only outbound request SequelFlow makes on its behalf.
- The PGlite socket server is used only by the test suite, not by the shipped extension.

## Logs and error reporting

SequelFlow does not upload logs. Agent failure messages shown in VS Code are derived from local
errors. The agent keeps a short stderr tail in memory for diagnostics; passwords are not written to
stderr by SequelFlow.

## Third parties

The extension bundles or depends on open-source packages (`libpg-query`, `pg`, `@electric-sql/pglite`,
`zod`). See their licenses in `node_modules`. No third party receives your data through SequelFlow.

## Removing your data

Remove a profile with **SequelFlow: Remove Connection Profile**; this deletes its metadata and its
password from `SecretStorage`. Uninstalling the extension removes the extension; VS Code may retain
workspace state until the workspace is cleared.

The review history and promotion ledger are files in extension storage and are not removed by a command.
Delete `review-history.jsonl` and `promotion-ledger.jsonl` from the extension's storage directory if you
need them gone. Deleting the ledger discards the only local evidence of an unresolved promotion attempt;
check `promotion.status` first if an attempt is unknown.
