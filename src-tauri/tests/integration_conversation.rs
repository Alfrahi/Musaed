use musaed_lib::conversation::service;
use musaed_lib::conversation::write_batch::WriteBatcher;
use musaed_lib::conversation::{
    models::{ChatSettings, Conversation, Message, RagSource},
    store::ConversationStore,
};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex;

fn get_test_store() -> ConversationStore {
    // Use in-memory SQLite for tests
    let db_path = PathBuf::from(":memory:");
    ConversationStore::new(&db_path).expect("Failed to create store")
}

fn get_test_store_arc() -> Arc<Mutex<ConversationStore>> {
    Arc::new(Mutex::new(get_test_store()))
}

#[tokio::test]
async fn test_create_and_fetch_conversation() {
    let store = get_test_store();
    let conv = Conversation {
        id: "test1".into(),
        title: "Test Conversation".into(),
        model: "test-model".into(),
        settings: ChatSettings::default(),
        created_at: 0,
        updated_at: 0,
        messages: vec![],
    };
    store.create_conversation(&conv).expect("Create failed");
    let fetched = store.get_conversation("test1").expect("Fetch failed");
    assert_eq!(fetched.id, conv.id);
    assert_eq!(fetched.title, conv.title);
}

#[tokio::test]
async fn test_append_message() {
    let store = get_test_store();
    let conv = Conversation {
        id: "c2".into(),
        title: "C2".into(),
        model: "m".into(),
        settings: ChatSettings::default(),
        created_at: 0,
        updated_at: 0,
        messages: vec![],
    };
    store.create_conversation(&conv).unwrap();
    let msg = Message {
        id: "m1".into(),
        role: "user".into(),
        content: "Hello".into(),
        images: None,
        timestamp: 1,
        model: None,
        done: Some(true),
        request_id: None,
        eval_count: None,
        completion_tokens: None,
        prompt_eval_count: None,
        prompt_tokens: None,
        total_tokens: None,
        total_duration: None,
        eval_duration: None,
        rag_sources: None,
        error: None,
    };
    store.add_message(&conv.id, &msg).expect("Append failed");
    let conv_with_msgs = store
        .get_conversation_with_messages(&conv.id)
        .expect("Fetch with msgs");
    assert_eq!(conv_with_msgs.messages.len(), 1);
    assert_eq!(conv_with_msgs.messages[0].content, "Hello");
}

#[tokio::test]
async fn test_delete_conversation() {
    let store = get_test_store();
    let conv = Conversation {
        id: "del".into(),
        title: "Del".into(),
        model: "m".into(),
        settings: ChatSettings::default(),
        created_at: 0,
        updated_at: 0,
        messages: vec![],
    };
    store.create_conversation(&conv).unwrap();
    store.delete_conversation(&conv.id).expect("Delete failed");
    let res = store.get_conversation(&conv.id);
    assert!(res.is_err(), "Conversation should be gone");
}

#[tokio::test]
async fn test_list_conversations() {
    let store = get_test_store();

    // Create multiple conversations
    let conv1 = Conversation {
        id: "list1".into(),
        title: "First".into(),
        model: "m1".into(),
        settings: ChatSettings::default(),
        created_at: 1000,
        updated_at: 1000,
        messages: vec![],
    };
    let conv2 = Conversation {
        id: "list2".into(),
        title: "Second".into(),
        model: "m2".into(),
        settings: ChatSettings::default(),
        created_at: 2000,
        updated_at: 2000,
        messages: vec![],
    };

    store.create_conversation(&conv1).unwrap();
    store.create_conversation(&conv2).unwrap();

    let list = store.list_conversations().expect("List failed");
    assert_eq!(list.len(), 2);
    assert!(list.iter().any(|c| c.id == "list1"));
    assert!(list.iter().any(|c| c.id == "list2"));
}

