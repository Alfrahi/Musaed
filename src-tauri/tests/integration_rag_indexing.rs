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

/// Script for [`mock_embed_server_scripted`]: maps a request's input texts
/// to the vector width the mock answers with.
type DimensionScript = Arc<dyn Fn(&[String]) -> usize + Send + Sync>;

/// Embed mock whose vector width is chosen per request by `dimension_for`,
/// which receives the request's `input` texts. Deciding on the input (the
/// dimension probe's `"test"`, document texts, or a query text) instead of
/// the request number keeps the script stable no matter how many embedding
/// batches a fixture produces. The returned counter tracks total requests
/// so tests can assert deltas. Lets a test script a model whose output
/// changes over time on a single base URL — the shape a proxy or a model
/// update produces in production, and the only way stale query-cache
/// entries (keyed by URL, model, and text) are reachable.
async fn mock_embed_server_scripted(
    dimension_for: DimensionScript,
) -> (
    mockito::ServerGuard,
    mockito::Mock,
    Arc<std::sync::atomic::AtomicUsize>,
) {
    let mut server = mockito::Server::new_async().await;
    let counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter_clone = counter.clone();
    let mock = server
        .mock("POST", "/api/embed")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body_from_request(move |req| {
            counter_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let parsed: serde_json::Value = req
                .utf8_lossy_body()
                .ok()
                .and_then(|b| serde_json::from_str(&b).ok())
                .unwrap_or_else(|| serde_json::json!({"input": []}));
            let input: Vec<String> = parsed["input"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .map(|v| v.as_str().unwrap_or_default().to_string())
                        .collect()
                })
                .unwrap_or_default();
            let dimension = dimension_for(&input);
            let count = input.len().max(1);
            let embeddings: Vec<Vec<f32>> = (0..count)
                .map(|i| {
                    let mut v = vec![0.0f32; dimension];
                    v[i % dimension] = 1.0;
                    v
                })
                .collect();
            serde_json::json!({ "embeddings": embeddings })
                .to_string()
                .into_bytes()
        })
        .create_async()
        .await;
    (server, mock, counter)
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
        assert!(
            matches!(result, Err(RagError::Cancelled(_))),
            "a cancelled run must fail with the cancellation error, got {result:?}"
        );
        assert_eq!(
            status,
            ProjectStatus::Cancelled,
            "cancelled run must leave status Cancelled, got {status:?}"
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

// ==================== EMPTY / UNREADABLE PROJECT ROOT ====================
//
// The diff phase must never interpret a listing it cannot trust as "the
// user deleted every file": a run whose discovery yields no files while the
// index still tracks files is refused, and a run whose root cannot be read
// fails before the walk even starts. Genuine corpus removal — a listing
// that really saw the directory — still deletes.

/// Helper: project directory separate from the store's directory, so
/// filesystem-level damage to the project root cannot take the store's
/// database with it.
fn project_dir(tmp: &TempDir) -> std::path::PathBuf {
    let dir = tmp.path().join("project");
    std::fs::create_dir_all(&dir).expect("create project directory");
    dir
}

/// An unreadable project root (unmounted volume, dropped permissions) must
/// fail the run before anything is diffed or deleted: the error is
/// permanent (no retries can fix the filesystem), the project surfaces as
/// Error, and every tracked file row and chunk survives untouched. The run
/// must fail before the embedding server is contacted at all — the root
/// guard precedes every phase.
#[cfg(unix)]
#[tokio::test]
async fn test_unreadable_project_root_fails_run_and_preserves_index() {
    let tmp = TempDir::new().unwrap();
    let store = test_store(&tmp);
    let dir = project_dir(&tmp);
    let dir_str = dir.to_str().unwrap().to_string();
    let proj_id = create_project(&store, "unreadable", &dir_str, "test-model", &[]).await;
    create_text_files(&dir, 3, "doc");

    let counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (server, _mock) = mock_embed_server_counting(768, counter.clone()).await;
    let url = mock_url(&server);

    run_pipeline(
        &store,
        &proj_id,
        &dir_str,
        "test-model",
        &url,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("initial index must succeed");

    let tracked_before: std::collections::HashMap<String, String> = {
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
    assert_eq!(tracked_before.len(), 3);
    let embeds_before = counter.load(std::sync::atomic::Ordering::SeqCst);

    // Drop read permission on the project root itself.
    std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o000)).unwrap();
    // chmod-based scenarios are meaningless when running as root: the mode
    // does not restrict the listing there, so the scenario cannot be
    // exercised on this machine.
    if std::fs::read_dir(&dir).is_ok() {
        std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        return;
    }

    let result = run_pipeline(
        &store,
        &proj_id,
        &dir_str,
        "test-model",
        &url,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;

    // Restore access before any further store work so cleanup succeeds.
    std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();

    let err = result.expect_err("an unreadable project root must fail the run");
    assert!(
        matches!(err, RagError::ProjectUnreadable(_)),
        "expected the project-unreadable classification, got: {err}"
    );
    assert!(
        !err.is_transient(),
        "a filesystem access problem will not resolve by re-running: {err}"
    );
    assert_eq!(
        project_status(&store, &proj_id).await,
        ProjectStatus::Error,
        "the failed run must surface as a project error"
    );

    // The index is exactly as the successful run wrote it: no deletions, no
    // hash writes, no chunk loss.
    let s = store.read().await;
    let files = s.get_project_files(&proj_id).await.unwrap();
    assert_eq!(
        files.len(),
        3,
        "tracked file rows must survive the unreadable-root run"
    );
    for file in &files {
        assert_eq!(
            &file.file_hash,
            tracked_before
                .get(&file.relative_path)
                .expect("same file set as before"),
            "file {} must keep its hash",
            file.relative_path
        );
        assert!(
            !s.get_file_chunks(file.id.unwrap())
                .await
                .unwrap()
                .is_empty(),
            "chunks of {} must survive",
            file.relative_path
        );
    }
    let stats = s.get_project_stats(&proj_id).await.unwrap();
    assert!(stats.chunk_count > 0, "chunks must survive");
    assert_eq!(
        stats.file_count, 3,
        "the failed run must not rewrite the project stats"
    );

    // The root guard precedes every phase, including the embedding probe.
    assert_eq!(
        counter.load(std::sync::atomic::Ordering::SeqCst),
        embeds_before,
        "the run must fail before contacting the embedding server"
    );
}

/// A readable project folder that holds no indexable files while the index
/// still tracks files is ambiguous — the folder may have been emptied, or
/// the listing may not have been readable. A non-forced run must refuse to
/// delete the tracked rows; a forced run is the explicit way to rebuild an
/// intentionally emptied folder.
#[tokio::test]
async fn test_empty_listing_on_tracked_project_refuses_to_delete_without_force() {
    let tmp = TempDir::new().unwrap();
    let store = test_store(&tmp);
    let dir = project_dir(&tmp);
    let dir_str = dir.to_str().unwrap().to_string();
    let proj_id = create_project(&store, "emptied", &dir_str, "test-model", &[]).await;
    create_text_files(&dir, 2, "doc");

    let (server, _mock) = mock_embed_server(768).await;
    let url = mock_url(&server);

    run_pipeline(
        &store,
        &proj_id,
        &dir_str,
        "test-model",
        &url,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("initial index must succeed");

    let chunks_before = store
        .read()
        .await
        .get_project_stats(&proj_id)
        .await
        .unwrap()
        .chunk_count;
    assert!(chunks_before > 0, "the initial index must hold chunks");

    // Empty the folder: the listing is readable but yields nothing.
    std::fs::remove_file(dir.join("doc_0000.txt")).unwrap();
    std::fs::remove_file(dir.join("doc_0001.txt")).unwrap();

    let result = run_pipeline(
        &store,
        &proj_id,
        &dir_str,
        "test-model",
        &url,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;

    let err = result.expect_err("an empty listing on a tracked project must refuse to run");
    assert!(
        matches!(err, RagError::ProjectUnreadable(_)),
        "expected the project-unreadable classification, got: {err}"
    );
    assert!(
        !err.is_transient(),
        "the ambiguity will not resolve by re-running unchanged: {err}"
    );
    assert_eq!(
        project_status(&store, &proj_id).await,
        ProjectStatus::Error,
        "the refused run must surface as a project error"
    );

    // Nothing was deleted: the refusal happened before any deletion ran.
    {
        let s = store.read().await;
        let files = s.get_project_files(&proj_id).await.unwrap();
        assert_eq!(
            files.len(),
            2,
            "tracked file rows must survive the refused run"
        );
        for file in &files {
            assert!(
                !s.get_file_chunks(file.id.unwrap())
                    .await
                    .unwrap()
                    .is_empty(),
                "chunks must survive the refused run"
            );
        }
        let stats = s.get_project_stats(&proj_id).await.unwrap();
        assert_eq!(
            stats.chunk_count, chunks_before,
            "the refused run must not remove or rewrite chunks"
        );
        assert_eq!(
            stats.file_count, 2,
            "the refused run must not rewrite the project stats"
        );
    }

    // The explicit remedy: a forced run confirms the emptied folder and
    // rebuilds the (empty) index in the recorded space.
    run_pipeline(
        &store,
        &proj_id,
        &dir_str,
        "test-model",
        &url,
        true,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("a forced run must be able to index an intentionally emptied folder");
    assert_eq!(project_status(&store, &proj_id).await, ProjectStatus::Ready);
    let s = store.read().await;
    assert!(
        s.get_project_files(&proj_id).await.unwrap().is_empty(),
        "the folder has no files to index"
    );
    assert_eq!(
        s.get_project_stats(&proj_id).await.unwrap().chunk_count,
        0,
        "the emptied folder yields an empty index"
    );
}

/// Genuine corpus removal keeps working: a listing that really saw the
/// directory (at least one entry enumerated) with every previously tracked
/// file gone deletes the stale rows and completes.
#[tokio::test]
async fn test_reindex_after_full_corpus_removal_deletes_tracked_files() {
    let tmp = TempDir::new().unwrap();
    let store = test_store(&tmp);
    let dir = project_dir(&tmp);
    let dir_str = dir.to_str().unwrap().to_string();
    let proj_id = create_project(&store, "removal", &dir_str, "test-model", &[]).await;
    create_text_files(&dir, 2, "doc");

    let (server, _mock) = mock_embed_server(768).await;
    let url = mock_url(&server);

    run_pipeline(
        &store,
        &proj_id,
        &dir_str,
        "test-model",
        &url,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("initial index must succeed");

    // Remove every tracked file, but leave the folder holding real content
    // (one fresh untracked file), so the listing is provably non-ambiguous.
    std::fs::remove_file(dir.join("doc_0000.txt")).unwrap();
    std::fs::remove_file(dir.join("doc_0001.txt")).unwrap();
    std::fs::write(
        dir.join("fresh.txt"),
        "A brand new file replaces the corpus.\n",
    )
    .unwrap();

    run_pipeline(
        &store,
        &proj_id,
        &dir_str,
        "test-model",
        &url,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("a full corpus replacement must complete");

    assert_eq!(project_status(&store, &proj_id).await, ProjectStatus::Ready);
    let s = store.read().await;
    let files = s.get_project_files(&proj_id).await.unwrap();
    assert_eq!(
        files.len(),
        1,
        "exactly the replacement file must be tracked, got {:?}",
        files.iter().map(|f| &f.relative_path).collect::<Vec<_>>()
    );
    assert_eq!(files[0].relative_path, "fresh.txt");
    assert!(
        !s.get_file_chunks(files[0].id.unwrap())
            .await
            .unwrap()
            .is_empty(),
        "the replacement file must carry chunks"
    );
    let stats = s.get_project_stats(&proj_id).await.unwrap();
    assert_eq!(stats.file_count, 1);
    assert!(
        stats.chunk_count >= 1,
        "the fresh file must be chunked and stored"
    );
}

/// A fresh project whose folder is readable and empty (no files, nothing
/// tracked) completes cleanly with an empty index — the empty-listing rule
/// only protects projects that actually track files.
#[tokio::test]
async fn test_fresh_empty_project_indexes_without_error() {
    let tmp = TempDir::new().unwrap();
    let store = test_store(&tmp);
    let dir = project_dir(&tmp);
    let dir_str = dir.to_str().unwrap().to_string();
    let proj_id = create_project(&store, "empty-fresh", &dir_str, "test-model", &[]).await;

    let (server, _mock) = mock_embed_server(768).await;
    let result = run_pipeline(
        &store,
        &proj_id,
        &dir_str,
        "test-model",
        &mock_url(&server),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;

    assert!(
        result.is_ok(),
        "an empty fresh project must index without error: {:?}",
        result.err()
    );
    assert_eq!(project_status(&store, &proj_id).await, ProjectStatus::Ready);
    let s = store.read().await;
    assert!(
        s.get_project_files(&proj_id).await.unwrap().is_empty(),
        "nothing was tracked and nothing was discovered"
    );
    let stats = s.get_project_stats(&proj_id).await.unwrap();
    assert_eq!(stats.file_count, 0);
    assert_eq!(stats.chunk_count, 0);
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
        .embed_chunks(vec!["a".to_string(), "b".to_string()], None, None)
        .await;

    let err = result.expect_err("zero-length vectors must be rejected");
    assert!(
        err.is_transient(),
        "a zero-dimension response is a broken-server fault and must be retryable: {err}"
    );
}

// ==================== 9. RECORDED DIMENSION VS DETECTED DIMENSION ====================

/// A model that silently changes its output dimension under the same name
/// must not be allowed to mix vector spaces: a non-forced run re-embeds only
/// the files whose content hash changed, so committing the new dimension
/// alongside the old vectors of hash-unchanged files would corrupt search
/// with no error. The run must fail with a permanent, actionable error
/// BEFORE mutating anything — including stale-file deletions — so the
/// recorded dimension, every file row (with its original hash), and all
/// chunks are left exactly as the successful run wrote them.
#[tokio::test]
async fn test_same_model_dimension_change_fails_run_and_preserves_index() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "dim-drift", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 3, "doc");

    let (server, _mock) = mock_embed_server(768).await;
    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("initial indexing with the original dimension must succeed");

    let original_files: Vec<(String, String)> = {
        let s = store.read().await;
        s.get_project_files(&proj_id)
            .await
            .unwrap()
            .into_iter()
            .map(|f| (f.relative_path.clone(), f.file_hash.clone()))
            .collect()
    };
    assert_eq!(original_files.len(), 3);

    // The model keeps its name but now emits narrower vectors. One file
    // changes on disk and another disappears, so the failing run would —
    // without the pre-flight guard — persist a new hash and commit a stale
    // deletion before rejecting the dimension.
    std::fs::write(
        tmp.path().join("doc_0000.txt"),
        "Rewritten content that changes the file hash for the second run.\n",
    )
    .expect("Failed to modify test file");
    std::fs::remove_file(tmp.path().join("doc_0002.txt")).expect("Failed to remove test file");
    let (server_512, _mock) = mock_embed_server(512).await;

    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server_512),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;

    let err = result.expect_err("a same-name dimension change must fail the run");
    assert!(
        !err.is_transient(),
        "the model's dimension will not change on retry: {err}"
    );
    let message = err.to_string();
    assert!(
        message.contains("512") && message.contains("768"),
        "the error must name both the detected and the recorded dimension: {message}"
    );
    assert!(
        message.to_lowercase().contains("re-index"),
        "the error must name re-indexing as the remedy: {message}"
    );
    assert_eq!(
        project_status(&store, &proj_id).await,
        ProjectStatus::Error,
        "the failed run must surface as a project error"
    );

    // Nothing was mutated: the recorded dimension still reads the original
    // value, all three file rows survive (the on-disk deletion was not
    // committed), the modified file keeps its original hash, and every file's
    // chunks are intact.
    let s = store.read().await;
    assert_eq!(
        s.get_embedding_dimension(&proj_id).await.unwrap(),
        768,
        "the mismatch error must fire before the recorded dimension is overwritten"
    );
    let files = s.get_project_files(&proj_id).await.unwrap();
    assert_eq!(
        files.len(),
        3,
        "the failed run must not commit stale-file deletions"
    );
    for (path, original_hash) in &original_files {
        let stored = files
            .iter()
            .find(|f| &f.relative_path == path)
            .unwrap_or_else(|| panic!("file row for {path} must survive the failed run"));
        assert_eq!(
            stored.file_hash, *original_hash,
            "file {path} must keep its original hash"
        );
        assert!(
            !s.get_file_chunks(stored.id.unwrap())
                .await
                .unwrap()
                .is_empty(),
            "existing chunks must survive the failed run"
        );
    }
}

/// The remedy named by the dimension-mismatch error must actually work, and
/// it must work from the exact state a failed drifted run leaves behind: the
/// failed run persists nothing (the modified file keeps its old hash, so a
/// later non-forced pass would still see it as changed), and a forced
/// re-index then re-embeds every file, rebuilding the whole corpus and the
/// recorded dimension in the new vector space.
#[tokio::test]
async fn test_forced_reindex_rebuilds_index_after_dimension_change() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "dim-rebuild", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 2, "doc");

    let (server_768, _mock) = mock_embed_server(768).await;
    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server_768),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("initial indexing with the original dimension must succeed");

    let original_hash = {
        let s = store.read().await;
        s.get_project_files(&proj_id)
            .await
            .unwrap()
            .into_iter()
            .find(|f| f.relative_path == "doc_0000.txt")
            .expect("doc_0000.txt must be indexed")
            .file_hash
    };

    // The model keeps its name but now emits narrower vectors, and one file
    // changes on disk. The drifted non-forced run must fail without
    // persisting the new hash.
    std::fs::write(
        tmp.path().join("doc_0000.txt"),
        "Rewritten content that changes the file hash for the second run.\n",
    )
    .expect("Failed to modify test file");
    let (server_512, _mock) = mock_embed_server(512).await;
    let drifted = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server_512),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;
    assert!(
        drifted.is_err(),
        "the drifted non-forced run must fail before rebuilding"
    );
    {
        let s = store.read().await;
        let stored_hash = s
            .get_project_files(&proj_id)
            .await
            .unwrap()
            .into_iter()
            .find(|f| f.relative_path == "doc_0000.txt")
            .expect("doc_0000.txt row must survive the failed run")
            .file_hash;
        assert_eq!(
            stored_hash, original_hash,
            "the failed run must not persist the modified file's new hash"
        );
        assert_eq!(
            s.get_embedding_dimension(&proj_id).await.unwrap(),
            768,
            "the failed run must not overwrite the recorded dimension"
        );
    }

    // The forced re-index rebuilds the corpus in the new dimension.
    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server_512),
        true,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("a forced re-index rebuilds the corpus in the new dimension");

    assert_eq!(project_status(&store, &proj_id).await, ProjectStatus::Ready);

    let s = store.read().await;
    assert_eq!(
        s.get_embedding_dimension(&proj_id).await.unwrap(),
        512,
        "the forced run must record the new dimension"
    );
    let files = s.get_project_files(&proj_id).await.unwrap();
    assert_eq!(files.len(), 2, "every file must be re-indexed");
    for file in &files {
        assert!(
            !s.get_file_chunks(file.id.unwrap())
                .await
                .unwrap()
                .is_empty(),
            "re-indexed files must carry chunks"
        );
    }

    // The rebuilt corpus answers queries in the new vector space: the mock
    // puts a 1.0 at index 0 of vector 0, so a 512-dim unit query matches it
    // exactly.
    let mut query = vec![0.0f32; 512];
    query[0] = 1.0;
    let results = s.search_similar(&proj_id, &query, 10, 0.0).await.unwrap();
    assert!(
        !results.is_empty(),
        "rebuilt content must be searchable in the new vector space"
    );
}

