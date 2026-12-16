//! Integration tests for the full RAG indexing pipeline.
//!
//! These tests exercise `index_project()` end-to-end with real async Tokio,
//! real filesystem I/O, and a real SQLite store. The only mock is at the
//! HTTP boundary: a mockito server standing in for Ollama's `/api/embed`.

use musaed_lib::rag::error::RagError;
use musaed_lib::rag::indexing::{index_project, IndexOptions};
use musaed_lib::rag::store::RagStore;
use musaed_lib::rag::types::ProjectStatus;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tempfile::TempDir;
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;

// ====================== HELPERS ======================

/// Create a mock Tauri `AppHandle` (MockRuntime — no real event loop, window,
/// or OS interaction). Works on test threads where Wry's event loop would
/// panic. `index_project` is generic over `R: Runtime` exactly to allow this.
fn mock_handle() -> tauri::AppHandle<tauri::test::MockRuntime> {
    let app = tauri::test::mock_app();
    app.handle().clone()
}

/// Open a fresh RagStore inside the given temp directory.
fn test_store(tmp: &TempDir) -> Arc<RwLock<RagStore>> {
    let db_path = tmp.path().join("rag_test.db");
    let store = RagStore::open(&db_path).expect("Failed to open test store");
    Arc::new(RwLock::new(store))
}

/// Create a project row in the store and return its generated ID.
async fn create_project(
    store: &Arc<RwLock<RagStore>>,
    name: &str,
    path: &str,
    model: &str,
    ignore_patterns: &[String],
) -> String {
    let s = store.write().await;
    s.create_project_with_params(name, path, model, ignore_patterns)
        .await
        .expect("Failed to create test project")
        .id
}

