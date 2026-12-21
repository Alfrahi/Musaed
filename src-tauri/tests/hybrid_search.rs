//! Integration tests for the RAG store (hybrid search, CRUD, deadlock regression).
//!
//! These tests exercise the `RagStore` public API through the `musaed_lib` crate,
//! following Cargo's integration test convention (`tests/` directory).

use musaed_lib::rag::error::RagError;
use musaed_lib::rag::store::connection::DEFAULT_EMBEDDING_DIMENSION;
use musaed_lib::rag::store::RagStore;
use musaed_lib::rag::types::{
    ChunkRow, ChunkType, FileRecord, ProjectStatus, RagProject, RawChunk,
};
use std::sync::atomic::{AtomicU64, Ordering};

static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

fn test_store() -> RagStore {
    let id = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("musaed_rag_test_{id}"));
    std::fs::create_dir_all(&dir).ok();
    let db_path = dir.join("test_rag.sqlite3");
    // Clean up any previous test db
    std::fs::remove_file(&db_path).ok();
    RagStore::open(&db_path).expect("Failed to open test store")
}

fn make_test_project(id: &str, name: &str, path: &str) -> RagProject {
    RagProject {
        id: id.to_string(),
        name: name.to_string(),
        path: path.to_string(),
        embedding_model: "nomic-embed-text-v2-moe".to_string(),
        ignore_patterns: vec!["node_modules".to_string()],
        created_at: "2024-01-01T00:00:00Z".to_string(),
        updated_at: "2024-01-01T00:00:00Z".to_string(),
        indexed_at: None,
        file_count: 0,
        chunk_count: 0,
        total_bytes: 0,
        status: ProjectStatus::Idle,
    }
}

/// Stores one chunk for lexical-focused fixtures through the same combined
/// write path production uses. The zero-filled vector satisfies the write
/// path's embedding shape contract while contributing nothing to vector
/// search, which these fixtures do not exercise.
async fn store_lexical_chunk(store: &RagStore, chunk: ChunkRow) {
    store
        .insert_chunks_with_embeddings(&[chunk], &[vec![0.0f32; 768]], 768)
        .await
        .unwrap();
}