/// A fresh project's recorded dimension is a placeholder (768) until the
/// first run detects the model's real output. With no chunks in the index
/// there is no vector space to mix, so the first index must succeed and
/// replace the placeholder with the detected dimension.
#[tokio::test]
async fn test_first_index_overwrites_placeholder_dimension_without_chunks() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "placeholder", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 2, "doc");

    // A never-indexed project records the placeholder and holds no chunks.
    {
        let s = store.read().await;
        assert_eq!(s.get_embedding_dimension(&proj_id).await.unwrap(), 768);
        assert_eq!(
            s.get_project_stats(&proj_id).await.unwrap().chunk_count,
            0,
            "a fresh project must hold no chunks"
        );
    }

    let (server, _mock) = mock_embed_server(512).await;
    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("the first index must not trip the recorded-dimension guard");

    assert_eq!(project_status(&store, &proj_id).await, ProjectStatus::Ready);
    let s = store.read().await;
    assert_eq!(
        s.get_embedding_dimension(&proj_id).await.unwrap(),
        512,
        "the detected dimension must replace the placeholder"
    );
    assert_eq!(s.get_project_files(&proj_id).await.unwrap().len(), 2);
}

/// The read path must enforce the same rule as the write path: once the
/// model's output dimension drifts from the recorded one, queries answered
/// with the drifted model would score across mismatched spaces, so search
/// must fail with the same actionable error — while the index stays fully
/// usable with the model version it was built with.
#[tokio::test]
async fn test_search_rejects_dimension_drift_but_recorded_model_still_answers() {
    use musaed_lib::rag::search::RagSearchEngine;

    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "dim-search", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 2, "doc");

    let (server_768, _mock) = mock_embed_server(768).await;
    let url_768 = mock_url(&server_768);
    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &url_768,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("initial indexing with the original dimension must succeed");

    // Searching with the recorded model works.
    let results = RagSearchEngine::search(
        store.clone(),
        &proj_id,
        "drift rejection search probe",
        &url_768,
        "test-model",
        None,
        None,
    )
    .await
    .expect("search with the recorded model must succeed");
    assert!(!results.is_empty(), "indexed content must be searchable");

    // The model drifts; the non-forced rebuild fails, leaving the index in
    // the original space with the original recorded dimension.
    let (server_512, _mock) = mock_embed_server(512).await;
    let url_512 = mock_url(&server_512);
    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &url_512,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect_err("the drifted indexing run must fail");

    // A query answered by the drifted model must be rejected, not silently
    // scored against the wrong space.
    let err = RagSearchEngine::search(
        store.clone(),
        &proj_id,
        "drift rejection search probe",
        &url_512,
        "test-model",
        None,
        None,
    )
    .await
    .expect_err("a drifted query must be rejected");
    assert!(
        !err.is_transient(),
        "the model's dimension will not change on retry: {err}"
    );
    let message = err.to_string();
    assert!(
        message.contains("512") && message.contains("768"),
        "the error must name both dimensions: {message}"
    );
    assert!(
        message.to_lowercase().contains("re-index"),
        "the error must name re-indexing as the remedy: {message}"
    );

    // The index is untouched, so the model version it was built with still
    // answers.
    let results = RagSearchEngine::search(
        store.clone(),
        &proj_id,
        "a different query entirely",
        &url_768,
        "test-model",
        None,
        None,
    )
    .await
    .expect("search with the recorded model must keep working");
    assert!(!results.is_empty(), "the preserved index must stay usable");
}