/// Spin up a mockito server that answers Ollama `POST /api/embed` calls.
/// The response body is generated per-request so the embeddings vector
/// length always matches the batch's input count.
async fn mock_embed_server(dimension: usize) -> (mockito::ServerGuard, mockito::Mock) {
    let mut server = mockito::Server::new_async().await;
    let mock = server
        .mock("POST", "/api/embed")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body_from_request(move |req| {
            let parsed: serde_json::Value = req
                .utf8_lossy_body()
                .ok()
                .and_then(|b| serde_json::from_str(&b).ok())
                .unwrap_or_else(|| serde_json::json!({"input": []}));
            let count = parsed["input"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(1)
                .max(1);
            let embeddings: Vec<Vec<f32>> = (0..count)
                .map(|i| {
                    let mut v = vec![0.0f32; dimension];
                    v[i % dimension] = 1.0;
                    v
                })
                .collect();
            serde_json::json!({"embeddings": embeddings})
                .to_string()
                .into_bytes()
        })
        .create_async()
        .await;
    (server, mock)
}

/// Embed mock that under-reports by one vector whenever a request carries
/// more than one input (the dimension probe sends exactly one), simulating
/// an Ollama (or proxy) response whose `embeddings` array is shorter than
/// its `input` array.
async fn mock_embed_server_under_reporting(
    dimension: usize,
) -> (mockito::ServerGuard, mockito::Mock) {
    let mut server = mockito::Server::new_async().await;
    let mock = server
        .mock("POST", "/api/embed")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body_from_request(move |req| {
            let parsed: serde_json::Value = req
                .utf8_lossy_body()
                .ok()
                .and_then(|b| serde_json::from_str(&b).ok())
                .unwrap_or_else(|| serde_json::json!({"input": []}));
            let count = parsed["input"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(1)
                .max(1);
            let returned = if count > 1 { count - 1 } else { count };
            let embeddings: Vec<Vec<f32>> = (0..returned)
                .map(|i| {
                    let mut v = vec![0.0f32; dimension];
                    v[i % dimension] = 1.0;
                    v
                })
                .collect();
            serde_json::json!({"embeddings": embeddings})
                .to_string()
                .into_bytes()
        })
        .create_async()
        .await;
    (server, mock)
}

/// Embed mock that over-reports by one vector whenever a request carries
/// more than one input (the dimension probe sends exactly one) — the
/// opposite direction of [`mock_embed_server_under_reporting`], which a
/// per-batch count check must reject just as firmly.
async fn mock_embed_server_over_reporting(
    dimension: usize,
) -> (mockito::ServerGuard, mockito::Mock) {
    let mut server = mockito::Server::new_async().await;
    let mock = server
        .mock("POST", "/api/embed")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body_from_request(move |req| {
            let parsed: serde_json::Value = req
                .utf8_lossy_body()
                .ok()
                .and_then(|b| serde_json::from_str(&b).ok())
                .unwrap_or_else(|| serde_json::json!({"input": []}));
            let count = parsed["input"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(1)
                .max(1);
            let returned = if count > 1 { count + 1 } else { count };
            let embeddings: Vec<Vec<f32>> = (0..returned)
                .map(|i| {
                    let mut v = vec![0.0f32; dimension];
                    v[i % dimension] = 1.0;
                    v
                })
                .collect();
            serde_json::json!({"embeddings": embeddings})
                .to_string()
                .into_bytes()
        })
        .create_async()
        .await;
    (server, mock)
}

/// Embed mock whose vector length depends on the batch size: single-input
/// requests (the dimension probe) return `probe_dimension`, multi-input
/// batches return `batch_dimension` — the shape a proxy switching models
/// mid-run produces.
async fn mock_embed_server_dimension_flip(
    probe_dimension: usize,
    batch_dimension: usize,
) -> (mockito::ServerGuard, mockito::Mock) {
    let mut server = mockito::Server::new_async().await;
    let mock = server
        .mock("POST", "/api/embed")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body_from_request(move |req| {
            let parsed: serde_json::Value = req
                .utf8_lossy_body()
                .ok()
                .and_then(|b| serde_json::from_str(&b).ok())
                .unwrap_or_else(|| serde_json::json!({"input": []}));
            let count = parsed["input"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(1)
                .max(1);
            let dim = if count > 1 {
                batch_dimension
            } else {
                probe_dimension
            };
            let embeddings: Vec<Vec<f32>> = (0..count)
                .map(|i| {
                    let mut v = vec![0.0f32; dim];
                    v[i % dim] = 1.0;
                    v
                })
                .collect();
            serde_json::json!({"embeddings": embeddings})
                .to_string()
                .into_bytes()
        })
        .create_async()
        .await;
    (server, mock)
}

/// Embed mock that returns the correct count of vectors but zero-length
/// ones — a broken-server shape that passes count and uniformity checks
/// and would corrupt the project's recorded dimension if persisted.
async fn mock_embed_server_zero_dimension() -> (mockito::ServerGuard, mockito::Mock) {
    let mut server = mockito::Server::new_async().await;
    let mock = server
        .mock("POST", "/api/embed")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body_from_request(move |req| {
            let parsed: serde_json::Value = req
                .utf8_lossy_body()
                .ok()
                .and_then(|b| serde_json::from_str(&b).ok())
                .unwrap_or_else(|| serde_json::json!({"input": []}));
            let count = parsed["input"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(1)
                .max(1);
            let embeddings: Vec<Vec<f32>> = (0..count).map(|_| Vec::new()).collect();
            serde_json::json!({"embeddings": embeddings})
                .to_string()
                .into_bytes()
        })
        .create_async()
        .await;
    (server, mock)
}

/// Request-counting variant of [`mock_embed_server`]; every `/api/embed`
/// call bumps the returned counter, letting tests assert exactly how many
/// embedding round-trips a pipeline run performed.
async fn mock_embed_server_counting(
    dimension: usize,
    counter: Arc<std::sync::atomic::AtomicUsize>,
) -> (mockito::ServerGuard, mockito::Mock) {
    let mut server = mockito::Server::new_async().await;
    let mock = server
        .mock("POST", "/api/embed")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body_from_request(move |req| {
            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let parsed: serde_json::Value = req
                .utf8_lossy_body()
                .ok()
                .and_then(|b| serde_json::from_str(&b).ok())
                .unwrap_or_else(|| serde_json::json!({"input": []}));
            let count = parsed["input"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(1)
                .max(1);
            let embeddings: Vec<Vec<f32>> = (0..count)
                .map(|i| {
                    let mut v = vec![0.0f32; dimension];
                    v[i % dimension] = 1.0;
                    v
                })
                .collect();
            serde_json::json!({"embeddings": embeddings})
                .to_string()
                .into_bytes()
        })
        .create_async()
        .await;
    (server, mock)
}

fn mock_url(server: &mockito::ServerGuard) -> String {
    server.url().trim_end_matches('/').to_string()
}

/// Write `count` small text files into `dir`; returns their file names.
fn create_text_files(dir: &Path, count: usize, prefix: &str) {
    for i in 0..count {
        let name = format!("{prefix}_{i:04}.txt");
        let content = format!(
            "Document {i} about various topics.\n\
             This is the main content paragraph for testing.\n\
             A third line for good measure.\n"
        );
        std::fs::write(dir.join(&name), content).expect("Failed to write test file");
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_pipeline(
    store: &Arc<RwLock<RagStore>>,
    project_id: &str,
    project_path: &str,
    model: &str,
    base_url: &str,
    force: bool,
    ignore_patterns: &[String],
    cancel_token: Arc<CancellationToken>,
) -> Result<(), RagError> {
    index_project(
        store.clone(),
        IndexOptions {
            project_id,
            project_path,
            embedding_model: model,
            base_url,
            ignore_patterns,
            force,
        },
        cancel_token,
        mock_handle(),
    )
    .await
}

async fn project_status(store: &Arc<RwLock<RagStore>>, project_id: &str) -> ProjectStatus {
    store
        .read()
        .await
        .get_project(project_id)
        .await
        .unwrap()
        .expect("project should exist")
        .status
}

// ==================== 1. SMALL PROJECT ====================

#[tokio::test]
async fn test_index_small_project_success() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "small", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 5, "doc");

    let (server, _mock) = mock_embed_server(768).await;
    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;

    assert!(result.is_ok(), "indexing failed: {:?}", result.err());
    assert_eq!(project_status(&store, &proj_id).await, ProjectStatus::Ready);

    let s = store.read().await;
    let files = s.get_project_files(&proj_id).await.unwrap();
    assert_eq!(files.len(), 5, "all 5 files must be indexed");

    for file in &files {
        let chunks = s.get_file_chunks(file.id.unwrap()).await.unwrap();
        assert!(
            !chunks.is_empty(),
            "{} produced no chunks",
            file.relative_path
        );
    }

    let stats = s.get_project_stats(&proj_id).await.unwrap();
    assert_eq!(stats.file_count, 5);
    assert!(stats.chunk_count >= 5);
    assert_eq!(stats.embedding_dimension, 768);

    // Searchable: unit vector at index 0 matches first mock embedding exactly.
    let mut query = vec![0.0f32; 768];
    query[0] = 1.0;
    let results = s.search_similar(&proj_id, &query, 10, 0.0).await.unwrap();
    assert!(!results.is_empty(), "indexed content must be searchable");
}

// ==================== 2. LARGE PROJECT ====================

#[tokio::test]
async fn test_index_large_project() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "large", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 1002, "file");

    let (server, _mock) = mock_embed_server(768).await;
    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;

    assert!(
        result.is_ok(),
        "indexing 1002 files must not panic/OOM: {:?}",
        result.err()
    );
    assert_eq!(project_status(&store, &proj_id).await, ProjectStatus::Ready);

    let s = store.read().await;
    let stats = s.get_project_stats(&proj_id).await.unwrap();
    assert_eq!(stats.file_count, 1002);
    assert!(
        stats.chunk_count >= 1002,
        "expected at least one chunk per file, got {}",
        stats.chunk_count
    );
}

// ==================== 3. CANCEL MID-PIPELINE ====================

#[tokio::test]
async fn test_cancel_indexing_mid_pipeline() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "cancel", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 150, "target");

    // Slow mock: 100ms per request keeps the embed phase alive well past
    // the 500ms cancel deadline (150 chunks → 3 batches ≈ 300ms, plus
    // discover/diff/chunk time).
    let mut server = mockito::Server::new_async().await;
    let _mock = server
        .mock("POST", "/api/embed")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body_from_request(|req| {
            std::thread::sleep(Duration::from_millis(100));
            let parsed: serde_json::Value = req
                .utf8_lossy_body()
                .ok()
                .and_then(|b| serde_json::from_str(&b).ok())
                .unwrap_or_else(|| serde_json::json!({"input": []}));
            let count = parsed["input"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(1)
                .max(1);
            let embeddings: Vec<Vec<f32>> = (0..count)
                .map(|i| {
                    let mut v = vec![0.0f32; 768];
                    v[i % 768] = 1.0;
                    v
                })
                .collect();
            serde_json::json!({"embeddings": embeddings})
                .to_string()
                .into_bytes()
        })
        .create_async()
        .await;

    let cancel = Arc::new(CancellationToken::new());
    let cancel_clone = cancel.clone();
    let cancel_task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        cancel_clone.cancel();
    });

    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server),
        false,
        &[],
        cancel,
    )
    .await;
    cancel_task.await.unwrap();

    let status = project_status(&store, &proj_id).await;
    assert_ne!(
        status,
        ProjectStatus::Indexing,
        "project must not be stuck in Indexing after cancel"
    );
    if result.is_err() {
        assert_eq!(
            status,
            ProjectStatus::Error,
            "cancelled run must leave status Error, got {status:?}"
        );
    }
}

