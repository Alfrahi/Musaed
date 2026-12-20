//! RAG domain services – thin wrappers that contain the business logic formerly
//! inlined in Tauri commands. Each public async function mirrors a Tauri command
//! but operates on request structs that bundle the original arguments.
//!
//! Project CRUD lives in [`projects`]; indexing, search, embedding-model, and
//! stats each have their own sub-module.

pub mod projects;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::error_codes;
use crate::payloads::{ApiResponse, BackendError};
use crate::rag::context_assembler;
use crate::rag::error::RagError;
use crate::rag::indexing::{self, IndexOptions};
use crate::rag::search::RagSearchEngine;
use crate::rag::store::RagStore;
use crate::rag::types::{AssembledContext, ChunkRecord, FileRecord, IndexError, ProjectStatus};
use crate::rag::validation::{
    rag_validation_error, validate_assemble_context, validate_project_id, MAX_FILE_PATH_LEN,
};
use crate::rate_limiter::RATE_LIMITER;
use crate::shared::{remove_abort_handle_if_current, AbortHandleGuard, AbortHandleRegistry};
use tauri::{Emitter, Runtime};
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;
use tracing;

/// Maximum number of retries for the indexing pipeline on transient failures.
const INDEX_MAX_RETRIES: u32 = 3;

/// Initial backoff in milliseconds for indexing retries (exponential with jitter).
const INDEX_RETRY_BACKOFF_MS: u64 = 2000;

/// Removes and cancels the project's current indexing handle, if one is
/// registered. Used by the supersede path (a new run replacing the old one)
/// and by the destructive lifecycle operations (project removal,
/// embedding-model change) so a live run stops before the state it writes
/// against disappears underneath it.
fn take_and_cancel_index_handle(project_id: &str) {
    if let Some((_, existing)) = crate::shared::RAG_INDEX_ABORT_HANDLES.remove(project_id) {
        existing.cancel();
    }
}

/// Removes the project's handle from the registry only when it still maps to
/// `token`. A run's success/failure cleanup and its drop guard must not evict
/// a slot that a superseding run (or a lifecycle operation) has already
/// replaced: key-only removal here would leave the newer run unabortable.
fn remove_index_handle_if_current(project_id: &str, token: &Arc<CancellationToken>) {
    remove_abort_handle_if_current(AbortHandleRegistry::RagIndex, project_id, token);
}

/// Canonicalizes a path and verifies it stays within the project root.
pub(crate) fn canonicalize_path_within_project(
    project_root: &Path,
    target_path: &Path,
) -> Result<PathBuf, RagError> {
    crate::path_guard::resolve_within(project_root, target_path).map_err(RagError::Config)
}

/// Validates a relative file path and returns the canonical path within the project.
pub(crate) fn validate_and_canonicalize_file_path(
    project_root: &Path,
    relative_path: &str,
) -> Result<PathBuf, RagError> {
    // Component-wise pre-check: segments equal to "." or ".." are rejected
    // so lookups operate on canonical relative paths only — the same form
    // the walker stores and the frontend rebuilds. Names that merely
    // contain dots (e.g. "a..b.rs") stay valid. Splitting on both separator
    // kinds keeps the check effective for Windows-style input on any host
    // OS. This is not the traversal defense itself: containment is
    // authoritatively enforced by the canonical resolution below
    // (symlinks included); the pre-check exists to fail fast with a precise
    // reason before touching the filesystem.
    if relative_path
        .split(['/', '\\'])
        .any(|component| component == "." || component == "..")
    {
        return Err(RagError::Config("Path traversal not allowed".to_string()));
    }
    if relative_path.starts_with('/') || relative_path.starts_with('\\') {
        return Err(RagError::Config("Absolute paths not allowed".to_string()));
    }
    let full_path = project_root.join(relative_path);
    canonicalize_path_within_project(project_root, &full_path)
}

// ---------- Request structs ----------
pub struct IndexRequest<'a, R: Runtime> {
    pub window: tauri::Window<R>,
    pub project_id: String,
    pub force: Option<bool>,
    pub base_url: Option<String>,
    pub state: tauri::State<'a, Arc<RwLock<RagStore>>>,
    /// The runtime-generic handle matches the window's runtime; production
    /// callers inject both from the same Wry runtime.
    pub app_handle: tauri::AppHandle<R>,
}