/// A dimension-switching rebuild purges the index and records the new
/// dimension before it writes, so a rebuild that dies partway (here: the
/// store phase is blocked) leaves an EMPTY index whose recorded dimension
/// already matches the model that will rebuild it — never a mixed corpus
/// and never a recorded value that lies about the stored vectors. Search
/// over the empty index answers honestly (no results) instead of silently
/// scoring across spaces, and re-running the rebuild — even without force,
/// since the purge also removed the tracked file rows — completes it.
#[tokio::test]
async fn test_failed_dimension_switching_rebuild_leaves_an_empty_consistent_index() {
    use musaed_lib::rag::search::RagSearchEngine;

    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "rebuild-fail", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 2, "doc");

    let (server_768, _mock) = mock_embed_server(768).await;
    let url_768 = mock_url(&server_768);
    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &url_768,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("initial indexing with the original dimension must succeed");

    // Block the store phase's chunk inserts so the forced rebuild dies after
    // the preparation phase committed its purge, but before any per-file
    // unit commits.
    {
        let s = store.write().await;
        let conn = s.write_conn().await;
        conn.execute_batch(
            "CREATE TRIGGER block_chunk_inserts BEFORE INSERT ON chunks BEGIN
                 SELECT RAISE(ABORT, 'chunk insertion blocked');
             END;",
        )
        .unwrap();
    }

    let (server_512, _mock) = mock_embed_server(512).await;
    let url_512 = mock_url(&server_512);
    let failed = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &url_512,
        true,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;
    assert!(failed.is_err(), "the blocked rebuild must fail");
    assert_eq!(
        project_status(&store, &proj_id).await,
        ProjectStatus::Error,
        "the failed rebuild must surface as a project error"
    );

    // The purge committed: no file rows, no chunks, and the recorded
    // dimension already names the space the rebuild will fill.
    {
        let s = store.read().await;
        assert!(
            s.get_project_files(&proj_id).await.unwrap().is_empty(),
            "the purge must have removed every tracked file"
        );
        assert_eq!(
            s.get_project_stats(&proj_id).await.unwrap().chunk_count,
            0,
            "the purge must have removed every chunk"
        );
        assert_eq!(
            s.get_embedding_dimension(&proj_id).await.unwrap(),
            512,
            "the purge must record the dimension the rebuild will write"
        );
    }

    // Search over the empty index answers honestly for either model:
    // nothing is stored, so nothing can be silently scored across spaces.
    for url in [&url_768, &url_512] {
        let results = RagSearchEngine::search(
            store.clone(),
            &proj_id,
            "rebuild recovery search probe",
            url,
            "test-model",
            None,
            None,
        )
        .await
        .expect("search over an empty index must not error");
        assert!(results.is_empty(), "an empty index must return no results");
    }

    // Re-running the rebuild completes it. The purge also removed the file
    // rows, so the recovery works even without force.
    {
        let s = store.write().await;
        let conn = s.write_conn().await;
        conn.execute_batch("DROP TRIGGER block_chunk_inserts;")
            .unwrap();
    }
    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &url_512,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("the retry after a failed switching rebuild must succeed");
    assert_eq!(project_status(&store, &proj_id).await, ProjectStatus::Ready);
    {
        let s = store.read().await;
        assert_eq!(
            s.get_embedding_dimension(&proj_id).await.unwrap(),
            512,
            "the completed rebuild must keep the recorded dimension"
        );
        assert_eq!(s.get_project_files(&proj_id).await.unwrap().len(), 2);
    }
    let results = RagSearchEngine::search(
        store.clone(),
        &proj_id,
        "rebuild recovery search probe",
        &url_512,
        "test-model",
        None,
        None,
    )
    .await
    .expect("the rebuilt index must answer the model that built it");
    assert!(!results.is_empty());
}