#[tokio::test]
async fn test_list_conversations_orders_by_updated_at_desc() {
    // The frontend (useConversationInitialization) selects the conversation at
    // index [0] as the active one on app launch. list_conversations MUST
    // return rows ordered by updated_at DESC so the most-recently-used
    // conversation is first — otherwise the active conversation on launch
    // would be an old one (insertion order), not the latest-used one.
    let store = get_test_store();

    let older = Conversation {
        id: "older".into(),
        title: "Older".into(),
        model: "m".into(),
        settings: ChatSettings::default(),
        created_at: 1000,
        updated_at: 1000,
        messages: vec![],
    };
    let newer = Conversation {
        id: "newer".into(),
        title: "Newer".into(),
        model: "m".into(),
        settings: ChatSettings::default(),
        created_at: 2000,
        updated_at: 2000,
        messages: vec![],
    };
    // Insert older first; newer second. updated_at differs (newer > older).
    // Without ORDER BY, SQLite would return them in rowid/insertion order
    // (older, newer) and the frontend would pick `older` as active.
    store.create_conversation(&older).unwrap();
    store.create_conversation(&newer).unwrap();

    let list = store.list_conversations().expect("List failed");
    assert_eq!(list.len(), 2);
    // Most recently updated first.
    assert_eq!(list[0].id, "newer");
    assert_eq!(list[1].id, "older");
}

#[tokio::test]
async fn test_list_conversations_orders_by_updated_at_desc_after_update() {
    // Updating an older conversation bumps its updated_at; it must move to
    // the front of list_conversations. This pins the "pick latest used on
    // app launch" contract that follows a user working across many old
    // conversations.
    let store = get_test_store();

    let first = Conversation {
        id: "first".into(),
        title: "First".into(),
        model: "m".into(),
        settings: ChatSettings::default(),
        created_at: 1000,
        updated_at: 1000,
        messages: vec![],
    };
    let second = Conversation {
        id: "second".into(),
        title: "Second".into(),
        model: "m".into(),
        settings: ChatSettings::default(),
        created_at: 2000,
        updated_at: 2000,
        messages: vec![],
    };
    store.create_conversation(&first).unwrap();
    store.create_conversation(&second).unwrap();

    // Before update — second is the most recently updated.
    let list = store.list_conversations().unwrap();
    assert_eq!(list[0].id, "second");

    // Update first to have the newest updated_at.
    store
        .update_conversation(&first.id, "First bumped", 3000)
        .unwrap();

    let list = store.list_conversations().unwrap();
    assert_eq!(list[0].id, "first");
    assert_eq!(list[1].id, "second");
}

#[tokio::test]
async fn test_update_conversation() {
    let store = get_test_store();
    let conv = Conversation {
        id: "upd".into(),
        title: "Original".into(),
        model: "m".into(),
        settings: ChatSettings::default(),
        created_at: 0,
        updated_at: 0,
        messages: vec![],
    };
    store.create_conversation(&conv).unwrap();

    store
        .update_conversation(&conv.id, "Updated", 5000)
        .expect("Update failed");

    let fetched = store.get_conversation("upd").expect("Fetch failed");
    assert_eq!(fetched.title, "Updated");
    assert_eq!(fetched.updated_at, 5000);
}

#[tokio::test]
async fn test_clear_all_conversations() {
    let store = get_test_store();

    // Create multiple conversations with messages
    for i in 1..=3 {
        let conv = Conversation {
            id: format!("clear{}", i),
            title: format!("Conv {}", i),
            model: "m".into(),
            settings: ChatSettings::default(),
            created_at: 0,
            updated_at: 0,
            messages: vec![],
        };
        store.create_conversation(&conv).unwrap();

        let msg = Message {
            id: format!("msg{}", i),
            role: "user".into(),
            content: "Test".into(),
            images: None,
            timestamp: i as i64,
            model: None,
            done: Some(true),
            request_id: None,
            eval_count: None,
            completion_tokens: None,
            prompt_eval_count: None,
            prompt_tokens: None,
            total_tokens: None,
            total_duration: None,
            eval_duration: None,
            rag_sources: None,
            error: None,
        };
        store.add_message(&conv.id, &msg).unwrap();
    }

    store.clear_all_conversations().expect("Clear failed");

    let list = store.list_conversations().expect("List failed");
    assert_eq!(list.len(), 0);
}

