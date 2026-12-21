//! Indexing pipeline for RAG — discover, diff, chunk, embed, store.
//!
//! Orchestrates the full indexing flow for a project, emitting progress events
//! and supporting cancellation. Each phase is extracted into its own function
//! sharing a [`PhaseContext`] to reduce the main entry point to a pipeline
//! coordinator.

use crate::rag::chunker::chunk_content;
use crate::rag::embedder::OllamaEmbedder;
use crate::rag::error::{RagError, RagResult};
use crate::rag::ignore::{discover_files, DiscoveryOutcome};
use crate::rag::store::connection::MAX_EMBEDDING_DIMENSION;
use crate::rag::store::RagStore;
use crate::rag::types::{FileRecord, IndexPhase, IndexProgress, ProjectStatus, RawChunk};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::Emitter;
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;
use tracing;
use xxhash_rust::xxh3::xxh3_64;

// ====================== SHARED CONTEXT ======================

/// Context shared across all indexing phases.
///
/// Holds the store reference, cancellation token, app handle for event
/// emission, and the original [`IndexOptions`].  The write guard on the
/// store is dropped between phases so long-running operations (embedding,
/// chunking) do not hold it.
pub struct PhaseContext<'a, R: tauri::Runtime = tauri::Wry> {
    pub store: Arc<RwLock<RagStore>>,
    pub cancel_token: Arc<CancellationToken>,
    pub app_handle: tauri::AppHandle<R>,
    pub project_id: &'a str,
    pub project_path: &'a Path,
    pub embedding_model: &'a str,
    pub base_url: &'a str,
    pub ignore_patterns: &'a [String],
    pub force: bool,
}

impl<R: tauri::Runtime> PhaseContext<'_, R> {
    fn check_cancelled(&self) -> RagResult<()> {
        if self.cancel_token.is_cancelled() {
            Err(RagError::Cancelled("by user request".to_string()))
        } else {
            Ok(())
        }
    }

    fn emit(&self, phase: IndexPhase, current: usize, total: usize, message: String) {
        emit_progress(
            &self.app_handle,
            self.project_id,
            phase,
            current,
            total,
            message,
        );
    }
}

// ====================== PHASE OUTPUTS ======================

/// Output of the diff phase — files to index, files to delete, and cached
/// file contents (avoid re-reading from disk during chunking). Also carries
/// per-file diff counts so the completion event can report them honestly,
/// and whether the run removes every tracked file while discovery still saw
/// the directory (so the stored corpus is genuinely replaced rather than
/// incrementally updated). Deletion decisions never act on an empty
/// listing: the diff phase refuses an empty listing on a tracked,
/// non-forced run before any deletion is queued (see [`phase_diff`]), so a
/// corpus replacement is only ever claimed from a listing that actually
/// saw the project directory. Deletions likewise never act on a PARTIALLY
/// readable listing: tracked files under subtrees the walk failed to
/// enumerate (or, on a globally degraded walk, any tracked file) are kept
/// rather than queued, because their absence from the listing is ambiguous
/// evidence.
struct DiffOutput {
    files_to_index: Vec<(String, u64, String)>,
    files_to_delete: Vec<i64>,
    file_contents: HashMap<String, Vec<u8>>,
    files_added: u64,
    files_modified: u64,
    files_unchanged: u64,
    skipped_read_failed: u64,
    wipes_corpus: bool,
}

/// Output of the chunk phase — raw chunks grouped by file.
struct ChunkOutput {
    all_raw_chunks: Vec<(String, u64, String, Vec<RawChunk>)>,
    total_chunks: usize,
    skipped_non_utf8: u64,
}

/// Working accumulators inside the diff blocking task.
#[derive(Default)]
struct DiffStats {
    files_to_index: Vec<(String, u64, String)>,
    files_to_delete: Vec<i64>,
    file_contents: HashMap<String, Vec<u8>>,
    files_added: u64,
    files_modified: u64,
    files_unchanged: u64,
    skipped_read_failed: u64,
    tracked_files: usize,
}

/// Output of the embed phase — dense vectors for every chunk, plus the
/// dimension the run validated them against. The store phase enforces the
/// per-file shape contract against it; the recorded dimension is aligned
/// with it before any write (preparation phase) and re-stated after the
/// corpus commits.
struct EmbedOutput {
    all_embeddings: Vec<Vec<f32>>,
    dimension: usize,
}

// ====================== CONFIGURATION ======================

/// Configuration for an indexing run.
pub struct IndexOptions<'a> {
    pub project_id: &'a str,
    pub project_path: &'a str,
    pub embedding_model: &'a str,
    pub base_url: &'a str,
    pub ignore_patterns: &'a [String],
    pub force: bool,
}

// ====================== PIPELINE COORDINATOR ======================