/// An empty project directory is indistinguishable from a transiently
/// unreadable or unmounted volume, so a run whose discovery yields nothing
/// must not auto-purge a healthy index even when the model's dimension
/// drifted: it fails with the re-index remedy and leaves the index intact.
/// A forced run is the explicit way to rebuild (an empty directory yields an
/// empty index in the new space).
#[tokio::test]
async fn test_empty_discovery_fails_safe_on_dimension_drift() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "wipe-dim", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 2, "doc");

    let (server_768, _mock) = mock_embed_server(768).await;
    let url_768 = mock_url(&server_768);
    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &url_768,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("initial indexing with the original dimension must succeed");

    std::fs::remove_file(tmp.path().join("doc_0000.txt")).unwrap();
    std::fs::remove_file(tmp.path().join("doc_0001.txt")).unwrap();

    let (server_512, _mock) = mock_embed_server(512).await;
    let url_512 = mock_url(&server_512);
    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &url_512,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;

    let err = result.expect_err("an empty discovery must not adopt a drifted dimension");
    assert!(
        !err.is_transient(),
        "the model's dimension will not change on retry: {err}"
    );
    assert!(
        err.to_string().contains("re-index"),
        "the error must name re-indexing as the remedy: {err}"
    );
    assert_eq!(
        project_status(&store, &proj_id).await,
        ProjectStatus::Error,
        "the failed run must surface as a project error"
    );

    // The index is untouched: the purge is a deliberate rebuild step, not a
    // side effect of a suspicious discovery result.
    {
        let s = store.read().await;
        assert_eq!(
            s.get_embedding_dimension(&proj_id).await.unwrap(),
            768,
            "the failed run must not record the drifted dimension"
        );
        let files = s.get_project_files(&proj_id).await.unwrap();
        assert_eq!(files.len(), 2, "tracked file rows must survive");
        for file in &files {
            assert!(
                !s.get_file_chunks(file.id.unwrap())
                    .await
                    .unwrap()
                    .is_empty(),
                "existing chunks must survive"
            );
        }
    }

    // The explicit remedy still works: a forced run rebuilds in the new
    // space (empty, since the directory has no files).
    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &url_512,
        true,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("a forced run must rebuild in the probed space");
    assert_eq!(project_status(&store, &proj_id).await, ProjectStatus::Ready);
    let s = store.read().await;
    assert_eq!(
        s.get_embedding_dimension(&proj_id).await.unwrap(),
        512,
        "the forced rebuild must record the new dimension"
    );
    assert!(
        s.get_project_files(&proj_id).await.unwrap().is_empty(),
        "the directory has no files to index"
    );
}