/// Raw corpus-statistics state for a project: `(length row count, length
/// sum, sorted (term, doc_count) rows)`, read straight from the tables so a
/// lazy rebuild cannot mask a defect in the batched write path.
async fn raw_stats(store: &RagStore, project_id: &str) -> (i64, i64, Vec<(String, i64)>) {
    let conn = store.read_conn().await;
    let (len_rows, len_sum): (i64, i64) = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(len), 0) FROM bm25_doc_len WHERE project_id = ?1",
            rusqlite::params![project_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    let mut stmt = conn
        .prepare("SELECT term, doc_count FROM bm25_doc_freq WHERE project_id = ?1 ORDER BY term")
        .unwrap();
    let freq_rows: Vec<(String, i64)> = stmt
        .query_map(rusqlite::params![project_id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    (len_rows, len_sum, freq_rows)
}

#[tokio::test]
async fn test_create_and_get_project() {
    let store = test_store();
    let project = make_test_project("proj-1", "My Project", "/tmp/proj");
    store.create_project(&project).await.unwrap();

    let fetched = store.get_project("proj-1").await.unwrap();
    assert!(fetched.is_some());
    let fetched = fetched.unwrap();
    assert_eq!(fetched.id, "proj-1");
    assert_eq!(fetched.name, "My Project");
    assert_eq!(fetched.embedding_model, "nomic-embed-text-v2-moe");
    assert_eq!(fetched.ignore_patterns, vec!["node_modules"]);
}

#[tokio::test]
async fn test_list_projects() {
    let store = test_store();
    store
        .create_project(&make_test_project("p1", "A", "/a"))
        .await
        .unwrap();
    store
        .create_project(&make_test_project("p2", "B", "/b"))
        .await
        .unwrap();

    let projects = store.list_projects().await.unwrap();
    assert_eq!(projects.len(), 2);
}

#[tokio::test]
async fn test_delete_project() {
    let store = test_store();
    store
        .create_project(&make_test_project("p1", "A", "/a"))
        .await
        .unwrap();
    store.delete_project("p1").await.unwrap();
    assert!(store.get_project("p1").await.unwrap().is_none());
}

#[tokio::test]
async fn test_update_project_metadata() {
    let store = test_store();
    store
        .create_project(&make_test_project("p1", "A", "/a"))
        .await
        .unwrap();
    store
        .update_project_metadata("p1", Some("Updated"), Some(&["dist".to_string()]))
        .await
        .unwrap();

    let project = store.get_project("p1").await.unwrap().unwrap();
    assert_eq!(project.name, "Updated");
    assert_eq!(project.ignore_patterns, vec!["dist"]);
}

#[tokio::test]
async fn test_update_project_stats() {
    let store = test_store();
    store
        .create_project(&make_test_project("p1", "A", "/a"))
        .await
        .unwrap();
    store
        .update_project_stats("p1", 100, 500, 1024000, Some("2024-06-01T00:00:00Z"))
        .await
        .unwrap();

    let project = store.get_project("p1").await.unwrap().unwrap();
    assert_eq!(project.file_count, 100);
    assert_eq!(project.chunk_count, 500);
}

#[tokio::test]
async fn test_upsert_file() {
    let store = test_store();
    store
        .create_project(&make_test_project("p1", "A", "/a"))
        .await
        .unwrap();

    let file = FileRecord {
        id: None,
        project_id: "p1".to_string(),
        relative_path: "src/main.rs".to_string(),
        file_hash: "abc123".to_string(),
        file_size: 1024,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 3,
    };

    let file_id = store.upsert_file(&file).await.unwrap();
    assert!(file_id > 0);

    // Upsert same file (update)
    let updated = FileRecord {
        id: None,
        file_hash: "def456".to_string(),
        file_size: 2048,
        ..file.clone()
    };
    let same_id = store.upsert_file(&updated).await.unwrap();
    assert_eq!(file_id, same_id);

    let fetched = store
        .get_file_by_path("p1", "src/main.rs")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(fetched.file_hash, "def456");
    assert_eq!(fetched.file_size, 2048);
}

/// Store-layer lookup contract: a request must resolve regardless of which
/// separator was used when the row was stored (rows written by older
/// Windows versions, rows the separator migration deliberately skipped, and
/// POSIX filenames that legitimately contain a backslash), while verbatim
/// requests for a row that exists exactly always win over normalized
/// fallback. Service-layer disk-existence validation upstream decides which
/// requests reach this lookup; these tests exercise the store in isolation.
#[tokio::test]
async fn test_get_file_by_path_normalizes_separators() {
    let store = test_store();
    store
        .create_project(&make_test_project("p1", "A", "/a"))
        .await
        .unwrap();

    let record = |relative_path: &str, hash: &str| FileRecord {
        id: None,
        project_id: "p1".to_string(),
        relative_path: relative_path.to_string(),
        file_hash: hash.to_string(),
        file_size: 1024,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 1,
    };

    // Row stored in Windows form (as pre-migration databases hold).
    store
        .upsert_file(&record("src\\deep\\lib.rs", "win-hash"))
        .await
        .unwrap();
    // Row whose name legitimately contains a backslash on POSIX.
    store
        .upsert_file(&record("a\\b.rs", "posix-hash"))
        .await
        .unwrap();

    // '/'-joined request (what the file browser sends) matches the
    // Windows-form row via normalized fallback.
    let fetched = store
        .get_file_by_path("p1", "src/deep/lib.rs")
        .await
        .unwrap()
        .expect("forward-slash request must match backslash-stored row");
    assert_eq!(fetched.file_hash, "win-hash");

    // The verbatim stored form resolves through the exact step.
    let fetched = store
        .get_file_by_path("p1", "src\\deep\\lib.rs")
        .await
        .unwrap()
        .expect("verbatim request must match its own stored row");
    assert_eq!(fetched.file_hash, "win-hash");

    // A POSIX file whose name contains a backslash is found when the
    // browser flattens the name to slash form.
    let fetched = store
        .get_file_by_path("p1", "a/b.rs")
        .await
        .unwrap()
        .expect("flattened request must match a backslash filename");
    assert_eq!(fetched.file_hash, "posix-hash");

    // Verbatim requests win over normalized fallback when both a
    // backslash-named file and its slash-form sibling exist: each stored
    // string resolves to its own row, never the other's.
    store
        .upsert_file(&record("a/b.rs", "slash-hash"))
        .await
        .unwrap();
    let fetched = store
        .get_file_by_path("p1", "a/b.rs")
        .await
        .unwrap()
        .expect("exact stored form must win over normalized fallback");
    assert_eq!(fetched.file_hash, "slash-hash");
    let fetched = store
        .get_file_by_path("p1", "a\\b.rs")
        .await
        .unwrap()
        .expect("backslash-stored row must resolve to itself");
    assert_eq!(fetched.file_hash, "posix-hash");

    // Unrelated paths still miss.
    let missing = store
        .get_file_by_path("p1", "src/deep/other.rs")
        .await
        .unwrap();
    assert!(missing.is_none());
}

/// When several distinct stored paths normalize to the requested one, the
/// request is ambiguous and the lookup must report not-found instead of
/// silently picking a row (which could serve a different file's chunks).
#[tokio::test]
async fn test_get_file_by_path_rejects_ambiguous_normalized_matches() {
    let store = test_store();
    store
        .create_project(&make_test_project("p1", "A", "/a"))
        .await
        .unwrap();

    let record = |relative_path: &str, hash: &str| FileRecord {
        id: None,
        project_id: "p1".to_string(),
        relative_path: relative_path.to_string(),
        file_hash: hash.to_string(),
        file_size: 1024,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 1,
    };

    // Two distinct stored strings that both normalize to 'a/b/c', with no
    // row stored in that exact form.
    store.upsert_file(&record("a\\b\\c", "one")).await.unwrap();
    store.upsert_file(&record("a/b\\c", "two")).await.unwrap();

    let ambiguous = store.get_file_by_path("p1", "a/b/c").await.unwrap();
    assert!(
        ambiguous.is_none(),
        "multi-row normalized match must not silently resolve"
    );

    // Verbatim requests still resolve to their own rows via the exact step.
    let exact = store
        .get_file_by_path("p1", "a\\b\\c")
        .await
        .unwrap()
        .expect("exact row must resolve");
    assert_eq!(exact.file_hash, "one");
}

#[tokio::test]
async fn test_insert_and_search_chunks() {
    let store = test_store();
    store
        .create_project(&make_test_project("p1", "A", "/a"))
        .await
        .unwrap();

    let file = FileRecord {
        id: None,
        project_id: "p1".to_string(),
        relative_path: "src/main.rs".to_string(),
        file_hash: "abc".to_string(),
        file_size: 100,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 1,
    };
    let file_id = store.upsert_file(&file).await.unwrap();

    let chunk = ChunkRow {
        id: None,
        project_id: "p1".to_string(),
        file_id,
        chunk_index: 0,
        content: "fn main() {}".to_string(),
        chunk_type: "code".to_string(),
        language: Some("rust".to_string()),
        start_line: 1,
        end_line: 5,
        metadata: serde_json::json!({"names": ["main"]}),
    };

    // Insert the chunk with a 768-dim, non-zero embedding through the
    // combined write path production uses.
    let mut embedding = vec![0.0f32; 768];
    embedding[0] = 1.0;
    store
        .insert_chunks_with_embeddings(&[chunk], &[embedding], 768)
        .await
        .unwrap();

    // Search with the same vector query
    let mut query = vec![0.0f32; 768];
    query[0] = 1.0;
    let results = store.search_similar("p1", &query, 10, 0.0).await.unwrap();
    // With identical vectors, distance should be 0 (perfect match)
    assert!(!results.is_empty());
    assert_eq!(results[0].file_path, "src/main.rs");
}

/// Regression test: Results MUST be deterministic. The hybrid ranking
/// pipeline (BM25 + vector) is fed by `search_similar`; if its ordering or
/// float scoring ever became non-deterministic — e.g. from a SQLite plan
/// change, a float-ordering refactor in BM25, or a future swap to a
/// non-stable sort — silent regressions would surface as query results
/// that drift between runs.
///
/// This test asserts that the same query issued twice against the same
/// store returns byte-identical serialised ranked output (chunk ids,
/// scores, ordering). It exercises multiple candidates with distinct
/// embeddings so the ranking order is non-trivial.
#[tokio::test]
async fn test_search_results_are_deterministic() {
    let store = test_store();
    store
        .create_project(&make_test_project("det", "Determinism", "/tmp/det"))
        .await
        .unwrap();

    // Three chunks with distinct embeddings so ranking order is meaningful.
    let embeddings_and_content: [([f32; 768], &str); 3] = [
        {
            let mut e = [0.0f32; 768];
            e[0] = 1.0;
            (e, "fn sort_by_score(items: &[f32]) -> Vec<f32>")
        },
        {
            let mut e = [0.0f32; 768];
            e[1] = 1.0;
            (e, "fn bm25_score(query: &str, doc: &str) -> f32")
        },
        {
            let mut e = [0.0f32; 768];
            e[2] = 1.0;
            (e, "struct HybridSearchEngine { weights: VectorWeights }")
        },
    ];

    for (i, (embedding, content)) in embeddings_and_content.iter().enumerate() {
        let file = FileRecord {
            id: None,
            project_id: "det".to_string(),
            relative_path: format!("src/file_{i}.rs"),
            file_hash: format!("hash_{i}"),
            file_size: 100,
            modified_at: "2024-01-01".to_string(),
            chunk_count: 1,
        };
        let file_id = store.upsert_file(&file).await.unwrap();

        let chunk = ChunkRow {
            id: None,
            project_id: "det".to_string(),
            file_id,
            chunk_index: 0,
            content: content.to_string(),
            chunk_type: "code".to_string(),
            language: Some("rust".to_string()),
            start_line: 1,
            end_line: 5,
            metadata: serde_json::json!({"topic": "rag"}),
        };
        store
            .insert_chunks_with_embeddings(&[chunk], &[embedding.to_vec()], 768)
            .await
            .unwrap();
    }

    // A query embedding that overlaps all three basis vectors so every
    // candidate is returned but ranked in a specific order.
    let mut query = vec![0.0f32; 768];
    query[0] = 0.6;
    query[1] = 0.3;
    query[2] = 0.1;

    let first = serde_json::to_string(&store.search_similar("det", &query, 10, 0.0).await.unwrap())
        .expect("first results serialize");
    let second =
        serde_json::to_string(&store.search_similar("det", &query, 10, 0.0).await.unwrap())
            .expect("second results serialize");

    assert!(!first.is_empty(), "search returned no candidates");
    assert_eq!(
        first, second,
        "repeated identical queries produced different rankings or scores — \
         §8 determinism invariant violated"
    );
}

#[tokio::test]
async fn test_delete_file_cascades() {
    let store = test_store();
    store
        .create_project(&make_test_project("p1", "A", "/a"))
        .await
        .unwrap();

    let file = FileRecord {
        id: None,
        project_id: "p1".to_string(),
        relative_path: "src/lib.rs".to_string(),
        file_hash: "abc".to_string(),
        file_size: 100,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 1,
    };
    let file_id = store.upsert_file(&file).await.unwrap();

    let chunk = ChunkRow {
        id: None,
        project_id: "p1".to_string(),
        file_id,
        chunk_index: 0,
        content: "struct Foo;".to_string(),
        chunk_type: "code".to_string(),
        language: Some("rust".to_string()),
        start_line: 1,
        end_line: 1,
        metadata: serde_json::json!({}),
    };

    let embedding = vec![0.0f32; 768];
    store
        .insert_chunks_with_embeddings(&[chunk], &[embedding], 768)
        .await
        .unwrap();

    store.delete_file(file_id, &|| Ok(())).await.unwrap();

    let chunks = store.get_file_chunks(file_id).await.unwrap();
    assert!(chunks.is_empty());
}

#[tokio::test]
async fn test_get_project_stats() {
    let store = test_store();
    store
        .create_project(&make_test_project("p1", "A", "/a"))
        .await
        .unwrap();

    let stats = store.get_project_stats("p1").await.unwrap();
    assert_eq!(stats.file_count, 0);
    assert_eq!(stats.chunk_count, 0);
}

/// A lookup for a project that does not exist must come back as a typed
/// not-found error, permanently classified: the indexing retry loop treats
/// a missing project as terminal instead of burning retries (and a
/// retryable affordance in the UI) against rows that cannot reappear.
#[tokio::test]
async fn test_get_project_stats_missing_project_is_non_transient_not_found() {
    let store = test_store();

    let err = store
        .get_project_stats("missing-project")
        .await
        .unwrap_err();
    assert!(
        matches!(err, RagError::NotFound(_)),
        "expected the typed not-found error, got: {err:?}"
    );
    assert!(!err.is_transient(), "a missing project must not be retried");
}

#[tokio::test]
async fn test_embedding_dimension() {
    let store = test_store();
    store
        .create_project(&make_test_project("p1", "A", "/a"))
        .await
        .unwrap();

    let dim = store.get_embedding_dimension("p1").await.unwrap();
    assert_eq!(dim, DEFAULT_EMBEDDING_DIMENSION);

    store.set_embedding_dimension("p1", 1024).await.unwrap();
    let dim = store.get_embedding_dimension("p1").await.unwrap();
    assert_eq!(dim, 1024);
}

/// Regression test: delete_file must not deadlock when deleting
/// embeddings, chunks, and the file row under a single Mutex lock
/// acquisition. std::sync::Mutex is non-recursive on Linux.
#[tokio::test]
async fn test_delete_file_no_deadlock() {
    let store = test_store();
    store
        .create_project(&make_test_project("p1", "A", "/a"))
        .await
        .unwrap();

    let file = FileRecord {
        id: None,
        project_id: "p1".to_string(),
        relative_path: "src/deadlock_test.rs".to_string(),
        file_hash: "deadbeef".to_string(),
        file_size: 200,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 2,
    };
    let file_id = store.upsert_file(&file).await.unwrap();

    // Insert chunks and embeddings
    for i in 0..2 {
        let chunk = ChunkRow {
            id: None,
            project_id: "p1".to_string(),
            file_id,
            chunk_index: i,
            content: format!("// chunk {i}"),
            chunk_type: "code".to_string(),
            language: Some("rust".to_string()),
            start_line: i * 10 + 1,
            end_line: i * 10 + 10,
            metadata: serde_json::json!({}),
        };
        let embedding = vec![0.0f32; 768];
        store
            .insert_chunks_with_embeddings(&[chunk], &[embedding], 768)
            .await
            .unwrap();
    }

    // This call would previously deadlock.
    store
        .delete_file(file_id, &|| Ok(()))
        .await
        .expect("delete_file should succeed");

    // Verify all data is gone
    assert!(store.get_file_chunks(file_id).await.unwrap().is_empty());
    assert!(store
        .get_file_by_path("p1", "src/deadlock_test.rs")
        .await
        .unwrap()
        .is_none());
}

/// Regression test: delete_file_chunks must not deadlock when deleting
/// embeddings and chunks under a single Mutex lock.
#[tokio::test]
async fn test_delete_file_chunks_no_deadlock() {
    let store = test_store();
    store
        .create_project(&make_test_project("p1", "A", "/a"))
        .await
        .unwrap();

    let file = FileRecord {
        id: None,
        project_id: "p1".to_string(),
        relative_path: "src/chunks_deadlock.rs".to_string(),
        file_hash: "cafe".to_string(),
        file_size: 100,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 1,
    };
    let file_id = store.upsert_file(&file).await.unwrap();

    let chunk = ChunkRow {
        id: None,
        project_id: "p1".to_string(),
        file_id,
        chunk_index: 0,
        content: "fn test() {}".to_string(),
        chunk_type: "code".to_string(),
        language: Some("rust".to_string()),
        start_line: 1,
        end_line: 1,
        metadata: serde_json::json!({}),
    };
    let embedding = vec![0.0f32; 768];
    store
        .insert_chunks_with_embeddings(&[chunk], &[embedding], 768)
        .await
        .unwrap();

    // This call would previously deadlock.
    store
        .delete_file_chunks("p1", file_id)
        .await
        .expect("delete_file_chunks should succeed");

    assert!(store.get_file_chunks(file_id).await.unwrap().is_empty());
}

// ---------------------------------------------------------------------------
// Maj-3 regression tests: RAG store read parallelism.
//
// The store used to be a global `tokio::sync::Mutex<RagStore>` serializing
// every RAG op against every other op. The fix wraps it in a read/write lock
// at the services layer and adds a connection pool inside `RagStore` so
// distinct concurrent readers draw distinct slots and run in parallel.
//
// These tests prove (1) concurrent readers do not deadlock when mixed with a
// writer, and (2) concurrent reads complete materially faster than the
// serial equivalent — the empirical evidence that the pool is in use.
// ---------------------------------------------------------------------------

/// Regression test for Maj-3: many concurrent readers + a writer must not
/// deadlock. With a single-mutex store this WOULD have deadlocked when the
/// writer's guard held the only slot while readers were already queued.
#[tokio::test]
async fn test_maj3_concurrent_reads_and_writer_no_deadlock() {
    let store = std::sync::Arc::new(test_store());
    store
        .create_project(&make_test_project("maj3-dl", "P", "/tmp/maj3-dl"))
        .await
        .unwrap();

    // Spawn 12 readers that each list projects a handful of times.
    let mut reader_handles = Vec::new();
    for _ in 0..12 {
        let s = store.clone();
        reader_handles.push(tokio::spawn(async move {
            for _ in 0..20 {
                let _ = s.list_projects().await.unwrap();
            }
        }));
    }

    // Concurrently run a few writers through the outer write guard
    // (simulating indexing status transitions).
    let mut writer_handles = Vec::new();
    for i in 0..4 {
        let s = store.clone();
        writer_handles.push(tokio::spawn(async move {
            for _ in 0..10 {
                let status = if i % 2 == 0 {
                    ProjectStatus::Indexing
                } else {
                    ProjectStatus::Ready
                };
                // Use the internal store setter (a write path) to mimic
                // how the indexing pipeline marks status transitions.
                let conn = s.write_conn().await;
                let now = chrono::Utc::now().to_rfc3339();
                let _ = conn.execute(
                    "UPDATE projects SET status = ?1, updated_at = ?2 WHERE id = ?3",
                    rusqlite::params![status.as_str(), now, "maj3-dl"],
                );
                drop(conn);
            }
        }));
    }

    for h in reader_handles {
        h.await.expect("reader task panicked");
    }
    for h in writer_handles {
        h.await.expect("writer task panicked");
    }

    // Sanity: the project still exists after the storm.
    assert!(store.get_project("maj3-dl").await.unwrap().is_some());
}

/// Regression test for Maj-3: reads actually run in parallel. Acquire the
/// read guard in 8 concurrent tasks and hold each for a fixed sleep; with a
/// 4-slot pool the total wall time is roughly 2 rounds (~2× the sleep), vs 8
/// rounds for a single-mutex store. The bound is generous to avoid flakes on
/// CI but tight enough to detect a regression to a single slot.
///
/// Requires the multi-threaded tokio runtime — the default current-thread
/// runtime serializes tasks regardless of the pool size and would mask a
/// regression to a single slot.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn test_maj3_concurrent_reads_run_in_parallel() {
    let store = std::sync::Arc::new(test_store());

    const READERS: usize = 8;
    const HOLD: std::time::Duration = std::time::Duration::from_millis(40);

    let start = tokio::time::Instant::now();
    let mut handles = Vec::new();
    for _ in 0..READERS {
        let s = store.clone();
        handles.push(tokio::spawn(async move {
            let _guard = s.read_conn().await;
            tokio::time::sleep(HOLD).await;
        }));
    }
    for h in handles {
        h.await.unwrap();
    }
    let elapsed = start.elapsed();

    // Lower bound is ~READERS * HOLD (8 * 40 = 320ms) for a single-slot store.
    // With a 4-slot pool on a 4-thread runtime it should be ~2 rounds = ~80ms
    // + scheduling overhead. Bound at half the single-slot time to detect a
    // regression to a single shared connection while staying above scheduling
    // noise on a slow CI host.
    let single_slot_baseline = HOLD * READERS as u32;
    let parallel_cap = single_slot_baseline / 2;
    assert!(
        elapsed < parallel_cap,
        "concurrent reads took {:?}, expected parallel completion well under {:?} — \
         read pool may have regressed to a single slot",
        elapsed,
        parallel_cap,
    );
}

// ---------------------------------------------------------------------------
// RAG P2: per-file batch store must be a single atomic transaction.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_insert_chunks_with_embeddings_batch() {
    let store = test_store();
    store
        .create_project(&make_test_project("batch", "Batch", "/tmp/batch"))
        .await
        .unwrap();

    let file = FileRecord {
        id: None,
        project_id: "batch".to_string(),
        relative_path: "src/lib.rs".to_string(),
        file_hash: "hash".to_string(),
        file_size: 42,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 2,
    };
    let file_id = store.upsert_file(&file).await.unwrap();

    let chunks: Vec<ChunkRow> = (0..2)
        .map(|i| ChunkRow {
            id: None,
            project_id: "batch".to_string(),
            file_id,
            chunk_index: i,
            content: format!("fn part_{i}() {{}}"),
            chunk_type: "code".to_string(),
            language: Some("rust".to_string()),
            start_line: 1,
            end_line: 2,
            metadata: serde_json::json!({}),
        })
        .collect();

    let mut e0 = vec![0.0f32; 768];
    e0[0] = 1.0;
    let mut e1 = vec![0.0f32; 768];
    e1[1] = 1.0;
    let embeddings = vec![e0, e1];

    store
        .insert_chunks_with_embeddings(&chunks, &embeddings, 768)
        .await
        .unwrap();

    let stored = store.get_file_chunks(file_id).await.unwrap();
    assert_eq!(stored.len(), 2);
    assert_eq!(stored[0].content, "fn part_0() {}");
    assert_eq!(stored[1].content, "fn part_1() {}");

    // Embeddings landed: searching for the first embedding returns part_0.
    let mut query = vec![0.0f32; 768];
    query[0] = 1.0;
    let results = store
        .search_similar("batch", &query, 10, 0.0)
        .await
        .unwrap();
    assert!(!results.is_empty());
    assert_eq!(results[0].content, "fn part_0() {}");
}

