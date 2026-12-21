# Schema Migration Framework

## Overview

Schema evolution in Musaed runs in two independent systems:

- **Frontend (zustand stores):** each persisted store migrates its own state
  through zustand's native persist `version` + `migrate` mechanism, with the
  version transforms re-homed into per-store modules under
  `apps/web/src/lib/store-migrations/`. See
  [ADR 0006](./adr/0006-frontend-store-migrations-via-zustand.md) for why the
  stores consolidate on the native mechanism.
- **Backend (Rust/SQLite):** a code-based migration framework under
  `src-tauri/src/migrations/` with version tracking, checksum-verified step
  integrity, rollback support, and idempotent execution (conversations v7,
  rag v7).

The two systems share no runtime code. The only shared surface is the read-only
IPC reporting API for the backend migrations (`migrationApi.status/list`).

## Architecture

```text
Migration Framework Architecture
├── Frontend (TypeScript) — native zustand persist migrate
│   ├── apps/web/src/lib/store-migrations/
│   │   ├── settings.ts        # settings-store transform chain (v5)
│   │   ├── rag.ts             # rag-store transform chain (v3)
│   │   ├── model.ts           # model-store transform chain (v1)
│   │   └── model-params.ts    # model-params-store transform chain (v1)
│   ├── apps/web/src/lib/tauri-storage.ts   # thin StateStorage adapter
│   └── apps/web/src/store/*.ts             # persist configs (version + migrate)
│
└── Backend (Rust)
    ├── src-tauri/src/migrations/
    │   ├── mod.rs               # Main orchestrator (run_migrations, rollback_to_version)
    │   ├── version_tracker.rs   # Version persistence
    │   ├── commands.rs          # Tauri IPC commands
    │   ├── service.rs           # Async thin-adapter service layer
    │   ├── conversations/       # Conversation DB migrations
    │   └── rag.rs               # RAG DB migrations
    └── src-tauri/src/migrations/*.test.rs  # Integration tests
```

## Design Principles

### 1. **Sequential Execution**

Migrations run in strict version order. No skipping versions ensures data transformations apply correctly.

### 2. **Single Version Authority**

- Frontend: the persisted envelope's `version`, compared by zustand's persist
  middleware against the store's `version:` config.
- Backend: the `_<target>_migrations` version table.

### 3. **Idempotent Execution**

Frontend transforms are written so re-application is a no-op (merges over
defaults, guarded backfills); backend migrations check the applied version
before running.

---

## Frontend: Zustand Persistence Migrations

### How the native mechanism works

zustand's persist middleware owns the persisted envelope. On every write it
stores `{ state, version }` under the store's `name`; on hydration it parses
the stored envelope and compares `version` with the store's configured
`version`:

- **Equal** → the persisted state is used as-is; `migrate` is not called.
- **Different** → `migrate(persistedState, version)` is called with the inner
  persisted state and the persisted version; whatever it returns is merged into
  the store and the envelope is re-written at the current version.
- **Absent key / unparseable value** → hydration falls back to the initial
  state; a parse failure is reported to the store's `onRehydrateStorage`
  callback.

The persisted envelope itself is therefore never hand-written by app code, and
schema versioning needs no sidecar key.

### Store contract

Each persisted store:

1. declares `version: <current>` in its persist config (a numeric literal —
   the manifest validator extracts it);
2. wires `migrate` to its per-store migration module's entry point;
3. keeps `partialize`/`skipHydration` semantics unchanged.

```typescript
// apps/web/src/store/settings-store.ts (excerpt)
storage: createJSONStorage(() => createTauriStorage('settings-state.json')),
version: 5,                        // must equal SETTINGS_STORE_VERSION
migrate: migrateSettingsPersisted, // canonical migration path
skipHydration: true,
```

The store `version:` literal and the migration module's chain bound
(`SETTINGS_STORE_VERSION` etc.) must agree; the round-trip tests pin this
(`persist.getOptions().version` vs. the module constant).

### Migration modules

The version transforms live in `apps/web/src/lib/store-migrations/<store>.ts`:

