//! RAG database migrations
//!
//! Schema evolution for the RAG SQLite database, expressed as
//! [`MigrationStep`]s so the RAG store shares the same versioning,
//! transactional apply-loop, and rollback machinery as the conversations
//! database. Versions 1..=3 map 1:1 onto the legacy `PRAGMA user_version`
//! steps that lived in `rag/store/connection.rs`:
//!
//! - v1: add `status` column to `projects`
//! - v2: rebuild `vec_chunks` with cosine distance metric
//! - v3: shrink `vec_chunks` to 1024 dims + add `chunks_fts` full-text index
//!
//! Versions 1..=3 map 1:1 onto the legacy `PRAGMA user_version` steps that
//! lived in `rag/store/connection.rs`; later steps (v4–v7) are framework-
//! native. v7 rebuilds `vec_chunks` with a per-project partition key.
//!
//! Rollback is not supported for RAG steps (embedding rebuilds are
//! one-directional; the index is re-derived from source files on the next
//! indexing pass after any downgrade).

use crate::migrations::MigrationStep;

/// Latest migration version for the RAG database
pub const LATEST_VERSION: u32 = 7;

/// Gets the migration step for a specific version
pub fn get_migration(version: u32) -> Option<MigrationStep> {
    rag_step(version)
}

/// Lists all available migrations
pub fn list_all() -> Vec<MigrationStep> {
    (1..=LATEST_VERSION).filter_map(get_migration).collect()
}

