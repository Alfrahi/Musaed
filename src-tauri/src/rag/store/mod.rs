//! RAG SQLite + sqlite-vec vector store wrapper.
//!
//! Manages the database schema, CRUD operations for projects, files, chunks,
//! and vector similarity search. This module is split into sub-modules for
//! maintainability and testability.
//!
//! Concurrency model: a small pool of SQLite
//! `Connection`s is opened against the same WAL-mode database file. Distinct
//! readers draw distinct slots from the pool and run in parallel; the single
//! writer is serialized by the outer `RwLock<RagStore>` write guard held in
//! the services layer.

mod bm25_stats;
mod chunks;
pub mod connection;
mod files;
mod projects;
mod row_mapping;
mod search_internal;
mod stats;

use crate::rag::error::{RagError, RagResult};
use crate::rag::types::*;
use bm25_stats::*;
use chunks::*;
use connection::open_connection;
use files::*;
use projects::*;
use search_internal::*;
use stats::*;
use std::path::Path;
use tokio::sync::Mutex;

/// Number of read connections in the pool. Each reader takes one slot;
/// concurrent readers take distinct slots and run in parallel. The single
/// writer (always under an outer `RwLock<RagStore>` write guard in the services
/// layer) takes the first slot.
const READ_POOL_SIZE: usize = 4;

/// The RAG store. Provides async-safe access via a small connection pool —
/// each reader takes a distinct `Mutex<Connection>` slot so reads run in
/// parallel, while writers go through the outer `RwLock<RagStore>` write
/// guard in the services layer.
pub struct RagStore {
    /// Pool of read connections. Readers try-lock slots round-robin; the single
    /// writer (always under an outer write guard) takes slot 0.
    conns: Vec<Mutex<rusqlite::Connection>>,
    /// Round-robin counter for read slot selection.
    next_slot: std::sync::atomic::AtomicUsize,
    /// Whether the sqlite-vec extension loaded successfully.
    /// If false, vector operations (embeddings, search) will return an error.
    rag_enabled: bool,
}

impl RagStore {
    /// Opens (or creates) the RAG SQLite database at the given path.
    /// The parent directory must already exist.
    ///
    /// Opens `READ_POOL_SIZE` connections against the same WAL-mode database
    /// file so multiple readers can run concurrently (the single writer is
    /// enforced by the outer `RwLock` in the services layer).
    ///
    /// If the primary open fails — the sqlite-vec module is unavailable, or
    /// any other primary initialization error (WAL unavailable on the
    /// filesystem, migration or integrity refusal) — the degraded fallback
    /// opens instead: RAG features (vector embeddings and similarity
    /// search) are disabled, a warning is logged, and the store still opens
    /// for metadata reads.
    pub fn open(db_path: &Path) -> RagResult<Self> {
        match open_connection(db_path) {
            Ok(conn) => {
                let mut conns = Vec::with_capacity(READ_POOL_SIZE);
                conns.push(Mutex::new(conn));
                // Open the remaining pool slots against the same file (WAL
                // mode allows concurrent readers). Each slot reuses the
                // already-applied schema + vec extension; pragmas are set
                // per connection inside `open_read_connection`.
                for _ in 1..READ_POOL_SIZE {
                    match connection::open_read_connection(db_path) {
                        Ok(c) => conns.push(Mutex::new(c)),
                        Err(e) => {
                            tracing::warn!(
                                "Failed to open RAG read-pool slot: {}. \
                                 Falling back to {} connection(s).",
                                e,
                                conns.len()
                            );
                            break;
                        }
                    }
                }
                Ok(Self {
                    conns,
                    next_slot: std::sync::atomic::AtomicUsize::new(0),
                    rag_enabled: true,
                })
            }
            Err(e) => {
                tracing::warn!(
                    "RAG store primary open failed ({}). Opening the degraded \
                     store without vector support: metadata reads remain \
                     available; vector operations, embeddings, similarity \
                     search, and writes referencing vector tables are \
                     unavailable until a healthy open recreates them.",
                    e
                );
                Self::open_degraded(db_path)
            }
        }
    }

