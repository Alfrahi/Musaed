//! Database connection management, schema, and migrations.

use crate::rag::error::{RagError, RagResult};
use rusqlite::{ffi, Connection};
use std::path::Path;

/// Default embedding vector dimension. Will be overridden per-project after
/// the first embedding call detects the actual dimension.
pub const DEFAULT_EMBEDDING_DIMENSION: usize = 768;

/// Dimension of the `vec_chunks` vector column. Shorter vectors are
/// zero-padded, longer are truncated. 1024 covers the embedding models
/// Musaed ships with (768-dim) without the ~4× storage bloat the old 4096
/// cap imposed on every row (RAG P1).
pub(crate) const MAX_EMBEDDING_DIMENSION: usize = 1024;

/// Core schema for the RAG database: every table, trigger, and index except
/// the `vec_chunks` virtual table, which only the sqlite-vec module can
/// create. The primary open path runs this followed by [`SCHEMA_VEC_SQL`];
/// the degraded fallback store runs this subset alone so a database it
/// creates itself can still serve metadata queries (project, file, and
/// chunk reads) without the vector extension.
pub(super) const SCHEMA_SQL_CORE: &str = r#"
CREATE TABLE IF NOT EXISTS projects (
    id              TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    path            TEXT NOT NULL UNIQUE,
    embedding_model TEXT NOT NULL,
    ignore_patterns TEXT NOT NULL DEFAULT '[]',
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    indexed_at      TEXT,
    file_count      INTEGER NOT NULL DEFAULT 0,
    chunk_count     INTEGER NOT NULL DEFAULT 0,
    total_bytes     INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'idle',
    embedding_dimension INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS files (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    relative_path   TEXT NOT NULL,
    file_hash       TEXT NOT NULL,
    file_size       INTEGER NOT NULL,
    modified_at     TEXT NOT NULL,
    chunk_count     INTEGER NOT NULL DEFAULT 0,
    UNIQUE(project_id, relative_path)
);

CREATE TABLE IF NOT EXISTS chunks (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    file_id         INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    chunk_index     INTEGER NOT NULL,
    content         TEXT NOT NULL,
    chunk_type      TEXT NOT NULL DEFAULT 'text',
    language        TEXT,
    start_line      INTEGER,
    end_line        INTEGER,
    metadata        TEXT DEFAULT '{}',
    UNIQUE(file_id, chunk_index)
);

-- Corpus-wide full-text index over chunk content, kept in sync by triggers.
-- Powers the lexical leg of hybrid search so pure keyword matches can be
-- rescued even when the embedding model ranks them poorly (RAG R1).
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
    content,
    content='chunks',
    content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS chunks_fts_ai AFTER INSERT ON chunks BEGIN
    INSERT INTO chunks_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TRIGGER IF NOT EXISTS chunks_fts_ad AFTER DELETE ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, content)
    VALUES ('delete', old.rowid, old.content);
END;

CREATE TRIGGER IF NOT EXISTS chunks_fts_au AFTER UPDATE ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, content)
    VALUES ('delete', old.rowid, old.content);
    INSERT INTO chunks_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE INDEX IF NOT EXISTS idx_chunks_project_id ON chunks(project_id);
CREATE INDEX IF NOT EXISTS idx_chunks_file_id ON chunks(file_id);
CREATE INDEX IF NOT EXISTS idx_files_project_id ON files(project_id);

-- Corpus-wide BM25 statistics for hybrid search, scoped per project.
-- `bm25_doc_freq` stores the number of documents containing each term;
-- `bm25_doc_len` stores per-chunk token length so average document length is
-- computable. Maintained transactionally on chunk insert/delete and lazily
-- rebuilt when empty (the v4/v5 backfill path). Without these, hybrid scoring
-- would be computed against the per-query candidate window, making IDF
-- non-comparable across queries. The `project_id` column keeps IDF and
-- average length correct when multiple projects coexist.
CREATE TABLE IF NOT EXISTS bm25_doc_freq (
    project_id TEXT NOT NULL,
    term       TEXT NOT NULL,
    doc_count  INTEGER NOT NULL,
    PRIMARY KEY (project_id, term)
);

CREATE TABLE IF NOT EXISTS bm25_doc_len (
    project_id TEXT NOT NULL,
    chunk_id   INTEGER NOT NULL,
    len        INTEGER NOT NULL,
    PRIMARY KEY (project_id, chunk_id)
);
"#;