// ---------------------------------------------------------------------------
// Atomic per-file replacement: the file-row upsert (which writes the new
// content hash), the stale-chunk delete, and the new-chunk insert commit
// together or not at all.
// ---------------------------------------------------------------------------

/// Replacing a file's index swaps the whole unit: the row carries the new
/// hash, the old chunks/embeddings/statistics are gone, and only the new
/// version is stored and searchable.
#[tokio::test]
async fn test_replace_file_index_swaps_file_state_atomically() {
    let store = test_store();
    store
        .create_project(&make_test_project("swap", "Swap", "/tmp/swap"))
        .await
        .unwrap();

    // Previous index state: two chunks with distinct embeddings.
    let file = FileRecord {
        id: None,
        project_id: "swap".to_string(),
        relative_path: "src/lib.rs".to_string(),
        file_hash: "old-hash".to_string(),
        file_size: 10,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 2,
    };
    let file_id = store.upsert_file(&file).await.unwrap();
    let old_chunks: Vec<ChunkRow> = (0..2)
        .map(|i| ChunkRow {
            id: None,
            project_id: "swap".to_string(),
            file_id,
            chunk_index: i,
            content: format!("old content {i} with token oldtoken{i}"),
            chunk_type: "text".to_string(),
            language: None,
            start_line: 1,
            end_line: 1,
            metadata: serde_json::json!({}),
        })
        .collect();
    let old_embeddings: Vec<Vec<f32>> = (0..2)
        .map(|i| {
            let mut v = vec![0.0f32; 768];
            v[i] = 1.0;
            v
        })
        .collect();
    store
        .insert_chunks_with_embeddings(&old_chunks, &old_embeddings, 768)
        .await
        .unwrap();

    // New version of the file: new hash, a single new chunk. The caller's
    // chunk_count is deliberately wrong — the store must derive the stored
    // count from the rows it actually commits.
    let new_file = FileRecord {
        file_hash: "new-hash".to_string(),
        file_size: 20,
        chunk_count: 99,
        ..file.clone()
    };
    let new_chunk = RawChunk {
        content: "new content with token newtoken".to_string(),
        chunk_type: ChunkType::Text,
        language: None,
        start_line: 1,
        end_line: 3,
        metadata: serde_json::json!({}),
    };
    let mut new_embedding = vec![0.0f32; 768];
    new_embedding[5] = 1.0;
    store
        .replace_file_index(&new_file, &[new_chunk], &[new_embedding], 768, &|| Ok(()))
        .await
        .unwrap();

    // The file row carries the new hash and the new chunk count.
    let stored = store
        .get_file_by_path("swap", "src/lib.rs")
        .await
        .unwrap()
        .expect("replaced file must remain tracked");
    assert_eq!(stored.file_hash, "new-hash");
    assert_eq!(stored.chunk_count, 1);

    // Exactly the new chunk remains, under the same file id.
    let chunks = store.get_file_chunks(file_id).await.unwrap();
    assert_eq!(chunks.len(), 1);
    assert_eq!(chunks[0].content, "new content with token newtoken");

    // Old embeddings were removed with their chunks; the new one is the
    // only vector left for the project.
    let mut query = vec![0.0f32; 768];
    query[5] = 1.0;
    let results = store.search_similar("swap", &query, 10, 0.0).await.unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].content, "new content with token newtoken");

    // Corpus statistics describe exactly the surviving chunk: the deleted
    // chunks' terms must not linger.
    let stats = store.load_corpus_stats("swap").await.unwrap();
    assert_eq!(stats.doc_count, 1);
    assert_eq!(stats.doc_freq.get("newtoken"), Some(&1));
    assert_eq!(stats.doc_freq.get("oldtoken0"), None);
    assert_eq!(stats.doc_freq.get("oldtoken1"), None);
}

/// A chunk/embedding count mismatch is rejected before any statement runs:
/// committing a new content hash over chunks whose vectors are missing would
/// leave them unsearchable while the file appears up-to-date to the next
/// indexing pass.
#[tokio::test]
async fn test_replace_file_index_rejects_embedding_count_mismatch() {
    let store = test_store();
    store
        .create_project(&make_test_project("mismatch", "Mismatch", "/tmp/mismatch"))
        .await
        .unwrap();

    // Previous index state: one chunk with one embedding.
    let file = FileRecord {
        id: None,
        project_id: "mismatch".to_string(),
        relative_path: "src/lib.rs".to_string(),
        file_hash: "old-hash".to_string(),
        file_size: 10,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 1,
    };
    let file_id = store.upsert_file(&file).await.unwrap();
    let old_chunk = ChunkRow {
        id: None,
        project_id: "mismatch".to_string(),
        file_id,
        chunk_index: 0,
        content: "old chunk oldtoken".to_string(),
        chunk_type: "text".to_string(),
        language: None,
        start_line: 1,
        end_line: 1,
        metadata: serde_json::json!({}),
    };
    let mut old_embedding = vec![0.0f32; 768];
    old_embedding[1] = 1.0;
    store
        .insert_chunks_with_embeddings(&[old_chunk], &[old_embedding], 768)
        .await
        .unwrap();

    // Two chunks but only one vector: a shape that would strand a chunk
    // without a vector row under the new hash.
    let new_file = FileRecord {
        file_hash: "new-hash".to_string(),
        file_size: 20,
        chunk_count: 2,
        ..file.clone()
    };
    let new_chunks = vec![
        RawChunk {
            content: "new chunk one".to_string(),
            chunk_type: ChunkType::Text,
            language: None,
            start_line: 1,
            end_line: 2,
            metadata: serde_json::json!({}),
        },
        RawChunk {
            content: "new chunk two".to_string(),
            chunk_type: ChunkType::Text,
            language: None,
            start_line: 2,
            end_line: 3,
            metadata: serde_json::json!({}),
        },
    ];
    let mut short_embedding = vec![0.0f32; 768];
    short_embedding[2] = 1.0;
    let result = store
        .replace_file_index(&new_file, &new_chunks, &[short_embedding], 768, &|| Ok(()))
        .await;
    let err = result.expect_err("count mismatch must be rejected");
    assert!(
        err.to_string().contains("embedding"),
        "error must name the mismatch: {err}"
    );

    // The previous state is fully intact — the guard fired before any
    // statement, and nothing about the file changed.
    let stored = store
        .get_file_by_path("mismatch", "src/lib.rs")
        .await
        .unwrap()
        .expect("file row must survive the rejected replacement");
    assert_eq!(stored.file_hash, "old-hash");
    let chunks = store.get_file_chunks(file_id).await.unwrap();
    assert_eq!(chunks.len(), 1);
    assert_eq!(chunks[0].content, "old chunk oldtoken");
}