| Module            | Store                | Chain bound                      |
| ----------------- | -------------------- | -------------------------------- |
| `settings.ts`     | `settings-store`     | `SETTINGS_STORE_VERSION = 5`     |
| `rag.ts`          | `rag-store`          | `RAG_STORE_VERSION = 3`          |
| `model.ts`        | `model-store`        | `MODEL_STORE_VERSION = 1`        |
| `model-params.ts` | `model-params-store` | `MODEL_PARAMS_STORE_VERSION = 1` |

Each module exports:

- the current version constant (the chain bound);
- the individual transforms (`migrateXxxToVN`), for unit testing;
- the entry point zustand calls, e.g.:

```typescript
export function migrateSettingsPersisted(
  persistedState: unknown,
  version: number
): { globalSettings: ChatSettings } {
  try {
    let settings = extractPersistedSettings(persistedState);
    for (let target = version + 1; target <= SETTINGS_STORE_VERSION; target++) {
      const transform = SETTINGS_TRANSFORMS[target];
      if (transform) settings = transform(settings);
    }
    return { globalSettings: { ...DEFAULT_SETTINGS, ...settings } };
  } catch (error) {
    logger.error('Settings store migration failed; falling back to defaults', {
      fromVersion: version,
      error: String(error),
    });
    return { globalSettings: DEFAULT_SETTINGS };
  }
}
```

Entry-point rules:

- transforms run strictly in ascending version order from `version + 1` to the
  chain bound; a persisted version above the bound (payload from a newer app
  build) runs no transform and is completed by the defaults merge;
- the entry point **never throws**: a transform failure is logged via the
  shared logger and hydration proceeds with a best-effort salvage (defaults
  merge, or raw shape-valid fields for the rag store);
- transforms are idempotent (re-applying a completed chain is a no-op).

### Storage adapter

`apps/web/src/lib/tauri-storage.ts` is a thin `StateStorage`:
`createTauriStorage(filename)` maps `getItem`/`setItem`/`removeItem` onto the
command-based `storeApi` (with a `localStorage` fallback when
`checkIsTauri()` is false). It stores and retrieves the JSON envelope
verbatim — it does not inspect versions or rewrite values. Envelope
management and migration triggering belong entirely to the persist middleware.

---

## Backend: SQLite Database Migrations

### Migration Step

```rust
pub struct MigrationStep {
    pub version: u32,
    pub description: &'static str,
    /// Invariant: every element contains exactly one SQL statement
    /// (see "The single-statement invariant" below).
    pub up: &'static [&'static str],
    pub down: Option<&'static [&'static str]>,
    pub is_rollbackable: bool,
}

impl MigrationStep {
    /// Deterministic integrity digest (xxh3-64, hex) over the step's SQL.
    pub fn checksum(&self) -> String;
}
```

#### The single-statement invariant

Every element of `up` and `down` must contain **exactly one SQL statement** —
never a semicolon-separated list. The executor runs one `execute_batch` per
element, so its "duplicate column name" tolerance and its progress/warning
accounting are defined per statement; a two-statement element would make the
second statement silently share the first one's tolerance. The invariant is
enforced by a unit test (`every_step_element_is_exactly_one_sql_statement`)
that counts statements in every element of both targets using SQLite's own
tokenizer, so CI fails if a future edit bundles statements into one element.
Trigger `BEGIN…END` bodies with inner semicolons are single statements and are
handled correctly.

#### Checksum integrity

`checksum()` derives a digest from the step's current SQL — xxh3-64 over a
length-prefixed serialization of the `up` elements plus a presence marker and
the `down` elements (so "no down" and "empty down" never share a digest).
xxh3 is a fixed published algorithm with no per-process seeding, so a digest
recorded by one build verifies identically on every later build and platform
(`std`'s `DefaultHasher` is explicitly unsuitable — its permutation is not
stable across releases). Because the digest is computed from the SQL rather
than hand-maintained, it cannot drift from the statements it protects.

Behavior on every migration run (`run_migrations` and `run_migrations_sync`),
**including when the database is already at target**:

- **Recorded checksum present and matching** the shipped digest → ok.
- **Recorded checksum present and different** → hard error
  (`ChecksumMismatch`, naming target, version, and both digests). The shipped
  SQL for an already-applied version changed, so the recorded database no
  longer corresponds to the migration chain; the run never auto-skips. This
  makes shipped steps **immutable after release** — a corrected step must be a
  new version, not an edit.
- **No recorded checksum** (legacy rows written before checksums existed, and
  version stamps that never executed step SQL) → **adopted**: the shipped
  digest is written into the row (`UPDATE … WHERE version = ? AND checksum IS
NULL`) inside the same transaction as the verification pass. Adoption is
  one-directional convergence — a NULL row is never _verified_ (there is
  nothing recorded to compare against), so databases recorded by older builds
  keep booting; adoption happens on the first run after this feature ships
  regardless of whether any migration is pending, and from then on the row is
  verified like any other.

Every apply stamps the applied step's digest into the tracker
(`set_version_tx`), as do the fresh-schema stamp and the legacy `user_version`
seed. Only rows for versions with no registered step (the version-0 stamp
after a full rollback) record a NULL.

### Orchestrator API

The core runner functions are **synchronous** and take `&mut Connection`:

```rust
use crate::migrations::{run_migrations, rollback_to_version, MigrationTarget};

// Run migrations (sync, &mut Connection)
let result = run_migrations(&mut conn, MigrationTarget::Conversations, None)?;

// Rollback (sync, &mut Connection)
let result = rollback_to_version(&mut conn, MigrationTarget::Conversations, 1)?;
```

The async service layer (`src-tauri/src/migrations/service.rs`) wraps these for the Tauri commands, taking `Arc<Mutex<ConversationStore>>`:

```rust
// service.rs — async thin adapter
pub async fn run(
    conversation_store: Arc<Mutex<ConversationStore>>,
    request: RunMigrationsRequest,
) -> ApiResponse<RunMigrationsResponse>;
```

### Example: Conversation DB Migration v2

The conversations database is currently at **version 7** (`LATEST_VERSION` in `src-tauri/src/migrations/conversations/mod.rs`). Migration v2 adds performance indexes:

```rust
2 => Some(MigrationStep::new(
    2,
    "Add performance indexes",
    &[
        "CREATE INDEX IF NOT EXISTS idx_conversations_updated_at
         ON conversations(updated_at)",
        "CREATE INDEX IF NOT EXISTS idx_messages_timestamp
         ON messages(timestamp)",
    ],
    &[
        "DROP INDEX IF EXISTS idx_conversations_updated_at",
        "DROP INDEX IF EXISTS idx_messages_timestamp",
    ],
)),
```

### Version Tracking Table

The version table is named `_<target>_migrations` (e.g. `_conversations_migrations`) and includes a `checksum` column:

```sql
CREATE TABLE IF NOT EXISTS _conversations_migrations (
    version INTEGER PRIMARY KEY,
    description TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (datetime('now')),
    execution_time_ms INTEGER DEFAULT 0,
    checksum TEXT
);
```

The `checksum` column holds the applied step's digest (see "Checksum
integrity" above). Inspect it with:

```sql
SELECT version, description, applied_at, checksum
FROM _conversations_migrations
ORDER BY version;
```

---

## IPC Commands

### Frontend → Backend

Only the **read-only** migration commands are exposed to the webview through
the typed bridge as `migrationApi` (`apps/web/src/lib/ipc/migration.ts`).
Direct `invoke()` calls bypass the typed bridge and are blocked by ESLint —
always go through `migrationApi`:

```typescript
import { migrationApi } from '@/lib/ipc';

// Check migration status (used by the Settings/Diagnostics surface)
const status = await migrationApi.status('conversations');
// → { target, currentVersion, latestVersion, needsMigration }

// List the available migration steps for a target
const steps = await migrationApi.list('conversations');
// → Array<{ version, description, isRollbackable }>
```

The backend also registers `cmd_run_migrations` and `cmd_rollback_migrations`,
but they are granted to no capability
(`src-tauri/permissions/migrations-destructive.toml`), so the webview cannot
invoke them and the frontend deliberately defines no wrappers — backend
migrations run automatically on startup, and destructive re-runs/rollbacks are
an operator/backend concern, not a frontend one. Their `CommandMap` entries and
transport schemas remain (the contract validator requires a TypeScript entry
for every registered Rust command).