/// Run the indexing pipeline for a project.
///
/// This is the main entry point called from the Tauri command.
/// It walks the project directory, diffs against tracked files, chunks new/modified
/// files, generates embeddings via Ollama, and stores everything in SQLite.
///
/// On a real failure, the project status is set to `Error` and a `Failed`
/// progress phase is emitted so the UI can offer a retry. A user-initiated
/// cancellation is not a failure: it is recorded as `Cancelled` and emitted as
/// the distinct `Cancelled` phase. Without terminal marking, a cancelled or
/// failed index would leave the project stuck in `Indexing` status.
pub async fn index_project<R: tauri::Runtime>(
    store: Arc<RwLock<RagStore>>,
    opts: IndexOptions<'_>,
    cancel_token: Arc<CancellationToken>,
    app_handle: tauri::AppHandle<R>,
) -> RagResult<()> {
    let terminal_handle = app_handle.clone();
    let ctx = PhaseContext {
        store,
        cancel_token,
        app_handle,
        project_id: opts.project_id,
        project_path: Path::new(opts.project_path),
        embedding_model: opts.embedding_model,
        base_url: opts.base_url,
        ignore_patterns: opts.ignore_patterns,
        force: opts.force,
    };

    // Mark project as indexing
    {
        let s = ctx.store.write().await;
        s.set_status(ctx.project_id, &ProjectStatus::Indexing)
            .await?;
    }

    // Clone the fields needed for error recovery before moving ctx into the pipeline.
    let store_clone = Arc::clone(&ctx.store);
    let project_id_clone = ctx.project_id.to_string();

    // Run the pipeline; on failure, mark the project's terminal state so the
    // UI can distinguish a user cancellation from a retryable failure instead
    // of leaving the project stuck in Indexing forever.
    let result = run_pipeline(ctx).await;
    if let Err(ref e) = result {
        let (status, phase) = if matches!(e, RagError::Cancelled(_)) {
            (ProjectStatus::Cancelled, IndexPhase::Cancelled)
        } else {
            (ProjectStatus::Error, IndexPhase::Failed)
        };
        tracing::warn!(
            project_id = %project_id_clone,
            error = %e,
            status = status.as_str(),
            "Indexing pipeline reached a terminal state"
        );
        emit_progress(
            &terminal_handle,
            &project_id_clone,
            phase,
            0,
            0,
            e.to_string(),
        );
        // The pipeline has returned, so all phase guards are dropped. Waiting
        // for the writer here is deliberate: a dropped `try_write` would leave
        // the terminal status unwritten.
        let s = store_clone.write().await;
        if let Err(status_err) = s.set_status(&project_id_clone, &status).await {
            tracing::error!(
                project_id = %project_id_clone,
                error = %status_err,
                "Failed to record the indexing terminal status"
            );
        }
    }

    result
}

async fn run_pipeline<R: tauri::Runtime>(ctx: PhaseContext<'_, R>) -> RagResult<()> {
    // ── fs walk: sync I/O — off the async runtime ──
    // The readability check runs inside the same blocking task, before the
    // walk: a root the pipeline cannot enumerate must fail the run here,
    // before any diff (and therefore any deletion) is even conceivable.
    let discovered = {
        let path = ctx.project_path.to_path_buf();
        let patterns = ctx.ignore_patterns.to_vec();
        let ah = ctx.app_handle.clone();
        let pid = ctx.project_id.to_string();
        tokio::task::spawn_blocking(move || {
            ensure_root_readable(&path)?;
            discover_sync(&path, &patterns, |phase, cur, total, msg| {
                emit_progress(&ah, &pid, phase, cur, total, msg);
            })
        })
        .await
        .map_err(|e| RagError::Config(format!("discover task join error: {}", e)))??
    };

    let mut diff = phase_diff(&ctx, &discovered).await?;
    let (embedder, embedding_dimension) = phase_prepare_embedding(&ctx, &diff).await?;
    phase_delete_stale(&ctx, &diff.files_to_delete).await?;
    let chunked = phase_chunk(&ctx, &mut diff).await?;
    let embedded = phase_embed(&ctx, embedder, embedding_dimension, &chunked).await?;
    let summary = crate::rag::types::IndexSummary {
        files_added: diff.files_added,
        files_modified: diff.files_modified,
        files_deleted: diff.files_to_delete.len() as u64,
        files_unchanged: diff.files_unchanged,
        skipped_read_failed: diff.skipped_read_failed,
        skipped_non_utf8: chunked.skipped_non_utf8,
    };
    phase_store(&ctx, &chunked, &embedded).await?;
    phase_complete(&ctx, chunked.total_chunks, summary).await?;

    Ok(())
}

// ====================== PHASE 1: DISCOVER ======================