#[tokio::test]
async fn test_message_with_rag_sources() {
    let store = get_test_store();
    let conv = Conversation {
        id: "rag-test".into(),
        title: "RAG Test".into(),
        model: "m".into(),
        settings: ChatSettings::default(),
        created_at: 0,
        updated_at: 0,
        messages: vec![],
    };
    store.create_conversation(&conv).unwrap();

    let rag_sources = Some(vec![RagSource {
        file_path: "src/lib.rs".into(),
        start_line: 10,
        end_line: 20,
        language: Some("rust".into()),
    }]);

    let msg = Message {
        id: "m1".into(),
        role: "assistant".into(),
        content: "Based on the code...".into(),
        images: None,
        timestamp: 1,
        model: Some("m".into()),
        done: Some(true),
        request_id: Some("req1".into()),
        eval_count: Some(100),
        completion_tokens: None,
        prompt_eval_count: None,
        prompt_tokens: None,
        total_tokens: None,
        total_duration: Some(500),
        eval_duration: Some(50),
        rag_sources,
        error: None,
    };

    store.add_message(&conv.id, &msg).unwrap();

    let conv_with_msgs = store
        .get_conversation_with_messages(&conv.id)
        .expect("Fetch failed");

    assert_eq!(conv_with_msgs.messages.len(), 1);
    let retrieved_msg = &conv_with_msgs.messages[0];
    assert!(retrieved_msg.rag_sources.is_some());
    let sources = retrieved_msg.rag_sources.as_ref().unwrap();
    assert_eq!(sources.len(), 1);
    assert_eq!(sources[0].file_path, "src/lib.rs");
    assert_eq!(sources[0].start_line, 10);
}

/// Regression test for the assistant-message double-insert race.
///
/// The frontend persists the assistant placeholder immediately (NULL metrics,
/// empty content) and re-persists the same message id when the stream's `done`
/// event arrives (with final content + `eval_count`/`prompt_eval_count`/...).
/// `add_message` MUST upsert on conflict; a plain INSERT would lose metrics
/// on reload because the second insert hits a PRIMARY KEY violation.
#[tokio::test]
async fn test_upsert_message_updates_existing_row() {
    let store = get_test_store();
    let conv = Conversation {
        id: "upsert-conv".into(),
        title: "Upsert".into(),
        model: "m".into(),
        settings: ChatSettings::default(),
        created_at: 0,
        updated_at: 0,
        messages: vec![],
    };
    store.create_conversation(&conv).unwrap();

    // 1) Placeholder insert — empty content, NULL metrics (mimics useChatSend).
    let placeholder = Message {
        id: "msg-upsert".into(),
        role: "assistant".into(),
        content: "".into(),
        images: None,
        timestamp: 1,
        model: Some("m".into()),
        done: Some(false),
        request_id: Some("req-1".into()),
        eval_count: None,
        completion_tokens: None,
        prompt_eval_count: None,
        prompt_tokens: None,
        total_tokens: None,
        total_duration: None,
        eval_duration: None,
        rag_sources: None,
        error: None,
    };
    store
        .add_message(&conv.id, &placeholder)
        .expect("placeholder insert");

    // 2) Final insert — same id, now with content + metrics (mimics useTauriEvents done).
    let final_msg = Message {
        id: "msg-upsert".into(),
        role: "assistant".into(),
        content: "Hello back".into(),
        images: None,
        timestamp: 1,
        model: Some("m".into()),
        done: Some(true),
        request_id: Some("req-1".into()),
        eval_count: Some(42),
        completion_tokens: None,
        prompt_eval_count: Some(10),
        prompt_tokens: None,
        total_tokens: None,
        total_duration: Some(500),
        eval_duration: Some(50),
        rag_sources: None,
        error: None,
    };
    store
        .add_message(&conv.id, &final_msg)
        .expect("final upsert should not error");

    // 3) Verify the persisted row carries the FINAL values, not the placeholder.
    let fetched = store
        .get_conversation_with_messages(&conv.id)
        .expect("fetch");
    assert_eq!(fetched.messages.len(), 1, "should be one row, not two");
    let m = &fetched.messages[0];
    assert_eq!(m.content, "Hello back");
    assert_eq!(m.done, Some(true));
    assert_eq!(m.eval_count, Some(42));
    assert_eq!(m.prompt_eval_count, Some(10));
    assert_eq!(m.total_duration, Some(500));
    assert_eq!(m.eval_duration, Some(50));
}