    /// Opens the degraded fallback store used when the primary open fails:
    /// a single connection initialized with the vec-free subset of the
    /// primary path — pragmas, [`connection::SCHEMA_SQL_CORE`], and the
    /// migration chain. The migration framework recognizes a fresh
    /// core-schema database (the `status` column probe) and stamps it to the
    /// latest version without executing any step, so the vec-bearing
    /// migration steps are never needed on a fresh file.
    ///
    /// Initialization is deliberately best-effort. The fallback exists to
    /// keep the app booting when the primary open failed, so a step that
    /// cannot complete — a legacy database whose pending steps include vec
    /// statements the absent extension cannot create, an integrity refusal
    /// the primary path already produced, or a busy lock at open time — is
    /// logged and left as per-query errors instead of aborting the open.
    /// Only a file that cannot be opened at all fails the open. With the
    /// vec-free schema the fallback can serve metadata queries on a file it
    /// creates itself, instead of only working against a database a
    /// previous primary open fully created. Vector operations stay rejected
    /// by the `rag_enabled = false` gate (the established
    /// [`RagError::VecDisabled`] error); note that on a database the
    /// fallback created itself the `vec_chunks` table does not exist, so
    /// write paths that reference it (project/file/chunk deletion, index
    /// purge) fail until a healthy open recreates the table.
    fn open_degraded(db_path: &Path) -> RagResult<Self> {
        let mut conn = rusqlite::Connection::open(db_path)?;
        if let Err(e) = conn.execute_batch(connection::PRAGMAS_SQL) {
            tracing::warn!("Degraded RAG store could not apply pragmas: {e}");
        } else {
            // WAL is not required for the degraded store's single
            // connection, but the primary path refuses non-WAL filesystems
            // loudly; surface the same condition here so a silently
            // downgraded journal mode is diagnosable rather than invisible.
            let journal_mode: String = conn
                .query_row("PRAGMA journal_mode", [], |row| row.get(0))
                .unwrap_or_default();
            if !journal_mode.eq_ignore_ascii_case("wal") {
                tracing::warn!(
                    path = %db_path.display(),
                    journal_mode = %journal_mode,
                    "Degraded RAG store is running without WAL journal mode"
                );
            }
        }
        if let Err(e) = conn.execute_batch(connection::SCHEMA_SQL_CORE) {
            tracing::warn!("Degraded RAG store could not apply the core schema: {e}");
        }
        if let Err(e) = crate::migrations::migrate_rag_db(&mut conn) {
            tracing::warn!("Degraded RAG store could not run migrations: {e}");
        }
        Ok(Self {
            conns: vec![Mutex::new(conn)],
            next_slot: std::sync::atomic::AtomicUsize::new(0),
            rag_enabled: false,
        })
    }

    /// Returns whether RAG vector features are enabled.
    pub fn is_rag_enabled(&self) -> bool {
        self.rag_enabled
    }

