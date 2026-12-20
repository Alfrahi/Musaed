//! Runtime wiring tests for the RAG service boundary.
//!
//! The service functions declare `State<'_, Arc<RwLock<RagStore>>>`. This
//! suite manages exactly that type in a mock Tauri app and invokes the
//! service bodies, mirroring `integration_migrations_ipc.rs` for the RAG
//! domain.

use musaed_lib::rag::services::{get_file_chunks, GetFileChunksRequest};
use musaed_lib::rag::store::RagStore;
use std::sync::Arc;
use tauri::Manager;
use tempfile::TempDir;
use tokio::sync::RwLock;

fn managed_store(tmp: &TempDir) -> tauri::App<tauri::test::MockRuntime> {
    let db_path = tmp.path().join("rag.sqlite3");
    let store = Arc::new(RwLock::new(
        RagStore::open(&db_path).expect("Failed to open RAG store"),
    ));
    let app = tauri::test::mock_app();
    app.handle().manage(store.clone());
    app
}

fn valid_project_id() -> String {
    // Well-formed UUID v4 shape so project-ID validation passes and the
    // boundary checks under test are what decide the outcome.
    "550e8400-e29b-41d4-a716-446655440000".to_string()
}

/// An oversized `file_path` must be rejected with the standard validation
/// error before any filesystem or database work: a valid-format project id
/// that does not exist must still yield the validation code, not the
/// project-not-found code, proving the bound fired first.
#[tokio::test]
async fn oversized_file_path_is_rejected_before_project_lookup() {
    let tmp = TempDir::new().unwrap();
    let app = managed_store(&tmp);
    let state = app.state::<Arc<RwLock<RagStore>>>();

    let req = GetFileChunksRequest {
        project_id: valid_project_id(),
        file_path: "a".repeat(musaed_lib::generated_validation::MAX_FILE_PATH_LEN + 1),
        state,
    };
    let resp = get_file_chunks(req).await;

    assert!(!resp.success, "an oversized path must be rejected");
    let error = resp.error.expect("rejection must carry an error");
    assert_eq!(error.code, "RAG_VALIDATION_ERROR", "got: {error:?}");
}

/// A path of exactly the shared bound passes the length check (the bound is
/// inclusive) and proceeds to the project lookup, which fails with the
/// project-not-found code for the nonexistent id — the discriminating
/// counterpart to the oversized rejection above.
#[tokio::test]
async fn file_path_at_the_bound_passes_the_length_check() {
    let tmp = TempDir::new().unwrap();
    let app = managed_store(&tmp);
    let state = app.state::<Arc<RwLock<RagStore>>>();

    let req = GetFileChunksRequest {
        project_id: valid_project_id(),
        file_path: "a".repeat(musaed_lib::generated_validation::MAX_FILE_PATH_LEN),
        state,
    };
    let resp = get_file_chunks(req).await;

    assert!(!resp.success);
    let error = resp.error.expect("missing project must carry an error");
    assert_eq!(error.code, "RAG_NOT_FOUND", "got: {error:?}");
}