/// Vector-length validation: a replaced file's embeddings must be uniform,
/// must fit the vector column, and must match the project's recorded
/// embedding dimension. The insert path would otherwise zero-pad or
/// truncate a mismatched vector, silently distorting search while the file
/// appears fully indexed at its new hash.
#[tokio::test]
async fn test_replace_file_index_rejects_mismatched_embedding_dimensions() {
    let store = test_store();
    store
        .create_project(&make_test_project("dims", "Dims", "/tmp/dims"))
        .await
        .unwrap();
    store.set_embedding_dimension("dims", 768).await.unwrap();

    // Previous index state: one chunk with a 768-dimensional embedding.
    let file = FileRecord {
        id: None,
        project_id: "dims".to_string(),
        relative_path: "src/lib.rs".to_string(),
        file_hash: "old-hash".to_string(),
        file_size: 10,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 1,
    };
    let file_id = store.upsert_file(&file).await.unwrap();
    let old_chunk = ChunkRow {
        id: None,
        project_id: "dims".to_string(),
        file_id,
        chunk_index: 0,
        content: "old chunk".to_string(),
        chunk_type: "text".to_string(),
        language: None,
        start_line: 1,
        end_line: 1,
        metadata: serde_json::json!({}),
    };
    let mut old_embedding = vec![0.0f32; 768];
    old_embedding[1] = 1.0;
    store
        .insert_chunks_with_embeddings(&[old_chunk], &[old_embedding], 768)
        .await
        .unwrap();

    let new_file = FileRecord {
        file_hash: "new-hash".to_string(),
        file_size: 20,
        chunk_count: 2,
        ..file.clone()
    };
    let new_chunk = || RawChunk {
        content: "new chunk".to_string(),
        chunk_type: ChunkType::Text,
        language: None,
        start_line: 1,
        end_line: 2,
        metadata: serde_json::json!({}),
    };

    // Inconsistent slice: vectors of different lengths within one unit
    // would be padded/truncated to different degrees.
    let mixed = vec![
        {
            let mut v = vec![0.0f32; 768];
            v[0] = 1.0;
            v
        },
        {
            let mut v = vec![0.0f32; 512];
            v[1] = 1.0;
            v
        },
    ];
    let result = store
        .replace_file_index(&new_file, &[new_chunk(), new_chunk()], &mixed, 768, &|| {
            Ok(())
        })
        .await;
    assert!(
        result.is_err(),
        "an embedding slice mixing vector lengths must be rejected"
    );

    // Uniform length, but not the project's recorded dimension: a proxy
    // mixing models mid-run produces exactly this shape.
    let mut short = vec![0.0f32; 512];
    short[2] = 1.0;
    let result = store
        .replace_file_index(&new_file, &[new_chunk()], &[short], 768, &|| Ok(()))
        .await;
    assert!(
        result.is_err(),
        "vectors must match the project's recorded embedding dimension"
    );

    // Exceeding the vector column width would be silently truncated.
    let mut oversized = vec![0.0f32; 768];
    oversized[3] = 1.0;
    oversized.resize(2000, 0.0);
    let result = store
        .replace_file_index(&new_file, &[new_chunk()], &[oversized], 768, &|| Ok(()))
        .await;
    assert!(
        result.is_err(),
        "vectors longer than the vector column must be rejected, not truncated"
    );

    // Every rejection fired before any write: the previous state is intact.
    let stored = store
        .get_file_by_path("dims", "src/lib.rs")
        .await
        .unwrap()
        .expect("file row must survive the rejected replacements");
    assert_eq!(stored.file_hash, "old-hash");
    let chunks = store.get_file_chunks(file_id).await.unwrap();
    assert_eq!(chunks.len(), 1);
    assert_eq!(chunks[0].content, "old chunk");
}

/// A dimension-switching rebuild never writes over the recorded dimension at
/// the store level: the write path has no exemption, so uniform vectors that
/// disagree with the recorded dimension are rejected even when they match the
/// caller's probed dimension. The indexing pipeline handles a legitimate
/// space change by purging the index and recording the new dimension before
/// it writes (see the preparation phase), which makes every later write
/// agree with the record.
#[tokio::test]
async fn test_replace_file_index_rejects_foreign_space_without_exemption() {
    let store = test_store();
    store
        .create_project(&make_test_project("noflag", "NoFlag", "/tmp/noflag"))
        .await
        .unwrap();
    store.set_embedding_dimension("noflag", 768).await.unwrap();

    let file = FileRecord {
        id: None,
        project_id: "noflag".to_string(),
        relative_path: "src/lib.rs".to_string(),
        file_hash: "old-hash".to_string(),
        file_size: 10,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 1,
    };
    let file_id = store.upsert_file(&file).await.unwrap();
    let old_chunk = ChunkRow {
        id: None,
        project_id: "noflag".to_string(),
        file_id,
        chunk_index: 0,
        content: "old chunk".to_string(),
        chunk_type: "text".to_string(),
        language: None,
        start_line: 1,
        end_line: 1,
        metadata: serde_json::json!({}),
    };
    let mut old_embedding = vec![0.0f32; 768];
    old_embedding[1] = 1.0;
    store
        .insert_chunks_with_embeddings(&[old_chunk], &[old_embedding], 768)
        .await
        .unwrap();

    let new_file = FileRecord {
        file_hash: "new-hash".to_string(),
        file_size: 20,
        chunk_count: 1,
        ..file.clone()
    };
    let new_chunk = || RawChunk {
        content: "rebuilt chunk".to_string(),
        chunk_type: ChunkType::Text,
        language: None,
        start_line: 1,
        end_line: 2,
        metadata: serde_json::json!({}),
    };
    let mut foreign = vec![0.0f32; 512];
    foreign[2] = 1.0;

    let result = store
        .replace_file_index(&new_file, &[new_chunk()], &[foreign], 512, &|| Ok(()))
        .await;
    assert!(
        result.is_err(),
        "a write into a foreign space must be rejected even when the caller names its own dimension"
    );
    let stored = store
        .get_file_by_path("noflag", "src/lib.rs")
        .await
        .unwrap()
        .expect("file row must survive the rejected write");
    assert_eq!(
        stored.file_hash, "old-hash",
        "the rejected write must not commit its hash"
    );
    assert_eq!(
        store.get_embedding_dimension("noflag").await.unwrap(),
        768,
        "the recorded dimension must be untouched by the rejected write"
    );
}

/// The purge removes every trace of a project's index state in one
/// transaction and records the dimension future vectors will belong to, so
/// a dimension-switching rebuild can start from a clean, consistent space.
#[tokio::test]
async fn test_purge_project_index_removes_all_index_state_and_records_dimension() {
    let store = test_store();
    store
        .create_project(&make_test_project("purge", "Purge", "/tmp/purge"))
        .await
        .unwrap();
    store.set_embedding_dimension("purge", 768).await.unwrap();

    let file = FileRecord {
        id: None,
        project_id: "purge".to_string(),
        relative_path: "src/lib.rs".to_string(),
        file_hash: "h".to_string(),
        file_size: 10,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 1,
    };
    let file_id = store.upsert_file(&file).await.unwrap();
    let chunk = ChunkRow {
        id: None,
        project_id: "purge".to_string(),
        file_id,
        chunk_index: 0,
        content: "chunk with purgeable terms".to_string(),
        chunk_type: "text".to_string(),
        language: None,
        start_line: 1,
        end_line: 1,
        metadata: serde_json::json!({}),
    };
    let mut embedding = vec![0.0f32; 768];
    embedding[1] = 1.0;
    store
        .insert_chunks_with_embeddings(&[chunk], &[embedding], 768)
        .await
        .unwrap();
    store
        .update_project_stats("purge", 1, 1, 10, Some("2024-01-01"))
        .await
        .unwrap();

    // Sanity: the state exists and is searchable before the purge.
    let mut query = vec![0.0f32; 768];
    query[1] = 1.0;
    assert!(!store
        .search_similar("purge", &query, 10, 0.0)
        .await
        .unwrap()
        .is_empty());

    store.purge_project_index("purge", 512).await.unwrap();

    let stored = store.get_file_by_path("purge", "src/lib.rs").await.unwrap();
    assert!(stored.is_none(), "file rows must be purged");
    let chunks = store.get_file_chunks(file_id).await.unwrap();
    assert!(chunks.is_empty(), "chunks must be purged");
    assert!(
        store
            .search_similar("purge", &query, 10, 0.0)
            .await
            .unwrap()
            .is_empty(),
        "vectors must be purged"
    );
    let stats = store.load_corpus_stats("purge").await.unwrap();
    assert_eq!(stats.doc_count, 0, "corpus statistics must be purged");
    assert_eq!(
        store.get_embedding_dimension("purge").await.unwrap(),
        512,
        "the purge must record the dimension future vectors will use"
    );
}

/// The standalone per-file insert path enforces the same embedding shape
/// contract as the atomic replacement: count mismatch, wrong vector length
/// against the project's recorded dimension, and over-wide vectors are all
/// rejected before any row is written.
#[tokio::test]
async fn test_insert_chunks_with_embeddings_enforces_shape() {
    let store = test_store();
    store
        .create_project(&make_test_project("shape", "Shape", "/tmp/shape"))
        .await
        .unwrap();
    store.set_embedding_dimension("shape", 768).await.unwrap();

    let file = FileRecord {
        id: None,
        project_id: "shape".to_string(),
        relative_path: "src/lib.rs".to_string(),
        file_hash: "h".to_string(),
        file_size: 10,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 1,
    };
    let file_id = store.upsert_file(&file).await.unwrap();
    let chunk = |index: usize| ChunkRow {
        id: None,
        project_id: "shape".to_string(),
        file_id,
        chunk_index: index,
        content: format!("chunk {index}"),
        chunk_type: "text".to_string(),
        language: None,
        start_line: 1,
        end_line: 1,
        metadata: serde_json::json!({}),
    };

    // Fewer vectors than chunks.
    let result = store
        .insert_chunks_with_embeddings(&[chunk(0)], &[], 768)
        .await;
    assert!(
        result.is_err(),
        "missing vectors must be rejected, not skipped"
    );

    // More vectors than chunks.
    let two = vec![vec![0.0f32; 768], vec![0.0f32; 768]];
    let result = store
        .insert_chunks_with_embeddings(&[chunk(0)], &two, 768)
        .await;
    assert!(result.is_err(), "extra vectors must be rejected");

    // Right count, wrong length for the project's recorded dimension.
    let mut short = vec![0.0f32; 512];
    short[1] = 1.0;
    let result = store
        .insert_chunks_with_embeddings(&[chunk(0)], &[short], 768)
        .await;
    assert!(result.is_err(), "dimension drift must be rejected");

    // Longer than the vector column width would be silently truncated.
    let oversized = vec![0.0f32; 2000];
    let result = store
        .insert_chunks_with_embeddings(&[chunk(0)], &[oversized], 768)
        .await;
    assert!(
        result.is_err(),
        "over-wide vectors must be rejected, not truncated"
    );

    // Every rejection fired before any write: the file has no chunks.
    let chunks = store.get_file_chunks(file_id).await.unwrap();
    assert!(chunks.is_empty(), "rejected shapes must not commit rows");
}

