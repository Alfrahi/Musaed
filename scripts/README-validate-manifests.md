# validate-manifests.mjs

This script validates the consistency between feature manifests
(`feature.manifest.ts`) and the actual feature sources — stores and barrel
exports. Every file is parsed with the TypeScript compiler API (no text
scraping), so formatting, comments, and re-export styles cannot hide drift,
and a malformed manifest fails loud instead of silently shrinking a check to
a no-op.

## What it validates

1. **Manifest presence/structure**: every feature directory must declare a
   `feature.manifest.ts` carrying the `FeatureManifest` contract fields
   (`name`, `publicApi` with hooks/components/utils, `ipcEndpoints`,
   `dependencies`; `stateSchemas`/`failureModes` optional) as plain object
   literals with string-literal arrays, and `name` must match the directory.
2. **publicApi ↔ barrel consistency**: the names declared under `publicApi`
   must exactly match the runtime value exports of the feature's `index.ts`
   barrel, in both directions (a declared-but-unexported name fails, and so
   does an exported-but-undeclared name). Every export style is enumerated:
   named re-exports, bare `export { ... }` of local bindings, default
   exports, namespace re-exports, and recursive `export * from '...'`.
   Type-only re-exports carry no runtime surface, and the barrel's re-export
   of its own `feature.manifest` module is architectural metadata (consumed
   by the composition root), so neither counts as a public-API export.
3. **stateSchemas consistency**: the version declared in the manifest must
   match the actual store version (the persist config's `version:` literal or
   a `<NAME>_VERSION` constant in the store file).
4. **failureModes note (non-blocking)**: warns (does not fail) when a feature
   declares IPC endpoints but no `failureModes` in its manifest
   (STANDARDS.md §13 — a SHOULD-level documentation expectation).

## Deliberately not checked here

- **IPC endpoint usage vs. declarations**: `ipcEndpoints` and `failureModes`
  are documentation. Call-site scraping was removed as fragile and
  duplicative of the authoritative IPC gates: command/contract alignment is
  machine-checked by `pnpm validate:contracts --strict`, command ⇄
  permission coverage by `pnpm validate:acl`, and command registration by
  the transport itself.
- **Cross-feature dependency rules**: `scripts/codegen-feature-deps.mjs`
  extracts each manifest's `dependencies:` array into
  `apps/web/src/generated-feature-deps.json`, and `.dependency-cruiser.js`
  derives the per-feature import rules from that generated file. That
  pipeline is guarded by `scripts/dep-cruiser-guard.test.mjs`
  (`pnpm test:arch`), so a manifest edit without regenerating the dependency
  metadata fails CI independently of this script.

## Special cases handled

- **messageStore**: skipped for version checks because message state lives in
  the Rust backend (the frontend keeps an in-memory cache only).

## How to use

```bash
# Run the validation
node scripts/validate-manifests.mjs

# The script is also integrated into the CI pipeline via:
pnpm validate:manifests
pnpm validate   # runs lint + type-check + i18n + validate:manifests

# Self-tests (live tree + synthetic fixtures pinning each check's behavior).
# Also wired into CI and the `gate` script next to the validator itself:
pnpm test:manifests
```

## What happens when validation fails

When inconsistencies are found:

1. The script outputs detailed error messages showing exactly what doesn't
   match.
2. The script exits with a non-zero status code.
3. CI fails, preventing the inconsistencies from being merged.

## Examples of errors the validator catches

```
❌ Public API 'exportToMarkdown' is declared in the manifest but not exported from index.ts.
❌ Export 'undeclaredProbe' from index.ts is not declared in the manifest publicApi.
❌ Version mismatch for conversationStore: manifest declares 3, store has 1.
❌ Feature directory 'search' has no feature.manifest.ts.
❌ search: `dependencies` is required by the FeatureManifest contract.
```

This script ensures that the architecture contract defined in STANDARDS.md
§19 (Architecture Drift Prevention) is actually enforced, preventing silent
drift between manifests and implementation.