// ==================== 4. INCREMENTAL REINDEX ====================

#[tokio::test]
async fn test_reindex_after_file_changes() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "incr", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 10, "doc");

    let counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (server, _mock) = mock_embed_server_counting(768, counter.clone()).await;
    let base_url = mock_url(&server);

    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &base_url,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("first index must succeed");

    let before: std::collections::HashMap<String, String> = {
        store
            .read()
            .await
            .get_project_files(&proj_id)
            .await
            .unwrap()
            .into_iter()
            .map(|f| (f.relative_path, f.file_hash))
            .collect()
    };
    assert_eq!(before.len(), 10);
    let hits_before = counter.load(std::sync::atomic::Ordering::SeqCst);

    // Rewrite 3 files so their content hashes change.
    for name in ["doc_0000.txt", "doc_0003.txt", "doc_0007.txt"] {
        std::fs::write(
            tmp.path().join(name),
            format!("UPDATED content for {name}\nThis file was modified after indexing.\n"),
        )
        .unwrap();
    }

    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &base_url,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("incremental reindex must succeed");

    assert_eq!(project_status(&store, &proj_id).await, ProjectStatus::Ready);

    let after: std::collections::HashMap<String, String> = {
        store
            .read()
            .await
            .get_project_files(&proj_id)
            .await
            .unwrap()
            .into_iter()
            .map(|f| (f.relative_path, f.file_hash))
            .collect()
    };

    let changed: Vec<_> = after
        .iter()
        .filter(|(path, hash)| before.get(*path) != Some(hash))
        .map(|(p, _)| p.clone())
        .collect();
    assert_eq!(
        changed.len(),
        3,
        "only the 3 modified files must be re-indexed, got: {changed:?}"
    );

    // detect_dimension always fires; the re-run embeds exactly the 3 changed
    // files (1 chunk each) in one batch → exactly 2 extra HTTP calls.
    let hits_after = counter.load(std::sync::atomic::Ordering::SeqCst);
    assert_eq!(
        hits_after - hits_before,
        2,
        "reindex must embed only changed files"
    );
}

// ==================== 5. SWITCH EMBEDDING MODEL ====================

#[tokio::test]
async fn test_switch_embedding_model() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "switch", &path_str, "model-a", &[]).await;
    create_text_files(tmp.path(), 5, "m");

    // First index against model A (384-dim).
    let (server_a, _mock_a) = mock_embed_server(384).await;
    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "model-a",
        &mock_url(&server_a),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("index with model A must succeed");

    {
        let s = store.read().await;
        let dim = s.get_embedding_dimension(&proj_id).await.unwrap();
        assert_eq!(dim, 384, "dimension must reflect model A");
    }

    // Switch model in the DB, then force-reindex against model B (512-dim).
    {
        let s = store.write().await;
        s.update_embedding_model(&proj_id, "model-b").await.unwrap();
    }

    // The wipe resets the recorded dimension to unknown (0): the old value
    // belonged to model A's vector space, and the store treats the recorded
    // dimension as authoritative for shape validation.
    let dimension = store
        .read()
        .await
        .get_embedding_dimension(&proj_id)
        .await
        .unwrap();
    assert_eq!(
        dimension, 0,
        "switching models must reset the recorded embedding dimension"
    );

    let (server_b, _mock_b) = mock_embed_server(512).await;
    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "model-b",
        &mock_url(&server_b),
        true,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("reindex with model B must succeed");

    let s = store.read().await;
    let project = s.get_project(&proj_id).await.unwrap().unwrap();
    assert_eq!(project.embedding_model, "model-b");
    assert_eq!(project.status, ProjectStatus::Ready);
    let dim = s.get_embedding_dimension(&proj_id).await.unwrap();
    assert_eq!(dim, 512, "dimension must reflect model B after reindex");
}