/// Cancellation is honoured mid-insert (every 100 chunks) and rolls the
/// whole per-file unit back: no partial chunk state may survive an aborted
/// replacement, and the file keeps its previous hash.
#[tokio::test]
async fn test_replace_file_index_cancellation_mid_insert_leaves_previous_state() {
    let store = test_store();
    store
        .create_project(&make_test_project("cancel", "Cancel", "/tmp/cancel"))
        .await
        .unwrap();

    // Previous index state: one chunk with one embedding.
    let file = FileRecord {
        id: None,
        project_id: "cancel".to_string(),
        relative_path: "src/lib.rs".to_string(),
        file_hash: "old-hash".to_string(),
        file_size: 10,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 1,
    };
    let file_id = store.upsert_file(&file).await.unwrap();
    let old_chunk = ChunkRow {
        id: None,
        project_id: "cancel".to_string(),
        file_id,
        chunk_index: 0,
        content: "old chunk".to_string(),
        chunk_type: "text".to_string(),
        language: None,
        start_line: 1,
        end_line: 1,
        metadata: serde_json::json!({}),
    };
    let mut old_embedding = vec![0.0f32; 768];
    old_embedding[1] = 1.0;
    store
        .insert_chunks_with_embeddings(&[old_chunk], &[old_embedding], 768)
        .await
        .unwrap();

    // 150 replacement chunks: the callback fails on its second poll (chunk
    // 100), after the upsert/delete and the first hundred inserts are
    // already buffered inside the transaction.
    let new_file = FileRecord {
        file_hash: "new-hash".to_string(),
        file_size: 20,
        chunk_count: 150,
        ..file.clone()
    };
    let new_chunks: Vec<RawChunk> = (0..150)
        .map(|i| RawChunk {
            content: format!("new chunk {i} newtoken"),
            chunk_type: ChunkType::Text,
            language: None,
            start_line: i + 1,
            end_line: i + 1,
            metadata: serde_json::json!({}),
        })
        .collect();
    let new_embeddings: Vec<Vec<f32>> = (0..150).map(|_| vec![0.0f32; 768]).collect();

    let polls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let polls_for_callback = std::sync::Arc::clone(&polls);
    let check = move || {
        if polls_for_callback.fetch_add(1, Ordering::SeqCst) >= 1 {
            Err(musaed_lib::rag::error::RagError::Cancelled(
                "aborted mid-insert".to_string(),
            ))
        } else {
            Ok(())
        }
    };
    let result = store
        .replace_file_index(&new_file, &new_chunks, &new_embeddings, 768, &check)
        .await;
    assert!(
        matches!(result, Err(musaed_lib::rag::error::RagError::Cancelled(_))),
        "mid-insert cancellation must surface as cancelled, got: {result:?}"
    );

    // The rollback removed the buffered inserts AND the upsert/delete: the
    // file keeps its previous hash and chunk.
    let stored = store
        .get_file_by_path("cancel", "src/lib.rs")
        .await
        .unwrap()
        .expect("file row must survive the aborted replacement");
    assert_eq!(stored.file_hash, "old-hash");
    let chunks = store.get_file_chunks(file_id).await.unwrap();
    assert_eq!(chunks.len(), 1);
    assert_eq!(chunks[0].content, "old chunk");
}

/// Cancellation must abort the per-file unit even when it arrives during the
/// batched statistics pass (after the chunk insert loop has finished) — and
/// the transaction must roll back rather than commit the new file state.
#[tokio::test]
async fn test_replace_file_index_cancellation_during_statistics_pass_rolls_back() {
    let store = test_store();
    store
        .create_project(&make_test_project("cancelstats", "C", "/tmp/cancelstats"))
        .await
        .unwrap();

    let file = FileRecord {
        id: None,
        project_id: "cancelstats".to_string(),
        relative_path: "src/lib.rs".to_string(),
        file_hash: "old-hash".to_string(),
        file_size: 10,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 1,
    };
    let file_id = store.upsert_file(&file).await.unwrap();
    let old_chunk = ChunkRow {
        id: None,
        project_id: "cancelstats".to_string(),
        file_id,
        chunk_index: 0,
        content: "old chunk".to_string(),
        chunk_type: "text".to_string(),
        language: None,
        start_line: 1,
        end_line: 1,
        metadata: serde_json::json!({}),
    };
    let old_embedding = vec![0.0f32; 768];
    store
        .insert_chunks_with_embeddings(&[old_chunk], &[old_embedding], 768)
        .await
        .unwrap();

    let new_file = FileRecord {
        file_hash: "new-hash".to_string(),
        file_size: 20,
        chunk_count: 1,
        ..file.clone()
    };
    let new_chunk = RawChunk {
        content: "new chunk newtoken".to_string(),
        chunk_type: ChunkType::Text,
        language: None,
        start_line: 1,
        end_line: 2,
        metadata: serde_json::json!({}),
    };
    let new_embedding = vec![0.0f32; 768];

    // Poll sequence for one old and one new chunk: 1 = delete-phase
    // statistics aggregation, 2 = chunk insert loop, 3 = add-side statistics
    // aggregation, 4 = final pre-commit check. Aborting on poll 3 proves the
    // add-side statistics pass observes cancellation; without that poll the
    // unit would reach commit despite the abort.
    let polls = std::sync::Arc::new(AtomicU64::new(0));
    let polls_for_callback = std::sync::Arc::clone(&polls);
    let check = move || {
        if polls_for_callback.fetch_add(1, Ordering::SeqCst) >= 2 {
            Err(musaed_lib::rag::error::RagError::Cancelled(
                "aborted during statistics pass".to_string(),
            ))
        } else {
            Ok(())
        }
    };
    let result = store
        .replace_file_index(&new_file, &[new_chunk], &[new_embedding], 768, &check)
        .await;
    assert!(
        matches!(result, Err(musaed_lib::rag::error::RagError::Cancelled(_))),
        "cancellation during the statistics pass must surface, got: {result:?}"
    );

    // The whole unit rolled back: previous hash, previous chunk, and the raw
    // statistics tables still describe only the old chunk.
    let stored = store
        .get_file_by_path("cancelstats", "src/lib.rs")
        .await
        .unwrap()
        .expect("file row must survive the aborted replacement");
    assert_eq!(stored.file_hash, "old-hash");
    let chunks = store.get_file_chunks(file_id).await.unwrap();
    assert_eq!(chunks.len(), 1);
    assert_eq!(chunks[0].content, "old chunk");
    let (len_rows, len_sum, freq_rows) = raw_stats(&store, "cancelstats").await;
    assert_eq!(len_rows, 1);
    assert_eq!(len_sum, 2);
    assert_eq!(
        freq_rows,
        vec![("chunk".to_string(), 1), ("old".to_string(), 1)]
    );
}

/// An abort that arrives after the statistics pass has finished — between
/// its last aggregation poll and the commit — must also roll the unit back:
/// the final cancellation check runs before the caller can commit.
#[tokio::test]
async fn test_replace_file_index_cancellation_after_statistics_pass_rolls_back() {
    let store = test_store();
    store
        .create_project(&make_test_project("cancelend", "C", "/tmp/cancelend"))
        .await
        .unwrap();

    let file = FileRecord {
        id: None,
        project_id: "cancelend".to_string(),
        relative_path: "src/lib.rs".to_string(),
        file_hash: "old-hash".to_string(),
        file_size: 10,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 1,
    };
    let file_id = store.upsert_file(&file).await.unwrap();
    let old_chunk = ChunkRow {
        id: None,
        project_id: "cancelend".to_string(),
        file_id,
        chunk_index: 0,
        content: "old chunk".to_string(),
        chunk_type: "text".to_string(),
        language: None,
        start_line: 1,
        end_line: 1,
        metadata: serde_json::json!({}),
    };
    let old_embedding = vec![0.0f32; 768];
    store
        .insert_chunks_with_embeddings(&[old_chunk], &[old_embedding], 768)
        .await
        .unwrap();

    let new_file = FileRecord {
        file_hash: "new-hash".to_string(),
        file_size: 20,
        chunk_count: 1,
        ..file.clone()
    };
    let new_chunk = RawChunk {
        content: "new chunk newtoken".to_string(),
        chunk_type: ChunkType::Text,
        language: None,
        start_line: 1,
        end_line: 2,
        metadata: serde_json::json!({}),
    };
    let new_embedding = vec![0.0f32; 768];

    // Same poll sequence as above: polls 1 (delete-phase aggregation),
    // 2 (insert loop), and 3 (add-side aggregation) pass; poll 4 — the
    // final check before the unit returns to the caller for commit — aborts.
    let polls = std::sync::Arc::new(AtomicU64::new(0));
    let polls_for_callback = std::sync::Arc::clone(&polls);
    let check = move || {
        if polls_for_callback.fetch_add(1, Ordering::SeqCst) >= 3 {
            Err(musaed_lib::rag::error::RagError::Cancelled(
                "aborted after statistics pass".to_string(),
            ))
        } else {
            Ok(())
        }
    };
    let result = store
        .replace_file_index(&new_file, &[new_chunk], &[new_embedding], 768, &check)
        .await;
    assert!(
        matches!(result, Err(musaed_lib::rag::error::RagError::Cancelled(_))),
        "cancellation after the statistics pass must surface, got: {result:?}"
    );

    let stored = store
        .get_file_by_path("cancelend", "src/lib.rs")
        .await
        .unwrap()
        .expect("file row must survive the aborted replacement");
    assert_eq!(stored.file_hash, "old-hash");
    let chunks = store.get_file_chunks(file_id).await.unwrap();
    assert_eq!(chunks.len(), 1);
    assert_eq!(chunks[0].content, "old chunk");
    let (len_rows, len_sum, freq_rows) = raw_stats(&store, "cancelend").await;
    assert_eq!(len_rows, 1);
    assert_eq!(len_sum, 2);
    assert_eq!(
        freq_rows,
        vec![("chunk".to_string(), 1), ("old".to_string(), 1)]
    );
}

/// A failure while deleting the previous chunks must abort the ENTIRE
/// per-file replacement — including the file-row hash write — so the file
/// keeps its previous index state and the next indexing pass re-processes it.
#[tokio::test]
async fn test_replace_file_index_delete_failure_keeps_previous_state() {
    let store = test_store();
    store
        .create_project(&make_test_project("rb", "Rollback", "/tmp/rb"))
        .await
        .unwrap();

    // Previous index state: one chunk with one embedding.
    let file = FileRecord {
        id: None,
        project_id: "rb".to_string(),
        relative_path: "src/lib.rs".to_string(),
        file_hash: "old-hash".to_string(),
        file_size: 10,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 1,
    };
    let file_id = store.upsert_file(&file).await.unwrap();
    let old_chunk = ChunkRow {
        id: None,
        project_id: "rb".to_string(),
        file_id,
        chunk_index: 0,
        content: "old chunk oldtoken".to_string(),
        chunk_type: "text".to_string(),
        language: None,
        start_line: 1,
        end_line: 1,
        metadata: serde_json::json!({}),
    };
    let mut old_embedding = vec![0.0f32; 768];
    old_embedding[1] = 1.0;
    store
        .insert_chunks_with_embeddings(&[old_chunk], &[old_embedding], 768)
        .await
        .unwrap();

    // Block chunk deletions at the SQL level: the trigger aborts every
    // DELETE on chunks, simulating a storage failure mid-replacement.
    {
        let conn = store.write_conn().await;
        conn.execute_batch(
            "CREATE TRIGGER block_chunk_deletes BEFORE DELETE ON chunks BEGIN
                 SELECT RAISE(ABORT, 'chunk deletion blocked');
             END;",
        )
        .unwrap();
    }

    let new_file = FileRecord {
        file_hash: "new-hash".to_string(),
        file_size: 20,
        chunk_count: 1,
        ..file.clone()
    };
    let new_chunk = || RawChunk {
        content: "new chunk newtoken".to_string(),
        chunk_type: ChunkType::Text,
        language: None,
        start_line: 1,
        end_line: 2,
        metadata: serde_json::json!({}),
    };
    let mut new_embedding = vec![0.0f32; 768];
    new_embedding[2] = 1.0;
    let result = store
        .replace_file_index(
            &new_file,
            &[new_chunk()],
            &[new_embedding.clone()],
            768,
            &|| Ok(()),
        )
        .await;
    assert!(
        result.is_err(),
        "blocked chunk deletion must fail the whole per-file replacement"
    );

    // Nothing changed: the hash write rolled back together with the failed
    // delete, and the previous chunks/embeddings survive.
    let stored = store
        .get_file_by_path("rb", "src/lib.rs")
        .await
        .unwrap()
        .expect("file row must survive the failed replacement");
    assert_eq!(stored.file_hash, "old-hash", "hash write must roll back");
    let chunks = store.get_file_chunks(file_id).await.unwrap();
    assert_eq!(chunks.len(), 1);
    assert_eq!(chunks[0].content, "old chunk oldtoken");
    let mut old_query = vec![0.0f32; 768];
    old_query[1] = 1.0;
    let results = store
        .search_similar("rb", &old_query, 10, 0.0)
        .await
        .unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].content, "old chunk oldtoken");

    // Remove the blocker: the retry now succeeds and swaps the state, which
    // is what makes the next indexing pass able to repair the file.
    {
        let conn = store.write_conn().await;
        conn.execute_batch("DROP TRIGGER block_chunk_deletes;")
            .unwrap();
    }
    store
        .replace_file_index(&new_file, &[new_chunk()], &[new_embedding], 768, &|| Ok(()))
        .await
        .unwrap();
    let stored = store
        .get_file_by_path("rb", "src/lib.rs")
        .await
        .unwrap()
        .expect("replaced file must remain tracked");
    assert_eq!(stored.file_hash, "new-hash");
    let chunks = store.get_file_chunks(file_id).await.unwrap();
    assert_eq!(chunks.len(), 1);
    assert_eq!(chunks[0].content, "new chunk newtoken");
}