/// Verify the project root can actually be read before its directory
/// listing is trusted. `metadata` confirms the path exists and is a folder;
/// opening the directory confirms the listing is accessible (metadata can
/// succeed on a folder whose entries are permission-denied, e.g. after
/// permissions were dropped on the root or a volume was unmounted).
///
/// This is blocking I/O: callers run it on the blocking thread pool.
///
/// Failing here — before the walk, before the diff, before any deletion —
/// is what makes a wipe over an unreadable root impossible by
/// construction. The error is classified non-transient so the indexing
/// service does not burn retries against a folder it cannot read.
fn ensure_root_readable(project_path: &Path) -> RagResult<()> {
    match std::fs::metadata(project_path) {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => {
            return Err(RagError::ProjectUnreadable(
                "The project path is not a folder; verify the project points at an existing, accessible folder."
                    .to_string(),
            ))
        }
        Err(e) => {
            return Err(RagError::ProjectUnreadable(format!(
                "The project folder could not be read ({}); verify it exists and is accessible.",
                e
            )))
        }
    }
    if let Err(e) = std::fs::read_dir(project_path) {
        return Err(RagError::ProjectUnreadable(format!(
            "The project folder could not be read ({}); verify it exists and is accessible.",
            e
        )));
    }
    Ok(())
}

/// Sync fs-walk helper; emits progress through `emit`. Called on the
/// blocking thread pool — never directly from an async context.
fn discover_sync<E: Fn(IndexPhase, usize, usize, String)>(
    project_path: &Path,
    ignore_patterns: &[String],
    emit: E,
) -> RagResult<DiscoveryOutcome> {
    emit(
        IndexPhase::DiscoveringFiles,
        0,
        1,
        "Discovering files...".to_string(),
    );

    let outcome = discover_files(project_path, ignore_patterns)?;
    let total_files = outcome.files.len();

    emit(
        IndexPhase::DiscoveringFiles,
        1,
        1,
        format!("Found {} files", total_files),
    );

    Ok(outcome)
}

// ====================== PHASE 2: DIFF ======================

