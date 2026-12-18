//! File record CRUD operations.

use super::bm25_stats::remove_chunks_stats;
use super::chunks::{delete_file_chunks_in_tx, insert_chunks_with_embeddings_in_tx};
use crate::rag::error::{RagError, RagResult};
use crate::rag::types::{ChunkRow, FileRecord, RawChunk};
use rusqlite::OptionalExtension;

/// Upsert a file record. Returns the file ID.
pub(super) async fn upsert_file(store: &super::RagStore, file: &FileRecord) -> RagResult<i64> {
    let conn = store.write_conn().await;
    let tx = conn.unchecked_transaction()?;
    let file_id = upsert_file_in_tx(&tx, file)?;
    tx.commit()?;
    Ok(file_id)
}

/// Transaction-scoped body of [`upsert_file`]: resolves the row by exact
/// `(project_id, relative_path)` match and updates or inserts it, returning
/// its ID. Runs inside the caller's transaction.
fn upsert_file_in_tx(tx: &rusqlite::Transaction<'_>, file: &FileRecord) -> RagResult<i64> {
    // Exact-match identity: the walker always upserts its own canonical
    // '/'-joined form, so a separator-variant duplicate left by the
    // migration collision policy cannot shadow it here — such duplicates
    // converge via stale-file cleanup on the next indexing pass.
    let existing_id: Option<i64> = tx
        .query_row(
            "SELECT id FROM files WHERE project_id = ?1 AND relative_path = ?2",
            rusqlite::params![file.project_id, file.relative_path],
            |row| row.get(0),
        )
        .optional()?;

    if let Some(id) = existing_id {
        // Update existing file
        tx.execute(
            "UPDATE files SET file_hash = ?1, file_size = ?2, modified_at = ?3, chunk_count = ?4 WHERE id = ?5",
            rusqlite::params![file.file_hash, file.file_size as i64, file.modified_at, file.chunk_count as i64, id],
        )?;
        Ok(id)
    } else {
        // Insert new file
        tx.execute(
            "INSERT INTO files (project_id, relative_path, file_hash, file_size, modified_at, chunk_count) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![file.project_id, file.relative_path, file.file_hash, file.file_size as i64, file.modified_at, file.chunk_count as i64],
        )?;
        Ok(tx.last_insert_rowid())
    }
}

/// Atomically replace one file's stored index state.
///
/// Runs the three per-file steps of the store phase inside a SINGLE
/// transaction on the writer connection:
///
/// 1. upsert the file row — which writes the NEW content hash;
/// 2. delete the previous chunks together with their embeddings and corpus
///    statistics (its error is propagated, never discarded);
/// 3. insert the new chunks and their embeddings.
///
/// An error at any step — or a crash before commit — rolls the whole unit
/// back, so the file row keeps its PREVIOUS hash. The next non-forced
/// indexing pass compares that stored hash against the file on disk, still
/// finds a difference, and re-processes the file; a hash-matched file with
/// stale or missing chunks can therefore never become permanent.
///
/// The stored chunk count is derived from `chunks` rather than taken from
/// `file.chunk_count`, so the row always agrees with the rows committed in
/// the same transaction. The full embedding-shape contract (one vector per
/// chunk, uniform length, column width, the calling run's probed dimension,
/// and the project's recorded dimension) is enforced by the shared insert
/// validation inside this same transaction, so a mismatching unit is
/// rejected before anything commits.
pub(super) async fn replace_file_index(
    store: &super::RagStore,
    file: &FileRecord,
    chunks: &[RawChunk],
    embeddings: &[Vec<f32>],
    embedding_dimension: usize,
    check_cancelled: &(dyn Fn() -> RagResult<()> + Send + Sync),
) -> RagResult<()> {
    // Checked before the connection is taken so the cheapest rejection —
    // and the one naming the file path — happens first; the remaining shape
    // rules are enforced transactionally by the insert below.
    if chunks.len() != embeddings.len() {
        return Err(RagError::InvalidInput(format!(
            "embedding count mismatch for '{}': {} chunks but {} embeddings",
            file.relative_path,
            chunks.len(),
            embeddings.len()
        )));
    }

    let conn = store.write_conn().await;
    let tx = conn.unchecked_transaction()?;

    // The chunk rows inserted below are authoritative: write the file row
    // with their count so the row and its chunks can never drift apart.
    let file_row = FileRecord {
        chunk_count: chunks.len(),
        ..file.clone()
    };
    let file_id = upsert_file_in_tx(&tx, &file_row)?;
    delete_file_chunks_in_tx(&tx, &file.project_id, file_id, check_cancelled)?;

    let chunk_rows: Vec<ChunkRow> = chunks
        .iter()
        .enumerate()
        .map(|(chunk_idx, chunk)| ChunkRow {
            id: None,
            project_id: file.project_id.clone(),
            file_id,
            chunk_index: chunk_idx,
            content: chunk.content.clone(),
            chunk_type: chunk.chunk_type.as_str().to_string(),
            language: chunk.language.clone(),
            start_line: chunk.start_line,
            end_line: chunk.end_line,
            metadata: chunk.metadata.clone(),
        })
        .collect();
    insert_chunks_with_embeddings_in_tx(
        &tx,
        &chunk_rows,
        embeddings,
        embedding_dimension,
        check_cancelled,
    )?;

    tx.commit()?;
    Ok(())
}