// Project CRUD request structs and functions live in `projects` sub-module.
pub use projects::{
    add_project, list_projects, remove_project, update_project, AddProjectRequest,
    ListProjectsRequest, RemoveProjectRequest, UpdateProjectRequest,
};

pub struct AbortIndexRequest {
    pub project_id: String,
}

pub struct GetFileChunksRequest<'a> {
    pub project_id: String,
    pub file_path: String,
    pub state: tauri::State<'a, Arc<RwLock<RagStore>>>,
}

pub struct ListFilesRequest<'a> {
    pub project_id: String,
    pub state: tauri::State<'a, Arc<RwLock<RagStore>>>,
}

pub struct SetEmbeddingModelRequest<'a> {
    pub project_id: String,
    pub model_name: String,
    pub state: tauri::State<'a, Arc<RwLock<RagStore>>>,
}

pub struct AssembleContextRequest<'a> {
    pub project_id: String,
    pub query: String,
    pub top_k: Option<usize>,
    pub threshold: Option<f32>,
    pub max_chars: Option<usize>,
    pub base_url: Option<String>,
    pub state: tauri::State<'a, Arc<RwLock<RagStore>>>,
}

// ---------- Implementations ----------

pub async fn abort_index(req: AbortIndexRequest) -> ApiResponse<bool> {
    if let Err(e) = validate_project_id(&req.project_id) {
        return rag_validation_error(e);
    }
    if let Some((_, token)) = crate::shared::RAG_INDEX_ABORT_HANDLES.remove(&req.project_id) {
        token.cancel();
        ApiResponse {
            success: true,
            data: Some(true),
            error: None,
        }
    } else {
        ApiResponse {
            success: true,
            data: Some(false),
            error: None,
        }
    }
}

/// Everything a background indexing run needs. The command resolves and
/// validates these synchronously — so failures before the run starts are
/// still reported to the caller — and then hands ownership to the spawned
/// task that executes the run.
struct IndexRunRequest<R: Runtime> {
    project_id: String,
    project_path: String,
    embedding_model: String,
    ignore_patterns: Vec<String>,
    base_url: String,
    force: Option<bool>,
    state: Arc<RwLock<RagStore>>,
    app_handle: tauri::AppHandle<R>,
    cancel_token: Arc<CancellationToken>,
}

