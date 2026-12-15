# validate-manifests.mjs

This script validates the consistency between feature manifests (`feature.manifest.ts`) and their corresponding stores and barrel exports, addressing the critical issues from the architecture review.

## What it validates

1. **stateSchemas consistency**: Ensures the version declared in the manifest matches the actual store version (`version:` literal or `*_VERSION` constant).
2. **publicApi consistency**: Ensures hooks, components, and utils declared in the manifest are actually exported in `index.ts`. Supports both named and `default as` re-export patterns from `./components/*`, `./hooks/*`, `./utils/*`, and `@/store/*`.
3. **failureModes warning**: Warns (does not fail) when a feature declares IPC endpoints but no `failureModes` in its manifest (STANDARDS.md §13).
4. **IPC endpoint drift check** (`checkIpcEndpointDrift`): Verifies in both directions that a feature's manifest and its source agree on IPC usage:
   - every endpoint declared in the manifest must be used — either by the feature's own source, or by a shared-infrastructure module (`@/lib/*`, `@/store/*`, `@/hooks/*`) that the feature imports (e.g. the message persistence wrapper shared with the stream coordinator in `src/store`). Attribution is import-scoped: a call living in shared code counts only for features that actually import that module, so it can never mask a stale declaration in some other feature;
   - every endpoint the feature's own source calls must be declared in its manifest. Direction 2 inspects the feature's own source only, so consumption routed exclusively through a shared wrapper is not mechanically enforced (enforcing it would, for example, force the composition root to declare the endpoints its shared shortcuts call, contradicting its documented delegation). By convention, a feature consuming an endpoint through a wrapper declares it; the wrapper's call site is covered by the declaring feature's direction-1 check.

## Findings addressed

### Critical Issue: Feature manifest vs. store version drift

- **Problem**: Manifests declared `stateSchemas` versions that didn't match the actual store versions.
- **Example (now fixed)**: `conversation/feature.manifest.ts` declared `conversationStore: 3` but `conversation-store.ts` has `version: 1`.
- **Solution**: The validator parses `stateSchemas` from each manifest, reads the `version:` (or `*_VERSION` constant) from the matching store file, and fails on mismatch. The mismatches surfaced by the validator have been corrected in the manifests.

### Critical Issue: persistenceSchemas manifest claimed non-existent store names

- **Problem**: Manifests declared `persistenceSchemas` with versioned names that didn't match actual store names.
- **Example (now fixed)**: `conversation/feature.manifest.ts` declared `'musaed-conversation-storage-v2'` but the store uses `'musaed-conversation-storage'`.
- **Resolution**: `persistenceSchemas` was removed from all manifests and the validator after Phase 3 #10 removed `persist` middleware — the field is no longer relevant since stores no longer self-declare a `name:` literal.

### Special cases handled

- **modelStore**: Version check reads the `MODEL_STORE_VERSION` constant.
- **messageStore**: Skipped for version checks because message state lives in the Rust backend (in-memory cache only).

## How to use

```bash
# Run the validation
node scripts/validate-manifests.mjs

# The script is also integrated into the CI pipeline via:
pnpm validate:manifests
pnpm validate   # runs lint + type-check + i18n:check + validate:manifests
```

## What happens when validation fails

When inconsistencies are found:

1. The script outputs detailed error messages showing exactly what doesn't match.
2. The script exits with a non-zero status code.
3. CI fails, preventing the inconsistencies from being merged.

## Example output (all checks passing)

```
Validating feature: conversation
  ✅ Version match for conversationStore: 1
  ⚠️  messageStore is handled by Rust backend, skipping version check
  ✅ Version match for streamingStore: 2
  ✅ Hook 'useChatActions' is exported
  ✅ Util 'initializeConversations' is exported

Validating feature: library
  ✅ Version match for modelStore: 1
  ✅ Component 'ModelLibrary' is exported
  ✅ Component 'ModelCard' is exported
  ✅ Component 'ModelSelector' is exported

✅ All validations passed.
```

## Example of the errors the validator catches

```
❌ Version mismatch for conversationStore: manifest declares 3, store has 1
❌ Component 'ProjectList' declared in manifest but not exported in index.ts
❌ Store file not found: conversation-store.ts
```

This script ensures that the architecture contract defined in STANDARDS.md §19 (Architecture Drift Prevention) is actually enforced, preventing silent drift between manifests and implementation.