// ---------------------------------------------------------------------------
// RAG R7: delete_project must not orphan vec_chunks rows.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_delete_project_leaves_no_orphan_embeddings() {
    let store = test_store();
    for (pid, path) in [("victim", "/tmp/victim"), ("keeper", "/tmp/keeper")] {
        store
            .create_project(&make_test_project(pid, pid, path))
            .await
            .unwrap();
        let file = FileRecord {
            id: None,
            project_id: pid.to_string(),
            relative_path: "a.rs".to_string(),
            file_hash: "h".to_string(),
            file_size: 1,
            modified_at: "2024-01-01".to_string(),
            chunk_count: 1,
        };
        let file_id = store.upsert_file(&file).await.unwrap();
        let chunk = ChunkRow {
            id: None,
            project_id: pid.to_string(),
            file_id,
            chunk_index: 0,
            content: format!("fn {pid}() {{}}"),
            chunk_type: "code".to_string(),
            language: Some("rust".to_string()),
            start_line: 1,
            end_line: 1,
            metadata: serde_json::json!({}),
        };
        let mut embedding = vec![0.0f32; 768];
        embedding[0] = 1.0;
        store
            .insert_chunks_with_embeddings(&[chunk], &[embedding], 768)
            .await
            .unwrap();
    }

    store.delete_project("victim").await.unwrap();

    // Zero orphan vec rows may remain: every vec_chunks row must belong to
    // a chunk that still exists.
    let orphans: i64 = {
        let conn = store.read_conn().await;
        conn.query_row(
            "SELECT COUNT(*) FROM vec_chunks v WHERE NOT EXISTS \
             (SELECT 1 FROM chunks c WHERE c.id = v.chunk_id)",
            [],
            |row| row.get(0),
        )
        .unwrap()
    };
    assert_eq!(orphans, 0, "delete_project left orphan vec_chunks rows");

    // The surviving project is intact.
    let keeper_stats = store.get_project_stats("keeper").await.unwrap();
    assert_eq!(keeper_stats.chunk_count, 1);
    let mut query = vec![0.0f32; 768];
    query[0] = 1.0;
    let results = store
        .search_similar("keeper", &query, 10, 0.0)
        .await
        .unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].content, "fn keeper() {}");
}

// ---------------------------------------------------------------------------
// RAG R1: corpus-wide lexical search via chunks_fts.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_search_lexical_finds_keyword_matches_corpus_wide() {
    let store = test_store();
    store
        .create_project(&make_test_project("lex", "Lex", "/tmp/lex"))
        .await
        .unwrap();

    // Two files, three chunks; only one contains the rare term.
    let mut file_ids = Vec::new();
    for (path, chunks) in [
        ("a.rs", vec!["fn alpha() {}", "fn beta() {}"]),
        ("b.rs", vec!["fn handle_zephyr_shutdown() {}"]),
    ] {
        let file = FileRecord {
            id: None,
            project_id: "lex".to_string(),
            relative_path: path.to_string(),
            file_hash: "h".to_string(),
            file_size: 10,
            modified_at: "2024-01-01".to_string(),
            chunk_count: chunks.len(),
        };
        let file_id = store.upsert_file(&file).await.unwrap();
        file_ids.push(file_id);
        for (i, content) in chunks.iter().enumerate() {
            store_lexical_chunk(
                &store,
                ChunkRow {
                    id: None,
                    project_id: "lex".to_string(),
                    file_id,
                    chunk_index: i,
                    content: content.to_string(),
                    chunk_type: "code".to_string(),
                    language: Some("rust".to_string()),
                    start_line: 1,
                    end_line: 1,
                    metadata: serde_json::json!({}),
                },
            )
            .await;
        }
    }

    // Lexical match surfaces the chunk regardless of any vector window.
    let hits = store.search_lexical("lex", "zephyr", 10).await.unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].file_path, "b.rs");
    assert!(hits[0].content.contains("zephyr"));
    assert!(hits[0].score > 0.0 && hits[0].score <= 1.0);

    // Project scoping: no hits from another project.
    store
        .create_project(&make_test_project("other", "Other", "/tmp/other"))
        .await
        .unwrap();
    let other_hits = store.search_lexical("other", "zephyr", 10).await.unwrap();
    assert!(other_hits.is_empty());

    // Trigger sync check: deleting the file's chunks removes them from FTS.
    store.delete_file_chunks("lex", file_ids[1]).await.unwrap();
    let post_delete = store.search_lexical("lex", "zephyr", 10).await.unwrap();
    assert!(post_delete.is_empty());
}

#[tokio::test]
async fn test_search_lexical_safe_against_match_syntax() {
    let store = test_store();
    store
        .create_project(&make_test_project("inj", "Inj", "/tmp/inj"))
        .await
        .unwrap();

    // FTS5 syntax characters must not error out the query path.
    let hits = store
        .search_lexical("inj", "\" OR * (column: NEAR/", 10)
        .await
        .unwrap();
    assert!(hits.is_empty());

    // Whitespace-only query short-circuits.
    let empty = store.search_lexical("inj", "   ", 10).await.unwrap();
    assert!(empty.is_empty());
}

// ---------------------------------------------------------------------------
// RAG R1: the FTS5 rescue leg must not be structurally capped. A strong
// keyword match scores well above the old 0.4·BM25norm ceiling, so pure
// keyword hits the embedding model missed can genuinely surface.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_search_lexical_strong_match_scores_high() {
    let store = test_store();
    store
        .create_project(&make_test_project("rescue", "Rescue", "/tmp/rescue"))
        .await
        .unwrap();

    // A realistic corpus: several chunks, only one containing the rare term.
    // A single-document corpus yields a near-zero FTS5 bm25 rank (IDF ~ 0),
    // which would not exercise the rescue leg meaningfully.
    for (path, chunks) in [
        (
            "a.rs",
            vec!["fn alpha() {}", "fn beta() {}", "fn gamma() {}"],
        ),
        (
            "b.rs",
            vec!["fn delta() {}", "fn epsilon() {}", "fn zeta() {}"],
        ),
        ("c.rs", vec!["fn handle_zephyr_shutdown() {}"]),
    ] {
        let file = FileRecord {
            id: None,
            project_id: "rescue".to_string(),
            relative_path: path.to_string(),
            file_hash: "h".to_string(),
            file_size: 10,
            modified_at: "2024-01-01".to_string(),
            chunk_count: chunks.len(),
        };
        let file_id = store.upsert_file(&file).await.unwrap();
        for (i, content) in chunks.iter().enumerate() {
            store_lexical_chunk(
                &store,
                ChunkRow {
                    id: None,
                    project_id: "rescue".to_string(),
                    file_id,
                    chunk_index: i,
                    content: content.to_string(),
                    chunk_type: "code".to_string(),
                    language: Some("rust".to_string()),
                    start_line: 1,
                    end_line: 1,
                    metadata: serde_json::json!({}),
                },
            )
            .await;
        }
    }

    let hits = store.search_lexical("rescue", "zephyr", 10).await.unwrap();
    assert_eq!(hits.len(), 1);
    assert!(hits[0].content.contains("zephyr"));
    // A strong rare-term match must score above 0.4, proving the rescue leg
    // is not capped at 0.4·BM25norm.
    assert!(
        hits[0].score > 0.4,
        "strong lexical match should score > 0.4, got {}",
        hits[0].score
    );
}

// ---------------------------------------------------------------------------
// Regression: BM25 corpus stats must be scoped per project. The v4 tables
// were global, so IDF and average length were computed across all projects
// while doc_count was filtered per project — a division mismatch that
// corrupted hybrid scores with 2+ projects.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_corpus_stats_isolated_per_project() {
    let store = test_store();
    store
        .create_project(&make_test_project("pa", "A", "/tmp/pa"))
        .await
        .unwrap();
    store
        .create_project(&make_test_project("pb", "B", "/tmp/pb"))
        .await
        .unwrap();

    // Insert one chunk per project with distinct term sets and lengths.
    for (project, content) in [("pa", "alpha beta gamma delta epsilon"), ("pb", "alpha")] {
        let file = FileRecord {
            id: None,
            project_id: project.to_string(),
            relative_path: "f.rs".to_string(),
            file_hash: "h".to_string(),
            file_size: 10,
            modified_at: "2024-01-01".to_string(),
            chunk_count: 1,
        };
        let file_id = store.upsert_file(&file).await.unwrap();
        store_lexical_chunk(
            &store,
            ChunkRow {
                id: None,
                project_id: project.to_string(),
                file_id,
                chunk_index: 0,
                content: content.to_string(),
                chunk_type: "code".to_string(),
                language: Some("rust".to_string()),
                start_line: 1,
                end_line: 1,
                metadata: serde_json::json!({}),
            },
        )
        .await;
    }

    let pa = store.load_corpus_stats("pa").await.unwrap();
    let pb = store.load_corpus_stats("pb").await.unwrap();

    // doc_count is per project.
    assert_eq!(pa.doc_count, 1);
    assert_eq!(pb.doc_count, 1);

    // avg_doc_len must be per project: pa has 5 tokens, pb has 1. If the
    // tables were global, pa's average would be diluted by pb's short chunk.
    assert_eq!(pa.avg_doc_len, 5.0);
    assert_eq!(pb.avg_doc_len, 1.0);

    // doc_freq must be per project: "alpha" appears in both, but the
    // project-specific terms must not leak across.
    assert_eq!(pa.doc_freq.get("beta"), Some(&1));
    assert_eq!(pb.doc_freq.get("beta"), None);
    assert_eq!(pa.doc_freq.get("alpha"), Some(&1));
    assert_eq!(pb.doc_freq.get("alpha"), Some(&1));
}