// ==================== 6. IGNORE PATTERNS ====================

#[tokio::test]
async fn test_index_with_ignore_patterns() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let ignore = vec!["*.log".to_string(), "drafts/**".to_string()];
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "ign", &path_str, "test-model", &ignore).await;

    // Indexable files (2).
    create_text_files(tmp.path(), 2, "keep");
    // Files excluded by user-supplied ignore patterns.
    std::fs::create_dir_all(tmp.path().join("drafts")).unwrap();
    std::fs::write(tmp.path().join("drafts/notes.txt"), "draft\n").unwrap();
    std::fs::write(tmp.path().join("run.log"), "log line\n").unwrap();
    // Files excluded by built-in ALWAYS_IGNORE (.pem, node_modules).
    std::fs::create_dir_all(tmp.path().join("node_modules/pkg")).unwrap();
    std::fs::write(tmp.path().join("node_modules/pkg/index.js"), "x=1\n").unwrap();
    std::fs::write(tmp.path().join("secret.pem"), "PEM DATA\n").unwrap();

    let (server, _mock) = mock_embed_server(768).await;
    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server),
        false,
        &ignore,
        Arc::new(CancellationToken::new()),
    )
    .await;

    assert!(result.is_ok(), "indexing failed: {:?}", result.err());
    assert_eq!(project_status(&store, &proj_id).await, ProjectStatus::Ready);

    let s = store.read().await;
    let files = s.get_project_files(&proj_id).await.unwrap();
    let paths: Vec<&str> = files.iter().map(|f| f.relative_path.as_str()).collect();

    assert_eq!(
        files.len(),
        2,
        "only the 2 keep files may be indexed, got {paths:?}"
    );
    assert!(paths.iter().all(|p| p.starts_with("keep_")));
    assert!(!paths.iter().any(|p| p.ends_with(".log")));
    assert!(!paths.iter().any(|p| p.contains("drafts")));
    assert!(!paths.iter().any(|p| p.contains("node_modules")));
    assert!(!paths.iter().any(|p| p.ends_with(".pem")));
}

// ==================== 7. EMBED SERVER UNREACHABLE ====================

/// When no Ollama server answers the embed endpoint, the pipeline must fail
/// with an error and leave the project in `Error` status (not stuck in
/// `Indexing` forever).
#[tokio::test]
async fn test_embed_server_down_marks_project_error() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "down", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 2, "doc");

    // Bind-then-drop to get a port nothing listens on.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let dead_url = format!("http://127.0.0.1:{port}");

    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &dead_url,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;

    assert!(result.is_err(), "pipeline must fail when Ollama is down");
    assert_eq!(
        project_status(&store, &proj_id).await,
        ProjectStatus::Error,
        "failed indexing must mark the project as Error, not leave it Indexing"
    );
}

// ==================== 8. CONCURRENT DUPLICATE INDEXING ====================

/// Two overlapping `index_project` runs on the same project must both drive
/// to completion without panicking, deadlocking, or leaving the store in an
/// inconsistent state. The service layer normally de-dupes via
/// `RAG_INDEX_ABORT_HANDLES`; this pins the pipeline-level behavior when that
/// gate is bypassed.
#[tokio::test]
async fn test_concurrent_duplicate_indexing_completes_consistently() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "dup", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 5, "doc");

    let counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (server, _mock) = mock_embed_server_counting(768, counter.clone()).await;
    let url = mock_url(&server);

    let first = tokio::spawn({
        let store = store.clone();
        let proj_id = proj_id.clone();
        let path_str = path_str.clone();
        let url = url.clone();
        async move {
            run_pipeline(
                &store,
                &proj_id,
                &path_str,
                "test-model",
                &url,
                false,
                &[],
                Arc::new(CancellationToken::new()),
            )
            .await
        }
    });

    let second = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &url,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;

    let first = first.await.expect("concurrent run must not panic");

    assert!(
        first.is_ok() || second.is_ok(),
        "at least one run must succeed (first: {first:?}, second: {second:?})"
    );
    assert_eq!(
        project_status(&store, &proj_id).await,
        ProjectStatus::Ready,
        "a surviving successful run must leave the project Ready"
    );
}

// ==================== 6. COMPLETION EVENT ====================