/// Regression test for the images/request_id/model silent-drop bug.
///
/// The ON CONFLICT(id) DO UPDATE clause previously omitted `images`,
/// `request_id`, and `model`. When the same message id was re-asserted
/// (e.g. `editAndResend` updates a user message's images, or the streaming
/// assistant placeholder is re-persisted with a different model), those
/// fields were silently dropped because the UPDATE path kept the original
/// row's values. The clause must now include every mutable field so that
/// the caller's latest values always win on conflict.
#[tokio::test]
async fn test_upsert_preserves_images_request_id_model_on_update() {
    let store = get_test_store();
    let conv = Conversation {
        id: "upsert-fields".into(),
        title: "Upsert Fields".into(),
        model: "m".into(),
        settings: ChatSettings::default(),
        created_at: 0,
        updated_at: 0,
        messages: vec![],
    };
    store.create_conversation(&conv).unwrap();

    // 1) Initial insert — user message with images and a request_id.
    let initial = Message {
        id: "msg-fields".into(),
        role: "user".into(),
        content: "hello".into(),
        images: Some(vec!["img1.png".into()]),
        timestamp: 1,
        model: None,
        done: None,
        request_id: Some("req-A".into()),
        eval_count: None,
        completion_tokens: None,
        prompt_eval_count: None,
        prompt_tokens: None,
        total_tokens: None,
        total_duration: None,
        eval_duration: None,
        rag_sources: None,
        error: None,
    };
    store
        .add_message(&conv.id, &initial)
        .expect("initial insert");

    // 2) Re-assert same id with updated images, request_id, and model —
    //    mimics editAndResend changing the message content + attachments.
    let updated = Message {
        id: "msg-fields".into(),
        role: "user".into(),
        content: "hello EDITED".into(),
        images: Some(vec!["img2.png".into(), "img3.png".into()]),
        timestamp: 1,
        model: Some("llama3.2".into()),
        done: Some(true),
        request_id: Some("req-B".into()),
        eval_count: None,
        completion_tokens: None,
        prompt_eval_count: None,
        prompt_tokens: None,
        total_tokens: None,
        total_duration: None,
        eval_duration: None,
        rag_sources: None,
        error: None,
    };
    store
        .add_message(&conv.id, &updated)
        .expect("upsert should not error");

    // 3) Verify the persisted row carries the UPDATED values.
    let fetched = store
        .get_conversation_with_messages(&conv.id)
        .expect("fetch");
    assert_eq!(fetched.messages.len(), 1, "should be one row, not two");
    let m = &fetched.messages[0];
    assert_eq!(m.content, "hello EDITED");
    assert_eq!(
        m.request_id,
        Some("req-B".to_string()),
        "request_id must update on conflict"
    );
    assert_eq!(
        m.model,
        Some("llama3.2".to_string()),
        "model must update on conflict"
    );
    assert_eq!(
        m.images,
        Some(vec!["img2.png".to_string(), "img3.png".to_string()]),
        "images must update on conflict",
    );
}

#[tokio::test]
async fn test_service_layer_list() {
    let store = get_test_store_arc();

    let conv = Conversation {
        id: "svc1".into(),
        title: "Service Test".into(),
        model: "m".into(),
        settings: ChatSettings::default(),
        created_at: 0,
        updated_at: 0,
        messages: vec![],
    };

    // Create via store directly
    store.lock().await.create_conversation(&conv).unwrap();

    // List via service layer
    let response = service::list_conversations(store.clone()).await;
    assert!(response.success);
    assert!(response.error.is_none());
    let data = response.data.expect("Should have data");
    assert_eq!(data.len(), 1);
    assert_eq!(data[0].title, "Service Test");
}

#[tokio::test]
async fn test_service_layer_create() {
    let store = get_test_store_arc();

    let conv = Conversation {
        id: "svc-create".into(),
        title: "Created via Service".into(),
        model: "m".into(),
        settings: ChatSettings::default(),
        created_at: 12345,
        updated_at: 12345,
        messages: vec![],
    };

    let response = service::create_conversation(store.clone(), conv.clone()).await;
    assert!(response.success);
    assert!(response.error.is_none());
    assert_eq!(response.data, Some("svc-create".to_string()));

    // Verify it was created
    let fetched = service::get_conversation(store, "svc-create".to_string()).await;
    assert!(fetched.success);
    assert_eq!(fetched.data.unwrap().title, "Created via Service");
}