/// Accepts an indexing run for a project and returns immediately.
///
/// A full indexing pass — discovery, chunking, embedding over HTTP, storing,
/// with retries and backoffs — legitimately runs for minutes, far beyond any
/// command timeout, so awaiting it inside the command guarantees a timeout on
/// every real project. The command therefore mirrors the model-pull
/// structure: validate, resolve the project, supersede any live run, spawn
/// the background task, and report acceptance. Every terminal outcome
/// (success, failure, cancellation) reaches the UI through the index
/// progress/complete/error events; failures before the run is accepted
/// (validation, project load) still return the error response synchronously.
pub async fn start_indexing<'a, R: Runtime>(req: IndexRequest<'a, R>) -> ApiResponse<bool> {
    // Validate the Ollama base URL at the command boundary, before any
    // rate-limit slot is consumed or DB access occurs. A compromised renderer
    // must not be able to burn the 2-per-minute index quota (or trigger a
    // project lookup) with a malformed/SSRF-shaped URL. The validated URL is
    // reused below so the embedder never re-parses the raw string.
    let base_url = match resolve_base_url(req.base_url.as_deref()) {
        Ok(u) => u,
        Err(e) => return rag_validation_error(e),
    };
    if let Err(e) = RATE_LIMITER.check_rate_limit(req.window.label(), "cmd_rag_index_project") {
        return ApiResponse {
            success: false,
            data: None,
            error: Some(e),
        };
    }
    if let Err(e) = validate_project_id(&req.project_id) {
        return rag_validation_error(e);
    }
    let (project_path, embedding_model, ignore_patterns) = {
        let store = req.state.inner();
        let s = store.read().await;
        match s.get_project(&req.project_id).await {
            Ok(Some(p)) => (
                p.path.clone(),
                p.embedding_model.clone(),
                p.ignore_patterns.clone(),
            ),
            Ok(None) => {
                return ApiResponse {
                    success: false,
                    data: None,
                    error: Some(BackendError::new(
                        error_codes::RAG_NOT_FOUND,
                        "Project not found",
                    )),
                }
            }
            Err(e) => {
                return ApiResponse {
                    success: false,
                    data: None,
                    error: Some(
                        BackendError::new(error_codes::RAG_FETCH_ERROR, e.to_string())
                            .with_context("Failed to load RAG project for indexing".to_string()),
                    ),
                }
            }
        }
    };
    let cancel_token = Arc::new(CancellationToken::new());
    // If a prior indexing task is still in flight for the same project, cancel
    // it before overwriting the slot. Without this, the previous token would
    // be orphaned and the task would continue running indefinitely with no way
    // to abort it (`abort_index` could only reach the new token).
    take_and_cancel_index_handle(&req.project_id);
    crate::shared::RAG_INDEX_ABORT_HANDLES.insert(req.project_id.clone(), cancel_token.clone());
    let abort_cleanup = AbortHandleGuard::new(
        req.project_id.clone(),
        AbortHandleRegistry::RagIndex,
        cancel_token.clone(),
    );

    let run = IndexRunRequest {
        project_id: req.project_id.clone(),
        project_path,
        embedding_model,
        ignore_patterns,
        base_url,
        force: req.force,
        state: req.state.inner().clone(),
        app_handle: req.app_handle.clone(),
        cancel_token: cancel_token.clone(),
    };
    let run_task = tokio::spawn(async move {
        // Unconditionally drops the abort handle at task exit, including the
        // panic-unwind path where the run's identity-checked removals are
        // never reached.
        let _abort_cleanup = abort_cleanup;
        let started = std::time::Instant::now();
        let response = run_indexing(run).await;
        crate::metrics::record_rag_index(started.elapsed().as_millis() as u64);
        response
    });

    // A run that dies by panic returns no outcome at all: the pipeline's
    // terminal handling only runs on a returned error, so the project would
    // stay in its indexing state indefinitely with nothing emitted. The
    // watcher turns that exit into a terminal, event-visible failure —
    // unless a newer run already owns the project (its handle is still
    // registered), in which case the newer run owns the terminal state.
    let watch_pid = req.project_id;
    let watch_handle = req.app_handle;
    let watch_store = req.state.inner().clone();
    tokio::spawn(async move {
        if run_task.await.is_err() {
            tracing::error!(
                project_id = %watch_pid,
                "Indexing run terminated unexpectedly"
            );
            if !crate::shared::RAG_INDEX_ABORT_HANDLES.contains_key(&watch_pid) {
                let _ = watch_handle.emit(
                    crate::shared::EVENT_RAG_INDEX_PROGRESS,
                    &crate::rag::types::IndexProgress {
                        project_id: watch_pid.clone(),
                        phase: crate::rag::types::IndexPhase::Failed,
                        current: 0,
                        total: 0,
                        message: "Indexing ended unexpectedly. Retry indexing.".to_string(),
                        retry_attempt: 0,
                    },
                );
                let index_event = IndexError {
                    project_id: watch_pid.clone(),
                    message: "Indexing ended unexpectedly. Retry indexing.".to_string(),
                };
                let _ = watch_handle.emit(crate::shared::EVENT_RAG_INDEX_ERROR, &index_event);
                let s = watch_store.write().await;
                if let Err(status_err) = s.set_status(&watch_pid, &ProjectStatus::Error).await {
                    tracing::error!(
                        project_id = %watch_pid,
                        error = %status_err,
                        "Failed to record the indexing terminal status"
                    );
                }
            }
        }
    });

    ApiResponse {
        success: true,
        data: Some(true),
        error: None,
    }
}