/// A run that replaces the whole corpus (every tracked file deleted, new
/// files added) while the model's output dimension drifted must succeed
/// without force: the purge removes the old space up front, so the new
/// files are written against a freshly recorded, matching dimension — and
/// no stale file rows or old vectors survive.
#[tokio::test]
async fn test_full_corpus_replacement_adopts_drifted_dimension_without_force() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "swap-dim", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 2, "doc");

    let (server_768, _mock) = mock_embed_server(768).await;
    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server_768),
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("initial indexing with the original dimension must succeed");

    std::fs::remove_file(tmp.path().join("doc_0000.txt")).unwrap();
    std::fs::remove_file(tmp.path().join("doc_0001.txt")).unwrap();
    create_text_files(tmp.path(), 2, "new");

    let (server_512, _mock) = mock_embed_server(512).await;
    let url_512 = mock_url(&server_512);
    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &url_512,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("a full corpus replacement must adopt the drifted dimension");

    assert_eq!(project_status(&store, &proj_id).await, ProjectStatus::Ready);
    let s = store.read().await;
    assert_eq!(
        s.get_embedding_dimension(&proj_id).await.unwrap(),
        512,
        "the run must record the new dimension"
    );
    let files = s.get_project_files(&proj_id).await.unwrap();
    assert_eq!(files.len(), 2, "exactly the new files must be tracked");
    assert!(
        files.iter().all(|f| f.relative_path.starts_with("new_")),
        "stale file rows must not survive the replacement: {files:?}"
    );
    for file in &files {
        assert!(
            !s.get_file_chunks(file.id.unwrap())
                .await
                .unwrap()
                .is_empty(),
            "the new files must carry chunks and vectors"
        );
    }

    // The rebuilt corpus answers queries in the new vector space: the mock
    // puts a 1.0 at index 0 of vector 0, so a 512-dim unit query matches it
    // exactly.
    let mut query = vec![0.0f32; 512];
    query[0] = 1.0;
    let results = s.search_similar(&proj_id, &query, 10, 0.0).await.unwrap();
    assert!(
        !results.is_empty(),
        "the replaced corpus must be searchable in the new space"
    );
}