#[tokio::test]
async fn test_service_layer_append_message() {
    let store = get_test_store_arc();

    // Create conversation first
    let conv = Conversation {
        id: "svc-msg".into(),
        title: "Msg Test".into(),
        model: "m".into(),
        settings: ChatSettings::default(),
        created_at: 0,
        updated_at: 0,
        messages: vec![],
    };
    store.lock().await.create_conversation(&conv).unwrap();

    let msg = Message {
        id: "msg1".into(),
        role: "user".into(),
        content: "Service message".into(),
        images: None,
        timestamp: 100,
        model: None,
        done: Some(true),
        request_id: None,
        eval_count: None,
        completion_tokens: None,
        prompt_eval_count: None,
        prompt_tokens: None,
        total_tokens: None,
        total_duration: None,
        eval_duration: None,
        rag_sources: None,
        error: None,
    };

    let batcher = WriteBatcher::spawn(store.clone());
    let response = service::append_message(batcher, "svc-msg".into(), msg).await;
    assert!(response.success);
    assert!(response.error.is_none());

    // Verify message was appended
    let fetched = service::get_conversation(store, "svc-msg".into()).await;
    let conv_data = fetched.data.unwrap();
    assert_eq!(conv_data.messages.len(), 1);
    assert_eq!(conv_data.messages[0].content, "Service message");
}

#[tokio::test]
async fn test_migration_tracking_table_exists() {
    let store = get_test_store();

    // Verify the migrations tracking table was created
    let conn = store.lock_conn();
    let result: Result<String, _> = conn.query_row(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='_conversations_migrations'",
        [],
        |row| row.get(0),
    );
    assert!(result.is_ok(), "Migration tracking table should exist");
}

#[tokio::test]
async fn test_migration_version_recorded() {
    let store = get_test_store();

    // Verify migration version was recorded
    let conn = store.lock_conn();
    let version: u32 = conn
        .query_row(
            "SELECT COALESCE(MAX(version), 0) FROM _conversations_migrations",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);

    // Should be at the latest version (stamped by canonical migration framework)
    assert!(
        version >= 5,
        "Should have run migrations to version 5+, got {}",
        version
    );
}

// ---------------------------------------------------------------------------
// Testing §4 gap 3: persistence recovery.
// ---------------------------------------------------------------------------

/// Fresh store on a real temp file (not in-memory) so we can drop and reopen
/// the same path across test phases.
fn temp_db_path() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("conversations.db");
    (dir, path)
}

#[tokio::test]
async fn test_reopen_recover_data_after_clean_close() {
    let (_dir, path) = temp_db_path();

    {
        let store = ConversationStore::new(&path).expect("open");
        let conv = Conversation {
            id: "keep-me".into(),
            title: "Persist across restarts".into(),
            model: "m".into(),
            settings: ChatSettings::default(),
            created_at: 1,
            updated_at: 1,
            messages: vec![],
        };
        store.create_conversation(&conv).expect("create");
        store
            .add_message(
                "keep-me",
                &Message {
                    id: "msg-1".into(),
                    role: "user".into(),
                    content: "hello".into(),
                    images: None,
                    timestamp: 5,
                    model: None,
                    done: Some(true),
                    request_id: None,
                    eval_count: None,
                    completion_tokens: None,
                    prompt_eval_count: None,
                    prompt_tokens: None,
                    total_tokens: None,
                    total_duration: None,
                    eval_duration: None,
                    rag_sources: None,
                    error: None,
                },
            )
            .expect("append");
        // store dropped here (clean close)
    }

    let store = ConversationStore::new(&path).expect("reopen must succeed");
    let conv = store
        .get_conversation_with_messages("keep-me")
        .expect("conversation survives reopen");
    assert_eq!(conv.title, "Persist across restarts");
    assert_eq!(conv.messages.len(), 1);
    assert_eq!(conv.messages[0].content, "hello");
}