/// Resolves and validates an optional Ollama base URL, returning the
/// canonical form or the localhost default. Reuses
/// [`crate::ollama_url::parse_ollama_base_url`] — no duplicate URL policy.
/// The default is also canonicalized so `None` and an explicit
/// `"http://localhost:11434"` produce identical output.
fn resolve_base_url(base_url: Option<&str>) -> Result<String, String> {
    let raw = base_url.unwrap_or("http://localhost:11434");
    crate::ollama_url::parse_ollama_base_url(raw).map(|u| u.to_string())
}

/// Waits out one retry-backoff interval, returning as soon as the run is
/// cancelled. An abort arriving during the wait must be observed immediately
/// instead of after the full sleep.
async fn wait_retry_backoff(cancel_token: &CancellationToken, duration: std::time::Duration) {
    tokio::select! {
        _ = tokio::time::sleep(duration) => {}
        _ = cancel_token.cancelled() => {}
    }
}

/// Executes an accepted indexing run in the background: the retry loop over
/// the pipeline, the terminal status writes and events (owned by the
/// pipeline), the terminal error event, and the identity-safe registry
/// cleanup. The response is the run's outcome; it is no longer the
/// command's response, which reported acceptance as soon as the run was
/// spawned.
async fn run_indexing<R: Runtime>(run: IndexRunRequest<R>) -> ApiResponse<bool> {
    let IndexRunRequest {
        project_id,
        project_path,
        embedding_model,
        ignore_patterns,
        base_url,
        force,
        state,
        app_handle,
        cancel_token,
    } = run;

    // Retry loop for transient failures (Ollama timeout, DB lock, etc.)
    let mut last_error = String::new();
    let mut last_error_transient = false;
    let mut backoff_ms = INDEX_RETRY_BACKOFF_MS;

    for attempt in 0..=INDEX_MAX_RETRIES {
        if cancel_token.is_cancelled() {
            last_error = "Indexing cancelled".to_string();
            break;
        }

        if attempt > 0 {
            tracing::warn!(
                "Indexing retry {}/{} for project {} after: {}",
                attempt,
                INDEX_MAX_RETRIES,
                project_id,
                last_error
            );
            // Emit a retry progress event so the frontend can show status.
            // The attempt is carried in the explicit `retryAttempt` field
            // (not inferred from `current`/`total`) so retry detection never
            // depends on a phase-progress constant.
            let _ = app_handle.emit(
                crate::shared::EVENT_RAG_INDEX_PROGRESS,
                &crate::rag::types::IndexProgress {
                    project_id: project_id.clone(),
                    phase: crate::rag::types::IndexPhase::DiscoveringFiles,
                    current: attempt as usize,
                    total: INDEX_MAX_RETRIES as usize,
                    message: format!(
                        "Retrying indexing (attempt {}/{})...",
                        attempt, INDEX_MAX_RETRIES
                    ),
                    retry_attempt: attempt as usize,
                },
            );
            // Exponential backoff with jitter. The wait must observe
            // cancellation: sleeping straight through the interval would
            // delay every abort by up to the backoff cap before the loop
            // head could notice.
            let jitter = (rand::random::<f64>() * 0.1 * backoff_ms as f64) as u64;
            wait_retry_backoff(
                &cancel_token,
                std::time::Duration::from_millis(backoff_ms + jitter),
            )
            .await;
            if cancel_token.is_cancelled() {
                last_error = "Indexing cancelled".to_string();
                break;
            }
            backoff_ms = std::cmp::min(backoff_ms * 2, 30000);
        }

        let result = indexing::index_project(
            state.clone(),
            IndexOptions {
                project_id: &project_id,
                project_path: &project_path,
                embedding_model: &embedding_model,
                base_url: &base_url,
                ignore_patterns: &ignore_patterns,
                force: force.unwrap_or(false),
            },
            cancel_token.clone(),
            app_handle.clone(),
        )
        .await;

        match result {
            Ok(()) => {
                remove_index_handle_if_current(&project_id, &cancel_token);
                if attempt > 0 {
                    tracing::info!(
                        "Indexing succeeded after {} retry(ies) for project_id: {}",
                        attempt,
                        project_id
                    );
                }
                return ApiResponse {
                    success: true,
                    data: Some(true),
                    error: None,
                };
            }
            Err(e) => {
                let is_transient = e.is_transient();
                last_error_transient = is_transient;
                last_error = e.to_string();
                if !is_transient {
                    tracing::error!(
                        "Indexing failed with non-retryable error for project_id {}: {}",
                        project_id,
                        last_error
                    );
                    break;
                }
                if attempt == INDEX_MAX_RETRIES {
                    tracing::error!(
                        "Indexing failed after {} retries for project_id {}: {}",
                        INDEX_MAX_RETRIES,
                        project_id,
                        last_error
                    );
                    break;
                }
                tracing::warn!(
                    "Indexing attempt {} failed for project_id {}: {}",
                    attempt + 1,
                    project_id,
                    last_error
                );
            }
        }
    }

    remove_index_handle_if_current(&project_id, &cancel_token);

    // A user-initiated cancellation is not reported as a command error: the
    // pipeline has already emitted the distinct `cancelled` progress phase and
    // recorded the terminal status. Returning a non-error response keeps the
    // default IPC error toast (and the retry affordance) out of the UI.
    if cancel_token.is_cancelled() {
        return ApiResponse {
            success: true,
            data: Some(false),
            error: None,
        };
    }

    let index_event = IndexError {
        project_id: project_id.clone(),
        message: last_error.clone(),
    };
    let _ = app_handle.emit(crate::shared::EVENT_RAG_INDEX_ERROR, &index_event);
    let index_err = BackendError::new(error_codes::RAG_INDEX_ERROR, last_error)
        .with_context("RAG indexing pipeline failed".to_string());
    // Surface retryability so the frontend (now receiving `isRetryable`
    // via the preserved field) can offer a retry affordance for
    // transient failures — connection/timeout/DB-lock categories that
    // `RagError::is_transient()` already classifies.
    let index_err = if last_error_transient {
        index_err.retryable()
    } else {
        index_err
    };
    ApiResponse {
        success: false,
        data: None,
        error: Some(index_err),
    }
}