/// Delete a file and all its associated chunks and embeddings.
///
/// All three deletions (embeddings, chunks, file) must happen under a **single**
/// lock acquisition to prevent race conditions, and within a **single
/// transaction** so a crash between statements cannot leave the DB in an
/// inconsistent state (orphaned chunks/embeddings for a deleted file).
/// `check_cancelled` is polled every 100 chunks during the statistics pass
/// and once more before the file row is deleted, so an abort rolls the whole
/// unit back rather than committing a partially processed deletion.
pub(super) async fn delete_file(
    store: &super::RagStore,
    file_id: i64,
    check_cancelled: &(dyn Fn() -> RagResult<()> + Send + Sync),
) -> RagResult<()> {
    let conn = store.write_conn().await;
    let tx = conn.unchecked_transaction()?;

    // Collect chunk ids + contents before deletion so corpus stats stay in
    // sync; this path (stale-file cleanup during reindex) would otherwise
    // leave orphaned BM25 entries behind.
    let contents: Vec<(i64, String, String)> = {
        let mut stmt =
            tx.prepare("SELECT id, project_id, content FROM chunks WHERE file_id = ?1")?;
        let rows = stmt.query_map(rusqlite::params![file_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    // Delete embeddings first (via subquery for chunks belonging to this file).
    tx.execute(
        "DELETE FROM vec_chunks WHERE chunk_id IN (SELECT id FROM chunks WHERE file_id = ?1)",
        rusqlite::params![file_id],
    )?;

    // Delete chunks explicitly for safety, though CASCADE should handle
    tx.execute(
        "DELETE FROM chunks WHERE file_id = ?1",
        rusqlite::params![file_id],
    )?;

    // Remove the deleted chunks' corpus statistics in one batched pass:
    // per-term decrements are aggregated before writing instead of issuing
    // an update and a delete per unique term per chunk.
    let stat_entries: Vec<(&str, i64, &str)> = contents
        .iter()
        .map(|(chunk_id, project_id, content)| (project_id.as_str(), *chunk_id, content.as_str()))
        .collect();
    remove_chunks_stats(&tx, &stat_entries, check_cancelled)?;

    // Observe an abort that arrived during the statistics pass before the
    // file row (and the unit) is committed.
    check_cancelled()?;

    // Delete file
    tx.execute(
        "DELETE FROM files WHERE id = ?1",
        rusqlite::params![file_id],
    )?;

    tx.commit()?;
    Ok(())
}

/// Map a `files` row onto a [`FileRecord`](crate::rag::types::FileRecord).
fn row_to_file_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<crate::rag::types::FileRecord> {
    Ok(crate::rag::types::FileRecord {
        id: Some(row.get(0)?),
        project_id: row.get(1)?,
        relative_path: row.get(2)?,
        file_hash: row.get(3)?,
        file_size: row.get::<_, i64>(4)? as u64,
        modified_at: row.get(5)?,
        chunk_count: row.get::<_, i64>(6)? as usize,
    })
}

/// Get a file by project ID and relative path.
///
/// Resolution is two-step:
/// 1. Exact match on the stored string (uses the
///    `UNIQUE(project_id, relative_path)` index and wins even when a
///    separator-colliding sibling row exists).
/// 2. Fallback comparing both sides normalized to '/': matches rows stored
///    with the Windows separator by older versions or skipped by the
///    separator migration. If MORE THAN ONE row matches the normalized
///    predicate, distinct stored paths alias the request (possible only
///    outside the shapes the migration guarantees) and the lookup reports
///    not-found rather than guess which file's chunks are wanted.
///
/// Known residual: on POSIX, backslash is a legal filename character, so a
/// project holding BOTH `a\b.rs` and `a/b.rs` aliases under normalized
/// comparison — the exact step resolves verbatim requests correctly, but a
/// flattened request selects the slash-form row by design. Service-layer
/// disk-existence validation upstream also gates which requests reach this
/// lookup at all.
pub(super) async fn get_file_by_path(
    store: &super::RagStore,
    project_id: &str,
    relative_path: &str,
) -> RagResult<Option<crate::rag::types::FileRecord>> {
    let conn = store.read_conn().await;

    const COLUMNS: &str =
        "id, project_id, relative_path, file_hash, file_size, modified_at, chunk_count";

    // Exact match first: indexed, and unambiguous by construction.
    let exact = conn
        .prepare(&format!(
            "SELECT {COLUMNS} FROM files
             WHERE project_id = ?1 AND relative_path = ?2"
        ))?
        .query_row(
            rusqlite::params![project_id, relative_path],
            row_to_file_record,
        )
        .optional()?;
    if exact.is_some() {
        return Ok(exact);
    }

    // Separator-normalized fallback. LIMIT 2 + ambiguity check: a single
    // match is the legacy-Windows compatibility case; two or more mean
    // distinct stored paths alias the request and no row may be picked.
    let mut stmt = conn.prepare(&format!(
        "SELECT {COLUMNS} FROM files
         WHERE project_id = ?1
           AND replace(relative_path, '\\', '/') = replace(?2, '\\', '/')
         LIMIT 2"
    ))?;
    let mut rows = stmt.query(rusqlite::params![project_id, relative_path])?;
    match rows.next()? {
        None => Ok(None),
        Some(first) => {
            let record = row_to_file_record(first)?;
            if rows.next()?.is_some() {
                // Ambiguous: refuse to guess which file's chunks are wanted.
                // Log it — the caller-visible outcome (not-found) would
                // otherwise be indistinguishable from "file has no chunks".
                tracing::warn!(
                    project_id = %project_id,
                    requested_path = %relative_path,
                    "Ambiguous file-path lookup: multiple stored paths normalize to the requested one; returning not-found"
                );
                Ok(None)
            } else {
                Ok(Some(record))
            }
        }
    }
}

/// Get all files for a project.
pub(super) async fn get_project_files(
    store: &super::RagStore,
    project_id: &str,
) -> RagResult<Vec<crate::rag::types::FileRecord>> {
    let conn = store.read_conn().await;

    let mut stmt = conn
        .prepare("SELECT id, project_id, relative_path, file_hash, file_size, modified_at, chunk_count FROM files WHERE project_id = ?1 ORDER BY relative_path")?;

    let files: Vec<crate::rag::types::FileRecord> = stmt
        .query_map(rusqlite::params![project_id], |row| {
            Ok(crate::rag::types::FileRecord {
                id: Some(row.get(0)?),
                project_id: row.get(1)?,
                relative_path: row.get(2)?,
                file_hash: row.get(3)?,
                file_size: row.get::<_, i64>(4)? as u64,
                modified_at: row.get(5)?,
                chunk_count: row.get::<_, i64>(6)? as usize,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rag::store::RagStore;

    /// A unit of per-file index replacement that never reaches its commit —
    /// a crash or panic between its statements — must leave the previous
    /// file state fully intact: SQLite rolls back the uncommitted
    /// transaction, including the new content-hash write and any chunk
    /// deletions, so no half-updated state can be observed afterwards.
    #[tokio::test]
    async fn uncommitted_file_replacement_leaves_previous_state_intact() {
        let dir = tempfile::tempdir().unwrap();
        let store = RagStore::open(&dir.path().join("rag.db")).unwrap();
        let project_id = store
            .create_project_with_params("crash", dir.path().to_str().unwrap(), "m", &[])
            .await
            .unwrap()
            .id;

        // Seed the previous index state: one file with one chunk + embedding.
        let file = FileRecord {
            id: None,
            project_id: project_id.clone(),
            relative_path: "src/lib.rs".to_string(),
            file_hash: "old-hash".to_string(),
            file_size: 10,
            modified_at: "2024-01-01".to_string(),
            chunk_count: 1,
        };
        let file_id = upsert_file(&store, &file).await.unwrap();
        let old_chunk = ChunkRow {
            id: None,
            project_id: project_id.clone(),
            file_id,
            chunk_index: 0,
            content: "old chunk".to_string(),
            chunk_type: "text".to_string(),
            language: None,
            start_line: 1,
            end_line: 1,
            metadata: serde_json::json!({}),
        };
        let embedding = vec![0.5f32; 768];
        super::super::chunks::insert_chunks_with_embeddings(
            &store,
            std::slice::from_ref(&old_chunk),
            std::slice::from_ref(&embedding),
            768,
        )
        .await
        .unwrap();

        // Drive the replacement's first steps — write the new hash, delete
        // the previous chunks — then abort before the commit, the way a
        // crash between the statements would.
        let new_file = FileRecord {
            file_hash: "new-hash".to_string(),
            file_size: 20,
            chunk_count: 1,
            ..file.clone()
        };
        {
            let conn = store.write_conn().await;
            let tx = conn.unchecked_transaction().unwrap();
            let replaced_id = upsert_file_in_tx(&tx, &new_file).unwrap();
            assert_eq!(replaced_id, file_id, "replacement must reuse the file row");
            delete_file_chunks_in_tx(&tx, &project_id, replaced_id, &|| Ok(())).unwrap();
            drop(tx); // no commit — the whole unit is rolled back
        }

        // The previous state survived untouched.
        let stored = store
            .get_file_by_path(&project_id, "src/lib.rs")
            .await
            .unwrap()
            .expect("file row must survive the aborted replacement");
        assert_eq!(stored.file_hash, "old-hash", "hash write must roll back");
        let chunks = store.get_file_chunks(file_id).await.unwrap();
        assert_eq!(
            chunks.len(),
            1,
            "old chunks must survive the aborted delete"
        );
        assert_eq!(chunks[0].content, "old chunk");

        // Corpus statistics still describe exactly the surviving chunk.
        let stats = store.load_corpus_stats(&project_id).await.unwrap();
        assert_eq!(stats.doc_count, 1);
        assert_eq!(stats.doc_freq.get("chunk"), Some(&1));

        // And the embedding of the surviving chunk is still searchable.
        let results = store
            .search_similar(&project_id, &embedding, 10, 0.0)
            .await
            .unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].content, "old chunk");
    }
}
