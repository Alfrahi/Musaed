//! Schema Migration Framework for Musaed
//!
//! Provides versioned migrations for SQLite databases with:
//! - Sequential migration execution
//! - Transaction-based atomicity
//! - Rollback support for rollbackable migrations
//! - Version tracking in dedicated metadata tables
//! - Idempotent execution (safe to re-run)
//!
//! # Architecture
//!
//! ```text
//! src-tauri/src/migrations/
//! ├── mod.rs               # Main orchestrator and public API
//! ├── version_tracker.rs   # Version tracking and persistence
//! ├── commands.rs          # Tauri commands for IPC
//! └── conversations/       # Conversation database migrations
//!     └── mod.rs
//! ```
//!
//! # Usage
//!
//! ```rust,ignore
//! // Run all pending migrations on the conversation database
//! use musaed_lib::migrations::{run_migrations, MigrationTarget};
//! use rusqlite::Connection;
//!
//! let mut conn = Connection::open("path/to/conversations.db")?;
//! let result = run_migrations(&mut conn, MigrationTarget::Conversations, None)?;
//!
//! // Run migrations up to a specific version
//! let result = run_migrations(&mut conn, MigrationTarget::Conversations, Some(5))?;
//!
//! // Rollback to a previous version
//! use musaed_lib::migrations::{rollback_to_version};
//! let result = rollback_to_version(&mut conn, MigrationTarget::Conversations, 3)?;
//! ```

pub mod commands;
pub mod service;
pub mod version_tracker;

// Re-export main types
pub use commands::*;
pub use version_tracker::{get_current_version, set_version};

use rusqlite::{Connection, Transaction};
use xxhash_rust::xxh3::xxh3_64;

/// Migration error types
#[derive(Debug, thiserror::Error)]
pub enum MigrationError {
    #[error("Database error: {0}")]
    Database(#[from] rusqlite::Error),

    #[error("Migration {target} v{from}→v{to} failed: {message}")]
    MigrationFailed {
        target: String,
        from: u32,
        to: u32,
        message: String,
    },

    #[error("Rollback failed for {target} v{from}→v{to}: {message}")]
    RollbackFailed {
        target: String,
        from: u32,
        to: u32,
        message: String,
    },

    #[error("No migration found for {target} at version {version}")]
    MissingMigration { target: String, version: u32 },

    #[error("Invalid version sequence: cannot migrate from v{from} to v{to}")]
    InvalidVersionSequence { from: u32, to: u32 },

    #[error("Migration {target} v{version} is not rollbackable")]
    NotRollbackable { target: String, version: u32 },

    #[error(
        "Migration checksum mismatch for {target} v{version}: the database was recorded by \
         different migration SQL than the currently shipped step (recorded {recorded}, \
         shipped {expected}). The shipped SQL for an already-applied version was modified; \
         restore the original step SQL or rebuild the database from the fresh schema."
    )]
    ChecksumMismatch {
        target: String,
        version: u32,
        expected: String,
        recorded: String,
    },

    #[error("Data validation failed after migration: {0}")]
    ValidationError(String),
}

/// Result type for migration operations
pub type MigrationResult<T> = Result<T, MigrationError>;

/// Migration execution result
#[derive(Debug, Clone)]
pub struct MigrationExecutionResult {
    pub success: bool,
    pub from_version: u32,
    pub to_version: u32,
    pub applied_migrations: Vec<u32>,
    pub error: Option<String>,
}

/// Target database for migrations
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MigrationTarget {
    Conversations,
    Rag,
}

impl MigrationTarget {
    /// Returns the table name for version tracking
    pub fn version_table(&self) -> &'static str {
        match self {
            MigrationTarget::Conversations => "_conversations_migrations",
            MigrationTarget::Rag => "_rag_migrations",
        }
    }

    /// Returns the target name for logging
    pub fn as_str(&self) -> &'static str {
        match self {
            MigrationTarget::Conversations => "conversations",
            MigrationTarget::Rag => "rag",
        }
    }
}

/// A single migration step with up/down migrations
///
/// # Single-statement invariant
///
/// Every element of `up` and `down` must contain **exactly one SQL
/// statement** (no semicolon-separated statement lists). The executor
/// ([`apply_migration_step`]) and the rollback loop each run one
/// `execute_batch` per element, so their duplicate-column error tolerance
/// and their per-element progress/warning accounting are defined per
/// statement. An element carrying two statements would make the second one
/// silently share the first one's tolerance and skip behaviour. This
/// invariant is enforced for every shipped step of both targets by a unit
/// test that counts statements with SQLite's own tokenizer
/// (`every_step_element_is_exactly_one_sql_statement` in this module).
#[derive(Clone)]
pub struct MigrationStep {
    pub version: u32,
    pub description: &'static str,
    pub up: &'static [&'static str],
    pub down: Option<&'static [&'static str]>,
    pub is_rollbackable: bool,
}