pub async fn get_file_chunks<'a>(req: GetFileChunksRequest<'a>) -> ApiResponse<Vec<ChunkRecord>> {
    if let Err(e) = validate_project_id(&req.project_id) {
        return rag_validation_error(e);
    }
    // Shared file-path length bound (the same constant the message
    // validation applies to stored RAG source paths, and the transport
    // schema enforces structurally). Applied at the boundary before the
    // project lookup, so an oversized input is rejected without touching
    // the filesystem or the database.
    if req.file_path.len() > MAX_FILE_PATH_LEN {
        return rag_validation_error(format!("File path exceeds {} bytes", MAX_FILE_PATH_LEN));
    }
    let store = req.state.inner();
    let s = store.read().await;
    let project = match s.get_project(&req.project_id).await {
        Ok(Some(p)) => p,
        Ok(None) => {
            return ApiResponse {
                success: false,
                data: None,
                error: Some(BackendError::new(
                    error_codes::RAG_NOT_FOUND,
                    "Project not found",
                )),
            }
        }
        Err(e) => {
            return ApiResponse {
                success: false,
                data: None,
                error: Some(
                    BackendError::new(error_codes::RAG_FETCH_ERROR, e.to_string())
                        .with_context("Failed to load RAG project for file chunks".to_string()),
                ),
            }
        }
    };
    // Validate and canonicalize the file path to ensure it stays within the
    // project boundary, but use the original relative path for the DB lookup —
    // the `files` table stores `relative_path` (e.g. "src/main.rs"), not the
    // canonical absolute path.
    if let Err(e) =
        validate_and_canonicalize_file_path(std::path::Path::new(&project.path), &req.file_path)
    {
        return rag_validation_error(format!("Invalid file path: {}", e));
    }
    // The store resolves the request by exact stored path first, then by
    // separator-normalized comparison. A normalized fallback match is by
    // construction the single row whose normalized path equals the request —
    // i.e. the row that produced this entry in the frontend file tree — so
    // serving its chunks is self-consistent even when the on-disk spelling
    // differs (flattened POSIX backslash names).
    match s.get_file_by_path(&req.project_id, &req.file_path).await {
        Ok(Some(file)) => {
            if let Some(file_id) = file.id {
                match s.get_file_chunks(file_id).await {
                    Ok(chunks) => ApiResponse {
                        success: true,
                        data: Some(chunks),
                        error: None,
                    },
                    Err(e) => ApiResponse {
                        success: false,
                        data: None,
                        error: Some(
                            BackendError::new(error_codes::RAG_FETCH_ERROR, e.to_string())
                                .with_context("Failed to load file chunks".to_string()),
                        ),
                    },
                }
            } else {
                ApiResponse {
                    success: true,
                    data: Some(vec![]),
                    error: None,
                }
            }
        }
        Ok(None) => ApiResponse {
            success: true,
            data: Some(vec![]),
            error: None,
        },
        Err(e) => ApiResponse {
            success: false,
            data: None,
            error: Some(
                BackendError::new(error_codes::RAG_FETCH_ERROR, e.to_string())
                    .with_context("Failed to look up file in RAG store".to_string()),
            ),
        },
    }
}