/// Diff discovered files against tracked files. The per-file fs::read + xxh3
/// loop is pure sync I/O, so it runs on the blocking thread pool.
///
/// Empty-listing policy: a walk that produced zero files is ambiguous
/// whenever the index still tracks files. The same result comes from a
/// folder the user emptied and from a folder whose listing could not be
/// read (unmounted volume, dropped permissions, a root that vanished after
/// the readability check), and only the walk's own enumeration signal
/// distinguishes them. A non-forced run therefore refuses to queue
/// deletions from a zero-file listing unless the walk enumerated entries
/// below the root — proof the listing itself was read and the folder
/// genuinely holds nothing indexable. An explicit forced rebuild may
/// proceed on an emptied folder; it is the user's deliberate statement
/// that the corpus is gone. Every other zero-file shape errors out with
/// the index left untouched.
///
/// Subtree-error policy: the same ambiguity applies to a PARTIAL listing.
/// A walk error on a subdirectory (chmod-000 nested folder, vanished
/// directory) removes exactly that subtree's entries while the root-level
/// signal stays healthy, so tracked files under it go missing from the
/// discovered set without evidence they were really removed. A non-forced
/// run keeps those rows (warn-logged) instead of queueing them for
/// deletion; a forced rebuild is the explicit statement that the listing
/// is the corpus, so it bypasses the refusal — the same escape hatch the
/// empty-listing rule uses. A globally degraded walk (pathless errors or
/// more errors than [`MAX_RECORDED_WALK_ERRORS`]) refuses every deletion
/// on a non-forced run, since no absence in its listing can be trusted.
async fn phase_diff<R: tauri::Runtime>(
    ctx: &PhaseContext<'_, R>,
    discovered: &DiscoveryOutcome,
) -> RagResult<DiffOutput> {
    let files = &discovered.files;
    let total_files = files.len();
    ctx.emit(
        IndexPhase::DiffingFiles,
        0,
        total_files,
        "Checking for changes...".to_string(),
    );

    let tracked_files = {
        let s = ctx.store.read().await;
        s.get_project_files(ctx.project_id).await?
    };

    let tracked_map: HashMap<String, (String, i64)> = tracked_files
        .iter()
        .filter_map(|f| {
            f.id.map(|id| (f.relative_path.clone(), (f.file_hash.clone(), id)))
        })
        .collect();

    // Empty-listing refusal — enforced here, before the deletion queue is
    // built, so no code path downstream can act on an ambiguous listing.
    if files.is_empty()
        && !tracked_map.is_empty()
        && !ctx.force
        && discovered.enumerated_entries == 0
    {
        return Err(RagError::ProjectUnreadable(format!(
            "File discovery found no files to index while {} file(s) are still indexed; the project folder may be empty, unreadable, or unmounted. The existing index was left unchanged. If the folder was emptied intentionally, re-run indexing with the force option to rebuild it.",
            tracked_map.len()
        )));
    }

    // fs::read + xxh3 hashing is sync I/O/CPU — off the async runtime.
    let discovered_owned = files.to_vec();
    let cancel = ctx.cancel_token.clone();
    let force = ctx.force;
    // Deletion-refusal scope derived from the walk's health signal. A
    // forced rebuild trusts the listing (the user's explicit statement
    // that it is the corpus); a non-forced run refuses deletions under
    // erroring subtrees — or everywhere on a degraded walk.
    let refuse_all_deletions = !force && discovered.walk_degraded;
    let ambiguous_subtrees: Vec<PathBuf> = if force || discovered.walk_degraded {
        Vec::new()
    } else {
        discovered.walk_error_paths.clone()
    };
    let project_root = ctx.project_path.to_path_buf();
    let diff_stats = tokio::task::spawn_blocking(move || -> RagResult<DiffStats> {
        let mut out = DiffStats::default();

        for file in &discovered_owned {
            if cancel.is_cancelled() {
                return Err(RagError::Cancelled("by user request".to_string()));
            }

            let content = match std::fs::read(&file.path) {
                Ok(c) => c,
                Err(e) => {
                    tracing::debug!("Failed to read file {:?}: {}", file.path, e);
                    out.skipped_read_failed += 1;
                    continue;
                }
            };

            let hash = format!("{:016x}", xxh3_64(&content));

            let tracked = tracked_map.get(&file.relative_path);
            let needs_index = force || tracked.map(|(h, _)| h != &hash).unwrap_or(true);

            if needs_index {
                if tracked.is_some() {
                    out.files_modified += 1;
                } else {
                    out.files_added += 1;
                }
                out.file_contents
                    .insert(file.relative_path.clone(), content);
                out.files_to_index
                    .push((file.relative_path.clone(), file.size, hash));
            } else {
                out.files_unchanged += 1;
            }
        }

        let discovered_set: HashSet<String> = discovered_owned
            .iter()
            .map(|f| f.relative_path.clone())
            .collect();
        let mut skipped_ambiguous: usize = 0;
        for (path, (_, file_id)) in &tracked_map {
            if discovered_set.contains(path) {
                continue;
            }
            let under_ambiguous_subtree = ambiguous_subtrees
                .iter()
                .any(|subtree| project_root.join(path).starts_with(subtree));
            if refuse_all_deletions || under_ambiguous_subtree {
                skipped_ambiguous += 1;
                continue;
            }
            out.files_to_delete.push(*file_id);
        }
        if skipped_ambiguous > 0 {
            if refuse_all_deletions {
                tracing::warn!(
                    "Refused to delete {} tracked file(s): the walk was globally degraded \
                     (unscoped or cap-overflowing walk errors), so no absence in the listing \
                     is trusted as removal; the index rows were left unchanged",
                    skipped_ambiguous
                );
            } else {
                tracing::warn!(
                    "Refused to delete {} tracked file(s) under {} unreadable subtree(s) the \
                     walk could not enumerate; the index rows were left unchanged",
                    skipped_ambiguous,
                    ambiguous_subtrees.len()
                );
            }
        }
        out.tracked_files = tracked_map.len();

        Ok(out)
    })
    .await
    .map_err(|e| RagError::Config(format!("diff task join error: {}", e)))??;

    ctx.emit(
        IndexPhase::DiffingFiles,
        total_files,
        total_files,
        format!(
            "{} new, {} modified, {} deleted",
            diff_stats.files_added,
            diff_stats.files_modified,
            diff_stats.files_to_delete.len()
        ),
    );

    // A full corpus replacement is only claimed from a listing that actually
    // saw the project directory: the empty-listing refusal above errors the
    // run for zero-file listings that cannot prove they read the directory,
    // so the only zero-file shapes that reach this point are a forced run
    // (the user's explicit rebuild of a folder that may be empty) and a
    // listing that enumerated real content with nothing indexable. With a
    // non-empty listing, every tracked file being gone means the user really
    // removed the whole corpus, so the run may rebuild in its own space.
    let wipes_corpus = !files.is_empty()
        && diff_stats.tracked_files > 0
        && diff_stats.files_to_delete.len() == diff_stats.tracked_files;

    Ok(DiffOutput {
        files_to_index: diff_stats.files_to_index,
        files_to_delete: diff_stats.files_to_delete,
        file_contents: diff_stats.file_contents,
        files_added: diff_stats.files_added,
        files_modified: diff_stats.files_modified,
        files_unchanged: diff_stats.files_unchanged,
        skipped_read_failed: diff_stats.skipped_read_failed,
        wipes_corpus,
    })
}

// ====================== PHASE 3: DELETE STALE ======================

