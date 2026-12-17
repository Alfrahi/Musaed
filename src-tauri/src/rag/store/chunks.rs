//! Chunk CRUD operations.

use super::bm25_stats::{add_chunk_stats, remove_chunk_stats};
use super::connection::MAX_EMBEDDING_DIMENSION;
use crate::rag::error::{RagError, RagResult};
use crate::rag::types::ChunkRow;
use rusqlite::{params, OptionalExtension};

/// Shape contract for a per-file embedding write, enforced inside the
/// caller's transaction on every write path: exactly one vector per chunk,
/// all the same length, no longer than the vector column width, of exactly
/// the `run_dimension` the calling indexing run probed, and matching the
/// project's recorded embedding dimension. There is no exemption: a run
/// that must write into a different space purges the project's index and
/// records the new dimension before it writes (see the indexing pipeline's
/// preparation phase), so every committed vector always shares the recorded
/// space. The insert statements would otherwise zero-pad or truncate a
/// mismatched vector, silently distorting vector search while the file
/// appears fully indexed at its new hash.
pub(super) fn validate_embedding_shape(
    tx: &rusqlite::Transaction<'_>,
    chunks: &[ChunkRow],
    embeddings: &[Vec<f32>],
    run_dimension: usize,
) -> RagResult<()> {
    if chunks.len() != embeddings.len() {
        return Err(RagError::InvalidInput(format!(
            "embedding count mismatch for project '{}' file {}: {} chunks but {} embeddings",
            chunks.first().map(|c| c.project_id.as_str()).unwrap_or("?"),
            chunks.first().map(|c| c.file_id).unwrap_or(0),
            chunks.len(),
            embeddings.len()
        )));
    }

    let Some(first_len) = embeddings.first().map(|e| e.len()) else {
        return Ok(());
    };

    if let Some(bad_idx) = embeddings.iter().position(|e| e.len() != first_len) {
        return Err(RagError::InvalidInput(format!(
            "inconsistent embedding dimensions for project '{}' file {}: vector 0 has {} dimensions but vector {} has {}",
            chunks[0].project_id,
            chunks[0].file_id,
            first_len,
            bad_idx,
            embeddings[bad_idx].len()
        )));
    }

    if first_len == 0 {
        return Err(RagError::InvalidInput(format!(
            "zero-dimension embedding for project '{}' file {}: vectors must carry at least one dimension",
            chunks[0].project_id, chunks[0].file_id
        )));
    }

    if first_len > MAX_EMBEDDING_DIMENSION {
        return Err(RagError::InvalidInput(format!(
            "embedding dimension {} for project '{}' file {} exceeds the vector column width of {}",
            first_len, chunks[0].project_id, chunks[0].file_id, MAX_EMBEDDING_DIMENSION
        )));
    }

    // The run's probed dimension is the space every vector it emits belongs
    // to; a divergence here means the embed pool does not match the run's
    // own probe, which no downstream consumer can interpret.
    if first_len != run_dimension {
        return Err(RagError::InvalidInput(format!(
            "embedding dimension mismatch for project '{}' file {}: chunks carry {}-dimensional vectors but the indexing run probed {}",
            chunks[0].project_id, chunks[0].file_id, first_len, run_dimension
        )));
    }

    // A recorded dimension of 0 means "not yet detected": the schema
    // default (legacy rows) and the reset applied when the embedding model
    // changes both leave 0 until an indexing pass detects the model's
    // dimension. 0 skips only the recorded-dimension comparison; the
    // pipeline's preparation phase purges and records a dimension before
    // writing into a formerly unknown space.
    let stored_dimension: i64 = tx
        .query_row(
            "SELECT embedding_dimension FROM projects WHERE id = ?1",
            params![chunks[0].project_id],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(0);
    if stored_dimension > 0 && first_len != stored_dimension as usize {
        return Err(RagError::InvalidInput(format!(
            "embedding dimension mismatch for project '{}' file {}: chunks carry {}-dimensional vectors but the project uses {}",
            chunks[0].project_id,
            chunks[0].file_id,
            first_len,
            stored_dimension
        )));
    }

    Ok(())
}

/// Insert a single chunk and return its ID.
pub(super) async fn insert_chunk(store: &super::RagStore, chunk: &ChunkRow) -> RagResult<i64> {
    let conn = store.write_conn().await;
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO chunks (project_id, file_id, chunk_index, content, chunk_type, language, start_line, end_line, metadata) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            chunk.project_id,
            chunk.file_id,
            chunk.chunk_index as i64,
            chunk.content,
            chunk.chunk_type,
            chunk.language,
            chunk.start_line as i64,
            chunk.end_line as i64,
            serde_json::to_string(&chunk.metadata)?,
        ],
    )?;
    let chunk_id = tx.last_insert_rowid();
    add_chunk_stats(&tx, &chunk.project_id, chunk_id, &chunk.content)?;
    tx.commit()?;
    Ok(chunk_id)
}