pub async fn list_files<'a>(req: ListFilesRequest<'a>) -> ApiResponse<Vec<FileRecord>> {
    if let Err(e) = validate_project_id(&req.project_id) {
        return rag_validation_error(e);
    }
    let store = req.state.inner();
    let s = store.read().await;
    match s.get_project_files(&req.project_id).await {
        Ok(files) => ApiResponse {
            success: true,
            data: Some(files),
            error: None,
        },
        Err(e) => ApiResponse {
            success: false,
            data: None,
            error: Some(
                BackendError::new(error_codes::RAG_FETCH_ERROR, e.to_string())
                    .with_context("Failed to list indexed files".to_string()),
            ),
        },
    }
}

pub async fn set_embedding_model<'a>(req: SetEmbeddingModelRequest<'a>) -> ApiResponse<bool> {
    if let Err(e) = validate_project_id(&req.project_id) {
        return rag_validation_error(e);
    }
    if !crate::validation::is_valid_model_name(&req.model_name) {
        return rag_validation_error(format!("Invalid model name: {:?}", req.model_name));
    }
    let store = req.state.inner();
    // A model change wipes every vector of the project's current space, so a
    // live indexing run must stop before the wipe: uncancelled, it would keep
    // committing the old model's vectors into the freshly reset index (its
    // writes pass the recorded-dimension check while the dimension reads as
    // unknown), leaving an index that disagrees with the project's model.
    // The run is therefore cancelled and its handle removed before the wipe
    // acquires the write lock. The cancelled run's in-flight per-file
    // transaction, if any, commits first (the wipe waits for the same lock)
    // and the wipe's purge then removes it; every transaction the run starts
    // afterwards rolls back at its first cancellation poll. An unchanged
    // model name wipes nothing and keeps the run alive, matching the no-op
    // that `update_embedding_model` performs below.
    let current_model = {
        let s = store.read().await;
        s.get_project(&req.project_id)
            .await
            .ok()
            .flatten()
            .map(|p| p.embedding_model)
    };
    // A failed pre-read surfaces through `update_embedding_model`'s own error
    // mapping below; without a known current model there is no wipe to
    // protect, so no cancellation happens on this path.
    if current_model.as_deref() != Some(req.model_name.as_str()) {
        take_and_cancel_index_handle(&req.project_id);
    }
    let s = store.write().await;
    match s
        .update_embedding_model(&req.project_id, &req.model_name)
        .await
    {
        Ok(reset) => {
            if reset {
                tracing::info!(
                    project_id = %req.project_id,
                    model = %req.model_name,
                    "Embedding model changed — index data wiped, reindex required"
                );
            }
            ApiResponse {
                success: true,
                data: Some(true),
                error: None,
            }
        }
        Err(e) => ApiResponse {
            success: false,
            data: None,
            error: Some(
                BackendError::new(error_codes::RAG_UPDATE_ERROR, e.to_string())
                    .with_context("Failed to update RAG embedding model".to_string()),
            ),
        },
    }
}