/// Delete stale file records (files that exist in the index but no longer
/// on disk).  Drops the write guard between batches so other operations
/// are not starved.
async fn phase_delete_stale<R: tauri::Runtime>(
    ctx: &PhaseContext<'_, R>,
    files_to_delete: &[i64],
) -> RagResult<()> {
    ctx.emit(
        IndexPhase::DeletingStale,
        0,
        files_to_delete.len(),
        format!("Removing {} stale files...", files_to_delete.len()),
    );

    {
        let s = ctx.store.write().await;
        for (i, file_id) in files_to_delete.iter().enumerate() {
            ctx.check_cancelled()?;
            s.delete_file(*file_id, &|| ctx.check_cancelled()).await?;
            if i % 100 == 0 {
                ctx.emit(
                    IndexPhase::DeletingStale,
                    i,
                    files_to_delete.len(),
                    format!("Deleted {}/{} stale files", i, files_to_delete.len()),
                );
            }
        }
    }

    Ok(())
}

// ====================== PHASE 4: CHUNK ======================

/// Read cached file content and split into chunks.  Uses the content
/// cached during the diff phase to avoid re-reading files from disk.
async fn phase_chunk<R: tauri::Runtime>(
    ctx: &PhaseContext<'_, R>,
    diff: &mut DiffOutput,
) -> RagResult<ChunkOutput> {
    let file_count = diff.files_to_index.len();
    ctx.emit(
        IndexPhase::ReadingFiles,
        0,
        file_count,
        "Reading files...".to_string(),
    );

    // tree-sitter chunking is CPU-bound sync work — off the async runtime.
    // Ownership handoff: the diff phase is done with the cached contents
    // once it has hashed them, so the whole buffer is MOVED into the chunk
    // task instead of cloned — and the task consumes it file by file, so a
    // file's bytes are released as soon as they are chunked. Peak memory
    // stays near one copy of the corpus instead of diff-clone-chunks
    // coexisting.
    let files = diff.files_to_index.clone();
    let mut contents = std::mem::take(&mut diff.file_contents);
    let cancel = ctx.cancel_token.clone();
    let ah = ctx.app_handle.clone();
    let pid = ctx.project_id.to_string();
    let all_raw_chunks = tokio::task::spawn_blocking(move || -> RagResult<_> {
        let mut out: Vec<(String, u64, String, Vec<RawChunk>)> = Vec::new();
        let mut skipped_non_utf8: u64 = 0;
        for (i, (relative_path, file_size, hash)) in files.iter().enumerate() {
            if cancel.is_cancelled() {
                return Err(RagError::Cancelled("by user request".to_string()));
            }

            // Destructive take: valid UTF-8 bytes become the owned chunk
            // input without a copy (the map's buffer is reused); invalid
            // bytes are dropped with the file skipped, exactly as before.
            let content = match contents.remove(relative_path) {
                Some(bytes) => match String::from_utf8(bytes) {
                    Ok(s) => s,
                    Err(_) => {
                        tracing::debug!("Skipping non-UTF-8 file: {}", relative_path);
                        skipped_non_utf8 += 1;
                        continue;
                    }
                },
                None => {
                    tracing::debug!("Content not cached for {}, skipping", relative_path);
                    continue;
                }
            };

            emit_progress(
                &ah,
                &pid,
                IndexPhase::ChunkingFiles,
                i,
                file_count,
                format!("Chunking {}...", relative_path),
            );

            let chunks = chunk_content(&content, relative_path);
            out.push((relative_path.clone(), *file_size, hash.clone(), chunks));
        }
        debug_assert!(
            contents.is_empty(),
            "the chunk phase must consume the whole handed-off content buffer"
        );
        Ok((out, skipped_non_utf8))
    })
    .await
    .map_err(|e| RagError::Config(format!("chunk task join error: {}", e)))??;

    let (all_raw_chunks, skipped_non_utf8) = all_raw_chunks;

    let total_chunks: usize = all_raw_chunks.iter().map(|(_, _, _, c)| c.len()).sum();
    ctx.emit(
        IndexPhase::ChunkingFiles,
        file_count,
        file_count,
        format!("Total: {} chunks from {} files", total_chunks, file_count),
    );

    Ok(ChunkOutput {
        all_raw_chunks,
        total_chunks,
        skipped_non_utf8,
    })
}

// ====================== PHASE 5: EMBED ======================

