# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for a security problem. Report it privately through the
repository's GitHub **Security > Report a vulnerability** flow, or contact the maintainers listed in
`package.json` / the repository profile.

Include:

- the affected version or commit,
- a description of the issue and its impact,
- reproduction steps or a proof of concept,
- any suggested mitigation.

You can expect an acknowledgement within a reasonable period. Please give maintainers time to
investigate and ship a fix before public disclosure.

## Supported versions

This project is pre-release (0.1.x). Security fixes are made on the default branch. There is no
long-term support promise yet.

## Scope

SequelFlow runs database queries by design, so the following are in scope only when they cross a
boundary the design is supposed to enforce:

- secrets leaking from `SecretStorage` into settings, logs, webview content, or error messages,
- the webview executing arbitrary target SQL or bypassing agent-side plan storage,
- source sessions performing writes despite the read-only policy,
- promotion applying without schema-fingerprint, plan-digest, expiry, target-identity, or before-image
  re-verification,
- promotion applying to a table while skipping a user trigger, rewrite rule, or RLS check,
- replaying a plan whose commit outcome is unknown,
- policy-engine bypasses that make an unsupported statement executable in the sandbox,
- capture-trigger spoofing that causes Sequelflow's own trigger to be ignored or a user trigger to be
  silently trusted,
- a malformed agent response being accepted as validated state after the response-contract check
  should have rejected it,
- path traversal or code execution in the agent or sandbox worker,
- Docker sandbox isolation escaping its declared limits (capabilities, privileges, host networking,
  writable host paths, or image mutability),
- a Docker sandbox leaving containers, networks, tmpfs data, or credential files behind.

Issues that require the user to deliberately run destructive SQL in their own sandbox, or that only
reflect documented limitations (see `docs/LIMITATIONS.md`), are usually out of scope.

## Operational guidance

- Use dedicated, least-privilege database roles for source and target profiles.
- Treat the local agent process as holding the credentials you supply for the duration of a session.
- Do not run SequelFlow against databases you would not allow a local tool to modify through the
  promotion path.
- The Docker sandbox is opt-in. It requires the Docker daemon, an explicit consent setting, and a
  digest-pinned image. Docker is not a hard security boundary against a hostile Docker administrator
  or a local user who can already control the daemon; enable it only when that trust model is
  acceptable. SequelFlow removes the container, its tmpfs data, the network, and the temporary credential file
  on close and on failure, but a host crash can leave labelled resources behind
  (`docker ps -a --filter label=sequelflow.sandbox=true`).
