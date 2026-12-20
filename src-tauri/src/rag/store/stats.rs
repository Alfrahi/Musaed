//! Project statistics computation.

use super::connection::MAX_EMBEDDING_DIMENSION;
use crate::rag::error::{RagError, RagResult};
use crate::rag::types::ProjectStats;
use rusqlite::OptionalExtension;

/// Compute statistics for a project.
///
/// # Errors
///
/// Returns [`RagError::NotFound`] when the project row does not exist — a
/// permanent classification, so the indexing retry loop treats it as
/// terminal and callers surface a project-gone condition instead of
/// retrying a lookup that cannot succeed.
pub(super) async fn get_project_stats(
    store: &super::RagStore,
    project_id: &str,
) -> RagResult<ProjectStats> {
    let conn = store.read_conn().await;

    let file_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM files WHERE project_id = ?1",
        rusqlite::params![project_id],
        |row| row.get(0),
    )?;

    let chunk_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM chunks WHERE project_id = ?1",
        rusqlite::params![project_id],
        |row| row.get(0),
    )?;

    let total_bytes: i64 = conn.query_row(
        "SELECT COALESCE(SUM(file_size), 0) FROM files WHERE project_id = ?1",
        rusqlite::params![project_id],
        |row| row.get(0),
    )?;

    // The project lookup doubles as the existence check: an absent row maps
    // to the typed not-found error, never to a bare SQLite "no rows" error,
    // which would otherwise classify as a transient database fault.
    let embedding_dimension: Option<i64> = conn
        .query_row(
            "SELECT embedding_dimension FROM projects WHERE id = ?1",
            rusqlite::params![project_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(embedding_dimension) = embedding_dimension else {
        return Err(RagError::NotFound(format!(
            "project '{project_id}' does not exist"
        )));
    };

    let last_indexed: Option<String> = conn
        .query_row(
            "SELECT indexed_at FROM projects WHERE id = ?1",
            rusqlite::params![project_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();

    // Estimate index size (rough: vectors + metadata)
    let index_size_bytes = (chunk_count as u64) * (MAX_EMBEDDING_DIMENSION as u64 * 4 + 500);

    Ok(ProjectStats {
        file_count: file_count as u64,
        chunk_count: chunk_count as u64,
        total_bytes: total_bytes as u64,
        embedding_dimension: embedding_dimension as usize,
        index_size_bytes,
        last_indexed,
    })
}