/// The `vec_chunks` virtual table, kept as its own statement so the primary
/// open path runs it right after [`SCHEMA_SQL_CORE`] while the degraded
/// fallback (no vector extension) skips it. A database created without it
/// gains the table on the next successful primary open, which re-runs this
/// idempotent statement.
///
/// `project_id` is a partition key: sqlite-vec computes the KNN top-k
/// window per partition, so a query constrained to one project scans only
/// that project's vectors instead of cutting the window across the shared
/// table. Legacy databases still holding the unpartitioned shape are
/// rebuilt by migration v7 at open; existing tables are left untouched by
/// the `IF NOT EXISTS` here.
pub(super) const SCHEMA_VEC_SQL: &str = r#"
CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks USING vec0(
    chunk_id   INTEGER PRIMARY KEY,
    project_id TEXT PARTITION KEY,
    embedding  float[1024] distance_metric=cosine
);
"#;

pub(super) const PRAGMAS_SQL: &str = r#"
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
PRAGMA busy_timeout=5000;
"#;

/// Type-safe wrapper for the sqlite3_auto_extension callback.
///
/// `sqlite3_auto_extension` expects an `extern "C"` callback matching the
/// `sqlite3_auto_extension` prototype, but `sqlite_vec::sqlite3_vec_init`
/// takes no arguments and returns `()`. This wrapper bridges the two,
/// returning 0 (SQLITE_OK) to indicate success.
extern "C" fn sqlite3_vec_init_wrapper(
    _db: *mut ffi::sqlite3,
    _pz_err_msg: *mut *mut std::os::raw::c_char,
    _p_api: *const ffi::sqlite3_api_routines,
) -> std::os::raw::c_int {
    // SAFETY: `sqlite3_vec_init` is the C entry point of the sqlite-vec
    // loadable extension. It takes no arguments, writes no global state
    // outside the sqlite-vec module, and performs idempotent one-time
    // registration of its SQL functions. The wrapper's `_db`,
    // `_pz_err_msg`, and `_p_api` parameters are unused by sqlite-vec's
    // init signature (validated by the upstream crate's API), so passing
    // them through to the FFI call is sound. Called exactly once per
    // process boot via the SQLite auto-extension dispatch path.
    unsafe { sqlite_vec::sqlite3_vec_init() };
    0
}

/// Loads the sqlite-vec extension into the SQLite runtime.
pub(super) fn load_vec_extension() -> RagResult<()> {
    // SAFETY: `sqlite3_auto_extension` expects an `extern "C"` callback
    // matching its prototype (`*mut sqlite3`, `*mut *mut c_char`,
    // `*const sqlite3_api_routines` -> `c_int`). `sqlite3_vec_init_wrapper`
    // is declared with exactly that signature, so the `Some(...)` cast to
    // the function-pointer argument is sound. Registration is idempotent
    // and global, and is performed once per process boot before any RAG
    // connection is opened — vec is loaded into every subsequently-opened
    // SQLite connection without further `unsafe`.
    unsafe {
        ffi::sqlite3_auto_extension(Some(sqlite3_vec_init_wrapper));
    }
    Ok(())
}

/// Open (or create) the RAG SQLite database at the given path.
/// The parent directory must already exist.
pub(super) fn open_connection(db_path: &Path) -> RagResult<Connection> {
    // Load sqlite-vec extension globally BEFORE opening the connection
    load_vec_extension()?;

    let mut conn = Connection::open(db_path)?;

    // Apply pragmas
    conn.execute_batch(PRAGMAS_SQL)?;

    // Verify WAL actually activated. On filesystems without shared-memory /
    // locking support (NFS, SMB, some network mounts), SQLite silently falls
    // back to DELETE mode, breaking the concurrent readers this store relies
    // on. Fail loudly instead of degrading.
    let journal_mode: String = conn.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
    if !journal_mode.eq_ignore_ascii_case("wal") {
        tracing::error!(
            path = %db_path.display(),
            journal_mode = %journal_mode,
            "WAL journal mode not activated for RAG database"
        );
        return Err(RagError::Config(format!(
            "WAL journal mode is required but the database reports '{journal_mode}' after setup. \
             WAL is not supported on this filesystem for '{}'. Move the database to a local SSD, \
             check file permissions, and verify the filesystem supports WAL (not NFS/SMB).",
            db_path.display(),
        )));
    }

    // Create schema: core tables, then the vec virtual table (the degraded
    // fallback store runs only the core subset — see SCHEMA_SQL_CORE).
    conn.execute_batch(SCHEMA_SQL_CORE)?;
    conn.execute_batch(SCHEMA_VEC_SQL)?;

    // Unify versioning through the migrations framework (`_rag_migrations`
    // table + per-step apply loop). `migrate_rag_db` bridges legacy
    // `PRAGMA user_version` databases by stamping the tracker from the
    // pragma before running any pending steps.
    crate::migrations::migrate_rag_db(&mut conn)
        .map_err(|e| RagError::Config(format!("RAG migrations failed: {e}")))?;

    Ok(conn)
}