#[tokio::test]
async fn test_index_emits_index_complete_event() {
    use tauri::Listener;

    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "complete", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 3, "doc");

    let (server, _mock) = mock_embed_server(768).await;

    let app = tauri::test::mock_app();
    let handle = app.handle().clone();
    let (tx, rx) = std::sync::mpsc::channel::<serde_json::Value>();
    handle.listen_any("rag-index-complete", move |event| {
        let _ = tx.send(serde_json::from_str(event.payload()).unwrap());
    });

    let result = index_project(
        store.clone(),
        IndexOptions {
            project_id: &proj_id,
            project_path: &path_str,
            embedding_model: "test-model",
            base_url: &mock_url(&server),
            ignore_patterns: &[],
            force: false,
        },
        Arc::new(CancellationToken::new()),
        handle.clone(),
    )
    .await;
    assert!(result.is_ok(), "indexing failed: {:?}", result.err());

    let payload = rx
        .recv_timeout(Duration::from_secs(2))
        .expect("rag-index-complete event must be emitted");
    assert_eq!(payload["projectId"], proj_id);
    assert_eq!(payload["fileCount"], 3);
    assert!(payload["chunkCount"].as_u64().unwrap() >= 3);
    assert!(payload["indexedAt"].is_string());

    // U1/U2: the completion event carries the per-run summary.
    let summary = &payload["summary"];
    assert_eq!(summary["filesAdded"].as_u64(), Some(3));
    assert_eq!(summary["filesModified"].as_u64(), Some(0));
    assert_eq!(summary["filesDeleted"].as_u64(), Some(0));
    assert_eq!(summary["filesUnchanged"].as_u64(), Some(0));
    assert_eq!(summary["skippedReadFailed"].as_u64(), Some(0));
    assert_eq!(summary["skippedNonUtf8"].as_u64(), Some(0));
}

// ==================== 6b. COMPLETION SUMMARY ON REINDEX ====================

#[tokio::test]
async fn test_index_complete_summary_reports_reindex_diff() {
    use tauri::Listener;

    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "summary", &path_str, "test-model", &[]).await;

    // 3 text files + 1 invalid-UTF-8 file (passes the null-byte binary
    // check at discovery, so it reaches the chunk phase and is skipped there).
    create_text_files(tmp.path(), 3, "doc");
    std::fs::write(tmp.path().join("broken.txt"), vec![0xffu8; 64]).expect("write non-utf8 file");

    let (server, _mock) = mock_embed_server(768).await;
    let url = mock_url(&server);

    let app = tauri::test::mock_app();
    let handle = app.handle().clone();
    let (tx, rx) = std::sync::mpsc::channel::<serde_json::Value>();
    handle.listen_any("rag-index-complete", move |event| {
        let _ = tx.send(serde_json::from_str(event.payload()).unwrap());
    });

    let run = |handle: &tauri::AppHandle<tauri::test::MockRuntime>, force: bool| {
        let store = store.clone();
        let proj_id = proj_id.clone();
        let path_str = path_str.clone();
        let url = url.clone();
        let handle = handle.clone();
        async move {
            index_project(
                store,
                IndexOptions {
                    project_id: &proj_id,
                    project_path: &path_str,
                    embedding_model: "test-model",
                    base_url: &url,
                    ignore_patterns: &[],
                    force,
                },
                Arc::new(CancellationToken::new()),
                handle,
            )
            .await
        }
    };

    // First run: 4 files fresh (binary counted as added, then skipped at chunk time).
    let result = run(&handle, false).await;
    assert!(result.is_ok(), "first run failed: {:?}", result.err());
    let first = rx.recv_timeout(Duration::from_secs(2)).unwrap();
    assert_eq!(first["summary"]["filesAdded"].as_u64(), Some(4));
    assert_eq!(first["summary"]["skippedNonUtf8"].as_u64(), Some(1));

    // Mutate: modify doc_0000, delete doc_0001, add doc_new.
    std::fs::write(tmp.path().join("doc_0000.txt"), "changed content\n").unwrap();
    std::fs::remove_file(tmp.path().join("doc_0001.txt")).unwrap();
    std::fs::write(tmp.path().join("doc_new.txt"), "fresh file content\n").unwrap();

    let result = run(&handle, false).await;
    assert!(result.is_ok(), "second run failed: {:?}", result.err());
    let second = rx.recv_timeout(Duration::from_secs(2)).unwrap();
    let s = &second["summary"];
    // doc_new + blob.bin (never persisted, re-candidates every run).
    assert_eq!(s["filesAdded"].as_u64(), Some(2));
    assert_eq!(s["filesModified"].as_u64(), Some(1));
    assert_eq!(s["filesDeleted"].as_u64(), Some(1));
    assert_eq!(s["filesUnchanged"].as_u64(), Some(1));
    assert_eq!(s["skippedNonUtf8"].as_u64(), Some(1));
}

// ==================== 7. MODEL CHANGE RESETS INDEX ====================

#[tokio::test]
async fn test_embedding_model_change_wipes_index() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "model-change", &path_str, "model-a", &[]).await;
    create_text_files(tmp.path(), 3, "doc");

    let (server, _mock) = mock_embed_server(768).await;
    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "model-a",
        &mock_url(&server),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;
    assert!(result.is_ok(), "indexing failed: {:?}", result.err());

    let s = store.read().await;
    assert!(s.get_project_stats(&proj_id).await.unwrap().chunk_count > 0);
    drop(s);

    // Same model → no reset
    let reset = store
        .read()
        .await
        .update_embedding_model(&proj_id, "model-a")
        .await
        .unwrap();
    assert!(!reset, "same model must not wipe the index");
    {
        let s = store.read().await;
        assert!(s.get_project_stats(&proj_id).await.unwrap().chunk_count > 0);
    }

    // Different model → vectors are incompatible; index must be wiped
    let reset = store
        .read()
        .await
        .update_embedding_model(&proj_id, "model-b")
        .await
        .unwrap();
    assert!(reset, "model change must trigger an index reset");

    let s = store.read().await;
    let project = s.get_project(&proj_id).await.unwrap().unwrap();
    assert_eq!(project.embedding_model, "model-b");
    assert_eq!(project.status, ProjectStatus::Idle);
    assert_eq!(project.chunk_count, 0);
    assert_eq!(project.file_count, 0);
    assert!(project.indexed_at.is_none());
    assert!(s.get_project_files(&proj_id).await.unwrap().is_empty());

    // Zero orphan vectors left behind
    let stats = s.get_project_stats(&proj_id).await.unwrap();
    assert_eq!(stats.chunk_count, 0);
}

