//! Project CRUD operations and related business logic.

use super::bm25_stats::clear_project_stats;
use super::connection::DEFAULT_EMBEDDING_DIMENSION;
use super::row_mapping::row_to_project;
use crate::rag::error::{RagError, RagResult};
use crate::rag::types::{ProjectStatus, RagProject};
use chrono::Utc;
use rusqlite::OptionalExtension;
use std::path::Path;
use uuid::Uuid;

/// Create a new project record in the database.
pub(super) async fn create_project(store: &super::RagStore, project: &RagProject) -> RagResult<()> {
    let conn = store.write_conn().await;
    conn.execute(
        "INSERT INTO projects (id, name, path, embedding_model, ignore_patterns, created_at, updated_at, indexed_at, file_count, chunk_count, total_bytes, status, embedding_dimension)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        rusqlite::params![
            project.id,
            project.name,
            project.path,
            project.embedding_model,
            serde_json::to_string(&project.ignore_patterns)?,
            project.created_at,
            project.updated_at,
            project.indexed_at,
            project.file_count as i64,
            project.chunk_count as i64,
            project.total_bytes as i64,
            project.status.as_str(),
            DEFAULT_EMBEDDING_DIMENSION as i64,
        ],
    )?;
    Ok(())
}

/// Creates a new project from raw parameters, handling ID generation,
/// timestamping, path canonicalization, and assembly.
pub(super) async fn create_project_with_params(
    store: &super::RagStore,
    name: &str,
    path: &str,
    embedding_model: &str,
    ignore_patterns: &[String],
) -> RagResult<RagProject> {
    // Resolve and validate the project path
    let canonical_path = crate::path_guard::canonicalize(
        Path::new(path),
        "Path does not exist or is not accessible",
    )
    .map_err(RagError::Config)?;
    if !canonical_path.is_dir() {
        return Err(RagError::Config(format!(
            "Path is not a directory: {:?}",
            canonical_path
        )));
    }
    let canonical_path_str = canonical_path.to_string_lossy().to_string();

    // Generate ID and timestamps
    let id = Uuid::new_v4().to_string();
    let now = Utc::now().to_rfc3339();

    // Assemble project struct
    let project = RagProject {
        id: id.clone(),
        name: name.to_string(),
        path: canonical_path_str,
        embedding_model: embedding_model.to_string(),
        ignore_patterns: ignore_patterns.to_vec(),
        created_at: now.clone(),
        updated_at: now,
        indexed_at: None,
        file_count: 0,
        chunk_count: 0,
        total_bytes: 0,
        status: ProjectStatus::Idle,
    };

    // Persist to database
    create_project(store, &project).await?;

    Ok(project)
}

/// Fetch a single project by ID.
pub(super) async fn get_project(
    store: &super::RagStore,
    id: &str,
) -> RagResult<Option<RagProject>> {
    let conn = store.read_conn().await;
    let mut stmt = conn.prepare("SELECT * FROM projects WHERE id = ?1")?;

    let result = stmt
        .query_row(rusqlite::params![id], row_to_project)
        .optional()?;

    Ok(result)
}

/// List all projects, ordered by most recently updated.
pub(super) async fn list_projects(store: &super::RagStore) -> RagResult<Vec<RagProject>> {
    let conn = store.read_conn().await;
    let mut stmt = conn.prepare("SELECT * FROM projects ORDER BY updated_at DESC")?;

    let projects: Vec<RagProject> = stmt
        .query_map([], row_to_project)?
        .collect::<Result<Vec<_>, _>>()?;

    Ok(projects)
}

/// Delete a project and all its associated data.
///
/// Both statements run in a single transaction: `vec_chunks` has no foreign
/// key, so an untransacted pair could leave orphan embeddings if the app
/// dies between the two deletes (RAG R7).
pub(super) async fn delete_project(store: &super::RagStore, id: &str) -> RagResult<()> {
    let conn = store.write_conn().await;
    let tx = conn.unchecked_transaction()?;

    tx.execute(
        "DELETE FROM vec_chunks WHERE chunk_id IN (SELECT id FROM chunks WHERE project_id = ?1)",
        rusqlite::params![id],
    )?;

    // Remove corpus stats before the chunks are CASCADE-deleted.
    clear_project_stats(&tx, id)?;

    // CASCADE will handle chunks and files
    tx.execute("DELETE FROM projects WHERE id = ?1", rusqlite::params![id])?;

    tx.commit()?;
    Ok(())
}

/// Update project name and/or ignore patterns.
pub(super) async fn update_project_metadata(
    store: &super::RagStore,
    id: &str,
    name: Option<&str>,
    ignore_patterns: Option<&[String]>,
) -> RagResult<()> {
    let conn = store.write_conn().await;
    let now = Utc::now().to_rfc3339();

    if let Some(n) = name {
        conn.execute(
            "UPDATE projects SET name = ?1, updated_at = ?2 WHERE id = ?3",
            rusqlite::params![n, now, id],
        )?;
    }

    if let Some(patterns) = ignore_patterns {
        let patterns_json = serde_json::to_string(patterns)?;
        conn.execute(
            "UPDATE projects SET ignore_patterns = ?1, updated_at = ?2 WHERE id = ?3",
            rusqlite::params![patterns_json, now, id],
        )?;
    }

    Ok(())
}

