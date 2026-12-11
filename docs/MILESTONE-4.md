# Milestone 4 acceptance report

Status: **snapshot type fidelity PASS; packaged-agent verification recorded below.**
Date: 2026-12-08.
Scope: recreate user-defined `enum`, `domain`, and composite types in the sandbox instead of warning
that tables using them may fail, and fail closed before provisioning when a type cannot be reproduced.

This report records what was changed and what was executed. It does not claim a native PostgreSQL run,
Docker support, or a VS Code host check that was not available here.

## Environment

- macOS (darwin), Node.js 26.13.1, npm 11.20.0.
- No native PostgreSQL server, `psql`, `pg_isready`, `docker`, or `code` binary.
- Runtime tests use PGlite 0.6.1 (`PostgreSQL 19.0 (PGlite 0.6.1)`), both embedded and as a PostgreSQL
  wire-protocol socket server.
- Repository state: no commits; all files are working-tree files.

## Problem

`introspectSchema` read `enum`, `domain`, and composite types but did not use them to build sandbox
DDL. It reported a warning saying they were not recreated, so any table using one failed during
`sandbox.create`. Three defects were found while fixing this:

1. The user-type catalog query excluded every type with a `pg_class` row. That was meant to skip table
   row types, but standalone composite types (`CREATE TYPE ... AS (...)`) also have a `pg_class` row,
   so composites were never even reported.
2. Enum labels were read with `string_agg(..., ',')` and split on commas. A label containing a comma
   was corrupted.
3. Type names in table columns were used as `format_type` returned them. A source whose `search_path`
   made a user type visible could yield an unqualified name that the sandbox could not resolve.

## What changed

### Catalog metadata

`src/agent/postgres/introspect.ts` now reads:

- enum labels as a real `text[]` in enum order, not a comma-joined string;
- the domain base type and its namespace, `NOT NULL`, default expression, explicit collation, and
  `CHECK` constraints;
- composite attributes with their type, type namespace, ordinal, and explicit collation;
- the namespace of every table column's declared type.

Standalone composite types are distinguished from table row types by `pg_class.relkind = 'c'`.
`UserTypeInfo` and `ColumnInfo` carry the new fields, and `schemas` now includes schemas that contain
only types or sequences, not just schemas that contain tables.

### Sandbox DDL

`src/agent/sandbox/snapshot.ts` emits, before any table:

- `CREATE TYPE ... AS ENUM (...)` with escaped labels;
- `CREATE DOMAIN ... AS base [COLLATE ...] [DEFAULT ...] [CONSTRAINT ... CHECK (...)] [NOT NULL]`;
- `CREATE TYPE ... AS (attribute type [COLLATE ...], ...)`.

Types are topologically ordered by their actual dependencies, so a composite named before its enum in
catalog order is still created after it. A dependency cycle is rejected with a clear error. Table
columns that use a non-`pg_catalog` type are schema-qualified from the catalog namespace, so the
generated DDL does not depend on the sandbox `search_path`.

A table column that uses a range or multirange type now aborts `buildSnapshot` with an explicit message
before any DDL is generated. The same check follows a supported domain or composite type into an
unsupported dependency. This is fail-closed: the snapshot is never applied with a missing type.

### Fingerprint

The canonical schema fingerprint is now `v: 4`. It adds:

- each column's type namespace;
- domain base namespace, collation, and check constraints;
- composite attribute names, types, type namespaces, and collations.

Changing an enum label set, a composite attribute, or a domain check now changes the fingerprint.

### Protocol

`src/protocol/agent.ts` extends `columnInfoSchema`, adds `compositeAttributeInfoSchema` and
`domainConstraintInfoSchema`, and extends `userTypeInfoSchema` with the new optional fields. The
response-contract validation from Milestone 3 therefore covers the richer type metadata as well.

### Conformance