### Command Responses

```typescript
interface RunMigrationsResponse {
  success: boolean;
  fromVersion: number;
  toVersion: number;
  appliedMigrations: number[];
  error?: { code: string; message: string };
}

interface MigrationStatus {
  target: 'conversations';
  currentVersion: number;
  latestVersion: number;
  needsMigration: boolean;
}

interface MigrationInfo {
  version: number;
  description: string;
  isRollbackable: boolean;
}
```

The contract types and Zod schemas live in `packages/contracts/src/migrations.ts` (`RunMigrationsResponseSchema`, `MigrationStatusSchema`, `MigrationInfoSchema`) and are the single source of truth. Rust serde structs mirror these names via `#[serde(rename_all = "camelCase")]`. Note: the contract's `MigrationStatusSchema` declares an optional `lastMigratedAt`, but the Rust `MigrationStatus` struct does **not** serialize it — the wire response omits that field.

---

## Error Handling

### Frontend

Migration failures never reject out of `migrate` — the entry point catches,
logs through the shared logger (`logger.error` with the persisted version and
the error), and lets hydration proceed with the best-effort result:

- `settings` / `model` / `model-params`: fall back to their defaults;
- `rag`: keeps shape-valid raw project data (`projects`/`projectIds`/
  `activeProjectId` that survive a structural check).

A payload that cannot be parsed at all (invalid JSON, wrong envelope shape)
never reaches `migrate`: the storage adapter returns `null`/the raw value and
the persist middleware reports it to the store's `onRehydrateStorage`
callback, which logs and leaves the store at its initial state.

### Backend Error Handling

The backend maps all migration failures to a single `MIGRATION_ERROR` code (`error_codes::MIGRATION_ERROR`). The service layer returns `ApiResponse` with a `BackendError` carrying that code and a message.

---

## Testing Strategy

### Frontend Tests (Vitest)

Two layers, both co-located:

1. **Transform unit tests** (`src/lib/store-migrations/<store>.test.ts`) pin
   each version transform (snake→camel conversion, defaults backfills,
   sampling reset, RAG state normalization), the strictly-ordered chain, and
   the never-throw/idempotency guarantees of the entry point.
2. **Per-store round-trip tests** (`src/store/<store>.migrations.test.ts`)
   seed the mocked Tauri store with realistic persisted envelopes
   (`{state, version}`) for every supported older version, run
   `store.persist.rehydrate()`, and assert the migrated state fields. They
   also pin that a migrating hydration writes back a proper
   `{state, version}` envelope, and that the store's configured version agrees
   with the migration module's chain bound.

```typescript
// round-trip shape (excerpt)
seedEnvelope(backend, { state: { projects: {...}, projectIds: [...] }, version: 2 });
await useRagStore.persist.rehydrate();
expect(useRagStore.getState().projects['proj-1'].retryAttempts).toBe(0);
```

### Backend Tests (Cargo)

```rust
#[test]
fn test_run_migrations_from_scratch() {
    let mut conn = create_test_db(MigrationTarget::Conversations);
    let result = run_migrations(&mut conn, MigrationTarget::Conversations, None);
    assert_eq!(result.applied_migrations, vec![1, 2]);
}

#[test]
fn test_idempotent_migration() {
    // Run twice - should succeed both times
    let _ = run_migrations(&mut conn, MigrationTarget::Conversations, None);
    let result = run_migrations(&mut conn, MigrationTarget::Conversations, None);
    assert_eq!(result.applied_migrations.len(), 0);
}
```

---

## Creating New Migrations

### Frontend (Zustand Store)

1. **Bump the store version**: change the numeric `version:` literal in the
   store's persist config.
2. **Add the transform**: append `migrateXxxStateToV<N+1>` to
   `apps/web/src/lib/store-migrations/<store>.ts`, register it in the module's
   transform record, and bump the module's version constant.
3. **Keep the invariant**: store `version:` === module constant (the
   round-trip test asserts this — update nothing there; it will fail if you
   forget).