/// An index whose recorded dimension is 0 while chunks exist (legacy rows
/// written before dimension tracking) has an unrecoverable vector space:
/// the blobs are padded to the column width, so the true dimension cannot
/// be read back. A non-forced run must not write into that unknown space,
/// while a forced run purges and rebuilds it in the probed space.
#[tokio::test]
async fn test_unknown_legacy_dimension_requires_reindex_or_forced_purge() {
    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "legacy-dim", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 2, "doc");

    let (server_768, _mock) = mock_embed_server(768).await;
    let url_768 = mock_url(&server_768);
    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &url_768,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("initial indexing must succeed");

    // Simulate a legacy row: chunks exist but no dimension was recorded.
    {
        let s = store.write().await;
        s.set_embedding_dimension(&proj_id, 0).await.unwrap();
    }

    // A non-forced run must not write into the unknown space.
    let result = run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &url_768,
        false,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await;
    let err = result.expect_err("an unknown recorded dimension must fail a non-forced run");
    assert!(
        !err.is_transient(),
        "the unknown space will not change on retry: {err}"
    );
    assert!(
        err.to_string().contains("re-index"),
        "the error must name re-indexing as the remedy: {err}"
    );

    // The index is untouched by the failed run, and searches over it are
    // rejected with the same unknown-space remedy: the write path refuses
    // the state, so the read path must not silently score across it either.
    {
        let s = store.read().await;
        assert_eq!(s.get_project_files(&proj_id).await.unwrap().len(), 2);
        assert_eq!(
            s.get_embedding_dimension(&proj_id).await.unwrap(),
            0,
            "the failed run must not record a dimension it cannot verify"
        );
    }
    {
        use musaed_lib::rag::search::RagSearchEngine;
        let err = RagSearchEngine::search(
            store.clone(),
            &proj_id,
            "legacy unknown space query",
            &url_768,
            "test-model",
            None,
            None,
        )
        .await
        .expect_err("a query against an unknown vector space must be rejected");
        assert!(
            !err.is_transient(),
            "the unknown space will not change on retry: {err}"
        );
        let message = err.to_string();
        assert!(
            message.contains("older version") && message.contains("re-index"),
            "the error must name the legacy cause and the remedy: {message}"
        );
    }

    // A forced run purges the unknown space and rebuilds it.
    let (server_512, _mock) = mock_embed_server(512).await;
    run_pipeline(
        &store,
        &proj_id,
        &path_str,
        "test-model",
        &mock_url(&server_512),
        true,
        &[],
        Arc::new(CancellationToken::new()),
    )
    .await
    .expect("a forced run must purge and rebuild the unknown space");
    assert_eq!(project_status(&store, &proj_id).await, ProjectStatus::Ready);
    let s = store.read().await;
    assert_eq!(
        s.get_embedding_dimension(&proj_id).await.unwrap(),
        512,
        "the rebuild must record the probed dimension"
    );
    assert_eq!(s.get_project_files(&proj_id).await.unwrap().len(), 2);
}

