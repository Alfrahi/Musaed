# ADR 0004 — Feature manifest validation: typed contracts, compiler-based barrel checks, generated dependency rules

- **Status:** Accepted
- **Date:** 2026-12-19
- **Scope:** `apps/web/src/features/*/feature.manifest.ts`, `scripts/validate-manifests.mjs`, `scripts/codegen-feature-deps.mjs`, `.dependency-cruiser.js`

## Context

Every feature declares a typed manifest (`feature.manifest.ts`) with its public
API, IPC endpoints, state schema versions, and feature dependencies. The
original validator enforced these declarations by scraping TypeScript source
with regular expressions (~600 lines): publicApi strings were matched against
barrel files, endpoint usage was grepped from call sites. Regex parsing of
TypeScript broke on comments, strings, multi-line formatting, and re-export
styles — it produced both false failures and silent blind spots, and it
re-derived (worse) facts the compiler already knows. Meanwhile the
cross-feature dependency rules must stay machine-enforced: features may import
only siblings they declare, and `layout` is the composition-root exception.

## Decision

Manifest enforcement keeps three machine layers, each doing only what it is
best at:

1. **Typed contracts.** Manifests are typed against the shared
   `FeatureManifest` interface, so structural mistakes fail type-check before
   any script runs.
2. **Compiler-based cross-checks** (`validate-manifests.mjs`, TypeScript
   compiler API): manifest presence/structure, publicApi ↔ barrel exports
   checked in both directions (runtime value exports only; the manifest
   module's own re-export and type-only re-exports do not count), and
   stateSchemas ↔ store persist versions. Parsing is AST-based, so formatting
   and comments cannot hide drift, and a malformed manifest fails loud instead
   of shrinking a check to a no-op.
3. **Generated dependency enforcement.** `codegen-feature-deps.mjs` emits
   `generated-feature-deps.json` from the manifests; `.dependency-cruiser.js`
   derives one "no undeclared sibling imports" rule per feature from that
   file (guarded by a test that fails the build if the generated file is
   missing or the rule set drifts), and `codegen:feature-deps:check` keeps the
   generated file honest in CI.

Manifest `ipcEndpoints` and `failureModes` entries are documentation: the
authoritative IPC surface checks live where they cannot lie — command ⇄
signature alignment (`validate:contracts`), command ⇄ permission coverage
(`validate:acl`) — and this validator deliberately does not re-derive them by
scraping call sites.

## Alternatives considered

- **Keep the regex validator.** Rejected: it duplicated compiler semantics
  with worse fidelity and needed constant patching for formatting variants.
- **Drop manifests and rely on dep-cruiser alone.** Rejected: manifests are
  the input that _generates_ the dep-cruiser rules and the feature-dependency
  metadata; deleting them would move the boundary list into hand-maintained
  config and lose the machine-checked manifest↔barrel↔store consistency.
- **Enforce ipcEndpoints/failureModes by scraping feature call sites.**
  Rejected: the contract validator and ACL validator already guarantee those
  invariants at their own boundaries; a scraper would be a second, weaker
  implementation of the same check.

## Consequences

- Manifest checks are exact (compiler semantics) and far smaller to maintain.
- Adding a feature requires: a manifest, a barrel that matches its publicApi
  declaration, and (if it imports siblings) declared dependencies — everything
  else is generated or compiler-checked.
- Stylistic manifest fields are documentation-only by design; reviewers should
  not expect `failureModes` prose to be machine-validated beyond presence.
- The generated `generated-feature-deps.json` must be committed; CI fails when
  it is stale (codegen `--check`), which keeps the dep-cruiser rules from
  silently diverging from the manifests.

## Migration and rollback considerations

No runtime behavior depends on the validator implementation; reverting to any
prior enforcement style is a script-level change. The generated dependency
file's format is consumed by dep-cruiser config and the guard test — changes
to it must update both together.