// ==================== ERROR PATHS (Testing §4 gap 5) ====================

#[tokio::test]
async fn test_index_skips_non_utf8_file_and_succeeds() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "binary-mix", &path_str, "test-model", &[]).await;

    // One valid text file + one binary (invalid UTF-8) file.
    create_text_files(tmp.path(), 3, "ok");
    std::fs::write(
        tmp.path().join("blob.bin"),
        [0xffu8, 0xfe, 0x00, 0xf0, 0x9f],
    )
    .expect("write binary");

    let (server, _mock) = mock_embed_server(768).await;
    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;

    assert!(
        result.is_ok(),
        "binary file must not fail indexing: {:?}",
        result.err()
    );
    assert_eq!(project_status(&store, &proj_id).await, ProjectStatus::Ready);
}

#[tokio::test]
async fn test_index_skips_oversized_file_and_succeeds() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "oversize-mix", &path_str, "test-model", &[]).await;

    // One well-formed file + one file exceeding the 1 MiB skip threshold in
    // ignore.rs (MAX_FILE_SIZE).
    create_text_files(tmp.path(), 2, "ok");
    let big = "x".repeat(2 * 1024 * 1024);
    std::fs::write(tmp.path().join("huge.txt"), big).expect("write oversized");

    let (server, _mock) = mock_embed_server(768).await;
    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;

    assert!(
        result.is_ok(),
        "oversized file must not fail indexing: {:?}",
        result.err()
    );
    assert_eq!(project_status(&store, &proj_id).await, ProjectStatus::Ready);

    // Only the two small files were indexed; the >1 MiB file was skipped.
    let s = store.read().await;
    let files = s.get_project_files(&proj_id).await.unwrap();
    assert_eq!(
        files.len(),
        2,
        "expected 2 indexed files, got {:?}",
        files.len()
    );
}

#[tokio::test]
async fn test_embed_server_http_500_marks_project_error() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "embed500", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 2, "doc");

    // /api/embed answers with HTTP 500 for every request.
    let mut server = mockito::Server::new_async().await;
    let _mock = server
        .mock("POST", "/api/embed")
        .with_status(500)
        .with_body(r#"{"error":"model unavailable"}"#)
        .create_async()
        .await;

    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;

    assert!(result.is_err(), "embed 500 must fail indexing");
    assert_eq!(project_status(&store, &proj_id).await, ProjectStatus::Error);
}

// ==================== 15. PATH CANONICALIZATION ====================

/// End-to-end path contract: the walker stores '/'-separated relative paths
/// and a chunk lookup that rebuilds the path with '/' (the way the frontend
/// file browser does) must resolve the file and return its chunks.
#[tokio::test]
async fn test_file_chunk_lookup_round_trips_forward_slash_paths() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "paths", &path_str, "test-model", &[]).await;

    std::fs::create_dir_all(tmp.path().join("src/deep")).unwrap();
    std::fs::write(
        tmp.path().join("src/deep/lib.rs"),
        "pub fn deep() {\n    let value = 1;\n    let _ = value;\n}\n",
    )
    .unwrap();
    std::fs::write(tmp.path().join("README.md"), "# Title\n\nSome prose.\n").unwrap();

    let (server, _mock) = mock_embed_server(768).await;
    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;
    assert!(result.is_ok(), "indexing failed: {:?}", result.err());

    let s = store.read().await;
    let files = s.get_project_files(&proj_id).await.unwrap();
    let stored_paths: Vec<&str> = files.iter().map(|f| f.relative_path.as_str()).collect();
    assert!(
        stored_paths.contains(&"src/deep/lib.rs") && stored_paths.contains(&"README.md"),
        "stored paths must be '/'-separated and complete: {stored_paths:?}"
    );
    assert!(
        files.iter().all(|f| !f.relative_path.contains('\\')),
        "backslash must not leak into stored paths: {stored_paths:?}"
    );

    // Rebuild the lookup path the way the frontend does (components joined
    // with '/') and fetch the file's chunks through the store API.
    let file = s
        .get_file_by_path(&proj_id, "src/deep/lib.rs")
        .await
        .unwrap()
        .expect("forward-slash lookup must find the indexed file");
    let chunks = s.get_file_chunks(file.id.unwrap()).await.unwrap();
    assert!(
        !chunks.is_empty(),
        "lookup by rebuilt path must return the file's chunks"
    );
}

// ==================== 16. ATOMIC PER-FILE STORE ====================