    /// Acquires a connection for a **read** operation. Tries each pool slot
    /// round-robin with `try_lock`; if all slots are busy, awaits the slot the
    /// round-robin started at. Distinct concurrent readers take distinct slots
    /// and run in parallel.
    pub async fn read_conn(&self) -> tokio::sync::MutexGuard<'_, rusqlite::Connection> {
        if self.conns.len() == 1 {
            return self.conns[0].lock().await;
        }
        let start = self
            .next_slot
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            % self.conns.len();
        // Try to find a free slot without waiting.
        for i in 0..self.conns.len() {
            let idx = (start + i) % self.conns.len();
            if let Ok(g) = self.conns[idx].try_lock() {
                return g;
            }
        }
        // All slots busy — await the slot we started at.
        self.conns[start].lock().await
    }

    /// Acquires a connection for a **write** operation. Writers are already
    /// serialized by the outer `RwLock<RagStore>` write guard held by the
    /// services layer, so the first slot is sufficient.
    pub async fn write_conn(&self) -> tokio::sync::MutexGuard<'_, rusqlite::Connection> {
        self.conns[0].lock().await
    }

    // ====================== PROJECT OPERATIONS ======================

    pub async fn create_project(&self, project: &RagProject) -> RagResult<()> {
        create_project(self, project).await
    }

    pub async fn create_project_with_params(
        &self,
        name: &str,
        path: &str,
        embedding_model: &str,
        ignore_patterns: &[String],
    ) -> RagResult<RagProject> {
        create_project_with_params(self, name, path, embedding_model, ignore_patterns).await
    }

    pub async fn get_project(&self, id: &str) -> RagResult<Option<RagProject>> {
        get_project(self, id).await
    }

    pub async fn list_projects(&self) -> RagResult<Vec<RagProject>> {
        list_projects(self).await
    }

    pub async fn delete_project(&self, id: &str) -> RagResult<()> {
        delete_project(self, id).await
    }

    pub async fn update_project_metadata(
        &self,
        id: &str,
        name: Option<&str>,
        ignore_patterns: Option<&[String]>,
    ) -> RagResult<()> {
        update_project_metadata(self, id, name, ignore_patterns).await
    }

    pub async fn update_project_stats(
        &self,
        id: &str,
        file_count: u64,
        chunk_count: u64,
        total_bytes: u64,
        indexed_at: Option<&str>,
    ) -> RagResult<()> {
        update_project_stats(self, id, file_count, chunk_count, total_bytes, indexed_at).await
    }

    pub async fn get_embedding_dimension(&self, id: &str) -> RagResult<usize> {
        get_embedding_dimension(self, id).await
    }

    pub async fn set_embedding_dimension(&self, id: &str, dimension: usize) -> RagResult<()> {
        set_embedding_dimension(self, id, dimension).await
    }

    pub async fn set_status(&self, id: &str, status: &ProjectStatus) -> RagResult<()> {
        set_status(self, id, status).await
    }

    /// Change the embedding model, wiping all index data when the model
    /// actually changed. Returns whether a reset happened.
    pub async fn update_embedding_model(&self, id: &str, model: &str) -> RagResult<bool> {
        update_embedding_model(self, id, model).await
    }

    // ====================== FILE OPERATIONS ======================

    pub async fn upsert_file(&self, file: &FileRecord) -> RagResult<i64> {
        upsert_file(self, file).await
    }

    /// Atomically replaces a file's stored index state in a single
    /// transaction: upserts the file row (writing the new content hash),
    /// deletes the file's previous chunks together with their embeddings and
    /// corpus statistics, and inserts the new chunks. A failure at any step
    /// rolls the whole per-file unit back, so the file either lands fully at
    /// its new hash or is left fully at its previous state for the next
    /// indexing pass to retry.
    ///
    /// The stored chunk count is derived from `chunks`, so the row can never
    /// disagree with the rows actually committed. `check_cancelled` is
    /// polled during the insert; its error (e.g. cancellation) rolls the
    /// whole per-file unit back.
    ///
    /// # Errors
    ///
    /// Returns an error if the sqlite-vec extension is not loaded and
    /// `embeddings` is non-empty, or if the vector shape is invalid: exactly
    /// one vector per chunk, all of the same length, no longer than the
    /// vector column width, and matching the project's recorded embedding
    /// dimension when one exists. Committing a hash over chunks whose
    /// vectors are missing or distorted would leave them degraded or
    /// unsearchable while appearing up-to-date. These contracts are enforced
    /// by the underlying operation for every caller. The indexing pipeline
    /// checks chunk/vector alignment upstream and classifies a short embed
    /// pool as a transient embedding failure; from the store's perspective
    /// any remaining violation is a caller-contract error.
    pub async fn replace_file_index(
        &self,
        file: &FileRecord,
        chunks: &[RawChunk],
        embeddings: &[Vec<f32>],
        embedding_dimension: usize,
        check_cancelled: &(dyn Fn() -> RagResult<()> + Send + Sync),
    ) -> RagResult<()> {
        if !embeddings.is_empty() && !self.rag_enabled {
            return Err(RagError::VecDisabled(
                "sqlite-vec extension not loaded".to_string(),
            ));
        }
        replace_file_index(
            self,
            file,
            chunks,
            embeddings,
            embedding_dimension,
            check_cancelled,
        )
        .await
    }

    pub async fn delete_file(
        &self,
        file_id: i64,
        check_cancelled: &(dyn Fn() -> RagResult<()> + Send + Sync),
    ) -> RagResult<()> {
        delete_file(self, file_id, check_cancelled).await
    }

    pub async fn get_file_by_path(
        &self,
        project_id: &str,
        relative_path: &str,
    ) -> RagResult<Option<FileRecord>> {
        get_file_by_path(self, project_id, relative_path).await
    }

    pub async fn get_project_files(&self, project_id: &str) -> RagResult<Vec<FileRecord>> {
        get_project_files(self, project_id).await
    }

    // ====================== CHUNK OPERATIONS ======================

    /// Inserts a file's chunks and their embeddings in a single transaction.
    /// The embedding shape contract (one vector per chunk, uniform length,
    /// column width, the supplied `embedding_dimension`, and the project's
    /// recorded dimension) is enforced by the underlying operation. For the
    /// atomic replacement of a file's whole index state (file row upsert,
    /// stale-chunk delete, and insert together), use
    /// [`RagStore::replace_file_index`].
    ///
    /// # Errors
    ///
    /// Returns an error if the sqlite-vec extension is not loaded and
    /// `embeddings` is non-empty, or if the embeddings do not satisfy the
    /// shape contract enforced by the insert operation.
    pub async fn insert_chunks_with_embeddings(
        &self,
        chunks: &[ChunkRow],
        embeddings: &[Vec<f32>],
        embedding_dimension: usize,
    ) -> RagResult<()> {
        if !embeddings.is_empty() && !self.rag_enabled {
            return Err(RagError::VecDisabled(
                "sqlite-vec extension not loaded".to_string(),
            ));
        }
        insert_chunks_with_embeddings(self, chunks, embeddings, embedding_dimension).await
    }

    /// Purges the project's whole index state (vectors, chunks, file rows,
    /// corpus statistics) and records `embedding_dimension` as the space all
    /// future vectors will belong to, in one transaction. Used by the
    /// indexing pipeline before rebuilding a corpus in a different vector
    /// space, so no intermediate state mixes dimensions.
    pub async fn purge_project_index(
        &self,
        project_id: &str,
        embedding_dimension: usize,
    ) -> RagResult<()> {
        purge_project_index(self, project_id, embedding_dimension).await
    }

    pub async fn get_file_chunks(&self, file_id: i64) -> RagResult<Vec<ChunkRecord>> {
        get_file_chunks(self, file_id).await
    }

    pub async fn delete_file_chunks(&self, project_id: &str, file_id: i64) -> RagResult<()> {
        delete_file_chunks(self, project_id, file_id).await
    }

    // ====================== SEARCH OPERATIONS ======================

    /// Performs a similarity search over chunk embeddings.
    ///
    /// # Errors
    ///
    /// Returns an error if the sqlite-vec extension is not loaded.
    pub async fn search_similar(
        &self,
        project_id: &str,
        query_embedding: &[f32],
        top_k: usize,
        threshold: f32,
    ) -> RagResult<Vec<SearchResult>> {
        if !self.rag_enabled {
            return Err(RagError::VecDisabled(
                "sqlite-vec extension not loaded".to_string(),
            ));
        }
        search_similar(self, project_id, query_embedding, top_k, threshold).await
    }

    /// Lexical full-text search over the whole project corpus (chunks_fts).
    pub async fn search_lexical(
        &self,
        project_id: &str,
        query: &str,
        limit: usize,
    ) -> RagResult<Vec<SearchResult>> {
        search_lexical(self, project_id, query, limit).await
    }

    // ====================== STATS ======================

    pub async fn get_project_stats(&self, project_id: &str) -> RagResult<ProjectStats> {
        get_project_stats(self, project_id).await
    }

    /// Load corpus-wide BM25 statistics for a project, rebuilding them from
    /// `chunks` when they are missing or inconsistent (migration backfill /
    /// drift recovery).
    ///
    /// The rebuild is a write, so it runs on the writer connection like every
    /// other write: the fast path assesses and reads through a pool slot and
    /// only a project whose statistics need rebuilding takes the writer slot.
    /// The tables are re-assessed under the writer lock so concurrent loads
    /// that queued for the slot do not repeat a rebuild another task already
    /// committed. A rebuild holds the writer slot for one O(corpus) pass per
    /// project; the services layer's read/write lock already excludes
    /// indexing while a search holds its read guard, so this does not add
    /// cross-feature contention beyond the pre-existing rebuild cost.
    pub async fn load_corpus_stats(
        &self,
        project_id: &str,
    ) -> RagResult<crate::rag::bm25::CorpusStats> {
        {
            let conn = self.read_conn().await;
            if let CorpusAssessment::Fresh(stats) = assess_corpus_stats(&conn, project_id)? {
                return Ok(stats);
            }
        }
        let conn = self.write_conn().await;
        match assess_corpus_stats(&conn, project_id)? {
            CorpusAssessment::Fresh(stats) => Ok(stats),
            CorpusAssessment::NeedsRebuild => {
                rebuild_project_stats(&conn, project_id)?;
                // The rebuild recomputes from the chunk snapshot it commits,
                // so a consistent assessment is the expected outcome; anything
                // else is an internal invariant violation, not a state to
                // serve silently.
                match assess_corpus_stats(&conn, project_id)? {
                    CorpusAssessment::Fresh(stats) => Ok(stats),
                    CorpusAssessment::NeedsRebuild => Err(RagError::Config(format!(
                        "corpus statistics rebuild for project '{project_id}' \
                         did not produce consistent statistics"
                    ))),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::{timeout, Duration};

    /// Seed one project with a file and the given chunk contents through the
    /// regular store API (which also maintains the corpus statistics).
    /// `project_path` must be an existing directory (creation validates it);
    /// tests pass their own temporary directory. Returns the store-generated
    /// project id.
    async fn seed_chunks(
        store: &RagStore,
        name: &str,
        project_path: &str,
        contents: &[&str],
    ) -> String {
        let project = store
            .create_project_with_params(name, project_path, "m", &[])
            .await
            .unwrap();
        let project_id = project.id;
        let file = FileRecord {
            id: None,
            project_id: project_id.clone(),
            relative_path: "f.rs".to_string(),
            file_hash: "h".to_string(),
            file_size: 10,
            modified_at: "2024-01-01".to_string(),
            chunk_count: contents.len(),
        };
        let file_id = store.upsert_file(&file).await.unwrap();
        let chunks: Vec<ChunkRow> = contents
            .iter()
            .enumerate()
            .map(|(i, content)| ChunkRow {
                id: None,
                project_id: project_id.clone(),
                file_id,
                chunk_index: i,
                content: content.to_string(),
                chunk_type: "text".to_string(),
                language: None,
                start_line: i + 1,
                end_line: i + 1,
                metadata: serde_json::json!({}),
            })
            .collect();
        let embeddings: Vec<Vec<f32>> = (0..contents.len()).map(|_| vec![0.0f32; 768]).collect();
        store
            .insert_chunks_with_embeddings(&chunks, &embeddings, 768)
            .await
            .unwrap();
        project_id
    }

    /// The degraded fallback store — opened when the vector extension cannot
    /// be loaded — holds a single raw connection with vector features
    /// disabled, so readers and the writer share one slot. A
    /// rebuild-triggering load must still complete: the read guard is
    /// released before the writer slot is taken, so the two-phase load
    /// cannot deadlock against itself. Constructed exactly like the real
    /// fallback: one raw connection against an already-migrated database,
    /// `rag_enabled = false`.
    #[tokio::test]
    async fn single_connection_store_rebuilds_statistics_without_deadlock() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("rag.db");
        let project_id = {
            let store = RagStore::open(&db_path).unwrap();
            seed_chunks(
                &store,
                "single",
                dir.path().to_str().unwrap(),
                &["alpha beta", "alpha gamma"],
            )
            .await
            // Healthy store (and its connections) dropped here; schema and
            // migrations are already applied to the database file.
        };

        let conn = rusqlite::Connection::open(&db_path).unwrap();
        let store = RagStore {
            conns: vec![Mutex::new(conn)],
            next_slot: std::sync::atomic::AtomicUsize::new(0),
            rag_enabled: false,
        };

        {
            let conn = store.write_conn().await;
            conn.execute(
                "DELETE FROM bm25_doc_len WHERE project_id = ?1",
                rusqlite::params![project_id],
            )
            .unwrap();
            conn.execute(
                "DELETE FROM bm25_doc_freq WHERE project_id = ?1",
                rusqlite::params![project_id],
            )
            .unwrap();
        }

        let stats = timeout(
            Duration::from_secs(10),
            store.load_corpus_stats(&project_id),
        )
        .await
        .expect("statistics rebuild must not deadlock on a single connection")
        .unwrap();
        assert_eq!(stats.doc_count, 2);
        assert_eq!(stats.doc_freq.get("alpha"), Some(&2));
        assert_eq!(stats.doc_freq.get("beta"), Some(&1));
        assert_eq!(stats.doc_freq.get("gamma"), Some(&1));
    }

    /// The degraded fallback store must be self-sufficient on a fresh file:
    /// opened through the same `open_degraded` construction the open-failure
    /// arm uses (pragmas + vec-free core schema + migrations), it serves
    /// metadata queries out of the box, holds no `vec_chunks` table, and
    /// rejects vector operations with the established vector-unavailable
    /// error.
    #[tokio::test]
    async fn degraded_fallback_serves_metadata_on_a_fresh_file() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("rag.db");

        let store = RagStore::open_degraded(&db_path).unwrap();
        assert!(!store.is_rag_enabled());

        // Metadata queries succeed on the file the fallback created.
        let projects = timeout(Duration::from_secs(5), store.list_projects())
            .await
            .expect("metadata query must complete on a fresh fallback file")
            .unwrap();
        assert!(projects.is_empty());

        // The fallback is genuinely vector-free: the vec virtual table is
        // absent, and vector operations fail with the established
        // vector-unavailable error.
        {
            let conn = store.read_conn().await;
            let vec_tables: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE name = 'vec_chunks'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(vec_tables, 0, "the fallback must not create vec_chunks");
        }
        let err = store
            .search_similar("any-project", &[0.0f32; 4], 5, 0.5)
            .await
            .unwrap_err();
        assert!(
            matches!(err, RagError::VecDisabled(_)),
            "expected the vector-unavailable error, got: {err:?}"
        );

        // The core schema reached the latest migration version, so a later
        // healthy open (which creates the vec table idempotently) sees a
        // database the migration chain considers current.
        let conn = store.read_conn().await;
        let version: u32 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            version,
            crate::migrations::rag::LATEST_VERSION,
            "a fallback-created database must be stamped to the latest version"
        );
    }

    /// Initialization failures must not abort the degraded open: the
    /// fallback exists to keep the app booting when the primary open
    /// failed, so a file that opens but cannot be initialized (here, one
    /// that is not a SQLite database at all) still yields a store whose
    /// queries fail per-query — the same availability a bare connection
    /// previously provided.
    #[tokio::test]
    async fn degraded_fallback_open_survives_failed_initialization() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("rag.db");
        std::fs::write(&db_path, b"this is not a sqlite database").unwrap();

        let store = RagStore::open_degraded(&db_path).unwrap();
        assert!(!store.is_rag_enabled());

        let result = timeout(Duration::from_secs(5), store.list_projects())
            .await
            .expect("the degraded open must not hang");
        assert!(
            result.is_err(),
            "queries against a store whose initialization failed must error, got: {result:?}"
        );
    }

    /// A project whose statistics are already populated takes the read-only
    /// fast path: it must complete even while another task holds the writer
    /// slot, because no write (and therefore no writer-slot wait) is needed.
    #[tokio::test]
    async fn populated_statistics_load_does_not_need_the_writer_slot() {
        let dir = tempfile::tempdir().unwrap();
        let store = RagStore::open(&dir.path().join("rag.db")).unwrap();
        let project_id = seed_chunks(
            &store,
            "fast",
            dir.path().to_str().unwrap(),
            &["alpha beta", "alpha gamma"],
        )
        .await;

        // Occupy the writer slot for the duration of the load.
        let _writer = store.write_conn().await;
        let stats = timeout(Duration::from_secs(5), store.load_corpus_stats(&project_id))
            .await
            .expect("a populated statistics load must not wait for the writer slot")
            .unwrap();
        assert_eq!(stats.doc_count, 2);
        assert_eq!(stats.doc_freq.get("alpha"), Some(&2));
    }
}