#[tokio::test]
async fn test_reopen_on_corrupt_db_returns_clean_error_not_panic() {
    let (_dir, path) = temp_db_path();

    // Write garbage that is not a valid SQLite database header.
    std::fs::write(&path, b"this is definitely not sqlite").expect("seed garbage");

    // Opening must fail with an Err (clean error message), never panic.
    let result = ConversationStore::new(&path);
    assert!(result.is_err(), "corrupt DB must yield Err, got Ok");
    let msg = result.err().unwrap_or_default();
    assert!(
        msg.contains("conversations") || msg.contains("database") || msg.contains("schema"),
        "error should identify the failing layer, got: {msg}"
    );
}

#[tokio::test]
async fn test_reopen_on_truncated_db_never_panics() {
    let (_dir, path) = temp_db_path();

    // Create a valid DB with content, then truncate the file mid-way to
    // simulate an interrupted write / crash.
    {
        let store = ConversationStore::new(&path).expect("open");
        let conv = Conversation {
            id: "will-lose".into(),
            title: "data".into(),
            model: "m".into(),
            settings: ChatSettings::default(),
            created_at: 1,
            updated_at: 1,
            messages: vec![],
        };
        store.create_conversation(&conv).expect("create");
    }

    // Truncate to a tiny prefix — guaranteed to break the SQLite header/page.
    let f = std::fs::OpenOptions::new()
        .write(true)
        .open(&path)
        .expect("open for truncate");
    f.set_len(16).expect("truncate");

    // Reopen must return Err (or succeed via clean recovery), but must never panic.
    let result = ConversationStore::new(&path);
    match result {
        Ok(store) => {
            // SQLite self-healed to an empty DB — list must work and return none.
            let convs = store.list_conversations().expect("list after recovery");
            assert!(convs.is_empty(), "recovered DB should start empty");
        }
        Err(e) => {
            // Clean error is acceptable — panic/UB is not.
            assert!(!e.is_empty());
        }
    }
}

/// Empty file (zero bytes) is a valid "fresh DB" — SQLite treats it as a new
/// database and the schema is created. This is the cleanest recovery path and
/// must succeed end-to-end.
#[tokio::test]
async fn test_reopen_on_zero_byte_db_treats_as_fresh() {
    let (_dir, path) = temp_db_path();
    std::fs::write(&path, b"").expect("write empty");

    let store = ConversationStore::new(&path).expect("zero-byte DB must open as fresh");
    let convs = store.list_conversations().expect("list on fresh DB");
    assert!(convs.is_empty());
}