/// Update project statistics (file count, chunk count, total bytes, indexed timestamp).
pub(super) async fn update_project_stats(
    store: &super::RagStore,
    id: &str,
    file_count: u64,
    chunk_count: u64,
    total_bytes: u64,
    indexed_at: Option<&str>,
) -> RagResult<()> {
    let conn = store.write_conn().await;
    let now = Utc::now().to_rfc3339();

    conn.execute(
        "UPDATE projects SET file_count = ?1, chunk_count = ?2, total_bytes = ?3, indexed_at = ?4, updated_at = ?5 WHERE id = ?6",
        rusqlite::params![file_count as i64, chunk_count as i64, total_bytes as i64, indexed_at, now, id],
    )?;

    Ok(())
}

/// Get the embedding dimension for a project.
pub(super) async fn get_embedding_dimension(store: &super::RagStore, id: &str) -> RagResult<usize> {
    let conn = store.read_conn().await;
    let dimension: i64 = conn.query_row(
        "SELECT embedding_dimension FROM projects WHERE id = ?1",
        rusqlite::params![id],
        |row| row.get(0),
    )?;
    Ok(dimension as usize)
}

/// Set the embedding dimension for a project.
pub(super) async fn set_embedding_dimension(
    store: &super::RagStore,
    id: &str,
    dimension: usize,
) -> RagResult<()> {
    let conn = store.write_conn().await;
    conn.execute(
        "UPDATE projects SET embedding_dimension = ?1 WHERE id = ?2",
        rusqlite::params![dimension as i64, id],
    )?;
    Ok(())
}

/// Set the project status (idle, indexing, ready, error, cancelled).
pub(super) async fn set_status(
    store: &super::RagStore,
    id: &str,
    status: &ProjectStatus,
) -> RagResult<()> {
    let conn = store.write_conn().await;
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "UPDATE projects SET status = ?1, updated_at = ?2 WHERE id = ?3",
        rusqlite::params![status.as_str(), now, id],
    )?;
    Ok(())
}

/// Delete every vector, chunk, file row, and corpus statistic for a project
/// inside the caller's transaction. Vectors have no foreign key on chunks,
/// so they must go first; file rows must go with the chunks or a later
/// non-forced pass would see unchanged hashes and skip rebuilding them.
/// Callers decide what else to reset (status, counters, recorded dimension).
pub(super) fn purge_project_index_in_tx(
    tx: &rusqlite::Transaction<'_>,
    project_id: &str,
) -> RagResult<()> {
    tx.execute(
        "DELETE FROM vec_chunks WHERE chunk_id IN (SELECT id FROM chunks WHERE project_id = ?1)",
        rusqlite::params![project_id],
    )?;
    tx.execute(
        "DELETE FROM chunks WHERE project_id = ?1",
        rusqlite::params![project_id],
    )?;
    tx.execute(
        "DELETE FROM files WHERE project_id = ?1",
        rusqlite::params![project_id],
    )?;
    clear_project_stats(tx, project_id)?;
    Ok(())
}

/// Purge a project's whole index state and record `embedding_dimension` as
/// the space all future vectors will belong to, in one transaction.
///
/// Used when an indexing run rebuilds the corpus in a vector space that
/// differs from the recorded one (a dimension change under the same model
/// name, or a legacy index with no usable recorded dimension): purging up
/// front means no intermediate state ever mixes vector spaces, and every
/// later write is validated against the freshly recorded dimension.
pub(super) async fn purge_project_index(
    store: &super::RagStore,
    id: &str,
    embedding_dimension: usize,
) -> RagResult<()> {
    let conn = store.write_conn().await;
    let tx = conn.unchecked_transaction()?;
    purge_project_index_in_tx(&tx, id)?;
    tx.execute(
        "UPDATE projects SET embedding_dimension = ?1 WHERE id = ?2",
        rusqlite::params![embedding_dimension as i64, id],
    )?;
    tx.commit()?;
    Ok(())
}

/// Update the embedding model for a project.
///
/// When the model actually changes, ALL index data for the project is wiped
/// (embeddings, chunks, files, stats, indexed_at) and the status is reset to
/// `idle`, forcing a full reindex. Embeddings from different models are not
/// comparable — keeping old vectors under a new model silently corrupts
/// search results.
///
/// Returns `true` when the model changed and the index was reset.
pub(super) async fn update_embedding_model(
    store: &super::RagStore,
    id: &str,
    model: &str,
) -> RagResult<bool> {
    let mut conn = store.write_conn().await;
    let now = Utc::now().to_rfc3339();

    let current: String = conn.query_row(
        "SELECT embedding_model FROM projects WHERE id = ?1",
        rusqlite::params![id],
        |row| row.get(0),
    )?;

    if current == model {
        return Ok(false);
    }

    let tx = conn.transaction()?;

    purge_project_index_in_tx(&tx, id)?;
    // Reset model + index state so a reindex is forced. embedding_dimension
    // goes back to 0 (= unknown) as well: the wiped vectors belonged to the
    // old model's space, and the recorded dimension is treated as
    // authoritative by the store's shape validation — leaving the old value
    // would make valid vectors from the next model reject until a run
    // happens to rewrite it.
    tx.execute(
        "UPDATE projects SET embedding_model = ?1, file_count = 0, chunk_count = 0, \
         total_bytes = 0, indexed_at = NULL, status = 'idle', embedding_dimension = 0, \
         updated_at = ?2 WHERE id = ?3",
        rusqlite::params![model, now, id],
    )?;

    tx.commit()?;
    Ok(true)
}