/// A storage failure while replacing a file's index must not leave the file
/// row carrying the new content hash with stale or missing chunks: the whole
/// per-file unit (hash write, old-chunk delete, new-chunk insert) rolls back,
/// the failed run surfaces as an error, and the next run re-processes the
/// file because its stored hash still differs from disk.
#[tokio::test]
async fn test_store_failure_keeps_old_hash_and_next_run_reprocesses_file() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "atomic", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 2, "doc");

    let counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (server, _mock) = mock_embed_server_counting(768, counter.clone()).await;
    let url = mock_url(&server);
    let cancel = Arc::new(CancellationToken::new());

    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &url,
        false,
        &[],
        cancel.clone(),
    )
    .await
    .expect("initial index must succeed");

    // Snapshot the tracked state of the file we will mutate.
    let target = "doc_0000.txt";
    let (old_hash, old_chunk_contents) = {
        let s = store.read().await;
        let file = s
            .get_file_by_path(&proj_id, target)
            .await
            .unwrap()
            .expect("file must be tracked after the first run");
        let contents = s
            .get_file_chunks(file.id.unwrap())
            .await
            .unwrap()
            .into_iter()
            .map(|c| c.content)
            .collect::<Vec<_>>();
        assert!(!contents.is_empty());
        (file.file_hash, contents)
    };

    // Modify the file so the next diff marks it for re-indexing.
    std::fs::write(
        tmp.path().join(target),
        "REPLACED body for the atomic-store test.\nSecond line of the new body.\n",
    )
    .unwrap();

    // Block chunk deletions at the SQL level: the trigger aborts every
    // DELETE on chunks, so the store phase fails for the modified file.
    {
        let s = store.write().await;
        let conn = s.write_conn().await;
        conn.execute_batch(
            "CREATE TRIGGER block_chunk_deletes BEFORE DELETE ON chunks BEGIN
                 SELECT RAISE(ABORT, 'chunk deletion blocked');
             END;",
        )
        .unwrap();
    }

    let failed = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &url,
        false,
        &[],
        cancel.clone(),
    )
    .await;
    assert!(failed.is_err(), "blocked chunk deletion must fail the run");
    assert_eq!(
        project_status(&store, &proj_id).await,
        ProjectStatus::Error,
        "the failed run must surface as a project error"
    );

    // The file kept its PREVIOUS index state: old hash and old chunks. A
    // run that persisted the new hash before failing here would make every
    // future non-forced run skip this file with stale chunks forever.
    {
        let s = store.read().await;
        let file = s
            .get_file_by_path(&proj_id, target)
            .await
            .unwrap()
            .expect("file must remain tracked after the failed run");
        assert_eq!(
            file.file_hash, old_hash,
            "the hash write must roll back with the failed delete"
        );
        let contents = s
            .get_file_chunks(file.id.unwrap())
            .await
            .unwrap()
            .into_iter()
            .map(|c| c.content)
            .collect::<Vec<_>>();
        assert_eq!(
            contents, old_chunk_contents,
            "old chunks must survive a failed replacement"
        );
    }
    let embeds_after_failed_run = counter.load(std::sync::atomic::Ordering::SeqCst);

    // Remove the blocker: the retry re-processes the file (its stored hash
    // still differs from disk) and lands the new content.
    {
        let s = store.write().await;
        let conn = s.write_conn().await;
        conn.execute_batch("DROP TRIGGER block_chunk_deletes;")
            .unwrap();
    }

    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &url,
        false,
        &[],
        cancel.clone(),
    )
    .await
    .expect("retry run must succeed");
    assert_eq!(project_status(&store, &proj_id).await, ProjectStatus::Ready);

    {
        let s = store.read().await;
        let file = s
            .get_file_by_path(&proj_id, target)
            .await
            .unwrap()
            .expect("file must remain tracked after the retry");
        assert_ne!(
            file.file_hash, old_hash,
            "the retry must store the new content hash"
        );
        let contents = s
            .get_file_chunks(file.id.unwrap())
            .await
            .unwrap()
            .into_iter()
            .map(|c| c.content)
            .collect::<Vec<_>>();
        assert!(
            contents.iter().any(|c| c.contains("REPLACED body")),
            "the retry must store the new chunk content, got: {contents:?}"
        );
    }
    let embeds_after_retry = counter.load(std::sync::atomic::Ordering::SeqCst);
    assert!(
        embeds_after_retry > embeds_after_failed_run,
        "the retry must re-embed the failed file"
    );
}

/// An embed response that returns fewer vectors than inputs must abort the
/// run BEFORE any file state is written: committing a new content hash over
/// chunks without vectors would leave them unsearchable while appearing
/// up-to-date to the next pass. The failure is classified as a transient
/// embedding failure so the indexing service's in-run retry re-embeds
/// automatically instead of demanding a manual re-index.
#[tokio::test]
async fn test_under_reported_embed_batch_aborts_run_before_storing() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "short-embed", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 3, "doc");

    let (server, _mock) = mock_embed_server_under_reporting(768).await;

    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;

    let err = result.expect_err("an under-reporting embedder must fail the run");
    assert!(
        err.is_transient(),
        "a short embed pool is an embedder fault and must be retryable: {err}"
    );
    assert!(
        matches!(err, RagError::EmbedFailed(_)),
        "expected the embedding-failure classification, got: {err}"
    );
    assert_eq!(
        project_status(&store, &proj_id).await,
        ProjectStatus::Error,
        "the failed run must surface as a project error"
    );

    // Nothing was stored: no file rows, no chunks, no partial commits.
    let s = store.read().await;
    let files = s.get_project_files(&proj_id).await.unwrap();
    assert!(
        files.is_empty(),
        "a misaligned embed pool must not commit any file: {files:?}"
    );
    let stats = s.get_project_stats(&proj_id).await.unwrap();
    assert_eq!(stats.chunk_count, 0, "no chunks may be committed");
}

