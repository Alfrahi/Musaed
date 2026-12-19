# ADR 0006 — Frontend store migrations run natively in zustand's persist middleware

- **Status:** Accepted
- **Date:** 2026-12-19
- **Scope:** `apps/web/src/lib/tauri-storage.ts`, `apps/web/src/lib/store-migrations/`, the four persisted stores (`settings`, `rag`, `model`, `model-params`), `apps/web/src/lib/ipc/migration.ts`, `packages/contracts/src/migrations.ts`

## Context

The four persisted frontend stores previously carried two parallel migration
mechanisms:

1. A frontend migration framework (`lib/migrations/orchestrator.ts`) driven from
   the storage adapter (`createTauriStorage`). It tracked schema versions in a
   dedicated store key (`__musaed_store_version_<file>`), ran a registry of
   per-version transforms, and wrote the result back to the store file.
2. The `migrate(persistedState, version)` handler in each store's persist
   config, described in comments as a "safety net".

Mechanism 1 never worked on real upgrade paths, because it operated on a
persisted shape the persistence layer does not produce. zustand's persist
middleware (verified against the installed source, `zustand@5.0.15`,
`esm/middleware.mjs`) writes every store file as the envelope
`{ state, version }` and, on a version mismatch at hydration, calls the store's
own `migrate` with the **inner state** (`deserializedStorageValue.state`) and
the persisted version. The orchestrator, however, unwrapped its input with a
`'data' in persistedState` check — a key the persist middleware never writes —
so every registered transform received the whole `{state, version}` envelope.
The consequences by store:

- **rag (v3):** the v1→v2 transform validates its input with a schema that
  requires `projects`/`projectIds`/`activeProjectId` at the top level. Fed the
  envelope, the parse throws; the runner treats this as a failed migration and
  writes nothing, while its parallel version key never advances — so the same
  failing migration was re-attempted on every launch, and the store's data
  never reached the current schema through that path.
- **settings (v5):** the transforms treated the envelope as a settings object;
  successful runs merged defaults over the envelope's keys and wrote the result
  back **envelope-stripped** (a bare object under the store key), mangling the
  persisted file for the next hydration.
- **model / model-params (v1):** the registered transforms were duplicates of
  what the stores' native `migrate` already did correctly.

Meanwhile mechanism 2 — the store's native `migrate` — was the path that
actually received the correct state on every real upgrade, because zustand's
hydrate compares the envelope version with the store version and hands
`migrate` the inner state. The "safety net" was, in practice, the only working
mechanism.

Separately, the typed IPC bridge exposed `migrationApi.run`/`migrationApi.rollback`
wrappers for `cmd_run_migrations`/`cmd_rollback_migrations`. Those commands are
registered for the ACL validator but granted to no capability
(`src-tauri/permissions/migrations-destructive.toml` is referenced by no
capability), so the webview cannot invoke them: the wrappers were dead API
surface inviting future wiring into guaranteed runtime denials.

## Decision

Frontend store schema evolution consolidates on zustand's native persist
mechanism as the single migration path:

- Each persisted store's `migrate(persistedState, version)` is the canonical
  migration. The previously registered transforms are preserved, re-homed into
  per-store modules under `apps/web/src/lib/store-migrations/` (`settings`,
  `rag`, `model`, `model-params`), and applied strictly in ascending version
  order from the persisted version to the current schema. Each module's
  entry point never throws: on a transform failure it logs through the shared
  logger and lets hydration proceed with a best-effort salvage (settings/model
  fall back to their defaults; rag keeps shape-valid raw project data).
- The storage adapter (`createTauriStorage(file)`) is a thin `StateStorage`
  again: load/get/set/save/delete with the `checkIsTauri()` localStorage
  fallback unchanged. It does not inspect, version, or rewrite persisted
  values — the `{state, version}` envelope belongs to the persist middleware,
  which re-writes it itself after a migrating hydration.
- The parallel version mechanism is deleted: no `__musaed_store_version_*` key
  is read or written, and the orchestrator (`lib/migrations/`) is removed.
- The dead IPC wrappers `migrationApi.run`/`migrationApi.rollback` are removed;
  `migrationApi.status`/`migrationApi.list` remain (read-only commands the ACL
  does grant). The `CommandMap` entries and transport schemas for all four
  migration commands stay: the contract validator requires a TypeScript entry
  for every registered Rust command, and the Rust side is unchanged.

A persisted store's `version:` literal and its migration module's transform
chain are kept in agreement by test (`<store>.migrations.test.ts` asserts
`persist.getOptions().version` equals the module constant), and the manifest
validator keeps requiring the numeric version literal in each store file.

## Alternatives considered

- **Fix the orchestrator's envelope handling (unwrap `state` instead of
  `data`).** Rejected: it would leave two version authorities (the envelope
  version and the `__musaed_store_version_*` key) that can disagree, a
  write-back path that races the persist middleware's own re-write of the same
  key, and two code paths to test on every schema change. The native `migrate`
  already runs at the only point where the correct state and version are
  available together.
- **Keep the orchestrator but make it call the store's `migrate`.** Rejected:
  the orchestrator's remaining value over the middleware is a rollback registry
  nothing calls (persisted-state downgrades are not a supported flow), plus a
  result object the caller only used to decide whether to write back — a
  decision the middleware already makes correctly.
- **Keep `migrationApi.run`/`rollback` wrappers "for completeness".** Rejected:
  the ACL deliberately denies those commands to the webview; wrappers that can
  only ever fail at runtime are contract drift, not API surface.

## Consequences

- Single version authority per store (the persisted envelope's `version`,
  compared by the persist middleware) and a single migration code path per
  store, each unit-testable and round-trip-testable from every older persisted
  version.
- The retry-every-launch failure mode is impossible by construction: there is
  no parallel gate that can fail while the store data stays stale. A store
  either hydrates at the current version (no migration) or runs `migrate`
  once and has the middleware rewrite the envelope.
- Stale `__musaed_store_version_*` keys written by prior installs are inert:
  nothing reads them. No cleanup code is added on purpose (a best-effort
  key sweep would touch unrelated user data in the store files for no
  functional gain); the keys disappear as users' store files are rewritten.
- Stores already mangled by the old write-back self-heal where the mangled
  object retained the inner `state` (the old merge spread the envelope, so the
  `state` key survived and today's `migrate` receives it); where the mangling
  dropped data, hydration falls back to defaults — the same behavior those
  installs already had, with no further decay.
- The contracts package loses the frontend-only migration framework types
  (`MigrationFn`, `MigrationResult`, `MigrationErrorCode`, rollback registries,
  and the unused `RunMigrationsRequest` schema). The wire contracts the
  `CommandMap` consumes (`RunMigrationsResponse`, `MigrationStatus`,
  `MigrationInfo`) are unchanged, so `validate:contracts --strict` and
  `validate:acl` are unaffected.
- Adding a store schema version is now: bump the store's `version:` literal,
  add the transform to its `lib/store-migrations/<store>.ts` chain, extend the
  module's version constant, and add a round-trip test seeding the previous
  version's envelope.

## Migration and rollback considerations

- No persisted shape changes: store files remain `{state, version}` envelopes
  written by the persist middleware, exactly as before. Older envelopes
  hydrate through the same `migrate` they would have reached anyway — now with
  transforms that actually receive the inner state.
- Reverting this decision means restoring the previous adapter and
  orchestrator; persisted envelopes are unaffected either way, so the change is
  reversible without data migration.
- The Rust migration framework and its four commands are intentionally
  untouched: backend SQLite migrations keep their own runner, and the
  destructive commands remain registered-but-unreachable from the webview.