/// A query whose first embedding disagrees with the recorded dimension is
/// re-embedded once with a cleared cache before rejection: when the model's
/// fresh output agrees (the mismatch came from a stale cached vector or a
/// transient flip), the search succeeds with the fresh vector.
#[tokio::test]
async fn test_search_reembeds_once_when_the_first_query_vector_disagrees_then_agrees() {
    use musaed_lib::rag::search::RagSearchEngine;

    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "retry-ok", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 2, "doc");

    // Document and probe embeddings answer 768 (the recorded dimension).
    // The query text's FIRST embedding answers 512 — a stale or transient
    // wrong-space vector — and every later embed of it answers the model's
    // real output, 768.
    let query_embeds = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let dimension_for: DimensionScript = {
        let query_embeds = query_embeds.clone();
        Arc::new(move |input: &[String]| {
            if input.len() == 1 && input[0] == "self correcting query" {
                if query_embeds.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                    512
                } else {
                    768
                }
            } else {
                768
            }
        })
    };
    let (server, _mock, counter) = mock_embed_server_scripted(dimension_for).await;
    let url = mock_url(&server);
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
    .expect("initial indexing must succeed");
    let after_index = counter.load(std::sync::atomic::Ordering::SeqCst);

    let results = RagSearchEngine::search(
        store.clone(),
        &proj_id,
        "self correcting query",
        &url,
        "test-model",
        None,
        None,
    )
    .await
    .expect("a mismatched first embedding that self-corrects on re-embed must not fail the search");
    assert!(!results.is_empty());
    assert_eq!(
        counter.load(std::sync::atomic::Ordering::SeqCst),
        after_index + 2,
        "the search must embed once and re-embed exactly once after the cache clear"
    );

    // The corrected vector is cached: a repeat search answers without
    // touching the server again.
    let repeat = RagSearchEngine::search(
        store.clone(),
        &proj_id,
        "self correcting query",
        &url,
        "test-model",
        None,
        None,
    )
    .await
    .expect("a repeat search must be served from the corrected cache entry");
    assert!(!repeat.is_empty());
    assert_eq!(
        counter.load(std::sync::atomic::Ordering::SeqCst),
        after_index + 2,
        "no further round-trips after the corrected vector was cached"
    );
}