impl MigrationStep {
    /// Creates a new rollbackable migration step
    pub fn new(
        version: u32,
        description: &'static str,
        up: &'static [&'static str],
        down: &'static [&'static str],
    ) -> Self {
        Self {
            version,
            description,
            up,
            down: Some(down),
            is_rollbackable: true,
        }
    }

    /// Creates a non-rollbackable migration step
    pub fn irreversible(
        version: u32,
        description: &'static str,
        up: &'static [&'static str],
    ) -> Self {
        Self {
            version,
            description,
            up,
            down: None,
            is_rollbackable: false,
        }
    }

    /// Deterministic integrity digest over this step's SQL.
    ///
    /// xxh3-64 (the `xxhash-rust` dependency already in the tree) over a
    /// length-prefixed serialization of the `up` elements and, when present,
    /// the `down` elements:
    ///
    /// ```text
    /// up_count:u64(le) (len:u64(le) bytes)*     -- for each up element
    /// down_present:u8                           -- 0 = irreversible, 1 = down
    /// down_count:u64(le) (len:u64(le) bytes)*   -- only when down_present = 1
    /// ```
    ///
    /// Length prefixes keep element boundaries unambiguous (the SQL itself
    /// may contain any byte), and the presence marker keeps "no down" and
    /// "empty down" from sharing a digest. xxh3 is a fixed published
    /// algorithm with no per-process seeding, so a digest recorded by one
    /// build is byte-identical on every later build and platform — unlike
    /// `std`'s `DefaultHasher`, whose permutation is not stable across
    /// releases.
    ///
    /// The digest is always derived from the current SQL rather than stored
    /// as a hand-maintained constant, so it cannot drift from the statements
    /// it protects. Editing a shipped step therefore changes its digest and
    /// fails verification on databases recorded by earlier builds — shipped
    /// steps are immutable; fixes go into a new version.
    pub fn checksum(&self) -> String {
        let mut input = Vec::new();
        push_sql_elements(&mut input, self.up);
        match self.down {
            Some(down) => {
                input.push(1);
                push_sql_elements(&mut input, down);
            }
            None => input.push(0),
        }
        format!("{:016x}", xxh3_64(&input))
    }
}

/// Appends a length-prefixed element list to a digest input buffer.
fn push_sql_elements(input: &mut Vec<u8>, elements: &'static [&'static str]) {
    input.extend_from_slice(&(elements.len() as u64).to_le_bytes());
    for element in elements {
        input.extend_from_slice(&(element.len() as u64).to_le_bytes());
        input.extend_from_slice(element.as_bytes());
    }
}

/// Verifies every recorded version at or below `applied_version` against its
/// shipped step definition, before any pending step runs.
///
/// Runs on every migration call — including when the database is already at
/// target — so a checksum mismatch is caught even when no migration is
/// pending. Behavior per recorded row:
///
/// - Recorded checksum present and equal to the shipped digest → ok.
/// - Recorded checksum present and different → hard error
///   ([`MigrationError::ChecksumMismatch`]): the shipped SQL for an
///   already-applied version changed, so the recorded database no longer
///   corresponds to the migration chain. Never auto-skipped.
/// - No recorded checksum (rows written before checksums existed, and
///   version stamps that never executed step SQL) → **adopted**: the shipped
///   digest is written into the row in this same transaction. Adoption is
///   one-directional convergence — a NULL row is never *verified* (there is
///   nothing recorded to compare against), so databases recorded by older
///   builds keep booting; from the next run on the row is verified like any
///   other. Rows are adopted on the first run after this feature ships,
///   regardless of whether any migration is pending.
///
/// Versions with no shipped step are skipped (reachable only for a
/// full-rollback stamp at v0 — which this loop never reaches — or for a
/// database stamped above the running binary's chain after a downgrade;
/// neither case is a mismatch). The walk is bounded by the shipped chain so
/// a corrupted tracker row claiming an absurd version cannot turn startup
/// into an unbounded per-version scan.
fn verify_recorded_steps(
    conn: &mut Connection,
    target: MigrationTarget,
    applied_version: u32,
) -> MigrationResult<()> {
    let walk_bound = applied_version.min(get_latest_version(target));
    if walk_bound == 0 {
        return Ok(());
    }

    let tx = conn.transaction()?;
    for version in 1..=walk_bound {
        let Some(step) = get_migration(target, version) else {
            continue;
        };
        let shipped = step.checksum();
        match version_tracker::get_recorded_checksum(&tx, target, version)? {
            Some(recorded) if recorded != shipped => {
                return Err(MigrationError::ChecksumMismatch {
                    target: target.as_str().to_string(),
                    version,
                    expected: shipped,
                    recorded,
                });
            }
            Some(_) => {}
            None => {
                version_tracker::adopt_checksum(&tx, target, version, &shipped)?;
                tracing::debug!(
                    target = target.as_str(),
                    version,
                    "Adopted shipped checksum into a legacy (NULL) version row"
                );
            }
        }
    }
    tx.commit()?;
    Ok(())
}

/// Shipped digest for `version`, or `None` when no step is registered for it
/// (e.g. the version-0 stamp after a full rollback).
fn shipped_checksum(target: MigrationTarget, version: u32) -> Option<String> {
    get_migration(target, version).map(|step| step.checksum())
}

/// Runs migrations for the specified target database.
///
/// Synchronous: callers must already hold exclusive access to the connection.
pub fn run_migrations(
    conn: &mut Connection,
    target: MigrationTarget,
    target_version: Option<u32>,
) -> MigrationResult<MigrationExecutionResult> {
    // Get current version
    let from_version = version_tracker::get_current_version(conn, target)?;
    let target_version = target_version.unwrap_or(get_latest_version(target));

    // Verify already-recorded versions (adopting legacy NULL checksums)
    // before deciding whether anything needs to run: an up-to-date database
    // must still fail loudly when its recorded checksums no longer match the
    // shipped SQL.
    verify_recorded_steps(conn, target, from_version)?;

    // No migration needed
    if from_version >= target_version {
        tracing::info!(
            target = target.as_str(),
            current = from_version,
            latest = target_version,
            "Already at target version"
        );
        return Ok(MigrationExecutionResult {
            success: true,
            from_version,
            to_version: from_version,
            applied_migrations: vec![],
            error: None,
        });
    }

    tracing::info!(
        target = target.as_str(),
        from = from_version,
        to = target_version,
        "Starting migration"
    );

    let applied_migrations = apply_pending(conn, target, from_version, target_version)?;
    let current_version = applied_migrations.last().copied().unwrap_or(from_version);

    tracing::info!(
        target = target.as_str(),
        from = from_version,
        to = current_version,
        "Migration completed successfully"
    );

    Ok(MigrationExecutionResult {
        success: true,
        from_version,
        to_version: current_version,
        applied_migrations,
        error: None,
    })
}