/// Open an additional read-side `Connection` against the same WAL-mode
/// database file. The schema, vec extension (loaded globally by
/// [`open_connection`]'s `sqlite3_auto_extension` call), and migrations are
/// already applied; this connection only needs the same pragmas.
///
/// Used to populate the read pool in [`super::RagStore::open`] so concurrent
/// readers can run in parallel.
pub(super) fn open_read_connection(db_path: &Path) -> RagResult<Connection> {
    let conn = Connection::open(db_path)?;
    conn.execute_batch(PRAGMAS_SQL)?;
    Ok(conn)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::rag as rag_migrations;

    /// REPRO: legacy DB at user_version=3 (pre-576998e schema, no bm25
    /// tables, no tracker table) upgraded by current migrate_rag_db.
    #[test]
    fn repro_legacy_v3_upgrade() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("rag.db");
        {
            load_vec_extension().unwrap();
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(PRAGMAS_SQL).unwrap();
            // Pre-576998e SCHEMA_SQL: no bm25 tables, status column present.
            conn.execute_batch(
                r#"
                CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL,
                    path TEXT NOT NULL UNIQUE, embedding_model TEXT NOT NULL,
                    ignore_patterns TEXT NOT NULL DEFAULT '[]',
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                    indexed_at TEXT, file_count INTEGER NOT NULL DEFAULT 0,
                    chunk_count INTEGER NOT NULL DEFAULT 0,
                    total_bytes INTEGER NOT NULL DEFAULT 0,
                    status TEXT NOT NULL DEFAULT 'idle',
                    embedding_dimension INTEGER NOT NULL DEFAULT 0);
                CREATE TABLE files (id INTEGER PRIMARY KEY AUTOINCREMENT,
                    project_id TEXT NOT NULL, relative_path TEXT NOT NULL,
                    file_hash TEXT NOT NULL, file_size INTEGER NOT NULL,
                    modified_at TEXT NOT NULL,
                    chunk_count INTEGER NOT NULL DEFAULT 0,
                    UNIQUE(project_id, relative_path));
                CREATE TABLE chunks (id INTEGER PRIMARY KEY AUTOINCREMENT,
                    project_id TEXT NOT NULL, file_id INTEGER NOT NULL,
                    chunk_index INTEGER NOT NULL, content TEXT NOT NULL,
                    chunk_type TEXT NOT NULL DEFAULT 'text', language TEXT,
                    start_line INTEGER, end_line INTEGER,
                    metadata TEXT DEFAULT '{}', UNIQUE(file_id, chunk_index));
                CREATE VIRTUAL TABLE vec_chunks USING vec0(
                    chunk_id INTEGER PRIMARY KEY,
                    embedding float[1024] distance_metric=cosine);
                CREATE VIRTUAL TABLE chunks_fts USING fts5(content,
                    content='chunks', content_rowid='rowid');
                PRAGMA user_version = 3;
                "#,
            )
            .unwrap();
        }
        let conn = open_connection(&db_path).unwrap();
        let version: u32 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, rag_migrations::LATEST_VERSION);
        // bm25_doc_len must have project_id after v5.
        let cols: Vec<String> = conn
            .prepare("PRAGMA table_info(bm25_doc_len)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(cols.contains(&"project_id".to_string()), "cols: {cols:?}");
    }

    #[test]
    fn wal_mode_activates_on_local_filesystem() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("rag.db");
        let conn = open_connection(&db_path).unwrap();
        let mode: String = conn
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mode.to_ascii_lowercase(), "wal");
    }

    #[test]
    fn fresh_db_reaches_latest_schema_version() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("rag.db");
        let conn = open_connection(&db_path).unwrap();
        let version: u32 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            version,
            rag_migrations::LATEST_VERSION,
            "fresh database should be at latest schema version after migrations"
        );
    }

    #[test]
    fn migrations_are_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("rag.db");
        let mut conn = open_connection(&db_path).unwrap();
        // Running migrations on an already-migrated database should not error.
        crate::migrations::migrate_rag_db(&mut conn).unwrap();
        let version: u32 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, rag_migrations::LATEST_VERSION);
    }

    #[test]
    fn migration_v0_to_v1_adds_status_column() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("rag.db");

        // Manually create a v0 schema (no status column) and set user_version=0
        {
            load_vec_extension().unwrap();
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(PRAGMAS_SQL).unwrap();
            conn.execute_batch(
                r#"
                CREATE TABLE IF NOT EXISTS projects (
                    id              TEXT PRIMARY KEY,
                    name            TEXT NOT NULL,
                    path            TEXT NOT NULL UNIQUE,
                    embedding_model TEXT NOT NULL,
                    ignore_patterns TEXT NOT NULL DEFAULT '[]',
                    created_at      TEXT NOT NULL,
                    updated_at      TEXT NOT NULL,
                    indexed_at      TEXT,
                    file_count      INTEGER NOT NULL DEFAULT 0,
                    chunk_count     INTEGER NOT NULL DEFAULT 0,
                    total_bytes     INTEGER NOT NULL DEFAULT 0,
                    embedding_dimension INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS files (
                    id              INTEGER PRIMARY KEY AUTOINCREMENT,
                    project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    relative_path   TEXT NOT NULL,
                    file_hash       TEXT NOT NULL,
                    file_size       INTEGER NOT NULL,
                    modified_at     TEXT NOT NULL,
                    chunk_count     INTEGER NOT NULL DEFAULT 0,
                    UNIQUE(project_id, relative_path)
                );
                CREATE TABLE IF NOT EXISTS chunks (
                    id              INTEGER PRIMARY KEY AUTOINCREMENT,
                    project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    file_id         INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
                    chunk_index     INTEGER NOT NULL,
                    content         TEXT NOT NULL,
                    chunk_type      TEXT NOT NULL DEFAULT 'text',
                    language        TEXT,
                    start_line      INTEGER,
                    end_line        INTEGER,
                    metadata        TEXT DEFAULT '{}',
                    UNIQUE(file_id, chunk_index)
                );
                CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks USING vec0(
                    chunk_id  INTEGER PRIMARY KEY,
                    embedding float[4096]
                );
                "#,
            )
            .unwrap();
            // user_version defaults to 0 on a fresh DB
        }

        // Run migrations — should reach the latest version
        let conn = open_connection(&db_path).unwrap();
        let version: u32 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, rag_migrations::LATEST_VERSION);

        // status column should now exist
        assert!(conn.prepare("SELECT status FROM projects LIMIT 0").is_ok());
        // vec_chunks should have cosine metric (rebuilt at v2, shrunk at v3)
        assert!(conn
            .prepare("SELECT chunk_id, embedding FROM vec_chunks LIMIT 0")
            .is_ok());
        // chunks_fts should exist and be backfilled from chunk content
        assert!(conn
            .prepare("SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH '\"x\"' LIMIT 0")
            .is_ok());
    }

    /// Old v2 database with a populated chunk must upgrade to v3: embeddings
    /// are dropped (dimension shrink), project stats reset, and the new FTS
    /// index is backfilled with the *existing* chunk text so lexical search
    /// works before reindexing (RAG P1/R1 migration-proofness).
    #[test]
    fn migration_v2_to_v3_preserves_chunks_backfills_fts_drops_embeddings() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("rag.db");

        // Hand-build a v2 database with one project/file/chunk and one
        // 4096-dim embedding, as a pre-upgrade database would have.
        {
            load_vec_extension().unwrap();
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(PRAGMAS_SQL).unwrap();
            conn.execute_batch(SCHEMA_SQL_CORE).unwrap();
            conn.execute_batch(SCHEMA_VEC_SQL).unwrap();
            // Force the old 4096-dim table (SCHEMA_VEC_SQL now creates 1024).
            conn.execute_batch(
                "DROP TABLE vec_chunks;
                 CREATE VIRTUAL TABLE vec_chunks USING vec0(
                     chunk_id  INTEGER PRIMARY KEY,
                     embedding float[4096] distance_metric=cosine
                 );",
            )
            .unwrap();
            conn.execute_batch("PRAGMA user_version = 2").unwrap();

            conn.execute(
                "INSERT INTO projects (id, name, path, embedding_model, created_at, updated_at, chunk_count)
                 VALUES ('p', 'P', '/x', 'm', 't', 't', 1)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO files (project_id, relative_path, file_hash, file_size, modified_at)
                 VALUES ('p', 'a.rs', 'h', 1, 't')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO chunks (project_id, file_id, chunk_index, content)
                 VALUES ('p', 1, 0, 'fn tokenize_query() {}')",
                [],
            )
            .unwrap();
            let chunk_id = conn.last_insert_rowid();
            let embedding = vec![0.5f32; 4096];
            let bytes: Vec<u8> = embedding.iter().flat_map(|f| f.to_le_bytes()).collect();
            conn.execute(
                "INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?1, ?2)",
                rusqlite::params![chunk_id, bytes],
            )
            .unwrap();
        }

        let conn = open_connection(&db_path).unwrap();
        let version: u32 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, rag_migrations::LATEST_VERSION);

        // Chunk rows survived the upgrade.
        let chunk_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM chunks", [], |r| r.get(0))
            .unwrap();
        assert_eq!(chunk_count, 1);

        // Embeddings were dropped with the 4096-dim table.
        let vec_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM vec_chunks", [], |r| r.get(0))
            .unwrap();
        assert_eq!(vec_count, 0);

        // Project stats were reset so a reindex is forced.
        let (chunk_stat, indexed_at): (i64, Option<String>) = conn
            .query_row(
                "SELECT chunk_count, indexed_at FROM projects WHERE id = 'p'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(chunk_stat, 0);
        assert!(indexed_at.is_none());

        // FTS backfilled from existing chunk text: lexical match works.
        let fts_hits: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM chunks_fts WHERE chunks_fts MATCH '\"tokenize\"'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(fts_hits, 1);
    }
    /// Databases created on Windows stored file paths with the OS separator.
    /// The v6 data migration must rewrite them to the canonical
    /// '/'-separated form so exact-match chunk lookups (which rebuild paths
    /// with '/') resolve, while names that merely contain dots are preserved
    /// byte-for-byte.
    #[test]
    fn migration_v5_to_v6_normalizes_stored_path_separators() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("rag.db");

        // Hand-build a v5 database (current schema, pre-normalization data):
        // a Windows-style nested path plus a name that contains consecutive
        // dots but no separator.
        {
            load_vec_extension().unwrap();
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(PRAGMAS_SQL).unwrap();
            conn.execute_batch(SCHEMA_SQL_CORE).unwrap();
            conn.execute_batch(SCHEMA_VEC_SQL).unwrap();
            conn.execute_batch("PRAGMA user_version = 5").unwrap();

            conn.execute(
                "INSERT INTO projects (id, name, path, embedding_model, created_at, updated_at)
                 VALUES ('p', 'P', 'C:\\proj', 'm', 't', 't')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO files (project_id, relative_path, file_hash, file_size, modified_at)
                 VALUES ('p', 'src\\deep\\lib.rs', 'h1', 1, 't')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO files (project_id, relative_path, file_hash, file_size, modified_at)
                 VALUES ('p', 'a..b.rs', 'h2', 1, 't')",
                [],
            )
            .unwrap();
        }

        let conn = open_connection(&db_path).unwrap();
        let version: u32 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, rag_migrations::LATEST_VERSION);

        let paths: Vec<String> = conn
            .prepare("SELECT relative_path FROM files ORDER BY relative_path")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            paths,
            vec!["a..b.rs".to_string(), "src/deep/lib.rs".to_string()]
        );

        // Re-run the v6 step itself (not just the framework's early-exit
        // path): reset the version tracker to 5 and migrate again — the
        // already-normalized rows must be unchanged.
        let mut conn = conn;
        conn.execute("DELETE FROM _rag_migrations", []).unwrap();
        conn.execute_batch("PRAGMA user_version = 5").unwrap();
        crate::migrations::migrate_rag_db(&mut conn).unwrap();
        let paths_after: Vec<String> = conn
            .prepare("SELECT relative_path FROM files ORDER BY relative_path")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(paths_after, paths);
    }

    /// The rewrite is gated on an unambiguous Windows root shape
    /// (drive-letter or UNC prefix). POSIX-authored databases are left
    /// byte-for-byte untouched — even when the root's own name contains
    /// backslashes — so a file whose name genuinely contains a backslash is
    /// never corrupted.
    #[test]
    fn migration_v6_leaves_posix_origin_databases_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("rag.db");

        {
            load_vec_extension().unwrap();
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(PRAGMAS_SQL).unwrap();
            conn.execute_batch(SCHEMA_SQL_CORE).unwrap();
            conn.execute_batch(SCHEMA_VEC_SQL).unwrap();
            conn.execute_batch("PRAGMA user_version = 5").unwrap();

            // Root whose name itself contains backslashes: a naive
            // "path contains '\'" heuristic would misclassify this database
            // as Windows-authored.
            conn.execute(
                "INSERT INTO projects (id, name, path, embedding_model, created_at, updated_at)
                 VALUES ('p', 'P', '/home/user/back\\slash project', 'm', 't', 't')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO files (project_id, relative_path, file_hash, file_size, modified_at)
                 VALUES ('p', 'a\\b.rs', 'h1', 1, 't')",
                [],
            )
            .unwrap();
        }

        let conn = open_connection(&db_path).unwrap();
        let stored: String = conn
            .query_row(
                "SELECT relative_path FROM files WHERE project_id = 'p'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stored, "a\\b.rs", "POSIX backslash filename must survive");
    }

    /// Collision policy of the v6 migration: a backslash row whose
    /// normalized value already exists in '/'-form is left untouched, and
    /// two backslash rows that would normalize to the SAME value resolve to
    /// exactly one rewrite (lowest rowid) instead of aborting the step on
    /// the UNIQUE constraint — an abort here would roll the database back
    /// to v5 and re-fail on every startup.
    #[test]
    fn migration_v6_collision_policy_leaves_one_row_per_normalized_path() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("rag.db");

        {
            load_vec_extension().unwrap();
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(PRAGMAS_SQL).unwrap();
            conn.execute_batch(SCHEMA_SQL_CORE).unwrap();
            conn.execute_batch(SCHEMA_VEC_SQL).unwrap();
            conn.execute_batch("PRAGMA user_version = 5").unwrap();

            conn.execute(
                "INSERT INTO projects (id, name, path, embedding_model, created_at, updated_at)
                 VALUES ('p', 'P', 'C:\\proj', 'm', 't', 't')",
                [],
            )
            .unwrap();
            // Already-canonical row plus a Windows-form duplicate of it.
            conn.execute(
                "INSERT INTO files (project_id, relative_path, file_hash, file_size, modified_at)
                 VALUES ('p', 'src/deep/lib.rs', 'h1', 1, 't')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO files (project_id, relative_path, file_hash, file_size, modified_at)
                 VALUES ('p', 'src\\deep\\lib.rs', 'h1', 1, 't')",
                [],
            )
            .unwrap();
            // Two distinct stored strings that both normalize to 'c/d/e'
            // (the second row's separator is a mix) with no canonical row.
            conn.execute(
                "INSERT INTO files (project_id, relative_path, file_hash, file_size, modified_at)
                 VALUES ('p', 'c\\d\\e', 'h2', 1, 't')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO files (project_id, relative_path, file_hash, file_size, modified_at)
                 VALUES ('p', 'c/d\\e', 'h2', 1, 't')",
                [],
            )
            .unwrap();
        }

        // The migration itself must succeed: no UNIQUE violation may abort
        // the step.
        let conn = open_connection(&db_path).unwrap();
        let version: u32 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, rag_migrations::LATEST_VERSION);

        let paths: Vec<String> = conn
            .prepare("SELECT relative_path FROM files WHERE project_id = 'p' ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            paths,
            vec![
                "src/deep/lib.rs".to_string(),   // canonical row untouched
                "src\\deep\\lib.rs".to_string(), // duplicate of row 1: skipped
                "c/d/e".to_string(),             // lowest-rowid converging row: rewritten
                "c/d\\e".to_string(),            // its sibling: skipped
            ]
        );
    }

    /// Fresh-vs-upgraded schema parity for the RAG database: comparing
    /// PRAGMA table_info between a fresh core+vec schema database and a
    /// legacy v0 database migrated up catches schema/migration drift
    /// (Rust #13).
    #[test]
    fn fresh_vs_upgraded_schema_parity() {
        let table_info = |conn: &Connection, table: &str| -> Vec<String> {
            conn.prepare(&format!("PRAGMA table_info({})", table))
                .unwrap()
                .query_map([], |r| r.get::<_, String>(1))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };

        // Fresh: open_connection runs the core + vec schema and migrations.
        let dir = tempfile::tempdir().unwrap();
        let fresh = open_connection(&dir.path().join("rag.db")).unwrap();

        // Upgraded: hand-build the legacy v2 schema (no status col, no fts,
        // 4096-dim vec_chunks would be intermediate) then run the full path.
        let dir2 = tempfile::tempdir().unwrap();
        let upgraded_path = dir2.path().join("rag.db");
        {
            let c = Connection::open(&upgraded_path).unwrap();
            c.execute_batch(PRAGMAS_SQL).unwrap();
            c.execute_batch(
                "CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL,
                    path TEXT NOT NULL UNIQUE, embedding_model TEXT NOT NULL,
                    ignore_patterns TEXT NOT NULL DEFAULT '[]',
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                    indexed_at TEXT, file_count INTEGER NOT NULL DEFAULT 0,
                    chunk_count INTEGER NOT NULL DEFAULT 0,
                    total_bytes INTEGER NOT NULL DEFAULT 0,
                    status TEXT NOT NULL DEFAULT 'idle',
                    embedding_dimension INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE files (id INTEGER PRIMARY KEY AUTOINCREMENT,
                    project_id TEXT NOT NULL, relative_path TEXT NOT NULL,
                    file_hash TEXT NOT NULL, file_size INTEGER NOT NULL,
                    modified_at TEXT NOT NULL,
                    chunk_count INTEGER NOT NULL DEFAULT 0,
                    UNIQUE(project_id, relative_path));
                 CREATE TABLE chunks (id INTEGER PRIMARY KEY AUTOINCREMENT,
                    project_id TEXT NOT NULL, file_id INTEGER NOT NULL,
                    chunk_index INTEGER NOT NULL, content TEXT NOT NULL,
                    chunk_type TEXT NOT NULL DEFAULT 'text', language TEXT,
                    start_line INTEGER, end_line INTEGER,
                    metadata TEXT DEFAULT '{}', UNIQUE(file_id, chunk_index));
                 PRAGMA user_version = 1;",
            )
            .unwrap();
        }
        let upgraded = open_connection(&upgraded_path).unwrap();

        for table in ["projects", "files", "chunks", "vec_chunks"] {
            assert_eq!(
                table_info(&fresh, table),
                table_info(&upgraded, table),
                "table_info mismatch for {}",
                table
            );
        }
        // Both must expose the full-text index table.
        let fts_fresh: i64 = fresh
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE name='chunks_fts'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let fts_upgraded: i64 = upgraded
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE name='chunks_fts'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(fts_fresh, 1);
        assert_eq!(fts_upgraded, 1);

        // Both must expose the per-project BM25 statistics tables with
        // identical schema (v5 scopes them by project_id).
        for table in ["bm25_doc_freq", "bm25_doc_len"] {
            assert_eq!(
                table_info(&fresh, table),
                table_info(&upgraded, table),
                "table_info mismatch for {}",
                table
            );
            let fresh_cols: Vec<String> = table_info(&fresh, table);
            assert!(
                fresh_cols.contains(&"project_id".to_string()),
                "{} missing project_id column",
                table
            );
        }
    }

    /// A pre-partitioning (v6) database with committed vectors upgrades to
    /// v7: every vector survives the vec_chunks rebuild, each carries the
    /// project recorded on its chunk row, project statistics stay intact (a
    /// reindex is NOT forced — the vectors were preserved, unlike the v2/v3
    /// dimension rebuilds), and vector search works against the migrated
    /// table.
    #[test]
    fn migration_v6_to_v7_preserves_vectors_and_partitions_them_per_project() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("rag.db");
        let padded_blob = |first: f32| -> Vec<u8> {
            let mut v = vec![0.0f32; MAX_EMBEDDING_DIMENSION];
            v[0] = first;
            v.iter().flat_map(|f| f.to_le_bytes()).collect()
        };

        {
            load_vec_extension().unwrap();
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(PRAGMAS_SQL).unwrap();
            conn.execute_batch(SCHEMA_SQL_CORE).unwrap();
            conn.execute_batch(SCHEMA_VEC_SQL).unwrap();
            // Force the pre-partitioning shape: SCHEMA_VEC_SQL now creates
            // the partitioned table directly on fresh databases.
            conn.execute_batch(
                "DROP TABLE vec_chunks;
                 CREATE VIRTUAL TABLE vec_chunks USING vec0(
                     chunk_id  INTEGER PRIMARY KEY,
                     embedding float[1024] distance_metric=cosine
                 );",
            )
            .unwrap();
            conn.execute_batch("PRAGMA user_version = 6").unwrap();

            conn.execute(
                "INSERT INTO projects (id, name, path, embedding_model, created_at, updated_at, chunk_count, indexed_at)
                 VALUES ('p', 'P', '/x', 'm', 't', 't', 2, 't')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO files (project_id, relative_path, file_hash, file_size, modified_at)
                 VALUES ('p', 'a.rs', 'h', 1, 't')",
                [],
            )
            .unwrap();
            for (i, first) in [0.25f32, 0.5].into_iter().enumerate() {
                conn.execute(
                    "INSERT INTO chunks (project_id, file_id, chunk_index, content, start_line, end_line)
                     VALUES ('p', 1, ?1, ?2, ?3, ?3)",
                    rusqlite::params![i as i64, format!("chunk {i}"), i as i64 + 1],
                )
                .unwrap();
                let chunk_id = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?1, ?2)",
                    rusqlite::params![chunk_id, padded_blob(first)],
                )
                .unwrap();
            }
            // A vector whose chunk row is gone has no project to map to; the
            // rebuild must drop it rather than abort (it was already
            // unreachable through search, which joins through chunks).
            conn.execute(
                "INSERT INTO vec_chunks (chunk_id, embedding) VALUES (9999, ?1)",
                rusqlite::params![padded_blob(0.75)],
            )
            .unwrap();
        }

        let conn = open_connection(&db_path).unwrap();
        let version: u32 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, rag_migrations::LATEST_VERSION);

        // The rebuilt table exposes the partition column.
        let rows: Vec<(i64, String)> = conn
            .prepare("SELECT chunk_id, project_id FROM vec_chunks ORDER BY chunk_id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![(1, "p".to_string()), (2, "p".to_string())],
            "both vectors must survive, mapped to their chunk's project"
        );

        // Project statistics were NOT reset: no reindex is forced.
        let (chunk_stat, indexed_at): (i64, Option<String>) = conn
            .query_row(
                "SELECT chunk_count, indexed_at FROM projects WHERE id = 'p'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(chunk_stat, 2);
        assert_eq!(indexed_at.as_deref(), Some("t"));

        // Vector search works against the migrated table through the
        // regular store path.
        drop(conn);
        let store = super::super::RagStore::open(&db_path).unwrap();
        let results = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(store.search_similar(
                "p",
                &{
                    let mut q = vec![0.0f32; MAX_EMBEDDING_DIMENSION];
                    q[0] = 1.0;
                    q
                },
                10,
                0.0,
            ))
            .unwrap();
        assert_eq!(
            results.len(),
            2,
            "both preserved vectors must be searchable"
        );
        // Cosine distance orders the 0.5-weighted vector (closer) first.
        assert_eq!(results[0].content, "chunk 1");
        assert_eq!(results[1].content, "chunk 0");
    }

    /// A failure during the vec_chunks rebuild must leave the database at
    /// its previous version with the original table intact: the step runs
    /// inside the migration transaction, so the drop, the recreation, and
    /// the backup table all roll back together and the next open retries.
    #[test]
    fn migration_v7_failure_mid_rebuild_rolls_back_to_the_prior_table() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("rag.db");
        {
            load_vec_extension().unwrap();
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(PRAGMAS_SQL).unwrap();
            conn.execute_batch(SCHEMA_SQL_CORE).unwrap();
            // Simulate a v6 database whose vector table cannot be read back
            // (no embedding column): the rebuild's backup statement fails
            // mid-step.
            conn.execute_batch(
                "CREATE TABLE vec_chunks (chunk_id INTEGER PRIMARY KEY, payload BLOB);
                 INSERT INTO vec_chunks (chunk_id, payload) VALUES (7, x'0102');",
            )
            .unwrap();
            conn.execute_batch("PRAGMA user_version = 6").unwrap();
        }

        let err = open_connection(&db_path)
            .expect_err("the rebuild must fail on an unreadable vector table");
        assert!(
            err.to_string().contains("migrations failed"),
            "expected a migration failure, got: {err}"
        );

        // The failed step left no trace: version unchanged, the original
        // table byte-intact, and no backup table left behind.
        let conn = Connection::open(&db_path).unwrap();
        let version: u32 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 6);
        let shape: String = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE name = 'vec_chunks'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(
            shape.contains("payload"),
            "the original vec_chunks must be intact after the rollback: {shape}"
        );
        let rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM vec_chunks", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 1);
        let leftover: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_temp_master
                 WHERE name = 'vec_chunks_project_backup'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            leftover, 0,
            "the backup table must not survive the rollback"
        );
    }
}