/// Probe the embedding model and validate the detected dimension before the
/// pipeline mutates any state.
///
/// This runs ahead of stale-file deletion so a rejected model costs the run
/// nothing: no deletions, no hash writes, and no recorded-dimension change.
/// Validation mirrors the write-time shape contract: zero-dimension output
/// is a broken server (transient), an output wider than the vector column
/// is an incompatible model (permanent), and a recorded dimension that
/// differs from the probe means the run cannot write without mixing vector
/// spaces.
///
/// When the index holds chunks whose space does not match the probe
/// (recorded dimension differs, or is 0 — unknown, for legacy rows), only a
/// run that rebuilds the corpus from scratch may proceed: a forced run
/// re-embeds every file, and a run whose diff removes every tracked file
/// deletes the whole stored corpus. Both purge the index and record the
/// probed dimension up front, in one transaction, so no intermediate state
/// ever holds vectors from two spaces and every later write is validated
/// against the freshly recorded dimension. Any other run fails with the
/// re-index remedy.
///
/// An empty index records the validated dimension immediately: there are no
/// vectors the recorded value would have to describe, and every vector this
/// run stores (if any) will carry it.
///
/// The (base URL, model) scope of the query-embedding cache is dropped when
/// the run records a different space than the one previously recorded:
/// cached vectors may predate a dimension change of the same model name,
/// and serving one to the search path would defeat the recorded-dimension
/// check there (or answer with a vector from the wrong space). A run that
/// confirms the already-recorded space leaves the cache alone.
async fn phase_prepare_embedding<R: tauri::Runtime>(
    ctx: &PhaseContext<'_, R>,
    diff: &DiffOutput,
) -> RagResult<(OllamaEmbedder, usize)> {
    ctx.check_cancelled()?;

    ctx.emit(
        IndexPhase::EmbeddingChunks,
        0,
        1,
        format!("Validating embedding model '{}'...", ctx.embedding_model),
    );

    let mut embedder = OllamaEmbedder::new(ctx.base_url, ctx.embedding_model);

    if let Err(e) = embedder.detect_dimension().await {
        return Err(RagError::EmbedFailed(format!(
            "Failed to detect embedding dimension: {}. Is the model '{}' running?",
            e, ctx.embedding_model
        )));
    }
    ctx.check_cancelled()?;

    let dimension = embedder.dimension().unwrap_or(768);
    if dimension == 0 {
        // Backstop for the same broken-server shape detect_dimension
        // rejects: a persisted 0 would disable the recorded-dimension
        // checks on every later write.
        return Err(RagError::EmbedFailed(format!(
            "embedding model '{}' returned a zero-dimension vector; the embedding server or proxy appears to be misbehaving",
            ctx.embedding_model
        )));
    }
    if dimension > MAX_EMBEDDING_DIMENSION {
        // Permanent: the model itself is incompatible with the vector
        // column, and retrying cannot change its output dimension. Failing
        // here — before the corpus is embedded and before the incompatible
        // dimension is persisted — keeps the rejection cheap and actionable.
        return Err(RagError::Config(format!(
            "embedding model '{}' produces {}-dimensional vectors, but the vector store supports at most {} — choose a model with a compatible dimension",
            ctx.embedding_model, dimension, MAX_EMBEDDING_DIMENSION
        )));
    }
    let mut dimension_changed = false;
    {
        let s = ctx.store.read().await;
        let stats = s.get_project_stats(ctx.project_id).await?;
        let recorded_dimension = stats.embedding_dimension;

        if stats.chunk_count > 0 && recorded_dimension != dimension {
            if ctx.force || diff.wipes_corpus {
                // The whole corpus is rebuilt in the probed space: purge the
                // old vectors, chunks, and file rows and record the new
                // dimension in one transaction, so the store phase writes
                // into a clean, matching space and a failure partway leaves
                // an empty index instead of a mixed one.
                drop(s);
                let s = ctx.store.write().await;
                s.purge_project_index(ctx.project_id, dimension).await?;
                dimension_changed = true;
            } else if recorded_dimension == 0 {
                return Err(RagError::Config(format!(
                    "the index of project '{}' was built by an older version and its vector space is unknown; re-index the project to rebuild it with model '{}'",
                    ctx.project_id, ctx.embedding_model
                )));
            } else {
                return Err(RagError::Config(format!(
                    "embedding model '{}' now produces {}-dimensional vectors, but the project's index was built with {}-dimensional vectors; re-index the project to rebuild it in the new vector space",
                    ctx.embedding_model, dimension, recorded_dimension
                )));
            }
        } else if stats.chunk_count == 0 {
            drop(s);
            let s = ctx.store.write().await;
            s.set_embedding_dimension(ctx.project_id, dimension).await?;
            dimension_changed = recorded_dimension != dimension;
        }
    }

    // Only an actual change of the recorded space invalidates the (base
    // URL, model) scope of the query-embedding cache: entries cached for the
    // unchanged space are still valid, and dropping them on every run would
    // cost a fresh Ollama round-trip per query after routine re-indexes. A
    // failing run never reaches this point, so the cache of the still-
    // recorded space stays usable for it.
    if dimension_changed {
        OllamaEmbedder::clear_query_cache_for(ctx.base_url, ctx.embedding_model);
    }

    Ok((embedder, dimension))
}