/// Applies one migration step within a transaction.
///
/// Runs one `execute_batch` per `up` element; every element must contain
/// exactly one SQL statement (see [`MigrationStep`]). The duplicate-column
/// tolerance and the progress accounting below are therefore per statement.
///
/// Tolerates "duplicate column name" errors with a warning: when SCHEMA_SQL
/// (the fresh-create path) and the migration chain drift — e.g. a column was
/// added to SCHEMA_SQL on one branch and to a migration on another — a
/// database that already carries the column would otherwise fail on every
/// boot. Any other error propagates unchanged.
fn apply_migration_step(
    tx: &Transaction,
    target: MigrationTarget,
    migration: &MigrationStep,
) -> MigrationResult<()> {
    for sql in migration.up {
        if let Err(e) = tx.execute_batch(sql) {
            if e.to_string().contains("duplicate column name") {
                tracing::warn!(
                    target = target.as_str(),
                    version = migration.version,
                    error = %e,
                    "Migration step hit a column that already exists (schema/migration drift); skipping"
                );
            } else {
                return Err(e.into());
            }
        }
    }

    tracing::debug!(
        target = target.as_str(),
        version = migration.version,
        "Executed migration SQL"
    );

    Ok(())
}

/// Shared apply loop: runs every step in `(from_version, target_version]`
/// inside a single transaction, stamping the version tracker per step.
/// Returns the applied version list. Both `run_migrations` and
/// `run_migrations_sync` delegate here so the apply logic lives in one place
/// (Rust #13).
fn apply_pending(
    conn: &mut Connection,
    target: MigrationTarget,
    from_version: u32,
    target_version: u32,
) -> MigrationResult<Vec<u32>> {
    let mut applied_migrations = Vec::new();
    let tx = conn.transaction()?;

    for next_version in (from_version + 1)..=target_version {
        let migration = get_migration(target, next_version).ok_or_else(|| {
            MigrationError::MissingMigration {
                target: target.as_str().to_string(),
                version: next_version,
            }
        })?;

        apply_migration_step(&tx, target, &migration)?;
        version_tracker::set_version_tx(&tx, target, next_version, Some(&migration.checksum()))?;
        applied_migrations.push(next_version);

        tracing::info!(
            target = target.as_str(),
            version = next_version,
            description = migration.description,
            "Applied migration"
        );
    }

    tx.commit()?;
    Ok(applied_migrations)
}

/// Runs migrations synchronously on a `&mut Connection` at connection time.
///
/// Intended for connection-time schema evolution. It reuses the same
/// canonical [`MigrationStep`] definitions and [`version_tracker`]
/// infrastructure as [`run_migrations`] so there is a single migration owner.
///
/// On a fresh database (version 0) the caller is expected to have already
/// executed the full current schema DDL. This function stamps the version
/// to `LATEST_VERSION` without re-running migrations, then returns. On
/// existing databases it applies incremental migration steps from the
/// recorded version up to `LATEST_VERSION`.
pub fn run_migrations_sync(
    conn: &mut Connection,
    target: MigrationTarget,
) -> MigrationResult<MigrationExecutionResult> {
    let from_version = version_tracker::get_current_version(conn, target)?;
    let target_version = get_latest_version(target);

    // Same verification/adoption pass as `run_migrations`: this is the
    // connection-time entry point, so shipped-SQL drift is caught at startup.
    verify_recorded_steps(conn, target, from_version)?;

    if from_version >= target_version {
        tracing::info!(
            target = target.as_str(),
            current = from_version,
            latest = target_version,
            "Already at target version"
        );
        return Ok(MigrationExecutionResult {
            success: true,
            from_version,
            to_version: from_version,
            applied_migrations: vec![],
            error: None,
        });
    }

    tracing::info!(
        target = target.as_str(),
        from = from_version,
        to = target_version,
        "Starting sync migration"
    );

    // Fresh database: schema DDL already executed by the caller. Stamp the
    // version to LATEST_VERSION so incremental migrations are skipped. The
    // stamp records the shipped step's checksum so the row is tamper-checked
    // from the first run on (it was adopted, not applied — recorded here for
    // the integrity chain, not as proof the step SQL ran).
    if from_version == 0 {
        version_tracker::set_version(
            conn,
            target,
            target_version,
            shipped_checksum(target, target_version).as_deref(),
        )?;

        tracing::info!(
            target = target.as_str(),
            version = target_version,
            "Stamped fresh database to latest version"
        );

        return Ok(MigrationExecutionResult {
            success: true,
            from_version,
            to_version: target_version,
            applied_migrations: vec![],
            error: None,
        });
    }

    let applied_migrations = apply_pending(conn, target, from_version, target_version)?;
    let current_version = applied_migrations.last().copied().unwrap_or(from_version);

    tracing::info!(
        target = target.as_str(),
        from = from_version,
        to = current_version,
        "Sync migration completed successfully"
    );

    Ok(MigrationExecutionResult {
        success: true,
        from_version,
        to_version: current_version,
        applied_migrations,
        error: None,
    })
}