/// A database whose version-tracker table was created by a build predating
/// checksum and execution-time recording — the columns absent entirely, not
/// merely NULL — must be extended in place on the next open, its recorded
/// rows adopted to the shipped digests, and every stored conversation and
/// message must survive the upgrade byte-identically, serve, and accept new
/// writes. Locale-specific content (Arabic title, Arabic message with emoji)
/// must round-trip through the upgrade exactly as stored.
#[tokio::test]
async fn test_data_survives_the_pre_checksum_tracker_upgrade_and_the_store_serves_it() {
    let (_dir, path) = temp_db_path();
    let arabic_title = "مرحبا بالعالم";
    let arabic_content = "هذا ردّ بالعربية مع رمز تعبيري 🎉 وترقيم LTR مختلط 123.";

    // Build a current store with data before the tracker loses its columns.
    {
        let store = ConversationStore::new(&path).expect("initial store must open");
        let conv = Conversation {
            id: "upgrade-conv".into(),
            title: arabic_title.into(),
            model: "m".into(),
            settings: ChatSettings::default(),
            created_at: 1,
            updated_at: 1,
            messages: vec![],
        };
        store
            .create_conversation(&conv)
            .expect("create conversation");
        store
            .add_message(
                "upgrade-conv",
                &Message {
                    id: "upgrade-msg".into(),
                    role: "assistant".into(),
                    content: arabic_content.into(),
                    images: None,
                    timestamp: 2,
                    model: Some("m".into()),
                    done: Some(true),
                    request_id: Some("req-upgrade".into()),
                    eval_count: Some(7),
                    completion_tokens: None,
                    prompt_eval_count: None,
                    prompt_tokens: None,
                    total_tokens: None,
                    total_duration: None,
                    eval_duration: None,
                    rag_sources: None,
                    error: None,
                },
            )
            .expect("append message");
    }

    // Rebuild the tracker with the column set a build predating checksum
    // recording created — columns gone entirely, `description` nullable,
    // recorded version rows preserved — the exact shape an at-target
    // database of that build carried on disk.
    {
        let conn = rusqlite::Connection::open(&path).expect("reopen raw connection");
        conn.execute_batch(
            "CREATE TABLE tracker_legacy_shape (
                version INTEGER PRIMARY KEY,
                description TEXT,
                applied_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            INSERT INTO tracker_legacy_shape (version, description, applied_at)
                SELECT version, description, applied_at FROM _conversations_migrations;
            DROP TABLE _conversations_migrations;
            ALTER TABLE tracker_legacy_shape RENAME TO _conversations_migrations;",
        )
        .expect("downgrade the tracker to the pre-checksum shape");
    }

    // Reopen: the open path must extend the tracker in place, adopt the
    // shipped digests, and serve the surviving data byte-identically.
    {
        let store = ConversationStore::new(&path)
            .expect("a tracker predating checksum recording must be extended, not fail");
        let fetched = store
            .get_conversation_with_messages("upgrade-conv")
            .expect("fetch upgraded conversation");
        assert_eq!(fetched.title, arabic_title, "title must round-trip exactly");
        assert_eq!(
            fetched.messages.len(),
            1,
            "message must survive the upgrade"
        );
        assert_eq!(
            fetched.messages[0].content, arabic_content,
            "message content must round-trip exactly, including Arabic and emoji"
        );
        assert_eq!(fetched.messages[0].done, Some(true));
        assert_eq!(fetched.messages[0].eval_count, Some(7));

        // The upgraded database accepts new writes.
        store
            .add_message(
                "upgrade-conv",
                &Message {
                    id: "post-upgrade-msg".into(),
                    role: "user".into(),
                    content: "سؤال بعد الترقية".into(),
                    images: None,
                    timestamp: 3,
                    model: None,
                    done: None,
                    request_id: None,
                    eval_count: None,
                    completion_tokens: None,
                    prompt_eval_count: None,
                    prompt_tokens: None,
                    total_tokens: None,
                    total_duration: None,
                    eval_duration: None,
                    rag_sources: None,
                    error: None,
                },
            )
            .expect("write to the upgraded database");
        let reloaded = store
            .get_conversation_with_messages("upgrade-conv")
            .expect("re-fetch after post-upgrade write");
        assert_eq!(reloaded.messages.len(), 2);
    }

    // The tracker now carries the shipped checksum for every recorded row,
    // so the next open verifies like any other database. (A fresh-stamped
    // database records a single at-latest row; an incrementally upgraded one
    // records every applied step — either way no recorded row may stay
    // digest-less after adoption.)
    {
        let conn = rusqlite::Connection::open(&path).expect("reopen raw connection");
        let (rows, with_digest, max_version): (i64, i64, i64) = conn
            .query_row(
                "SELECT COUNT(*),
                        COUNT(checksum),
                        COALESCE(MAX(version), 0)
                 FROM _conversations_migrations",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("read tracker state");
        assert!(rows > 0, "the tracker must still record versions");
        assert_eq!(
            rows, with_digest,
            "every recorded version must carry a digest after adoption"
        );
        assert_eq!(
            max_version, 7,
            "the database must be recorded at the latest version"
        );
    }
}

/// The store's durability contract rests on its connection pragmas: WAL
/// journaling (readers never block behind a writer), the busy timeout, and
/// enforced foreign keys. The pragmas must be active on an opened store, and
/// a reader on a second connection must see the pre-write snapshot while a
/// write transaction is in flight instead of failing or blocking.
#[tokio::test]
async fn test_wal_pragmas_active_and_readers_unblocked_during_a_write() {
    let (_dir, path) = temp_db_path();
    {
        let store = ConversationStore::new(&path).expect("open store");
        let conv = Conversation {
            id: "wal-conv".into(),
            title: "wal".into(),
            model: "m".into(),
            settings: ChatSettings::default(),
            created_at: 1,
            updated_at: 1,
            messages: vec![],
        };
        store
            .create_conversation(&conv)
            .expect("create conversation");
    }

    {
        let conn = rusqlite::Connection::open(&path).expect("reopen raw connection");
        let journal_mode: String = conn
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .expect("read journal mode");
        assert_eq!(journal_mode, "wal", "the store must run in WAL mode");
    }

    // A write transaction in flight on one connection must not block or
    // fail a reader on another: WAL readers snapshot the pre-write state.
    let writer = rusqlite::Connection::open(&path).expect("open writer connection");
    writer
        .execute_batch("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;")
        .expect("begin write transaction");
    writer
        .execute(
            "INSERT INTO messages (id, conversation_id, role, content, timestamp)
             VALUES ('wal-msg', 'wal-conv', 'user', 'in-flight write', 5)",
            [],
        )
        .expect("insert inside the open transaction");

    let reader = rusqlite::Connection::open(&path).expect("open reader connection");
    let visible_rows: i64 = reader
        .query_row("SELECT COUNT(*) FROM messages", [], |row| row.get(0))
        .expect("a WAL reader must read while a write transaction is open");
    assert_eq!(
        visible_rows, 0,
        "the reader must see the pre-write snapshot"
    );

    writer.execute_batch("COMMIT;").expect("commit");
    let committed: i64 = reader
        .query_row("SELECT COUNT(*) FROM messages", [], |row| row.get(0))
        .expect("re-read after commit");
    assert_eq!(committed, 1, "the reader must observe the commit");
}

/// Locale-specific content must persist byte-identically: Arabic titles and
/// messages (with emoji and mixed-direction text) written through the store
/// and read back from a fresh connection are exactly what was stored, and
/// re-persisting the same message id overwrites in place (one row, latest
/// content wins).
#[tokio::test]
async fn test_arabic_titles_and_messages_round_trip_through_persistence() {
    let (_dir, path) = temp_db_path();
    let title = "محادثة التجربة";
    let first = "السطر الأول بالعربية 🎉";
    let replaced = "النص المُحدَّث بعد الإعادة — same message id, new content.";

    {
        let store = ConversationStore::new(&path).expect("open store");
        let conv = Conversation {
            id: "arabic-conv".into(),
            title: title.into(),
            model: "m".into(),
            settings: ChatSettings::default(),
            created_at: 1,
            updated_at: 1,
            messages: vec![],
        };
        store
            .create_conversation(&conv)
            .expect("create conversation");
        store
            .add_message(
                "arabic-conv",
                &Message {
                    id: "arabic-msg".into(),
                    role: "assistant".into(),
                    content: first.into(),
                    images: None,
                    timestamp: 2,
                    model: Some("m".into()),
                    done: Some(true),
                    request_id: Some("req-arabic".into()),
                    eval_count: None,
                    completion_tokens: None,
                    prompt_eval_count: None,
                    prompt_tokens: None,
                    total_tokens: None,
                    total_duration: None,
                    eval_duration: None,
                    rag_sources: None,
                    error: None,
                },
            )
            .expect("append Arabic message");
    }

    // A fresh connection (new store instance on the same file) reads back
    // exactly what was stored.
    {
        let store = ConversationStore::new(&path).expect("reopen store");
        let listed = store.list_conversations().expect("list conversations");
        assert_eq!(listed.len(), 1);
        assert_eq!(
            listed[0].title, title,
            "Arabic title must round-trip exactly"
        );
        let fetched = store
            .get_conversation_with_messages("arabic-conv")
            .expect("fetch conversation");
        assert_eq!(fetched.messages.len(), 1);
        assert_eq!(fetched.messages[0].content, first);

        // Re-persisting the same message id overwrites: one row, latest
        // content wins (upsert, no duplicate).
        store
            .add_message(
                "arabic-conv",
                &Message {
                    id: "arabic-msg".into(),
                    role: "assistant".into(),
                    content: replaced.into(),
                    images: None,
                    timestamp: 2,
                    model: Some("m".into()),
                    done: Some(true),
                    request_id: Some("req-arabic".into()),
                    eval_count: None,
                    completion_tokens: None,
                    prompt_eval_count: None,
                    prompt_tokens: None,
                    total_tokens: None,
                    total_duration: None,
                    eval_duration: None,
                    rag_sources: None,
                    error: None,
                },
            )
            .expect("re-persist the same message id");
        let after = store
            .get_conversation_with_messages("arabic-conv")
            .expect("fetch after upsert");
        assert_eq!(after.messages.len(), 1, "upsert must not duplicate rows");
        assert_eq!(
            after.messages[0].content, replaced,
            "latest content must win"
        );
    }
}