4. **Add tests**: extend the module's unit tests (transform behavior,
   idempotency) and the store's round-trip test matrix (seed an envelope at
   the previous version, assert the migrated fields).
5. Transforms must be idempotent and must never throw out of the entry point.

### Backend (SQLite Database)

1. **Create migration module**: `src-tauri/src/migrations/<domain>/mod.rs`

2. **Define migration**:

```rust
pub fn get_migration(version: u32) -> Option<MigrationStep> {
    match version {
        3 => Some(MigrationStep::new(
            3,
            "Add status column to chunks",
            &[
                "ALTER TABLE chunks ADD COLUMN status TEXT NOT NULL DEFAULT 'indexed'",
                "UPDATE chunks SET status = 'indexed'",
            ],
            &[
                // Cannot DROP COLUMN in SQLite < 3.35
                // Mark as non-rollbackable or use temp table approach
            ],
        )),
        _ => None,
    }
}
```

3. **Update `LATEST_VERSION`**: Increment constant
4. **Register in parent module**: Add to `get_migration()` match in `mod.rs`
5. **Add tests**: Verify SQL executes correctly, rollback safe
6. **One statement per element**: split multi-statement work across elements —
   the statement-count test fails CI otherwise
7. **Never edit a shipped step**: checksums pin shipped SQL; databases
   recorded by earlier builds fail verification if a historical step changes.
   Corrections go into a new version instead.

---

## Rollback Safety

### Safe Rollbacks ✅

- Adding nullable columns
- Creating indexes
- Adding tables
- Renaming columns (with data copy)

### Unsafe Rollbacks ❌

- Dropping columns with data
- Changing column types with incompatible data
- Removing tables with dependencies
- Data transformations that lose fidelity

Frontend store downgrades are not a supported flow: persisting at a lower
version than the running app's schema is handled defensively (no transforms
run; the defaults merge completes the shape), not by reversing transforms.

---

## Observability

Frontend migration failures are logged through the shared frontend logger
(`logger.error`, including the persisted version). Backend migration activity
is logged through the structured logging system (`crate::logging` /
`emit_trace`). The backend version tracking table records each applied
migration:

```sql
SELECT version, description, applied_at, execution_time_ms
FROM _conversations_migrations
ORDER BY version DESC;
```

---

## Versioning Rules

1. **Breaking schema changes** → Increment version
2. **Sequential only** → No skipping versions
3. **Idempotent** → Safe to re-run
4. **Tested** → Forward + round-trip tests required
5. **Documented** → Description in the transform/migration metadata

---

## Checklist for Migration Author

### Frontend (Zustand store)

- [ ] Store `version:` literal bumped (numeric literal — the manifest
      validator requires it)
- [ ] Transform added to `lib/store-migrations/<store>.ts` and registered in
      the chain; module version constant bumped
- [ ] Transform idempotent; entry point still never throws
- [ ] Round-trip test added for the previous version's envelope
- [ ] Unit tests updated for the new transform

### Backend (SQLite)

- [ ] Migration function transforms data correctly
- [ ] Rollback function exists and is safe (or marked non-rollbackable)
- [ ] Tests cover: forward, rollback, idempotency, failure modes
- [ ] Version constant incremented; registered in the parent match
- [ ] IPC commands updated if a new target database is added
- [ ] Every up/down element is exactly one SQL statement (CI-enforced)
- [ ] No shipped step was edited — new work goes into a new version

---

## CI Validation

Migration correctness is guarded by the project's unit and integration tests (frontend Vitest + Rust `cargo test`). The `validate` job additionally pins the frontend store version literals (manifest validation), and the `rust` job runs the backend migration suites.

---

## Related Documentation

- [ADR 0006 — Frontend store migrations via zustand](./adr/0006-frontend-store-migrations-via-zustand.md)
- [Engineering Standards](../STANDARDS.md) — state management (§11), error handling (§12), and testing (§18) requirements that migrations must satisfy
- [Rust Backend Overview](../src-tauri/README.md)
- [Structured Logging](./structured-logging.md)
- [Tauri IPC Enforcement](./tauri-ipc-enforcement.md)