// ---------------------------------------------------------------------------
// Regression: bm25_doc_freq must record *document* frequency — the number of
// chunks containing a term — not the term's total occurrence count. Occurrence
// counts can exceed doc_count and drive the BM25 IDF log argument negative.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_doc_freq_counts_documents_not_occurrences() {
    let store = test_store();
    store
        .create_project(&make_test_project("df", "DF", "/tmp/df"))
        .await
        .unwrap();

    let file = FileRecord {
        id: None,
        project_id: "df".to_string(),
        relative_path: "f.rs".to_string(),
        file_hash: "h".to_string(),
        file_size: 10,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 2,
    };
    let file_id = store.upsert_file(&file).await.unwrap();

    // Chunk 1: "alpha" appears 3 times — still ONE document containing it.
    // Chunk 2: "alpha" once + "beta" once.
    for (chunk_index, content) in [(0, "alpha alpha alpha"), (1, "alpha beta")] {
        store_lexical_chunk(
            &store,
            ChunkRow {
                id: None,
                project_id: "df".to_string(),
                file_id,
                chunk_index,
                content: content.to_string(),
                chunk_type: "code".to_string(),
                language: Some("rust".to_string()),
                start_line: 1,
                end_line: 1,
                metadata: serde_json::json!({}),
            },
        )
        .await;
    }

    let stats = store.load_corpus_stats("df").await.unwrap();
    assert_eq!(stats.doc_count, 2);
    // "alpha" is in 2 documents (not 4 occurrences); "beta" in 1.
    assert_eq!(stats.doc_freq.get("alpha"), Some(&2));
    assert_eq!(stats.doc_freq.get("beta"), Some(&1));
    // avg_doc_len uses token lengths (3 and 2) as before.
    assert_eq!(stats.avg_doc_len, 2.5);
}

// ---------------------------------------------------------------------------
// Regression: deleting a file (stale-file cleanup during reindex) must remove
// its chunks' BM25 stats. Previously `delete_file` bypassed the stats tables,
// leaving stale doc_freq/doc_len entries that inflated IDF and avg_doc_len.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_delete_file_removes_corpus_stats() {
    let store = test_store();
    store
        .create_project(&make_test_project("pdel", "PD", "/tmp/pdel"))
        .await
        .unwrap();

    let mut file_ids = Vec::new();
    for (name, content) in [("a.rs", "apple banana"), ("b.rs", "cherry durian")] {
        let file = FileRecord {
            id: None,
            project_id: "pdel".to_string(),
            relative_path: name.to_string(),
            file_hash: "h".to_string(),
            file_size: 10,
            modified_at: "2024-01-01".to_string(),
            chunk_count: 1,
        };
        let file_id = store.upsert_file(&file).await.unwrap();
        file_ids.push(file_id);
        store_lexical_chunk(
            &store,
            ChunkRow {
                id: None,
                project_id: "pdel".to_string(),
                file_id,
                chunk_index: 0,
                content: content.to_string(),
                chunk_type: "code".to_string(),
                language: Some("rust".to_string()),
                start_line: 1,
                end_line: 1,
                metadata: serde_json::json!({}),
            },
        )
        .await;
    }

    // Delete the second file (the stale-cleanup path used by reindex).
    store.delete_file(file_ids[1], &|| Ok(())).await.unwrap();

    let stats = store.load_corpus_stats("pdel").await.unwrap();
    assert_eq!(stats.doc_count, 1);
    // Deleted chunk's terms must not linger in the stats.
    assert_eq!(stats.doc_freq.get("cherry"), None);
    assert_eq!(stats.doc_freq.get("durian"), None);
    assert_eq!(stats.doc_freq.get("apple"), Some(&1));
    assert_eq!(stats.doc_freq.get("banana"), Some(&1));
    // avg_doc_len must reflect only the surviving 2-token chunk.
    assert_eq!(stats.avg_doc_len, 2.0);
}

// ---------------------------------------------------------------------------
// Batched corpus-statistics writes: per-term maintenance is aggregated and
// applied with multi-row statements capped at 100 tuples each. Exactness must
// survive the statement cap — a batch larger than one statement (263 chunks
// and 264 distinct terms here) must produce the same document frequencies,
// lengths, and averages as per-chunk maintenance, and removal must decrement
// by exactly the removed chunks' contribution.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_stats_batching_preserves_exact_counts_across_statement_batches() {
    let store = test_store();
    store
        .create_project(&make_test_project("batchstat", "B", "/tmp/batchstat"))
        .await
        .unwrap();

    // File A: 260 chunks sharing "shared" plus one unique lowercase term
    // each — both the per-chunk length rows (one per chunk) and the term
    // deltas (261 unique terms) span more than one multi-row statement.
    let file_a = FileRecord {
        id: None,
        project_id: "batchstat".to_string(),
        relative_path: "a.rs".to_string(),
        file_hash: "h".to_string(),
        file_size: 10,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 260,
    };
    let file_a_id = store.upsert_file(&file_a).await.unwrap();
    let chunks_a: Vec<ChunkRow> = (0..260)
        .map(|i| ChunkRow {
            id: None,
            project_id: "batchstat".to_string(),
            file_id: file_a_id,
            chunk_index: i,
            content: format!("shared ztok{i}"),
            chunk_type: "text".to_string(),
            language: None,
            start_line: i + 1,
            end_line: i + 1,
            metadata: serde_json::json!({}),
        })
        .collect();
    let embeddings_a: Vec<Vec<f32>> = (0..260).map(|_| vec![0.0f32; 768]).collect();
    store
        .insert_chunks_with_embeddings(&chunks_a, &embeddings_a, 768)
        .await
        .unwrap();

    // File B: 3 chunks on the same shared term, inserted in a second call.
    let file_b = FileRecord {
        id: None,
        project_id: "batchstat".to_string(),
        relative_path: "b.rs".to_string(),
        file_hash: "h".to_string(),
        file_size: 10,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 3,
    };
    let file_b_id = store.upsert_file(&file_b).await.unwrap();
    let chunks_b: Vec<ChunkRow> = (0..3)
        .map(|i| ChunkRow {
            id: None,
            project_id: "batchstat".to_string(),
            file_id: file_b_id,
            chunk_index: i,
            content: format!("shared ytok{i}"),
            chunk_type: "text".to_string(),
            language: None,
            start_line: i + 1,
            end_line: i + 1,
            metadata: serde_json::json!({}),
        })
        .collect();
    let embeddings_b: Vec<Vec<f32>> = (0..3).map(|_| vec![0.0f32; 768]).collect();
    store
        .insert_chunks_with_embeddings(&chunks_b, &embeddings_b, 768)
        .await
        .unwrap();

    // Assert the RAW tables first: the batched write path itself must have
    // produced these rows. Going only through load_corpus_stats would let a
    // rebuild silently repair (and thereby mask) a maintenance defect.
    let (len_rows, len_sum, freq_rows) = raw_stats(&store, "batchstat").await;
    assert_eq!(len_rows, 263, "one length row per chunk");
    assert_eq!(len_sum, 526, "263 chunks × 2 tokens");
    assert_eq!(freq_rows.len(), 264, "263 unique terms plus the shared one");
    assert_eq!(
        freq_rows.first(),
        Some(&("shared".to_string(), 263)),
        "the shared term appears in every chunk exactly once"
    );
    assert!(freq_rows.iter().skip(1).all(|(_, n)| *n == 1));

    // The served statistics agree with the raw rows. Every chunk carries
    // exactly 2 tokens; every term except "shared" is present in exactly one
    // chunk. The 260 length rows and 264 term deltas exceed the 100-tuple
    // statement cap, so they span several statements — terms early, late,
    // and in the middle of the sorted batch must all have landed exactly
    // once.
    let stats = store.load_corpus_stats("batchstat").await.unwrap();
    assert_eq!(stats.doc_count, 263);
    assert_eq!(stats.doc_freq.get("shared"), Some(&263));
    assert_eq!(stats.doc_freq.get("ztok0"), Some(&1));
    assert_eq!(stats.doc_freq.get("ztok149"), Some(&1));
    assert_eq!(stats.doc_freq.get("ztok150"), Some(&1));
    assert_eq!(stats.doc_freq.get("ztok259"), Some(&1));
    assert_eq!(stats.doc_freq.get("ytok2"), Some(&1));
    assert_eq!(stats.doc_freq.len(), 264);
    assert_eq!(stats.avg_doc_len, 2.0);

    // Deleting file A decrements the shared term by exactly its 260 chunks
    // and drops every term only file A carried, across both statements.
    store.delete_file(file_a_id, &|| Ok(())).await.unwrap();

    // Raw tables again, before any rebuild could mask a removal defect.
    let (len_rows, len_sum, freq_rows) = raw_stats(&store, "batchstat").await;
    assert_eq!(len_rows, 3, "only file B's length rows remain");
    assert_eq!(len_sum, 6);
    assert_eq!(
        freq_rows.len(),
        4,
        "only the shared term and file B's three"
    );
    assert_eq!(freq_rows.first(), Some(&("shared".to_string(), 3)));
    assert!(freq_rows.iter().skip(1).all(|(_, n)| *n == 1));

    let stats = store.load_corpus_stats("batchstat").await.unwrap();
    assert_eq!(stats.doc_count, 3);
    assert_eq!(stats.doc_freq.get("shared"), Some(&3));
    assert_eq!(stats.doc_freq.get("ztok0"), None);
    assert_eq!(stats.doc_freq.get("ztok259"), None);
    assert_eq!(stats.doc_freq.get("ytok0"), Some(&1));
    assert_eq!(stats.doc_freq.get("ytok2"), Some(&1));
    assert_eq!(stats.doc_freq.len(), 4);
    assert_eq!(stats.avg_doc_len, 2.0);
}

/// When a project has chunks but empty statistics tables (the state schema
/// migrations leave behind), loading the corpus statistics must rebuild them
/// from `chunks` and return exact values. The rebuild must scope its deletes
/// to the one project so a coexisting project's statistics rows survive.
#[tokio::test]
async fn test_corpus_statistics_rebuild_from_empty_tables_restores_exact_counts() {
    let store = test_store();
    store
        .create_project(&make_test_project("rebuild", "R", "/tmp/rebuild"))
        .await
        .unwrap();
    store
        .create_project(&make_test_project("other", "O", "/tmp/other"))
        .await
        .unwrap();

    let seed = async |project: &str, contents: &[&str]| {
        let file = FileRecord {
            id: None,
            project_id: project.to_string(),
            relative_path: "f.rs".to_string(),
            file_hash: "h".to_string(),
            file_size: 10,
            modified_at: "2024-01-01".to_string(),
            chunk_count: contents.len(),
        };
        let file_id = store.upsert_file(&file).await.unwrap();
        for (i, content) in contents.iter().enumerate() {
            store_lexical_chunk(
                &store,
                ChunkRow {
                    id: None,
                    project_id: project.to_string(),
                    file_id,
                    chunk_index: i,
                    content: content.to_string(),
                    chunk_type: "text".to_string(),
                    language: None,
                    start_line: i + 1,
                    end_line: i + 1,
                    metadata: serde_json::json!({}),
                },
            )
            .await;
        }
    };
    seed("rebuild", &["alpha beta", "alpha gamma", "delta"]).await;
    seed("other", &["zeta"]).await;

    // Simulate the migrated-empty state: chunks exist, statistics tables are
    // wiped. Wipe only the "rebuild" project's rows so the scoping of the
    // rebuild's deletes is observable against "other"'s live rows.
    {
        let conn = store.write_conn().await;
        conn.execute_batch(
            "DELETE FROM bm25_doc_len WHERE project_id = 'rebuild';
             DELETE FROM bm25_doc_freq WHERE project_id = 'rebuild';",
        )
        .unwrap();
    }

    // The load rebuilds and returns exact statistics for the wiped project.
    let stats = store.load_corpus_stats("rebuild").await.unwrap();
    assert_eq!(stats.doc_count, 3);
    assert_eq!(stats.doc_freq.get("alpha"), Some(&2));
    assert_eq!(stats.doc_freq.get("beta"), Some(&1));
    assert_eq!(stats.doc_freq.get("gamma"), Some(&1));
    assert_eq!(stats.doc_freq.get("delta"), Some(&1));
    assert!((stats.avg_doc_len - 5.0 / 3.0).abs() < 1e-6);

    // The rebuild's deletes stayed scoped: the coexisting project's rows
    // (which were populated before the wipe) are still present — a full
    // re-load of "other" would silently re-derive them and mask an unscoped
    // delete, so assert on the rows themselves.
    {
        let conn = store.read_conn().await;
        let other_freq: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM bm25_doc_freq WHERE project_id = 'other'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let other_len: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM bm25_doc_len WHERE project_id = 'other'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(other_freq, 1);
        assert_eq!(other_len, 1);
    }

    // The rebuilt tables persist: a second load reads without rebuilding and
    // returns the same values.
    let stats_again = store.load_corpus_stats("rebuild").await.unwrap();
    assert_eq!(stats_again.doc_freq, stats.doc_freq);
    assert_eq!(stats_again.doc_count, stats.doc_count);
    assert_eq!(stats_again.avg_doc_len, stats.avg_doc_len);
}

