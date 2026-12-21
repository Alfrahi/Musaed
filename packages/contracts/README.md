# @musaed/contracts

Shared TypeScript contracts — the single source of truth for types, schemas, and constants shared between the Next.js frontend and the Tauri Rust backend.

## Responsibilities

- Define **IPC command names** and the command registry (`command-registry.ts`)
- Define **feature manifest types** that every `feature.manifest.ts` is typed against (`manifest.ts`)
- Define **Zod schemas** and **TypeScript types** for chat, conversation, RAG, Ollama, UI, and validation
- Define **migration framework contracts** (schemas, error types) for the SQLite schema migration system (`migrations.ts`)
- Define **IPC latency budgets** per command (`latency.ts`)
- Define **structured error types** (`errors.ts`)
- Provide shared **utility functions** (error sanitization and log-context redaction)

## Architecture

```
packages/contracts/
├── package.json         # name: @musaed/contracts, main: ./src/index.ts
├── tsconfig.json        # extends root tsconfig, rootDir: ./src
└── src/
    ├── index.ts          # PUBLIC BARREL — re-exports everything below
    ├── index.test.ts     # Smoke tests for the barrel
    ├── latency.test.ts   # IPC latency budget coverage tests
    ├── serde-fixtures.test.ts # Cross-language serde/zod fixture tests
    ├── command-registry.ts  # COMMAND_VERSIONS registry + SHARED_COMMANDS + CommandName type
    ├── manifest.ts        # FeatureManifest interface (typed contract for feature.manifest.ts)
    ├── migrations.ts     # Migration framework contracts (schemas, error types)
    ├── latency.ts        # IPC_LATENCY_BUDGETS per command
    ├── errors.ts         # BackendError type + error code constants
    ├── constants.ts      # App-wide constants
    ├── redactedThinking.ts # Redacted thinking block handling
    ├── validation-limits.ts # Input validation limits
    ├── types/             # Inferred TypeScript types (z.infer of the schemas)
    │   ├── ollama.ts      # Ollama model, health, chat types
    │   ├── chat.ts        # Chat message, streaming types
    │   ├── conversation.ts # Conversation metadata, message types
    │   ├── rag.ts         # RAG project, chunk, search result types
    │   ├── ui.ts          # UI state types
    │   └── web-worker.d.ts # Web worker type declarations
    ├── schemas/           # Zod schemas (runtime validators) — flat, one file per domain
    │   ├── chat.ts
    │   ├── context-menu.ts
    │   ├── conversation.ts
    │   ├── dialog.ts
    │   ├── menu-bar.ts
    │   ├── metrics.ts
    │   ├── ollama.ts
    │   ├── rag.ts
    │   ├── tray.ts
    │   └── validation.ts
    └── utils/
        ├── sanitize.ts
        ├── sanitize.test.ts
        └── redact-context.test.ts
```

## Public API

Everything is re-exported from `src/index.ts`. Import from the barrel only:

```ts
import { type FeatureManifest, COMMAND_VERSIONS, type ChatMessage } from '@musaed/contracts';
```

### Public re-export rule

Any module added under `packages/contracts/src/` that is consumed cross-package **must** be re-exported from `src/index.ts` in the same commit. Sub-path imports like `@musaed/contracts/migrations` are forbidden — they rely on consumer-side path resolution and may break under tooling changes. CI greps for sub-path imports across `apps/` and `src-tauri/` and fails the build when found (see `STANDARDS.md §7.2`).

## Key exports

| Export                | Module                | Purpose                                                       |
| --------------------- | --------------------- | ------------------------------------------------------------- |
| `COMMAND_VERSIONS`    | `command-registry.ts` | Registry of every IPC command name (source of truth)          |
| `SHARED_COMMANDS`     | `command-registry.ts` | Commands callable by any feature without manifest declaration |
| `CommandName`         | `command-registry.ts` | Union type of all command names                               |
| `FeatureManifest`     | `manifest.ts`         | Interface for feature.manifest.ts files                       |
| `FeaturePublicApi`    | `manifest.ts`         | Interface for the publicApi section of manifests              |
| `BackendError`        | `errors.ts`           | Structured error type returned by Rust commands               |
| `ApiResponse<T>`      | `index.ts`            | Wrapper for IPC responses (`{ success, data, error }`)        |
| `IPC_LATENCY_BUDGETS` | `latency.ts`          | Per-command latency thresholds in ms                          |
| Zod schemas           | `schemas/*.ts`        | Runtime validators for IPC payloads                           |
| TypeScript types      | `types/*.ts`          | Domain types (ollama, chat, conversation, rag, ui)            |

## Development

```bash
# Type-check
pnpm --filter @musaed/contracts type-check

# Lint
pnpm --filter @musaed/contracts lint
```

## IPC contract validation

Breaking-change detection between Rust `#[tauri::command]` signatures and the TypeScript `CommandMap` is enforced at CI time by:

```bash
pnpm validate:contracts --strict
```

This cross-checks argument count, names, types, and return types. There is no runtime versioning scheme — any contract drift between Rust and TypeScript fails the build (see `STANDARDS.md §7.4`).

## Related documentation

- [Root README](../../README.md)
- [STANDARDS.md §7 — IPC and Contracts](../../STANDARDS.md)
- [Tauri IPC Enforcement](../../docs/tauri-ipc-enforcement.md)