/// Generate embeddings for all chunks with the embedder prepared by
/// [`phase_prepare_embedding`].
async fn phase_embed<R: tauri::Runtime>(
    ctx: &PhaseContext<'_, R>,
    mut embedder: OllamaEmbedder,
    embedding_dimension: usize,
    chunked: &ChunkOutput,
) -> RagResult<EmbedOutput> {
    ctx.emit(
        IndexPhase::EmbeddingChunks,
        0,
        chunked.total_chunks,
        format!(
            "Embedding {} chunks via {}...",
            chunked.total_chunks, ctx.embedding_model
        ),
    );

    // Borrow the chunk texts instead of re-cloning the whole corpus into an
    // owned Vec<String>: the embedder materializes one request batch at a
    // time, so peak memory stays at the chunk pool itself.
    let all_chunk_texts: Vec<&str> = chunked
        .all_raw_chunks
        .iter()
        .flat_map(|(_, _, _, chunks)| chunks.iter().map(|c| c.content.as_str()))
        .collect();

    let app_handle = ctx.app_handle.clone();
    let project_id = ctx.project_id.to_string();
    let total_chunks = chunked.total_chunks;

    let all_embeddings = embedder
        .embed_chunks(
            &all_chunk_texts,
            Some(Box::new(move |batch_idx, _total_batches, chunks_done| {
                emit_progress(
                    &app_handle,
                    &project_id,
                    IndexPhase::EmbeddingChunks,
                    chunks_done,
                    total_chunks,
                    format!(
                        "Embedding batch {}/{} ({} chunks)",
                        batch_idx, _total_batches, chunks_done
                    ),
                );
            })),
            Some(&ctx.cancel_token),
        )
        .await?;

    ctx.check_cancelled()?;

    Ok(EmbedOutput {
        all_embeddings,
        dimension: embedding_dimension,
    })
}

// ====================== PHASE 6: STORE ======================

/// Store chunks and their embeddings in the database.
///
/// The write guard is acquired **per file** (not held across the entire
/// phase) so other operations — index abort, project updates, searches,
/// deletions — are not starved for the full duration of a large store phase.
/// Progress events are emitted every 100 chunks.
///
/// Cancellation is checked at the top of each file iteration **and** every
/// 100 chunks inside the file's insert, so a very large file does not stall
/// an abort; the check's error rolls the file's transaction back,
/// preserving the all-or-nothing per-file guarantee.
///
/// The embed output must carry exactly one vector per chunk. A short pool
/// means a batch under-reported — an embedder fault, not a per-file store
/// problem — so the phase aborts before any file is written and is
/// classified as a transient embedding failure, letting the indexing
/// service's in-run retry simply re-embed.
///
/// Overlapping runs on one project are serialized at the service layer (one
/// abort handle per project, cancelled-and-replaced on a new start). Should
/// two runs still interleave, the per-file shape validation is the second
/// line of defense: every file's vectors are checked inside its transaction
/// against this run's probed dimension and the project's currently recorded
/// dimension — which a dimension-switching run purges and re-records before
/// it writes — so a stale run fails cleanly instead of committing into a
/// foreign space.
async fn phase_store<R: tauri::Runtime>(
    ctx: &PhaseContext<'_, R>,
    chunked: &ChunkOutput,
    embedded: &EmbedOutput,
) -> RagResult<()> {
    ctx.emit(
        IndexPhase::StoringChunks,
        0,
        chunked.total_chunks,
        "Storing chunks and embeddings...".to_string(),
    );

    if embedded.all_embeddings.len() != chunked.total_chunks {
        return Err(RagError::EmbedFailed(format!(
            "embedding count mismatch: {} chunks to store but {} vectors were generated",
            chunked.total_chunks,
            embedded.all_embeddings.len()
        )));
    }

    let mut embedding_idx = 0;
    let mut total_stored = 0usize;
    let mut total_bytes: u64 = 0;

    for (relative_path, file_size, file_hash, chunks) in &chunked.all_raw_chunks {
        ctx.check_cancelled()?;
        total_bytes += file_size;

        let full_path = ctx.project_path.join(relative_path);
        let mtime = std::fs::metadata(&full_path)
            .ok()
            .and_then(|m| m.modified().ok())
            .map(|t| {
                let datetime: chrono::DateTime<chrono::Utc> = t.into();
                datetime.to_rfc3339()
            })
            .unwrap_or_else(|| {
                tracing::warn!(
                    "Failed to read file mtime for {:?}; storing empty modified_at",
                    full_path
                );
                String::new()
            });

        let file_record = FileRecord {
            id: None,
            project_id: ctx.project_id.to_string(),
            relative_path: relative_path.clone(),
            file_hash: file_hash.clone(),
            file_size: *file_size,
            modified_at: mtime,
            chunk_count: chunks.len(),
        };

        // Acquire the write guard only for this file's writes, then drop
        // it before the next file so concurrent operations are not blocked.
        {
            let s = ctx.store.write().await;

            // The phase-level check guarantees exactly one vector per chunk,
            // so each file takes an exact, contiguous slice of the pool.
            let embeddings = &embedded.all_embeddings[embedding_idx..embedding_idx + chunks.len()];
            embedding_idx += chunks.len();

            // One transaction per file: the file-row upsert (which writes the
            // new content hash), the deletion of the previous chunks, and the
            // insertion of the new chunks + embeddings all commit together or
            // not at all. A failure rolls the hash write back too, so the
            // next indexing pass still sees the file as changed and retries
            // it instead of skipping a hash-matched file with stale chunks.
            // The embedding shape contract is checked inside the same
            // transaction against this run's probed dimension and the
            // project's recorded dimension — which the preparation phase
            // aligned before any write — so a stale or interleaved run fails
            // cleanly instead of committing into a foreign space.
            if let Err(e) = s
                .replace_file_index(
                    &file_record,
                    chunks,
                    embeddings,
                    embedded.dimension,
                    &|| ctx.check_cancelled(),
                )
                .await
            {
                // The propagated error is often a bare SQLite message; name
                // the file and the rollback outcome so a persistently
                // failing file is diagnosable from the logs. The error is
                // returned unchanged, preserving its retry classification.
                tracing::warn!(
                    project_id = %ctx.project_id,
                    file = %file_record.relative_path,
                    chunks = chunks.len(),
                    error = %e,
                    "Storing file index failed; the whole per-file unit was rolled back"
                );
                return Err(e);
            }

            total_stored += chunks.len();

            if total_stored / 100 != (total_stored - chunks.len()) / 100
                || total_stored == chunked.total_chunks
            {
                ctx.emit(
                    IndexPhase::StoringChunks,
                    total_stored,
                    chunked.total_chunks,
                    format!("Stored {}/{} chunks", total_stored, chunked.total_chunks),
                );
            }
        }
    }

    // Final stats update under its own short-lived write guard. The
    // recorded embedding dimension is re-stated ONLY when it reads as
    // unknown (0): that means a model change wiped the index mid-run while
    // this run kept committing its own probed space, and the record must
    // describe those vectors again. Any other recorded value belongs either
    // to this run (already aligned in the preparation phase) or to a newer
    // superseding run that purged and recorded its own space — overwriting
    // the latter from a superseded run would misdescribe its corpus.
    {
        let s = ctx.store.write().await;
        // Persist the aggregate from the store's own post-write state: files
        // stored by this run plus files left unchanged — the same tracked
        // count the completion event and the stats command report. The
        // discovery count would also list files this run skipped as
        // unreadable or non-UTF-8, overstating the index.
        let stats = s.get_project_stats(ctx.project_id).await?;
        s.update_project_stats(
            ctx.project_id,
            stats.file_count,
            stats.chunk_count,
            total_bytes,
            Some(&chrono::Utc::now().to_rfc3339()),
        )
        .await?;
        if stats.embedding_dimension == 0 {
            s.set_embedding_dimension(ctx.project_id, embedded.dimension)
                .await?;
        }
    }

    Ok(())
}