fn rag_step(version: u32) -> Option<MigrationStep> {
    match version {
        // v1: add `status` column to projects. Idempotent-ish: fresh databases
        // created via the full schema SQL already have the column, but
        // `migrate_rag_db` only schedules this step for legacy user_version=0
        // databases where the column is absent. The legacy v0→v1 function had
        // a PRAGMA probe guard; the framework path never re-runs it.
        1 => Some(MigrationStep::irreversible(
            1,
            "Add status column to projects",
            &["ALTER TABLE projects ADD COLUMN status TEXT NOT NULL DEFAULT 'idle'"],
        )),
        // v2: rebuild vec_chunks with the cosine distance metric (drops embeddings).
        2 => Some(MigrationStep::irreversible(
            2,
            "Rebuild vec_chunks with cosine distance metric",
            &[
                "DROP TABLE IF EXISTS vec_chunks",
                "CREATE VIRTUAL TABLE vec_chunks USING vec0(
                    chunk_id  INTEGER PRIMARY KEY,
                    embedding float[1024] distance_metric=cosine
                )",
                "UPDATE projects SET chunk_count = 0, indexed_at = NULL WHERE 1",
            ],
        )),
        // v3: shrink vec_chunks to 1024 dims + add corpus-wide chunks_fts.
        3 => Some(MigrationStep::irreversible(
            3,
            "Shrink vec_chunks to 1024 dims, add chunks_fts full-text index",
            &[
                "DROP TABLE IF EXISTS vec_chunks",
                "CREATE VIRTUAL TABLE vec_chunks USING vec0(
                    chunk_id  INTEGER PRIMARY KEY,
                    embedding float[1024] distance_metric=cosine
                )",
                "CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
                    content,
                    content='chunks',
                    content_rowid='rowid'
                )",
                "CREATE TRIGGER IF NOT EXISTS chunks_fts_ai AFTER INSERT ON chunks BEGIN
                    INSERT INTO chunks_fts(rowid, content) VALUES (new.rowid, new.content);
                 END",
                "CREATE TRIGGER IF NOT EXISTS chunks_fts_ad AFTER DELETE ON chunks BEGIN
                    INSERT INTO chunks_fts(chunks_fts, rowid, content)
                    VALUES ('delete', old.rowid, old.content);
                 END",
                "CREATE TRIGGER IF NOT EXISTS chunks_fts_au AFTER UPDATE ON chunks BEGIN
                    INSERT INTO chunks_fts(chunks_fts, rowid, content)
                    VALUES ('delete', old.rowid, old.content);
                    INSERT INTO chunks_fts(rowid, content) VALUES (new.rowid, new.content);
                 END",
                "INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')",
                "UPDATE projects SET chunk_count = 0, indexed_at = NULL WHERE 1",
            ],
        )),
        // v4: add corpus-wide BM25 statistics tables for hybrid search. The
        // tables are created empty; `load_corpus_stats` lazily rebuilds them
        // from `chunks` on first search, so no SQL-side tokenization is needed
        // here and existing indexes stay valid.
        4 => Some(MigrationStep::irreversible(
            4,
            "Add corpus-wide BM25 statistics tables",
            &[
                "CREATE TABLE IF NOT EXISTS bm25_doc_freq (
                    term      TEXT PRIMARY KEY,
                    doc_count INTEGER NOT NULL
                )",
                "CREATE TABLE IF NOT EXISTS bm25_doc_len (
                    chunk_id INTEGER PRIMARY KEY,
                    len      INTEGER NOT NULL
                )",
            ],
        )),
        // v5: scope BM25 statistics per project. The v4 tables were global,
        // so IDF and average document length were computed across *all*
        // projects while `doc_count` was filtered per project — a division
        // mismatch that corrupted hybrid scores with 2+ projects. The tables
        // are dropped and recreated empty; `load_corpus_stats` lazily
        // rebuilds them per project on first search, so no data migration is
        // needed.
        5 => Some(MigrationStep::irreversible(
            5,
            "Scope BM25 statistics per project",
            &[
                "DROP TABLE IF EXISTS bm25_doc_freq",
                "DROP TABLE IF EXISTS bm25_doc_len",
                "CREATE TABLE IF NOT EXISTS bm25_doc_freq (
                    project_id TEXT NOT NULL,
                    term       TEXT NOT NULL,
                    doc_count  INTEGER NOT NULL,
                    PRIMARY KEY (project_id, term)
                )",
                "CREATE TABLE IF NOT EXISTS bm25_doc_len (
                    project_id TEXT NOT NULL,
                    chunk_id   INTEGER NOT NULL,
                    len        INTEGER NOT NULL,
                    PRIMARY KEY (project_id, chunk_id)
                )",
            ],
        )),
        // v6: normalize stored file paths to '/'-separated form. Databases
        // created on Windows hold `files.relative_path` values with the OS
        // separator ('\'), while the frontend file browser rebuilds paths
        // with '/' before requesting a file's chunks — so chunk lookups
        // (match on relative_path) could not find them. Rewriting to the
        // canonical form the walker now emits makes stored and requested
        // paths identical.
        //
        // The rewrite is gated per project on the recorded project root
        // having an unambiguous Windows shape — a UNC/verbatim prefix
        // ('\\…', which covers '\\?\C:\…') or a drive-letter root ('C:\…').
        // Every Windows-native dialog path matches one of these; a POSIX
        // path never does (absolute POSIX paths start with '/'), even when
        // a directory name itself contains backslashes. This matters
        // because '\' is a legal filename character on POSIX: rewriting a
        // POSIX-authored row could corrupt a genuinely backslash-named
        // file's path. Residual Windows-form rows in databases opened on
        // another OS are still resolvable — `get_file_by_path` falls back
        // to separator-normalized comparison.
        //
        // Collision policy — the rewrite must never abort the step on the
        // UNIQUE(project_id, relative_path) constraint (a failed step rolls
        // back the whole migration and would re-fail on every startup):
        // - skip a row when its normalized value already exists in
        //   '/'-form for the project;
        // - when several backslash rows would normalize to the SAME value
        //   (e.g. "c\d\e" and "c/d\e"), rewrite only the lowest-rowid one —
        //   the guard compares against the pre-update table state, so
        //   rowid order is the only stable tie-breaker. The skipped rows
        //   are superseded by the next indexing pass (stale-file cleanup
        //   removes them and the file is re-indexed under its on-disk
        //   name).
        //
        // Idempotent: rows without '\' fail the instr() guard and re-running
        // changes nothing.
        6 => Some(MigrationStep::irreversible(
            6,
            "Normalize file path separators to '/'",
            &[
                "UPDATE files SET relative_path = replace(relative_path, '\\', '/')
                 WHERE instr(relative_path, '\\') > 0
                   AND EXISTS (
                       SELECT 1 FROM projects
                       WHERE projects.id = files.project_id
                         AND (
                             substr(projects.path, 1, 2) = '\\\\'
                             OR (
                                 substr(projects.path, 2, 1) = ':'
                                 AND substr(projects.path, 1, 1) GLOB '[A-Za-z]'
                                 AND instr('/\\', substr(projects.path, 3, 1)) > 0
                             )
                         )
                   )
                   AND NOT EXISTS (
                       SELECT 1 FROM files AS canonical
                       WHERE canonical.project_id = files.project_id
                         AND canonical.relative_path = replace(files.relative_path, '\\', '/')
                   )
                   AND NOT EXISTS (
                       SELECT 1 FROM files AS converging
                       WHERE converging.project_id = files.project_id
                         AND converging.relative_path <> files.relative_path
                         AND instr(converging.relative_path, '\\') > 0
                         AND replace(converging.relative_path, '\\', '/')
                               = replace(files.relative_path, '\\', '/')
                         AND converging.rowid < files.rowid
                   )",
            ],
        )),
        // v7: rebuild `vec_chunks` with a `project_id` partition key. vec0
        // computes the KNN top-k window over the whole virtual table, so in
        // a multi-project database the rows of one project's window could
        // all come from other projects' vectors; a partition key column
        // makes the KNN scan read only the queried project's partition
        // (`WHERE project_id = ?` is applied inside the vec0 scan), matching
        // the deliberately per-project BM25 statistics.
        //
        // The embedding blobs live only in `vec_chunks` (the `chunks` table
        // never stores them), so the vectors are copied out to a TEMP table
        // before the virtual table is dropped, and reinserted afterwards.
        // `chunks.project_id` is the authoritative project mapping for the
        // reinsert; a vector whose chunk row no longer exists has no project
        // to map to and is dropped by the inner join (it was already
        // unusable: every search joins through `chunks`).
        //
        // Project statistics are deliberately NOT reset: vectors survive,
        // so no reindex is forced (unlike the v2/v3 dimension rebuilds).
        7 => Some(MigrationStep::irreversible(
            7,
            "Rebuild vec_chunks with a per-project partition key",
            &[
                "CREATE TEMP TABLE vec_chunks_project_backup AS
                 SELECT chunk_id, embedding FROM vec_chunks",
                "DROP TABLE vec_chunks",
                "CREATE VIRTUAL TABLE vec_chunks USING vec0(
                    chunk_id   INTEGER PRIMARY KEY,
                    project_id TEXT PARTITION KEY,
                    embedding  float[1024] distance_metric=cosine
                )",
                "INSERT INTO vec_chunks (chunk_id, project_id, embedding)
                 SELECT b.chunk_id, c.project_id, b.embedding
                 FROM vec_chunks_project_backup b
                 JOIN chunks c ON c.id = b.chunk_id",
                "DROP TABLE vec_chunks_project_backup",
            ],
        )),
        _ => None,
    }
}