/// When the model's output never agrees with the recorded dimension — no
/// matter how often the query is embedded — the search fails with the same
/// permanent, actionable error as the indexing guard, after exactly one
/// re-embed attempt.
#[tokio::test]
async fn test_search_fails_with_actionable_error_when_the_model_output_never_matches() {
    use musaed_lib::rag::search::RagSearchEngine;

    let tmp = TempDir::new().unwrap();
    let path_str = tmp.path().to_str().unwrap().to_string();
    let store = test_store(&tmp);
    let proj_id = create_project(&store, "retry-err", &path_str, "test-model", &[]).await;
    create_text_files(tmp.path(), 2, "doc");

    // Document and probe embeddings answer 768 (the recorded dimension);
    // every embedding of the query text answers 512.
    let dimension_for: DimensionScript = Arc::new(|input: &[String]| {
        if input.len() == 1 && input[0] == "permanently drifted query" {
            512
        } else {
            768
        }
    });
    let (server, _mock, counter) = mock_embed_server_scripted(dimension_for).await;
    let url = mock_url(&server);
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
    .expect("initial indexing must succeed");
    let after_index = counter.load(std::sync::atomic::Ordering::SeqCst);

    let err = RagSearchEngine::search(
        store.clone(),
        &proj_id,
        "permanently drifted query",
        &url,
        "test-model",
        None,
        None,
    )
    .await
    .expect_err("a model that never matches the recorded dimension must fail the search");
    assert!(
        !err.is_transient(),
        "the model's dimension will not change on retry: {err}"
    );
    let message = err.to_string();
    assert!(
        message.contains("512") && message.contains("768"),
        "the error must name both dimensions: {message}"
    );
    assert!(
        message.to_lowercase().contains("re-index"),
        "the error must name re-indexing as the remedy: {message}"
    );
    assert_eq!(
        counter.load(std::sync::atomic::Ordering::SeqCst),
        after_index + 2,
        "the search must embed once and re-embed exactly once before failing"
    );
}