/// Concurrent loads over a statistics-less project all take the rebuild path
/// and queue for the single writer connection. Every load must terminate and
/// every result must describe the same corpus — no lost updates, no partial
/// rebuild visible to a concurrent reader, no deadlock.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn test_concurrent_statistics_rebuilds_agree_and_terminate() {
    let store = std::sync::Arc::new(test_store());
    store
        .create_project(&make_test_project("crebuild", "C", "/tmp/crebuild"))
        .await
        .unwrap();

    let file = FileRecord {
        id: None,
        project_id: "crebuild".to_string(),
        relative_path: "f.rs".to_string(),
        file_hash: "h".to_string(),
        file_size: 10,
        modified_at: "2024-01-01".to_string(),
        chunk_count: 30,
    };
    let file_id = store.upsert_file(&file).await.unwrap();
    let chunks: Vec<ChunkRow> = (0..30)
        .map(|i| ChunkRow {
            id: None,
            project_id: "crebuild".to_string(),
            file_id,
            chunk_index: i,
            content: format!("shared wtok{i}"),
            chunk_type: "text".to_string(),
            language: None,
            start_line: i + 1,
            end_line: i + 1,
            metadata: serde_json::json!({}),
        })
        .collect();
    let embeddings: Vec<Vec<f32>> = (0..30).map(|_| vec![0.0f32; 768]).collect();
    store
        .insert_chunks_with_embeddings(&chunks, &embeddings, 768)
        .await
        .unwrap();

    // Wipe this project's statistics tables so every concurrent load takes
    // the rebuild path and queues for the writer connection. Scoped to the
    // test's own project so no other project's statistics can be affected.
    {
        let conn = store.write_conn().await;
        conn.execute_batch(
            "DELETE FROM bm25_doc_len WHERE project_id = 'crebuild';
             DELETE FROM bm25_doc_freq WHERE project_id = 'crebuild';",
        )
        .unwrap();
    }

    let mut handles = Vec::new();
    for _ in 0..8 {
        let s = std::sync::Arc::clone(&store);
        handles.push(tokio::spawn(async move {
            s.load_corpus_stats("crebuild").await.unwrap()
        }));
    }
    let mut results = Vec::new();
    for handle in handles {
        results.push(handle.await.expect("statistics rebuild task panicked"));
    }

    let first = results.pop().unwrap();
    assert_eq!(first.doc_count, 30);
    assert_eq!(first.doc_freq.get("shared"), Some(&30));
    for stats in results {
        assert_eq!(stats.doc_freq, first.doc_freq);
        assert_eq!(stats.doc_count, first.doc_count);
        assert_eq!(stats.avg_doc_len, first.avg_doc_len);
    }
}

// ---------------------------------------------------------------------------
// Vector window scoping: within one shared database file, the KNN candidate
// window must be computed per queried project, and single-project results
// must be byte-identical to the unscoped window.
// ---------------------------------------------------------------------------

/// Seeds one project with a single file whose chunks carry the given
/// (content, embedding) pairs, through the combined write path production
/// uses. Returns the file id.
async fn seed_project_with_embeddings(
    store: &RagStore,
    project_id: &str,
    relative_path: &str,
    chunks: &[(&str, Vec<f32>)],
) -> i64 {
    store
        .create_project(&make_test_project(
            project_id,
            project_id,
            &format!("/tmp/{project_id}"),
        ))
        .await
        .unwrap();
    let file = FileRecord {
        id: None,
        project_id: project_id.to_string(),
        relative_path: relative_path.to_string(),
        file_hash: format!("hash-{project_id}"),
        file_size: 10,
        modified_at: "2024-01-01".to_string(),
        chunk_count: chunks.len(),
    };
    let file_id = store.upsert_file(&file).await.unwrap();
    let rows: Vec<ChunkRow> = chunks
        .iter()
        .enumerate()
        .map(|(i, (content, _))| ChunkRow {
            id: None,
            project_id: project_id.to_string(),
            file_id,
            chunk_index: i,
            content: content.to_string(),
            chunk_type: "text".to_string(),
            language: None,
            start_line: i + 1,
            end_line: i + 1,
            metadata: serde_json::json!({}),
        })
        .collect();
    let embeddings: Vec<Vec<f32>> = chunks.iter().map(|(_, e)| e.clone()).collect();
    store
        .insert_chunks_with_embeddings(&rows, &embeddings, 768)
        .await
        .unwrap();
    file_id
}

/// Unit vector along e0 with a second component `s`: `[c, s, 0, …]`.
fn two_dim_unit(c: f32) -> Vec<f32> {
    let mut v = vec![0.0f32; 768];
    v[0] = c;
    v[1] = (1.0 - c * c).sqrt();
    v
}

/// Within a single project, vector search must rank candidates strictly by
/// cosine similarity to the query. The fixture uses axis-aligned unit
/// embeddings against a query mixing the same axes, so the expected order is
/// computable by hand (descending query coefficient): the ranking below is
/// the reference ordering for a single-project corpus, and any change to the
/// search path must reproduce it exactly.
#[tokio::test]
async fn test_vector_search_orders_single_project_by_similarity() {
    let store = test_store();
    let basis = |axis: usize| {
        let mut v = vec![0.0f32; 768];
        v[axis] = 1.0;
        v
    };
    seed_project_with_embeddings(
        &store,
        "golden",
        "src/golden.rs",
        &[
            ("chunk-e0", basis(0)),
            ("chunk-e1", basis(1)),
            ("chunk-e2", basis(2)),
            ("chunk-e3", basis(3)),
        ],
    )
    .await;

    // Coefficients 0.9 > 0.5 > 0.2 > 0.1 against unit basis vectors fix the
    // expected ranking: cosine similarity to eᵢ is coeffᵢ / |query|.
    let mut query = vec![0.0f32; 768];
    query[0] = 0.9;
    query[1] = 0.5;
    query[2] = 0.2;
    query[3] = 0.1;

    let results = store
        .search_similar("golden", &query, 10, 0.0)
        .await
        .unwrap();
    let contents: Vec<&str> = results.iter().map(|r| r.content.as_str()).collect();
    assert_eq!(
        contents,
        vec!["chunk-e0", "chunk-e1", "chunk-e2", "chunk-e3"],
        "single-project ordering must follow cosine similarity exactly"
    );

    // Scores are 1 - distance and must come back in strictly descending
    // order, matching the hand-computed similarities.
    let similarities = [0.9f32, 0.5, 0.2, 0.1].map(|c| {
        let norm = (0.9f32 * 0.9 + 0.5 * 0.5 + 0.2 * 0.2 + 0.1 * 0.1).sqrt();
        c / norm
    });
    for (result, expected) in results.iter().zip(similarities) {
        assert!(
            (result.score - expected).abs() < 1e-4,
            "score {} deviates from expected similarity {expected}",
            result.score
        );
    }
    for pair in results.windows(2) {
        assert!(
            pair[0].score > pair[1].score,
            "scores must strictly descend: {} then {}",
            pair[0].score,
            pair[1].score
        );
    }
}

/// When two projects share one database, a flood of near matches in one
/// project must not be able to push another project's matches out of the
/// KNN window: the candidate window is scoped to the queried project before
/// the top-k cut, mirroring the per-project BM25 statistics. Project A holds
/// one chunk at cosine 0.9 to the query; project B holds five chunks all
/// closer than that (cosines 0.99 down to 0.982). With k = 3 a globally
/// windowed scan returns only B's three nearest rows and A's match is lost;
/// a per-project window returns A's match.
#[tokio::test]
async fn test_vector_window_scopes_candidates_to_the_queried_project() {
    let store = test_store();

    // Project A: one strong (but not strongest) match at cosine 0.9.
    seed_project_with_embeddings(
        &store,
        "iso-a",
        "src/alpha.rs",
        &[("alpha-match", two_dim_unit(0.9))],
    )
    .await;
    // Project B: five closer matches (cosines 0.99 … 0.982) flooding the
    // global window.
    let flood: Vec<(String, Vec<f32>)> = [0.99f32, 0.988, 0.986, 0.984, 0.982]
        .iter()
        .enumerate()
        .map(|(i, c)| (format!("bravo-{i}"), two_dim_unit(*c)))
        .collect();
    let flood_refs: Vec<(&str, Vec<f32>)> =
        flood.iter().map(|(c, e)| (c.as_str(), e.clone())).collect();
    seed_project_with_embeddings(&store, "flood-b", "src/bravo.rs", &flood_refs).await;

    let mut query = vec![0.0f32; 768];
    query[0] = 1.0;

    // Searching the flooded project returns its own three nearest matches.
    let b_results = store
        .search_similar("flood-b", &query, 3, 0.0)
        .await
        .unwrap();
    assert_eq!(b_results.len(), 3, "B must fill its own window");
    assert!(
        b_results.iter().all(|r| r.content.starts_with("bravo-")),
        "B's results must all be B's chunks"
    );

    // Searching project A with the same k must surface A's match: the
    // window is cut within A's partition, not across the shared table.
    let a_results = store.search_similar("iso-a", &query, 3, 0.0).await.unwrap();
    assert_eq!(
        a_results.len(),
        1,
        "A's match must survive the k-cut once the window is project-scoped"
    );
    assert_eq!(a_results[0].content, "alpha-match");
    assert!((a_results[0].score - 0.9).abs() < 1e-4);

    // The score threshold is still applied after the per-project window: a
    // threshold above A's 0.9 similarity filters the match out entirely.
    let strict = store
        .search_similar("iso-a", &query, 3, 0.95)
        .await
        .unwrap();
    assert!(
        strict.is_empty(),
        "threshold filter must still apply after per-project windowing"
    );
}

/// A project whose corpus holds no vectors searches to an empty result
/// without error, alongside a populated project in the same database.
#[tokio::test]
async fn test_search_on_project_without_vectors_returns_empty() {
    let store = test_store();
    let mut query = vec![0.0f32; 768];
    query[0] = 1.0;
    seed_project_with_embeddings(
        &store,
        "populated",
        "src/populated.rs",
        &[("populated-chunk", two_dim_unit(1.0))],
    )
    .await;
    store
        .create_project(&make_test_project("hollow", "Hollow", "/tmp/hollow"))
        .await
        .unwrap();

    let results = store
        .search_similar("hollow", &query, 5, 0.0)
        .await
        .unwrap();
    assert!(results.is_empty(), "a vectorless project must search empty");

    // The populated sibling is unaffected.
    let populated = store
        .search_similar("populated", &query, 5, 0.0)
        .await
        .unwrap();
    assert_eq!(populated.len(), 1);
    assert_eq!(populated[0].content, "populated-chunk");
}
