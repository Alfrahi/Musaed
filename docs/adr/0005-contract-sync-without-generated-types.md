# ADR 0005 — Cross-language contract sync without generated TypeScript types

- **Status:** Accepted
- **Date:** 2026-12-19
- **Scope:** `src-tauri/Cargo.toml`, `src-tauri/build.rs`, `scripts/validate-contracts.mjs`, `src-tauri/tests/serde_fixtures.rs`, `packages/contracts/src/serde-fixtures.test.ts`

## Context

The Rust payload structs (conversation models, RAG types, payload models) and
the TypeScript contract package must stay wire-compatible. The repository
previously carried `specta::Type` derives on those structs "for a future
TypeScript type exporter", but no exporter existed: `build.rs` produced no
output, nothing consumed generated types, and every struct change required
maintaining the derives by hand. The actual sync mechanisms that exist and are
CI-enforced are:

- `pnpm validate:contracts --strict` — parses every `#[tauri::command]`
  signature and cross-checks command names, argument count/names, and
  (conservatively) types against the TypeScript `CommandMap`.
- Checked-in serde round-trip fixtures — Rust serializes representative
  instances of the core structs (`Message`, `Conversation`, `ChatSettings`,
  with optional fields both populated and omitted) and pins the JSON;
  `packages/contracts` parses the same files with the matching zod schemas, so
  a field rename/retype on either side fails at least one suite.
- Codegen — validation limits and Rust `Default` impls are generated from the
  shared TypeScript constants with `--check` gates.

## Decision

Remove the unused `specta::Type` derives and the `specta` dependency. Wire
compatibility remains enforced by the signature validator, the serde fixture
round-trip, and the codegen `--check` gates described above. If generated
TypeScript types are ever needed, reintroduce specta together with a real
exporter at that time.

## Alternatives considered

- **Wire a real exporter (e.g. `specta-typescript`) now.** Rejected: there is
  no consumer for generated TS types today — the frontend imports the
  hand-written zod schemas, which double as runtime validators, something a
  generated-types-only pipeline does not provide. Adding a generator means a
  new build step, a generated artifact to commit and review, and a drift gate,
  for an artifact nothing imports.
- **Keep the derives dormant until an exporter is needed.** Rejected: dead
  derives give a false impression of synchronization (nothing checked them),
  they must be maintained across every struct change, and they pin a
  `2.0.0-rc` dependency in the build graph for zero current value.
- **Adopt `specta::serde_types!`-style schema-level validation inside
  `validate:contracts`.** Rejected for now: the validator's conservative
  structural matching plus the fixtures already catch the realistic drift
  classes (command surface changes, field renames/retypes on the fixture-
  covered structs) without coupling the CI script to a Rust proc-macro
  ecosystem at release-candidate versions.

## Consequences

- The build graph loses one release-candidate dependency and the struct
  definition sites lose noise; `build.rs` documents that no type-export step
  exists by design.
- Coverage boundary: the serde fixtures pin only the structs they include
  (the conversation domain). Drift in a non-fixture struct's _field shape_
  is caught only when it breaks a command signature or a fixture — accepted,
  because wire compatibility, not TS naming, is the contract. New core structs
  should add fixture files (the pattern is deliberately cheap).
- Reintroducing specta later is additive: re-add the dependency and derives,
  add the exporter, and wire its output into the existing contract checks.

## Migration and rollback considerations

- `specta` was a build-time-only capability (no runtime code paths referenced
  it beyond derives), so removal has no behavioral effect on the binary and
  no data or wire-format impact; reverting means re-adding the dependency and
  the derives.
- Related, deliberately _not_ changed: the backend keeps both `log` and
  `tracing` facades (see the "Logging crates" note in `src-tauri/README.md`
  for the consolidation assessment).