The shared conformance fixture now creates an enum, a domain over `numeric(12,2)` with a check, and a
composite type, and uses them in `app.orders`. A new `user-types` check casts values through each type
and verifies that the recreated domain rejects a negative value. The suite is now eleven checks and
passes through both the PGlite worker and the shared session executor.

## Evidence

Commands were run from the repository root with Node on `PATH`:

- `npx tsc --noEmit` — **PASS**, no errors.
- `npm run lint` — **PASS**, no errors or warnings.
- `npx prettier --check .` — **PASS**.
- `npx vitest run` — **PASS**, 10 files, 115 passed, 1 skipped (the native provider run).
- `test/sandbox.test.ts` — **PASS**: enum/domain/composite recreation, dependency ordering, data
  round-trip, domain check enforcement, and early rejection of a range type.
- `test/hardening.test.ts` — **PASS**: enum labels, composite attributes, and domain checks all change
  the `v: 4` fingerprint; a table with a composite column is blocked from promotion.
- `test/provider-conformance.test.ts` — **PASS**, 11 checks through the PGlite worker and the session
  executor path.
- `npm run package` — **PASS**, see the packaged hash below.
- `npm run verify:vsix` — **PASS**, the packaged agent provisions a sandbox that includes an enum, a
  domain, and a composite type, verifies each round-trips and that the domain check is enforced,
  captures a write, plans, and applies a promotion.
- `npm audit --omit=dev` — **PASS**, 0 vulnerabilities.

Packaged artifact: `sequelflow-0.1.0.vsix`, 8,648,865 bytes, SHA-256
`02c542e9accf9717a8ed0629f2c655e91825d1de18fdf06ed2e7881190fc242c`.

## Honest scorecard

| Area                                                     | Result              |
| -------------------------------------------------------- | ------------------- |
| Enum types, including labels with commas                 | **PASS**            |
| Domains: base, default, `NOT NULL`, collation, check     | **PASS**            |
| Composite types and their attributes                     | **PASS**            |
| Inter-type dependency ordering and cycle rejection       | **PASS**            |
| Schema-qualified column type references                  | **PASS**            |
| Range/multirange rejection before provisioning           | **PASS**            |
| Fingerprint covers type shape                            | **PASS**            |
| Composite-column promotion fails closed                  | **PASS**            |
| Conformance through PGlite worker and session executor   | **PASS**            |
| Packaged VSIX recreates and enforces user types          | **PASS**            |
| Native PostgreSQL sandbox execution                      | **NOT TESTED**      |
| Docker sandbox provider                                  | **NOT IMPLEMENTED** |
| VS Code activation, webview, and `SecretStorage` runtime | **NOT TESTED**      |

## Residual gaps

- Range, multirange, and extension-owned types are not recreated. Range use is rejected; an
  extension-owned base type still fails inside the generated `CREATE DOMAIN`/`CREATE TYPE`.
- Domain defaults and check expressions are copied from the catalog. If they call a user-defined
  function that is not copied, provisioning fails rather than silently changing the constraint.
- Composite attributes are recreated with their type and explicit collation. Storage options and
  constraints attached to individual attributes are not represented.
- Composite columns are recreated in the sandbox but not promotable: captured composite values arrive as
  JSON objects while the driver returns composite text, so a table with a composite column is blocked
  from promotion rather than compared incorrectly.
- The `v: 4` fingerprint is not comparable with `v: 3` fingerprints. Plans and snapshots are
  in-memory and single-use in this release, so no stored artifact is migrated.
- Native PostgreSQL execution, Docker, and the VS Code runtime remain unverified here.

## Next milestone candidates

1. Run the full source/target and sandbox flow against a native PostgreSQL server, including TLS modes.
2. Add a CI job that provides PostgreSQL and runs the native conformance suite on every change.
3. Exercise the extension, webview, and `SecretStorage` in a VS Code Extension Development Host.
4. Add typed per-method client overloads so controller casts can be removed entirely.
