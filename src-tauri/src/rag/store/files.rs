//! File record CRUD operations.

use super::bm25_stats::remove_chunk_stats;
use crate::rag::error::RagResult;
use rusqlite::OptionalExtension;

/// Upsert a file record. Returns the file ID.
pub(super) async fn upsert_file(
    store: &super::RagStore,
    file: &crate::rag::types::FileRecord,
) -> RagResult<i64> {
    let conn = store.write_conn().await;

    // Exact-match identity: the walker always upserts its own canonical
    // '/'-joined form, so a separator-variant duplicate left by the
    // migration collision policy cannot shadow it here — such duplicates
    // converge via stale-file cleanup on the next indexing pass.
    let existing_id: Option<i64> = conn
        .query_row(
            "SELECT id FROM files WHERE project_id = ?1 AND relative_path = ?2",
            rusqlite::params![file.project_id, file.relative_path],
            |row| row.get(0),
        )
        .optional()?;

    if let Some(id) = existing_id {
        // Update existing file
        conn.execute(
            "UPDATE files SET file_hash = ?1, file_size = ?2, modified_at = ?3, chunk_count = ?4 WHERE id = ?5",
            rusqlite::params![file.file_hash, file.file_size as i64, file.modified_at, file.chunk_count as i64, id],
        )?;
        Ok(id)
    } else {
        // Insert new file
        conn.execute(
            "INSERT INTO files (project_id, relative_path, file_hash, file_size, modified_at, chunk_count) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![file.project_id, file.relative_path, file.file_hash, file.file_size as i64, file.modified_at, file.chunk_count as i64],
        )?;
        Ok(conn.last_insert_rowid())
    }
}

/// Delete a file and all its associated chunks and embeddings.
///
/// All three deletions (embeddings, chunks, file) must happen under a **single**
/// lock acquisition to prevent race conditions, and within a **single
/// transaction** so a crash between statements cannot leave the DB in an
/// inconsistent state (orphaned chunks/embeddings for a deleted file).
pub(super) async fn delete_file(store: &super::RagStore, file_id: i64) -> RagResult<()> {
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

    // Remove corpus stats for the deleted chunks.
    for (chunk_id, project_id, content) in contents {
        remove_chunk_stats(&tx, &project_id, chunk_id, &content)?;
    }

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

/// Get tracked files for a project (used for stale file detection).
pub(super) async fn get_stale_files(
    store: &super::RagStore,
    project_id: &str,
) -> RagResult<Vec<crate::rag::types::FileRecord>> {
    // Simply return all tracked files; diff logic is in indexing.rs.
    get_project_files(store, project_id).await
}