// ====================== PHASE 7: COMPLETE ======================

/// Mark the project as ready and emit the completion event.
async fn phase_complete<R: tauri::Runtime>(
    ctx: &PhaseContext<'_, R>,
    total_chunks: usize,
    summary: crate::rag::types::IndexSummary,
) -> RagResult<()> {
    ctx.emit(
        IndexPhase::Completed,
        total_chunks,
        total_chunks,
        "Indexing complete!".to_string(),
    );

    let (file_count, chunk_count, total_bytes) = {
        let s = ctx.store.write().await;
        s.set_status(ctx.project_id, &ProjectStatus::Ready).await?;
        let stats = s.get_project_stats(ctx.project_id).await?;
        (stats.file_count, stats.chunk_count, stats.total_bytes)
    };

    // Dedicated completion event — the frontend listener on
    // `rag-index-complete` (useRagIndexing) refreshes the project card from
    // this payload; the progress event alone never flips the card state.
    let complete = crate::rag::types::IndexComplete {
        project_id: ctx.project_id.to_string(),
        indexed_at: chrono::Utc::now().to_rfc3339(),
        file_count,
        chunk_count,
        total_bytes,
        summary: summary.clone(),
    };
    if let Err(e) = ctx
        .app_handle
        .emit(crate::shared::EVENT_RAG_INDEX_COMPLETE, &complete)
    {
        tracing::debug!("Failed to emit index complete: {}", e);
    }

    tracing::info!(
        "Indexing complete for project {}: {} files tracked, {} chunks",
        ctx.project_id,
        file_count,
        total_chunks,
    );

    Ok(())
}

// ====================== PROGRESS EMISSION ======================

/// Emit an indexing progress event to the frontend.
fn emit_progress<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    project_id: &str,
    phase: IndexPhase,
    current: usize,
    total: usize,
    message: String,
) {
    let progress = IndexProgress {
        project_id: project_id.to_string(),
        phase,
        current,
        total,
        message,
        // Pipeline emissions always describe the current attempt; the retry
        // signal itself is owned by the service-level retry loop.
        retry_attempt: 0,
    };

    if let Err(e) = app_handle.emit(crate::shared::EVENT_RAG_INDEX_PROGRESS, &progress) {
        tracing::debug!("Failed to emit index progress: {}", e);
    }
}
