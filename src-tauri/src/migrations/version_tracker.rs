//! Version tracking for database migrations
//!
//! Manages the `_migrations` metadata table that tracks:
//! - Current schema version
//! - Migration history (which migrations were applied)
//! - Application timestamps
//! - Per-step integrity checksums (written on apply, verified on every run)

use crate::migrations::{MigrationResult, MigrationTarget};
use rusqlite::{Connection, OptionalExtension, Transaction};

/// Gets the current schema version for the target database
pub fn get_current_version(conn: &Connection, target: MigrationTarget) -> MigrationResult<u32> {
    ensure_version_table(conn, target)?;

    let table_name = target.version_table();

    // Get the highest applied version. Propagate DB errors instead of
    // swallowing them via unwrap_or (misdiagnosis) or panicking on Err.
    let version: Option<u32> = conn.query_row(
        &format!("SELECT MAX(version) FROM {}", table_name),
        [],
        |row| row.get(0),
    )?;

    Ok(version.unwrap_or(0))
}

/// Sets the current schema version using Connection.
///
/// `checksum` records the integrity digest of the migration step that owns
/// this version ([`crate::migrations::MigrationStep::checksum`]); `None`
/// writes a NULL for version stamps that do not correspond to a registered
/// step (e.g. version 0 after a full rollback). A non-NULL checksum is what
/// the verification pass compares the shipped step against on later runs.
pub fn set_version(
    conn: &Connection,
    target: MigrationTarget,
    version: u32,
    checksum: Option<&str>,
) -> MigrationResult<()> {
    let table_name = target.version_table();

    conn.execute(
        &format!(
            "INSERT OR REPLACE INTO {} (version, description, applied_at, checksum)
             VALUES (?1, ?2, ?3, ?4)",
            table_name
        ),
        rusqlite::params![
            version,
            "Version marker",
            chrono::Utc::now().to_rfc3339(),
            checksum
        ],
    )?;

    Ok(())
}

/// Sets the current schema version using Transaction. Same checksum
/// semantics as [`set_version`].
pub fn set_version_tx(
    tx: &Transaction,
    target: MigrationTarget,
    version: u32,
    checksum: Option<&str>,
) -> MigrationResult<()> {
    let table_name = target.version_table();

    tx.execute(
        &format!(
            "INSERT OR REPLACE INTO {} (version, description, applied_at, checksum)
             VALUES (?1, ?2, ?3, ?4)",
            table_name
        ),
        rusqlite::params![
            version,
            "Version marker",
            chrono::Utc::now().to_rfc3339(),
            checksum
        ],
    )?;

    Ok(())
}

/// Returns the integrity checksum recorded for `version`, if any.
///
/// `None` covers both "no row recorded for this version" (fresh-schema and
/// legacy-seeded databases record only the highest version) and "row
/// recorded before checksums were written" (legacy NULL). Callers adopt the
/// shipped checksum into NULL rows and skip missing rows — see
/// [`adopt_checksum`].
pub fn get_recorded_checksum(
    conn: &Connection,
    target: MigrationTarget,
    version: u32,
) -> MigrationResult<Option<String>> {
    let table_name = target.version_table();

    let checksum: Option<String> = conn
        .query_row(
            &format!("SELECT checksum FROM {} WHERE version = ?1", table_name),
            [version],
            // The column is NULL for legacy rows — read it as an Option, not
            // as a bare String (NULL would fail the type conversion).
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()? // no recorded row → None
        .flatten(); // recorded row with NULL checksum → None

    Ok(checksum)
}

/// Adopts the shipped step's checksum into a recorded row that predates
/// checksum tracking. The `checksum IS NULL` guard keeps this a no-op for
/// versions with no recorded row and for rows that already carry a checksum,
/// so adoption can never overwrite a recorded value.
pub fn adopt_checksum(
    conn: &Connection,
    target: MigrationTarget,
    version: u32,
    checksum: &str,
) -> MigrationResult<()> {
    let table_name = target.version_table();

    conn.execute(
        &format!(
            "UPDATE {} SET checksum = ?1 WHERE version = ?2 AND checksum IS NULL",
            table_name
        ),
        rusqlite::params![checksum, version],
    )?;

    Ok(())
}

/// Ensures the version tracking table exists and carries every column the
/// framework's queries reference.
fn ensure_version_table(conn: &Connection, target: MigrationTarget) -> MigrationResult<()> {
    let table_name = target.version_table();

    // Legacy `_rag_migrations` tables from the probe-era versioning scheme
    // (schema `(name TEXT PRIMARY KEY, value TEXT)`, e.g. the
    // `vec_cosine_metric` row) are incompatible with the framework's shape.
    // `CREATE TABLE IF NOT EXISTS` leaves them in place, and every
    // `SELECT version ...` then fails — `open_connection` errors and the RAG
    // store silently degrades to a vec-disabled fallback. The legacy table
    // holds no framework versions, so drop it and let the bridge in
    // `migrate_rag_db` restamp from `PRAGMA user_version`.
    if conn
        .prepare(&format!("SELECT version FROM {table_name} LIMIT 0"))
        .is_err()
    {
        conn.execute_batch(&format!("DROP TABLE IF EXISTS {table_name}"))?;
    }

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
    )?;

    // `CREATE TABLE IF NOT EXISTS` cannot extend a tracker table recorded by
    // an older build: one that predates checksum/execution-time recording
    // keeps its narrower shape, and every framework query against the new
    // columns would fail with "no such column" — permanently, because a
    // database already at its target version never re-runs a migration step
    // that might have extended the table. Add the missing columns in place;
    // their values read back as NULL on the recorded rows, which the
    // checksum adoption in `verify_recorded_steps` backfills with the
    // shipped digests on this very run.
    for (column, declaration) in [
        ("execution_time_ms", "INTEGER DEFAULT 0"),
        ("checksum", "TEXT"),
    ] {
        if conn
            .prepare(&format!("SELECT {column} FROM {table_name} LIMIT 0"))
            .is_err()
        {
            // A concurrent opener may have added the column between the
            // probe and the ALTER; re-probe before treating that as fatal.
            if let Err(alter_err) = conn.execute(
                &format!("ALTER TABLE {table_name} ADD COLUMN {column} {declaration}"),
                [],
            ) {
                if conn
                    .prepare(&format!("SELECT {column} FROM {table_name} LIMIT 0"))
                    .is_err()
                {
                    return Err(alter_err.into());
                }
            }
        }
    }

    Ok(())
}