/// Rolls back to a previous version.
///
/// Synchronous: callers must already hold exclusive access to the connection.
pub fn rollback_to_version(
    conn: &mut Connection,
    target: MigrationTarget,
    to_version: u32,
) -> MigrationResult<MigrationExecutionResult> {
    let from_version = version_tracker::get_current_version(conn, target)?;

    // Validate rollback sequence
    if to_version >= from_version {
        return Err(MigrationError::InvalidVersionSequence {
            from: from_version,
            to: to_version,
        });
    }

    tracing::info!(
        target = target.as_str(),
        from = from_version,
        to = to_version,
        "Starting rollback"
    );

    let mut applied_rollbacks = Vec::new();
    let mut current_version = from_version;

    let tx = conn.transaction()?;

    // Rollback in reverse order
    for version in (to_version + 1..=from_version).rev() {
        let migration =
            get_migration(target, version).ok_or_else(|| MigrationError::MissingMigration {
                target: target.as_str().to_string(),
                version,
            })?;

        if !migration.is_rollbackable {
            return Err(MigrationError::NotRollbackable {
                target: target.as_str().to_string(),
                version,
            });
        }

        let down_sql = migration
            .down
            .ok_or_else(|| MigrationError::NotRollbackable {
                target: target.as_str().to_string(),
                version,
            })?;

        // Apply rollback
        for sql in down_sql {
            tx.execute_batch(sql)?;
        }

        applied_rollbacks.push(version);
        current_version = version - 1;
    }

    // Update version tracker. `current_version` may be 0 (full rollback),
    // for which no step is registered — the stamp then records a NULL
    // checksum like a pre-checksum row, and the next run's adoption pass
    // fills it if a step for that version ever exists.
    version_tracker::set_version_tx(
        &tx,
        target,
        current_version,
        shipped_checksum(target, current_version).as_deref(),
    )?;

    tx.commit()?;

    tracing::info!(
        target = target.as_str(),
        from = from_version,
        to = current_version,
        "Rollback completed successfully"
    );

    Ok(MigrationExecutionResult {
        success: true,
        from_version,
        to_version: current_version,
        applied_migrations: applied_rollbacks,
        error: None,
    })
}

/// Migrate a RAG database whose versioning used the legacy
/// `PRAGMA user_version` scheme (v0..v3) into this framework.
///
/// Bridge: read `PRAGMA user_version`; if the `_rag_migrations` tracker is
/// empty (legacy DB), seed the tracker with the legacy version so the
/// framework never re-applies steps already applied. Then run the normal
/// apply loop. The legacy pragma is then left in sync (informational).
pub fn migrate_rag_db(conn: &mut Connection) -> MigrationResult<MigrationExecutionResult> {
    let target = MigrationTarget::Rag;

    // 1. Baseline: if the tracker is empty but PRAGMA user_version says we
    //    have schema, stamp the tracker with the legacy version so the
    //    framework skips already-applied steps.
    // get_current_version ensures the tracker table exists, so do this first.
    let tracker_version = version_tracker::get_current_version(conn, target)?;

    let legacy_version: u32 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap_or(0);

    if tracker_version == 0 && legacy_version > 0 {
        // Legacy DB predating the framework: stamp the tracker without
        // re-running the steps (the legacy schema is already in place). The
        // stamp records the shipped step's checksum so the seeded row joins
        // the integrity chain immediately.
        let seed_version = legacy_version.min(get_latest_version(target));
        version_tracker::set_version(
            conn,
            target,
            seed_version,
            shipped_checksum(target, seed_version).as_deref(),
        )?;
    }

    // 2. Truly-fresh DB (the RAG schema just ran; its status column is the
    //    probe): stamp to latest without re-running. A legacy v0 DB (no
    //    pragma ever set, no status column) must still run every step from
    //    v1 up to the current latest version.
    if tracker_version == 0 && legacy_version == 0 {
        let has_status = conn.prepare("SELECT status FROM projects LIMIT 0").is_ok();
        if has_status {
            let result = run_migrations_sync(conn, target)?; // stamps to latest
            conn.execute_batch(&format!(
                "PRAGMA user_version = {}",
                get_latest_version(target)
            ))?;
            return Ok(result);
        }
        // legacy v0: fall through and run the apply loop from version 0
    }

    let result = run_migrations(conn, target, Some(get_latest_version(target)))?;
    // Keep the legacy pragma in sync for any external tooling.
    conn.execute_batch(&format!(
        "PRAGMA user_version = {}",
        get_latest_version(target)
    ))?;
    Ok(result)
}

/// Gets the migration step for a specific version
fn get_migration(target: MigrationTarget, version: u32) -> Option<MigrationStep> {
    match target {
        MigrationTarget::Conversations => conversations::get_migration(version),
        MigrationTarget::Rag => rag::get_migration(version),
    }
}

/// Gets the latest migration version for a target
pub fn get_latest_version(target: MigrationTarget) -> u32 {
    match target {
        MigrationTarget::Conversations => conversations::LATEST_VERSION,
        MigrationTarget::Rag => rag::LATEST_VERSION,
    }
}

/// Gets all available migrations for a target
pub fn list_migrations(target: MigrationTarget) -> Vec<MigrationStep> {
    match target {
        MigrationTarget::Conversations => conversations::list_all(),
        MigrationTarget::Rag => rag::list_all(),
    }
}