/// Insert multiple chunks in a single transaction.
pub(super) async fn insert_chunks_batch(
    store: &super::RagStore,
    chunks: &[ChunkRow],
) -> RagResult<()> {
    let conn = store.write_conn().await;
    let tx = conn.unchecked_transaction()?;
    {
        let mut stmt = tx.prepare(
            "INSERT INTO chunks (project_id, file_id, chunk_index, content, chunk_type, language, start_line, end_line, metadata) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        )?;
        for chunk in chunks {
            stmt.execute(params![
                chunk.project_id,
                chunk.file_id,
                chunk.chunk_index as i64,
                chunk.content,
                chunk.chunk_type,
                chunk.language,
                chunk.start_line as i64,
                chunk.end_line as i64,
                serde_json::to_string(&chunk.metadata)?,
            ])?;
            let chunk_id = tx.last_insert_rowid();
            add_chunk_stats(&tx, &chunk.project_id, chunk_id, &chunk.content)?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// Insert a file's chunks and their embeddings in a single transaction.
///
/// `embeddings` must align index-for-index with `chunks` and satisfy the
/// shared shape contract (see [`validate_embedding_shape`]). Chunk IDs come
/// from `last_insert_rowid` inside the transaction, so a failure rolls back
/// every chunk, embedding, and corpus statistic written by this call. The
/// atomic replacement of a file's whole index state (file row + stale-chunk
/// delete + insert together) is [`super::files::replace_file_index`].
pub(super) async fn insert_chunks_with_embeddings(
    store: &super::RagStore,
    chunks: &[ChunkRow],
    embeddings: &[Vec<f32>],
    embedding_dimension: usize,
) -> RagResult<()> {
    let conn = store.write_conn().await;
    let tx = conn.unchecked_transaction()?;
    insert_chunks_with_embeddings_in_tx(&tx, chunks, embeddings, embedding_dimension, &|| Ok(()))?;
    tx.commit()?;
    Ok(())
}

/// Transaction-scoped body of [`insert_chunks_with_embeddings`]: validates
/// the embedding shape contract, then writes the chunks, their per-chunk
/// corpus statistics, and the embeddings into an already-open transaction.
/// The caller owns commit and rollback. `check_cancelled` is polled every
/// 100 chunks so a pathological file cannot stall an abort for the whole
/// insert; its error rolls the transaction back, preserving the
/// all-or-nothing per-file guarantee.
pub(super) fn insert_chunks_with_embeddings_in_tx(
    tx: &rusqlite::Transaction<'_>,
    chunks: &[ChunkRow],
    embeddings: &[Vec<f32>],
    embedding_dimension: usize,
    check_cancelled: &(dyn Fn() -> RagResult<()> + Send + Sync),
) -> RagResult<()> {
    validate_embedding_shape(tx, chunks, embeddings, embedding_dimension)?;

    {
        let mut chunk_stmt = tx.prepare(
            "INSERT INTO chunks (project_id, file_id, chunk_index, content, chunk_type, language, start_line, end_line, metadata) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        )?;
        let mut embed_stmt =
            tx.prepare("INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?1, ?2)")?;

        const CANCEL_CHECK_INTERVAL: usize = 100;
        for (i, chunk) in chunks.iter().enumerate() {
            if i % CANCEL_CHECK_INTERVAL == 0 {
                check_cancelled()?;
            }
            chunk_stmt.execute(params![
                chunk.project_id,
                chunk.file_id,
                chunk.chunk_index as i64,
                chunk.content,
                chunk.chunk_type,
                chunk.language,
                chunk.start_line as i64,
                chunk.end_line as i64,
                serde_json::to_string(&chunk.metadata)?,
            ])?;

            let chunk_id = tx.last_insert_rowid();
            add_chunk_stats(tx, &chunk.project_id, chunk_id, &chunk.content)?;

            if let Some(embedding) = embeddings.get(i) {
                let mut padded = vec![0.0f32; MAX_EMBEDDING_DIMENSION];
                let copy_len = embedding.len().min(MAX_EMBEDDING_DIMENSION);
                padded[..copy_len].copy_from_slice(&embedding[..copy_len]);
                let bytes: Vec<u8> = padded.iter().flat_map(|f| f.to_le_bytes()).collect();
                embed_stmt.execute(params![chunk_id, bytes])?;
            }
        }
    }
    Ok(())
}

/// Get all chunks for a specific file.
pub(super) async fn get_file_chunks(
    store: &super::RagStore,
    file_id: i64,
) -> RagResult<Vec<crate::rag::types::ChunkRecord>> {
    let conn = store.read_conn().await;
    let mut stmt = conn
        .prepare("SELECT id, chunk_index, content, chunk_type, language, start_line, end_line, metadata FROM chunks WHERE file_id = ?1 ORDER BY chunk_index")?;
    let chunks: Vec<crate::rag::types::ChunkRecord> = stmt
        .query_map(params![file_id], |row| {
            let metadata_str: String = row.get(7)?;
            Ok(crate::rag::types::ChunkRecord {
                id: row.get(0)?,
                chunk_index: row.get::<_, i64>(1)? as usize,
                content: row.get(2)?,
                chunk_type: row.get(3)?,
                language: row.get(4)?,
                start_line: row.get::<_, i64>(5)? as usize,
                end_line: row.get::<_, i64>(6)? as usize,
                metadata: serde_json::from_str(&metadata_str).unwrap_or(serde_json::json!({})),
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(chunks)
}

/// Delete all chunks for a given file (and their embeddings).
///
/// Both deletions must happen under a **single** lock acquisition to prevent
/// race conditions, and within a **single transaction** so a crash between the
/// two deletes cannot leave orphaned chunks whose embeddings were already
/// removed (or vice versa). The same statements are reused inside
/// [`super::files::replace_file_index`], where the delete is one step of the
/// per-file replacement transaction.
pub(super) async fn delete_file_chunks(
    store: &super::RagStore,
    project_id: &str,
    file_id: i64,
) -> RagResult<()> {
    let conn = store.write_conn().await;
    let tx = conn.unchecked_transaction()?;
    delete_file_chunks_in_tx(&tx, project_id, file_id)?;
    tx.commit()?;
    Ok(())
}

/// Transaction-scoped body of [`delete_file_chunks`]: removes the file's
/// embeddings, chunks, and their corpus statistics inside an already-open
/// transaction. The caller owns commit and rollback; errors are returned to
/// the caller rather than discarded.
pub(super) fn delete_file_chunks_in_tx(
    tx: &rusqlite::Transaction<'_>,
    project_id: &str,
    file_id: i64,
) -> RagResult<()> {
    // Collect chunk contents before deletion so corpus stats can be decremented.
    let contents: Vec<(i64, String)> = {
        let mut stmt = tx.prepare("SELECT id, content FROM chunks WHERE file_id = ?1")?;
        let rows = stmt.query_map(params![file_id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    // Delete embeddings first (via subquery)
    tx.execute(
        "DELETE FROM vec_chunks WHERE chunk_id IN (SELECT id FROM chunks WHERE file_id = ?1)",
        params![file_id],
    )?;

    // Delete chunks
    tx.execute("DELETE FROM chunks WHERE file_id = ?1", params![file_id])?;

    // Remove corpus stats for the deleted chunks.
    for (chunk_id, content) in contents {
        remove_chunk_stats(tx, project_id, chunk_id, &content)?;
    }

    Ok(())
}