pub async fn assemble_context<'a>(
    req: AssembleContextRequest<'a>,
) -> ApiResponse<AssembledContext> {
    if let Err(e) = validate_assemble_context(
        &req.project_id,
        &req.query,
        req.top_k,
        req.threshold,
        req.max_chars,
    ) {
        return rag_validation_error(e);
    }
    let store = req.state.inner();
    let project = {
        let s = store.read().await;
        match s.get_project(&req.project_id).await {
            Ok(Some(p)) => p,
            Ok(None) => {
                return ApiResponse {
                    success: false,
                    data: None,
                    error: Some(BackendError::new(
                        error_codes::RAG_NOT_FOUND,
                        "Project not found",
                    )),
                }
            }
            Err(e) => {
                return ApiResponse {
                    success: false,
                    data: None,
                    error: Some(
                        BackendError::new(error_codes::RAG_FETCH_ERROR, e.to_string())
                            .with_context(
                                "Failed to load RAG project for context assembly".to_string(),
                            ),
                    ),
                }
            }
        }
    };
    let base_url_val = match req.base_url {
        Some(url) => match crate::ollama_url::parse_ollama_base_url(&url) {
            Ok(u) => u.to_string(),
            Err(e) => return rag_validation_error(e),
        },
        None => "http://localhost:11434".to_string(),
    };
    let results = match RagSearchEngine::search(
        store.clone(),
        &req.project_id,
        &req.query,
        &base_url_val,
        &project.embedding_model,
        req.top_k,
        req.threshold,
    )
    .await
    {
        Ok(r) => r,
        Err(e) => {
            let error = BackendError::new(error_codes::RAG_SEARCH_ERROR, e.to_string())
                .with_context("RAG context assembly search failed".to_string());
            return ApiResponse {
                success: false,
                data: None,
                error: Some(if e.is_transient() {
                    error.retryable()
                } else {
                    error
                }),
            };
        }
    };
    let assembled = context_assembler::assemble_context(&results, &project.path, req.max_chars);
    ApiResponse {
        success: true,
        data: Some(assembled),
        error: None,
    }
}

// Re-export sub‑modules for external use.
// `projects` is declared at the top of this file.
// The old placeholder shims (index.rs, model.rs, search.rs, stats.rs)
// have been removed; project CRUD lives in `projects.rs`.

#[cfg(test)]
mod tests {
    use super::{resolve_base_url, wait_retry_backoff};

    /// A cancellation that arrives during (or before) a retry-backoff wait
    /// must end the wait immediately instead of sleeping out the interval.
    #[tokio::test]
    async fn retry_backoff_returns_immediately_when_cancelled() {
        let token = tokio_util::sync::CancellationToken::new();
        // Cancel before waiting: the select must return through the
        // cancellation arm, never by elapsing the sleep.
        token.cancel();
        let start = std::time::Instant::now();
        wait_retry_backoff(&token, std::time::Duration::from_secs(10)).await;
        assert!(
            start.elapsed() < std::time::Duration::from_secs(10),
            "a cancelled backoff wait must return before the interval elapses"
        );
    }

    #[test]
    fn resolve_base_url_defaults_to_localhost() {
        assert_eq!(resolve_base_url(None).unwrap(), "http://localhost:11434/");
    }

    #[test]
    fn resolve_base_url_accepts_valid_private_url() {
        assert_eq!(
            resolve_base_url(Some("http://192.168.1.5:11434")).unwrap(),
            "http://192.168.1.5:11434/"
        );
    }

    #[test]
    fn resolve_base_url_rejects_public_ip() {
        assert!(resolve_base_url(Some("http://8.8.8.8:11434")).is_err());
    }

    #[test]
    fn resolve_base_url_rejects_credentials() {
        assert!(resolve_base_url(Some("http://user:pass@127.0.0.1:11434")).is_err());
    }

    #[test]
    fn resolve_base_url_strips_path() {
        // SSRF path injection must be stripped, not merely rejected.
        assert_eq!(
            resolve_base_url(Some("http://127.0.0.1:8080/internal-api/delete-user")).unwrap(),
            "http://127.0.0.1:8080/"
        );
    }

    #[test]
    fn resolve_base_url_rejects_non_http_scheme() {
        assert!(resolve_base_url(Some("file:///etc/passwd")).is_err());
    }
}