// Sub-modules for specific database migrations
mod conversations;
pub mod rag;

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    /// Creates an in-memory test database for the specified target
    fn create_test_db(target: MigrationTarget) -> Connection {
        let conn = Connection::open(":memory:").expect("Failed to create in-memory DB");

        // Initialize version table (same shape as `ensure_version_table`)
        let table_name = target.version_table();
        conn.execute(
            &format!(
                "CREATE TABLE IF NOT EXISTS {} (
                    version INTEGER PRIMARY KEY,
                    description TEXT NOT NULL,
                    applied_at TEXT NOT NULL DEFAULT (datetime('now')),
                    execution_time_ms INTEGER DEFAULT 0,
                    checksum TEXT
                )",
                table_name
            ),
            [],
        )
        .expect("Failed to create version table");

        conn
    }

    #[test]
    fn test_run_migrations_already_at_target() {
        let mut conn = create_test_db(MigrationTarget::Conversations);

        // Set initial version to latest (with the shipped checksum, as the
        // normal apply path records it)
        version_tracker::set_version(
            &conn,
            MigrationTarget::Conversations,
            7,
            shipped_checksum(MigrationTarget::Conversations, 7).as_deref(),
        )
        .expect("Failed to set version");

        let result = run_migrations(&mut conn, MigrationTarget::Conversations, None)
            .expect("Migration failed");

        assert!(result.success);
        assert_eq!(result.from_version, 7);
        assert_eq!(result.to_version, 7);
        assert!(result.applied_migrations.is_empty());
    }

    #[test]
    fn test_run_migrations_from_scratch() {
        let mut conn = create_test_db(MigrationTarget::Conversations);

        let result = run_migrations(&mut conn, MigrationTarget::Conversations, None)
            .expect("Migration failed");

        assert!(result.success);
        assert_eq!(result.from_version, 0);
        assert_eq!(result.to_version, 7); // Latest version
        assert_eq!(result.applied_migrations, vec![1, 2, 3, 4, 5, 6, 7]);
    }

    #[test]
    fn test_rollback_success() {
        let mut conn = create_test_db(MigrationTarget::Conversations);

        // Migrate to latest
        run_migrations(&mut conn, MigrationTarget::Conversations, None).expect("Migration failed");

        // Rollback to v4
        let result = rollback_to_version(&mut conn, MigrationTarget::Conversations, 4)
            .expect("Rollback failed");

        assert!(result.success);
        assert_eq!(result.from_version, 7);
        assert_eq!(result.to_version, 4);
    }

    #[test]
    fn test_rollback_invalid_sequence() {
        let mut conn = create_test_db(MigrationTarget::Conversations);

        // Migrate to latest
        run_migrations(&mut conn, MigrationTarget::Conversations, None).expect("Migration failed");

        // Try to rollback to v7 (invalid - higher than current)
        let result = rollback_to_version(&mut conn, MigrationTarget::Conversations, 7);

        assert!(result.is_err());
    }

    #[test]
    fn test_idempotent_migration() {
        let mut conn = create_test_db(MigrationTarget::Conversations);

        // Run migrations twice - should succeed both times
        let result1 = run_migrations(&mut conn, MigrationTarget::Conversations, None)
            .expect("First migration failed");

        let result2 = run_migrations(&mut conn, MigrationTarget::Conversations, None)
            .expect("Second migration failed");

        assert!(result1.success);
        assert!(result2.success);
        assert_eq!(result2.applied_migrations.len(), 0); // No migrations applied second time
    }

    #[test]
    fn test_list_migrations() {
        let conversations_migrations = list_migrations(MigrationTarget::Conversations);
        assert_eq!(conversations_migrations.len(), 7); // v1–v7
    }

    #[test]
    fn test_duplicate_column_step_is_tolerated_with_warning() {
        // Regression: a database whose `error` column already exists (via
        // SCHEMA_SQL fresh-create) must not fail when the v7 patch runs the
        // idempotent-by-tolerance ADD COLUMN again.
        let mut conn = create_test_db(MigrationTarget::Conversations);
        // Build a minimal messages table carrying `error` already, so the v7
        // ALTER would duplicate it.
        conn.execute_batch("CREATE TABLE messages (id TEXT PRIMARY KEY, error TEXT)")
            .unwrap();
        version_tracker::set_version(
            &conn,
            MigrationTarget::Conversations,
            6,
            shipped_checksum(MigrationTarget::Conversations, 6).as_deref(),
        )
        .unwrap();

        let result = run_migrations(&mut conn, MigrationTarget::Conversations, None).unwrap();
        assert!(
            result.success,
            "duplicate column must not fail the migration"
        );
        assert_eq!(result.applied_migrations, vec![7]);
    }

    #[test]
    fn test_get_latest_version() {
        assert_eq!(get_latest_version(MigrationTarget::Conversations), 7);
    }

    /// `sqlite_vec` registers its vec0 module through the raw extension
    /// entry point (zero-arg, SQLITE_CORE variant), so it needs the usual
    /// three-argument wrapper to plug into `sqlite3_auto_extension`.
    extern "C" fn sqlite3_vec_init_for_tokenizer(
        _db: *mut rusqlite::ffi::sqlite3,
        _pz_err_msg: *mut *mut std::os::raw::c_char,
        _p_api: *const rusqlite::ffi::sqlite3_api_routines,
    ) -> std::os::raw::c_int {
        unsafe { sqlite_vec::sqlite3_vec_init() };
        0
    }

    /// Counts the SQL statements in `sql` by following
    /// `sqlite3_prepare_v2`'s tail pointer: SQLite's own tokenizer decides
    /// where statements end, so trigger `BEGIN…END` bodies with inner
    /// semicolons count as one statement — exactly matching what
    /// `execute_batch` executes per element.
    fn count_sql_statements(conn: &Connection, sql: &str) -> usize {
        use std::ffi::{c_char, CString};

        let c_sql = CString::new(sql).expect("SQL must not contain NUL bytes");
        let db = unsafe { conn.handle() };
        let mut remaining: *const c_char = c_sql.as_ptr();
        let mut count = 0usize;

        loop {
            let mut stmt: *mut rusqlite::ffi::sqlite3_stmt = std::ptr::null_mut();
            let mut tail: *const c_char = std::ptr::null();
            let rc = unsafe {
                rusqlite::ffi::sqlite3_prepare_v2(db, remaining, -1, &mut stmt, &mut tail)
            };
            assert_eq!(
                rc,
                rusqlite::ffi::SQLITE_OK,
                "element must compile: {sql} — sqlite says: {}",
                unsafe { std::ffi::CStr::from_ptr(rusqlite::ffi::sqlite3_errmsg(db)) }
                    .to_string_lossy()
            );

            if stmt.is_null() {
                // Only whitespace, comments, or stray semicolons remained;
                // keep looping only while the tokenizer makes progress.
                if tail.is_null() || unsafe { *tail } == 0 || tail == remaining {
                    break;
                }
                remaining = tail;
                continue;
            }

            count += 1;
            let finalized = unsafe { rusqlite::ffi::sqlite3_finalize(stmt) };
            assert_eq!(
                finalized,
                rusqlite::ffi::SQLITE_OK,
                "finalize failed for: {sql}"
            );
            if tail.is_null() || unsafe { *tail } == 0 {
                break;
            }
            remaining = tail;
        }

        count
    }

    #[test]
    fn every_step_element_is_exactly_one_sql_statement() {
        // `up` elements compile against the chain state in which they run:
        // every prior element has already been executed on the fixture
        // connection, so an element that references a table an earlier step
        // creates (the RAG vec-rebuild elements read `vec_chunks`, which
        // v2/v3 create unconditionally) resolves it exactly as it would on
        // a real database — a static base schema cannot satisfy both the
        // creating and the referencing elements at once. After counting,
        // the element is executed so later elements see its effect. `down`
        // elements drop what the ups added, so they compile against the
        // fully migrated schema.
        for target in [MigrationTarget::Conversations, MigrationTarget::Rag] {
            let chain_conn = create_tokenizer_db();
            let mut down_conn = create_test_db(MigrationTarget::Conversations);
            run_migrations(&mut down_conn, MigrationTarget::Conversations, None)
                .expect("migrated fixture schema");

            for step in list_migrations(target) {
                for element in step.up {
                    assert_eq!(
                        count_sql_statements(&chain_conn, element),
                        1,
                        "{target:?} v{} up element must contain exactly one statement: \
                         {element}",
                        step.version
                    );
                    chain_conn.execute_batch(element).unwrap_or_else(|e| {
                        panic!(
                            "{target:?} v{} up element failed to execute for chain \
                             emulation: {e}\n{element}",
                            step.version
                        )
                    });
                }
                for element in step.down.unwrap_or(&[]) {
                    assert_eq!(
                        count_sql_statements(&down_conn, element),
                        1,
                        "{target:?} v{} down element must contain exactly one statement: \
                         {element}",
                        step.version
                    );
                }
            }
        }
    }

    /// Connection backing the statement counter. `sqlite3_prepare_v2`
    /// compiles against the live schema, so the tables the shipped steps
    /// reference must exist, and the vec0 module must be registered for the
    /// RAG virtual-table steps (same auto-extension registration the rag
    /// store test suite uses).
    fn create_tokenizer_db() -> Connection {
        unsafe {
            rusqlite::ffi::sqlite3_auto_extension(Some(sqlite3_vec_init_for_tokenizer));
        }

        let conn = Connection::open(":memory:").expect("in-memory tokenizer connection");
        // Columns the shipped steps resolve at prepare time (CREATE INDEX,
        // UPDATE targets). Columns that shipped ALTERs add (model, settings,
        // …) must NOT pre-exist here — ADD COLUMN duplicates are rejected at
        // prepare time. Tables a step creates (vec_chunks, the FTS triggers'
        // targets) are produced by the chain itself as the statement-count
        // test executes its elements in order.
        conn.execute_batch(
            "CREATE TABLE conversations (
                id TEXT PRIMARY KEY, title TEXT, created_at TEXT, updated_at TEXT
            );
             CREATE TABLE messages (
                id TEXT PRIMARY KEY, conversation_id TEXT, role TEXT,
                content TEXT, timestamp TEXT
            );
             CREATE VIRTUAL TABLE messages_fts USING fts5(
                 content, content='messages', content_rowid='rowid'
             );
             CREATE TABLE projects (
                id TEXT PRIMARY KEY, path TEXT, chunk_count INTEGER, indexed_at TEXT
            );
             CREATE TABLE files (
                id INTEGER PRIMARY KEY, project_id TEXT, relative_path TEXT
            );
             CREATE TABLE chunks (
                id INTEGER PRIMARY KEY, project_id TEXT, file_id INTEGER, content TEXT
            );
             CREATE VIRTUAL TABLE chunks_fts USING fts5(
                 content, content='chunks', content_rowid='rowid'
             );",
        )
        .expect("tokenizer fixture schema");
        conn
    }

    #[test]
    fn checksum_is_deterministic_and_tracks_the_step_sql() {
        // Same SQL → same digest on every construction. xxh3 is a fixed
        // published algorithm with no per-process seeding, so this holds
        // across builds and platforms, not just within one process.
        let first = get_migration(MigrationTarget::Conversations, 6)
            .expect("step exists")
            .checksum();
        let second = get_migration(MigrationTarget::Conversations, 6)
            .expect("step exists")
            .checksum();
        assert_eq!(first, second);

        // Changing a step's SQL changes its digest — the property that makes
        // shipped-SQL drift detectable.
        let mut edited = get_migration(MigrationTarget::Conversations, 2).expect("step exists");
        let original = edited.checksum();
        edited.up = &["CREATE INDEX IF NOT EXISTS idx_other ON conversations(updated_at)"];
        assert_ne!(edited.checksum(), original);

        // Irreversible and rollbackable steps with identical `up` must not
        // share a digest: the `down` elements are part of the pinned surface.
        let up: &'static [&'static str] = &["CREATE TABLE t (a TEXT)"];
        let rollbackable = MigrationStep::new(1, "d", up, &["DROP TABLE t"]);
        let irreversible = MigrationStep::irreversible(1, "d", up);
        assert_ne!(rollbackable.checksum(), irreversible.checksum());
    }

    #[test]
    fn recorded_checksum_uses_the_pinned_digest_layout() {
        // Pins one shipped step's digest. Any edit to that step's SQL — or to
        // the digest serialization itself — changes this value and must be a
        // deliberate re-pin alongside the reviewed migration change.
        let step = get_migration(MigrationTarget::Conversations, 2).expect("step exists");
        assert_eq!(step.checksum(), "0590f05b6cd8c1f1");
    }

    #[test]
    fn run_records_the_shipped_checksum_for_every_applied_step() {
        // Conversations: the full chain.
        let mut conn = create_test_db(MigrationTarget::Conversations);
        let result = run_migrations(&mut conn, MigrationTarget::Conversations, None)
            .expect("migration failed");
        assert!(!result.applied_migrations.is_empty());
        for version in result.applied_migrations {
            let step = get_migration(MigrationTarget::Conversations, version)
                .expect("applied step must exist");
            assert_eq!(
                version_tracker::get_recorded_checksum(
                    &conn,
                    MigrationTarget::Conversations,
                    version
                )
                .expect("checksum read failed"),
                Some(step.checksum()),
                "recorded checksum for v{version} must equal the shipped digest"
            );
        }

        // RAG parity: v1 needs only the `projects` table (later RAG steps
        // would need the vec0/fts5 extensions) and proves the RAG tracker
        // records digests through the same apply path.
        let mut rag = create_test_db(MigrationTarget::Rag);
        rag.execute_batch("CREATE TABLE projects (id TEXT PRIMARY KEY)")
            .expect("projects table");
        let rag_result =
            run_migrations(&mut rag, MigrationTarget::Rag, Some(1)).expect("rag migration failed");
        assert_eq!(rag_result.applied_migrations, vec![1]);
        let step = get_migration(MigrationTarget::Rag, 1).expect("rag step");
        assert_eq!(
            version_tracker::get_recorded_checksum(&rag, MigrationTarget::Rag, 1)
                .expect("checksum read failed"),
            Some(step.checksum())
        );
    }

    #[test]
    fn legacy_null_checksum_rows_are_adopted_and_keep_booting() {
        let mut conn = create_test_db(MigrationTarget::Conversations);
        // Build a genuinely migrated database, then strip every recorded
        // checksum — the exact state of a database recorded before checksums
        // existed (schema present, tracker rows present, checksums NULL).
        run_migrations(&mut conn, MigrationTarget::Conversations, Some(6))
            .expect("baseline migration failed");
        conn.execute("UPDATE _conversations_migrations SET checksum = NULL", [])
            .expect("stripping checksums failed");

        // First run: NULL rows are never verified (nothing recorded to
        // compare against), so the upgrade keeps booting, and pending v7
        // applies normally.
        let first = run_migrations(&mut conn, MigrationTarget::Conversations, None)
            .expect("legacy NULL rows must not fail the run");
        assert_eq!(first.applied_migrations, vec![7]);

        // Second run: the adopted rows now verify like any other.
        let second = run_migrations(&mut conn, MigrationTarget::Conversations, None)
            .expect("post-adoption run must succeed");
        assert!(second.success);
        assert!(second.applied_migrations.is_empty());

        // Every row converged on the shipped digest.
        for version in 1..=7 {
            let step = get_migration(MigrationTarget::Conversations, version).expect("step exists");
            assert_eq!(
                version_tracker::get_recorded_checksum(
                    &conn,
                    MigrationTarget::Conversations,
                    version
                )
                .expect("checksum read failed"),
                Some(step.checksum()),
                "v{version} must be adopted to the shipped checksum"
            );
        }
    }

    #[test]
    fn tracker_table_predating_checksum_columns_is_extended_in_place() {
        let mut conn = create_test_db(MigrationTarget::Conversations);
        run_migrations(&mut conn, MigrationTarget::Conversations, None)
            .expect("baseline migration failed");

        // Rebuild the tracker with the column set a build predating checksum
        // and execution-time recording created — the columns absent
        // entirely, not merely NULL, and `description` nullable — while
        // keeping the recorded version rows. A database in this shape is
        // already at its target version, so no migration step will ever run
        // that could have extended the table.
        conn.execute_batch(
            "CREATE TABLE tracker_legacy_shape (
                version INTEGER PRIMARY KEY,
                description TEXT,
                applied_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            INSERT INTO tracker_legacy_shape (version, description, applied_at)
                SELECT version, description, applied_at FROM _conversations_migrations;
            DROP TABLE _conversations_migrations;
            ALTER TABLE tracker_legacy_shape RENAME TO _conversations_migrations;",
        )
        .expect("downgrade to the legacy tracker shape failed");

        // The run must extend the table in place — never failing with
        // "no such column: checksum" — and adopt the shipped digests for
        // every recorded row so tamper detection is active from here on.
        let first = run_migrations(&mut conn, MigrationTarget::Conversations, None)
            .expect("a tracker table predating checksum recording must be extended, not fail");
        assert!(first.applied_migrations.is_empty());
        for version in 1..=7 {
            let step = get_migration(MigrationTarget::Conversations, version).expect("step exists");
            assert_eq!(
                version_tracker::get_recorded_checksum(
                    &conn,
                    MigrationTarget::Conversations,
                    version
                )
                .expect("checksum read failed"),
                Some(step.checksum()),
                "v{version} must be adopted to the shipped checksum"
            );
        }

        // A second run stays green, now verifying like any other database.
        let second = run_migrations(&mut conn, MigrationTarget::Conversations, None)
            .expect("post-extension run must succeed");
        assert!(second.success);
        assert!(second.applied_migrations.is_empty());
    }

    #[test]
    fn legacy_checksums_are_adopted_even_when_no_migration_is_pending() {
        let mut conn = create_test_db(MigrationTarget::Conversations);
        run_migrations(&mut conn, MigrationTarget::Conversations, None)
            .expect("baseline migration failed");
        conn.execute("UPDATE _conversations_migrations SET checksum = NULL", [])
            .expect("stripping checksums failed");

        // Already at target: nothing applies, but the run still adopts every
        // NULL row so tamper detection is active from the next run on.
        let result = run_migrations(&mut conn, MigrationTarget::Conversations, None)
            .expect("at-target run with legacy rows must succeed");
        assert!(result.applied_migrations.is_empty());
        for version in 1..=7 {
            let step = get_migration(MigrationTarget::Conversations, version).expect("step exists");
            assert_eq!(
                version_tracker::get_recorded_checksum(
                    &conn,
                    MigrationTarget::Conversations,
                    version
                )
                .expect("checksum read failed"),
                Some(step.checksum())
            );
        }
    }

    #[test]
    fn tampered_recorded_checksum_fails_the_run_when_already_at_target() {
        let mut conn = create_test_db(MigrationTarget::Conversations);
        run_migrations(&mut conn, MigrationTarget::Conversations, None)
            .expect("initial migration failed");

        conn.execute(
            "UPDATE _conversations_migrations SET checksum = 'deadbeef' WHERE version = 4",
            [],
        )
        .expect("tamper failed");

        let err = run_migrations(&mut conn, MigrationTarget::Conversations, None)
            .expect_err("tampered recorded checksum must fail the run");
        match &err {
            MigrationError::ChecksumMismatch {
                target,
                version,
                recorded,
                ..
            } => {
                assert_eq!(target, "conversations");
                assert_eq!(*version, 4);
                assert_eq!(recorded, "deadbeef");
            }
            other => panic!("expected checksum mismatch, got: {other}"),
        }
        // The message names target, version, and both digests so the failure
        // is actionable from logs alone.
        let message = err.to_string();
        assert!(message.contains("conversations"), "{message}");
        assert!(message.contains("v4"), "{message}");
        assert!(message.contains("deadbeef"), "{message}");
    }

    #[test]
    fn tampered_recorded_checksum_fails_before_pending_steps_apply() {
        let mut conn = create_test_db(MigrationTarget::Conversations);
        // Record versions 1..=6 exactly the way the apply path does, then
        // corrupt one recorded checksum.
        run_migrations(&mut conn, MigrationTarget::Conversations, Some(6))
            .expect("migration to v6 failed");
        conn.execute(
            "UPDATE _conversations_migrations SET checksum = '0000' WHERE version = 3",
            [],
        )
        .expect("tamper failed");

        let err = run_migrations(&mut conn, MigrationTarget::Conversations, None)
            .expect_err("tampered history must stop the run");
        assert!(
            matches!(err, MigrationError::ChecksumMismatch { version: 3, .. }),
            "expected mismatch at v3, got: {err}"
        );
        // The pending v7 step must not have been applied.
        assert_eq!(
            version_tracker::get_current_version(&conn, MigrationTarget::Conversations).unwrap(),
            6
        );
    }

    #[test]
    fn corrupted_huge_version_row_is_bounded_and_does_not_hang_startup() {
        let mut conn = create_test_db(MigrationTarget::Conversations);
        // A corrupted tracker row claiming an absurd version must not send
        // the verification pass into a per-version walk over the whole u32
        // range; versions above the shipped chain have no steps to check.
        conn.execute(
            &format!(
                "INSERT INTO {} (version, description) VALUES (?1, 'corrupt')",
                MigrationTarget::Conversations.version_table()
            ),
            rusqlite::params![u32::MAX],
        )
        .expect("corrupt row insert failed");

        let result = run_migrations(&mut conn, MigrationTarget::Conversations, None)
            .expect("corrupt version row must not fail the run");
        assert!(result.success);
        assert!(result.applied_migrations.is_empty());
    }
}