/// The over-reporting direction is rejected with the same guarantees: a
/// batch returning more vectors than inputs fails the run as a transient
/// embedding error before any file state is written.
#[tokio::test]
async fn test_over_reported_embed_batch_aborts_run_before_storing() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "long-embed", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 3, "doc");

    let (server, _mock) = mock_embed_server_over_reporting(768).await;

    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;

    let err = result.expect_err("an over-reporting embedder must fail the run");
    assert!(
        err.is_transient(),
        "a misaligned embed batch is an embedder fault and must be retryable: {err}"
    );
    assert!(
        matches!(err, RagError::EmbedFailed(_)),
        "expected the embedding-failure classification, got: {err}"
    );
    assert_eq!(
        project_status(&store, &proj_id).await,
        ProjectStatus::Error,
        "the failed run must surface as a project error"
    );

    // Nothing was stored.
    let s = store.read().await;
    let files = s.get_project_files(&proj_id).await.unwrap();
    assert!(
        files.is_empty(),
        "a misaligned embed pool must not commit any file: {files:?}"
    );
    let stats = s.get_project_stats(&proj_id).await.unwrap();
    assert_eq!(stats.chunk_count, 0, "no chunks may be committed");
}

/// A model whose vectors are wider than the vector column is incompatible
/// and must be rejected immediately after dimension detection — before the
/// corpus is embedded and before the incompatible dimension is persisted —
/// with a permanent, actionable error.
#[tokio::test]
async fn test_oversized_embedding_model_fails_fast_before_embedding_corpus() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "wide", &path_str, "wide-model", &[]).await;
    create_text_files(tmp.path(), 3, "doc");

    let counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (server, _mock) = mock_embed_server_counting(2000, counter.clone()).await;

    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "wide-model",
        &mock_url(&server),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;

    let err = result.expect_err("a model wider than the vector column must fail the run");
    assert!(
        !err.is_transient(),
        "the model's output dimension cannot change on retry: {err}"
    );
    let message = err.to_string();
    assert!(
        message.contains("2000") && message.contains("1024"),
        "the error must name the model's dimension and the supported limit: {message}"
    );
    assert_eq!(
        project_status(&store, &proj_id).await,
        ProjectStatus::Error,
        "the failed run must surface as a project error"
    );

    // Fail-fast: only the dimension probe reached the server; the corpus
    // was never embedded.
    let probes = counter.load(std::sync::atomic::Ordering::SeqCst);
    assert_eq!(
        probes, 1,
        "the run must abort after detection, before embedding the corpus"
    );

    // The incompatible dimension was not persisted over the project's own.
    let s = store.read().await;
    let dimension = s.get_embedding_dimension(&proj_id).await.unwrap();
    assert_ne!(
        dimension, 2000,
        "an incompatible dimension must not be recorded on the project"
    );
    assert!(
        s.get_project_files(&proj_id).await.unwrap().is_empty(),
        "nothing may be stored for an incompatible model"
    );
}

/// A batch returning the right count but vectors of the wrong length — the
/// signature of a proxy switching models mid-run — is an embedder fault: the
/// run fails as a transient embedding error before any file state is written.
#[tokio::test]
async fn test_mid_run_dimension_flip_aborts_run_before_storing() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "flip", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 3, "doc");

    let (server, _mock) = mock_embed_server_dimension_flip(768, 512).await;

    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;

    let err = result.expect_err("a mid-run dimension flip must fail the run");
    assert!(
        err.is_transient(),
        "a dimension flip is an embedder fault and must be retryable: {err}"
    );
    assert!(
        matches!(err, RagError::EmbedFailed(_)),
        "expected the embedding-failure classification, got: {err}"
    );
    assert_eq!(
        project_status(&store, &proj_id).await,
        ProjectStatus::Error,
        "the failed run must surface as a project error"
    );

    let s = store.read().await;
    let files = s.get_project_files(&proj_id).await.unwrap();
    assert!(
        files.is_empty(),
        "a dimension-flipped pool must not commit any file: {files:?}"
    );
}

/// A broken server answering with zero-length vectors must fail the run as
/// a transient embedding error, and must NOT persist the zero dimension
/// over the project's recorded one — a persisted 0 would disable the
/// recorded-dimension checks on every later write and let a corpus of
/// zero-padded vectors commit under new hashes.
#[tokio::test]
async fn test_zero_dimension_embeddings_fail_run_and_preserve_recorded_dimension() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "zerodim", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 3, "doc");

    let (server, _mock) = mock_embed_server_zero_dimension().await;

    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;

    let err = result.expect_err("a zero-dimension embedder must fail the run");
    assert!(
        err.is_transient(),
        "a zero-dimension response is a broken-server fault and must be retryable: {err}"
    );
    assert_eq!(
        project_status(&store, &proj_id).await,
        ProjectStatus::Error,
        "the failed run must surface as a project error"
    );

    let s = store.read().await;
    let dimension = s.get_embedding_dimension(&proj_id).await.unwrap();
    assert_eq!(
        dimension, 768,
        "the project's recorded dimension must not be overwritten with 0"
    );
    let files = s.get_project_files(&proj_id).await.unwrap();
    assert!(
        files.is_empty(),
        "a zero-dimension pool must not commit any file: {files:?}"
    );
}

/// Without a prior probe (no known dimension), a batch of zero-length
/// vectors is still rejected: "uniformly zero" is not a valid vector space.
#[tokio::test]
async fn test_embedder_rejects_zero_length_batch_without_known_dimension() {
    use musaed_lib::rag::embedder::OllamaEmbedder;

    let (server, _mock) = mock_embed_server_zero_dimension().await;

    let mut embedder = OllamaEmbedder::new(&mock_url(&server), "test-model");
    let result = embedder
        .embed_chunks(vec!["a".to_string(), "b".to_string()], None)
        .await;

    let err = result.expect_err("zero-length vectors must be rejected");
    assert!(
        err.is_transient(),
        "a zero-dimension response is a broken-server fault and must be retryable: {err}"
    );
}
