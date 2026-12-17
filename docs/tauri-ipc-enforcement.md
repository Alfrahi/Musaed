# Tauri IPC Access Enforcement

This document describes how Musaed enforces the IPC layer as the sole entry point to Tauri functionality.

## Rule

**All access to Tauri APIs must go through the IPC bridge layer:**

- ✅ Consumers import the bridge facade: `apps/web/src/lib/ipc.ts`
- ✅ Only the transport module may load `@tauri-apps/*`: `apps/web/src/lib/ipc/transport.ts`

Direct access to `window.__TAURI__`, `window.__TAURI_INTERNALS__`, or imports from `@tauri-apps/*` packages is **forbidden** everywhere else — statically (`import ... from`) and dynamically (`await import(...)`).

## Enforcement Layers

### ESLint (`eslint.config.mjs`)

The `no-restricted-syntax` rule blocks:

1. **Global Tauri objects:**
   - `window.__TAURI__`
   - `window.__TAURI_INTERNALS__`

2. **Direct Tauri API imports:**
   - any `@tauri-apps/*` package (`@tauri-apps/api/*`, `@tauri-apps/plugin-*`, and any other package in the scope)

3. **Dynamic Tauri imports:**
   - `import('@tauri-apps/...')` with a literal specifier
   - `import(...)` with a template-literal specifier whose static prefix targets `@tauri-apps`

   Binary concatenation (`import(base + '/api/core')`) and fully variable specifiers (`import(x)`) produce no statically visible module path, so neither ESLint nor dependency-cruiser can see them — code review covers that gap.

4. **Direct `invoke()` calls:**
   - Any bare `invoke()` call not going through the IPC bridge

**Allowed exceptions** (rules disabled):

- `apps/web/src/lib/ipc/transport.ts`
- `apps/web/src/__mocks__/`
- `apps/web/src/tests/`
- `*.test.ts`, `*.test.tsx`

### Dependency Cruiser (`.dependency-cruiser.js`)

Architecture-level rules block:

1. Any dependency edge to any `@tauri-apps/*` package (except allowed files)
2. Any dependency edge to `@tauri-apps/plugin-*` (except allowed files; plugin-specific reporting variant of rule 1)
3. Any `dynamic-import` dependency-type edge to `@tauri-apps` packages (except allowed files; dynamic-specific reporting variant of rule 1)

Rule patterns match dependency-cruiser's resolved module paths, which embed the package name for npm dependencies (flat and pnpm virtual-store layouts). Note that `node_modules` is configured with `doNotFollow` (edges recorded, contents never cruised) rather than `exclude`, because excluding it would hide the edges these rules need to see.

These rules enforce feature isolation and prevent coupling to the Tauri runtime outside the IPC layer.

## Why This Matters

| Concern       | Benefit                                          |
| ------------- | ------------------------------------------------ |
| **Security**  | Filesystem access controlled via Rust only       |
| **Offline**   | No external network calls possible from frontend |
| **Testing**   | IPC layer can be mocked for unit tests           |
| **Migration** | Single point to update if Tauri APIs change      |
| **Contract**  | Clear boundary between frontend and Rust backend |

## Validation

Run these commands to verify compliance:

```bash
# ESLint validation
pnpm lint

# Architecture boundary validation
pnpm arch-check

# Full validation suite
pnpm validate
```

## Adding New IPC Commands

When extending Tauri functionality:

1. Add the Rust command in `src-tauri/src/`
2. Export it via `src-tauri/src/lib.rs`
3. Define the contract in `packages/contracts/`
4. Add the frontend wrapper in `apps/web/src/lib/ipc.ts`
5. **Do not** import Tauri APIs directly in features or components
