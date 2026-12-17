use crate::conversation::models::{Conversation, Message, MessageSearchResult};
use crate::conversation::store::ConversationStore;
use crate::conversation::write_batch::WriteBatcher;
use crate::error_codes;
use crate::payloads::{ApiResponse, BackendError};
use std::sync::Arc;
use tokio::sync::Mutex;
use tracing;

/// Successful `ApiResponse` carrying `data`.
fn ok<T>(data: T) -> ApiResponse<T> {
    ApiResponse {
        success: true,
        data: Some(data),
        error: None,
    }
}

/// Failed `ApiResponse` stamping the failure with a canonical error code.
fn error_response<T>(code: &'static str, err: impl std::fmt::Display) -> ApiResponse<T> {
    ApiResponse {
        success: false,
        data: None,
        error: Some(BackendError::new(code, err.to_string())),
    }
}

/// Current wall-clock time in milliseconds since the Unix epoch.
///
/// Returns `0` if the system clock is before the epoch rather than failing
/// the caller, matching the behavior of the original inline stamp.
fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

/// Runs one synchronous `ConversationStore` operation and wraps the outcome
/// in an `ApiResponse`.
///
/// The closure executes on the blocking pool with the store mutex acquired
/// via `blocking_lock`, so SQLite I/O never stalls the Tokio runtime. Store
/// errors and blocking-task join failures are both logged and mapped to
/// `error_code`.
async fn store_call<T, F>(
    op: &'static str,
    store: Arc<Mutex<ConversationStore>>,
    error_code: &'static str,
    f: F,
) -> ApiResponse<T>
where
    T: Send + 'static,
    F: FnOnce(&ConversationStore) -> rusqlite::Result<T> + Send + 'static,
{
    let result = tokio::task::spawn_blocking(move || {
        let guard = store.blocking_lock();
        f(&guard)
    })
    .await;
    match result {
        Ok(Ok(value)) => ok(value),
        Ok(Err(e)) => {
            tracing::error!("{} failed: {}", op, e);
            error_response(error_code, e)
        }
        Err(e) => {
            tracing::error!("{} failed: blocking task join error: {}", op, e);
            error_response(error_code, format!("blocking task join error: {}", e))
        }
    }
}

/// List all conversations.
pub async fn list_conversations(
    store: Arc<Mutex<ConversationStore>>,
) -> ApiResponse<Vec<Conversation>> {
    tracing::info!("Listing all conversations");
    store_call(
        "list conversations",
        store,
        error_codes::CONVERSATION_LIST_ERROR,
        move |s| {
            let list = s.list_conversations()?;
            tracing::info!("Listed {} conversations", list.len());
            Ok(list)
        },
    )
    .await
}

/// Get a single conversation with its messages.
pub async fn get_conversation(
    store: Arc<Mutex<ConversationStore>>,
    id: String,
) -> ApiResponse<Conversation> {
    tracing::info!("Getting conversation: {}", id);
    store_call(
        "get conversation",
        store,
        error_codes::CONVERSATION_NOT_FOUND,
        move |s| {
            let conv = s.get_conversation_with_messages(&id)?;
            tracing::info!("Retrieved conversation: {}", conv.id);
            Ok(conv)
        },
    )
    .await
}

/// Create a new conversation.
pub async fn create_conversation(
    store: Arc<Mutex<ConversationStore>>,
    conv: Conversation,
) -> ApiResponse<String> {
    tracing::info!("Creating conversation: {}", conv.id);
    let conv_id = conv.id.clone();
    store_call(
        "create conversation",
        store,
        error_codes::CONVERSATION_CREATE_ERROR,
        move |s| {
            s.create_conversation(&conv)?;
            tracing::info!("Created conversation: {}", conv_id);
            Ok(conv_id)
        },
    )
    .await
}

/// Append a message to an existing conversation.
///
/// The write goes through the batch writer: this call still resolves only
/// after the message is durably committed, but under load multiple appends
/// share one transaction and one lock acquisition.
pub async fn append_message(
    batcher: WriteBatcher,
    conversation_id: String,
    message: Message,
) -> ApiResponse<()> {
    tracing::info!(
        "Appending message to conversation {}: role={}",
        conversation_id,
        message.role
    );
    match batcher.append(conversation_id.clone(), message).await {
        Ok(_) => {
            tracing::info!("Appended message to conversation: {}", conversation_id);
            ok(())
        }
        Err(e) => {
            tracing::error!(
                "Failed to append message to conversation {}: {}",
                conversation_id,
                e
            );
            error_response(error_codes::MESSAGE_APPEND_ERROR, e)
        }
    }
}

/// Delete a conversation.
pub async fn delete_conversation(
    store: Arc<Mutex<ConversationStore>>,
    id: String,
) -> ApiResponse<()> {
    tracing::info!("Deleting conversation: {}", id);
    store_call(
        "delete conversation",
        store,
        error_codes::CONVERSATION_DELETE_ERROR,
        move |s| {
            s.delete_conversation(&id)?;
            tracing::info!("Deleted conversation: {}", id);
            Ok(())
        },
    )
    .await
}

/// Delete a single message from a conversation.
pub async fn delete_message(
    store: Arc<Mutex<ConversationStore>>,
    conversation_id: String,
    message_id: String,
) -> ApiResponse<()> {
    tracing::info!(
        "Deleting message {} from conversation {}",
        message_id,
        conversation_id
    );
    store_call(
        "delete message",
        store,
        error_codes::MESSAGE_DELETE_ERROR,
        move |s| {
            s.delete_message(&conversation_id, &message_id)?;
            tracing::info!(
                "Deleted message {} from conversation {}",
                message_id,
                conversation_id
            );
            Ok(())
        },
    )
    .await
}

/// Clear all conversations.
pub async fn clear_all_conversations(store: Arc<Mutex<ConversationStore>>) -> ApiResponse<()> {
    tracing::info!("Clearing all conversations");
    store_call(
        "clear conversations",
        store,
        error_codes::CONVERSATION_DELETE_ERROR,
        move |s| {
            s.clear_all_conversations()?;
            tracing::info!("Cleared all conversations");
            Ok(())
        },
    )
    .await
}

/// Update a conversation's metadata. `updated_at` is stamped from the server
/// clock — client-supplied timestamps are not trusted (see
/// `cmd_conversation_update`).
pub async fn update_conversation(
    store: Arc<Mutex<ConversationStore>>,
    id: String,
    title: String,
) -> ApiResponse<()> {
    tracing::info!("Updating conversation {}: title={}", id, title);
    let updated_at = now_ms();
    store_call(
        "update conversation",
        store,
        error_codes::CONVERSATION_UPDATE_ERROR,
        move |s| {
            s.update_conversation(&id, &title, updated_at)?;
            tracing::info!("Updated conversation: {}", id);
            Ok(())
        },
    )
    .await
}

/// Search messages across all conversations.
pub async fn search_messages(
    store: Arc<Mutex<ConversationStore>>,
    query: String,
    limit: usize,
) -> ApiResponse<Vec<MessageSearchResult>> {
    tracing::info!("Searching messages: query={}, limit={}", query, limit);
    store_call(
        "search messages",
        store,
        error_codes::CONVERSATION_SEARCH_ERROR,
        move |s| {
            let results = s.search_messages(&query, limit)?;
            tracing::info!("Message search returned {} results", results.len());
            Ok(results)
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::conversation::models::{ChatSettings, Conversation, Message};
    use tempfile::tempdir;
    use tokio::sync::Mutex;

    /// Build a service-ready `Arc<Mutex<ConversationStore>>` backed by a
    /// temp-directory SQLite DB, then seed it with one conversation + message.
    async fn make_store_with_message(
        conv_id: &str,
        conv_title: &str,
        msg_id: &str,
        role: &str,
        content: &str,
    ) -> Arc<Mutex<ConversationStore>> {
        let dir = tempdir().unwrap();
        let store = ConversationStore::new(&dir.path().join("test.sqlite3")).unwrap();
        let ts = 1000i64;
        let conv = Conversation {
            id: conv_id.to_string(),
            title: conv_title.to_string(),
            model: "test-model".to_string(),
            settings: ChatSettings::default(),
            created_at: ts,
            updated_at: ts,
            messages: vec![],
        };
        store.create_conversation(&conv).unwrap();
        let msg = Message {
            id: msg_id.to_string(),
            role: role.to_string(),
            content: content.to_string(),
            images: None,
            timestamp: ts,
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
        };
        store.add_message(conv_id, &msg).unwrap();
        Arc::new(Mutex::new(store))
    }

    #[tokio::test]
    async fn test_service_search_returns_success_with_results() {
        let store = make_store_with_message(
            "conv-1",
            "Test Chat",
            "msg-1",
            "user",
            "Tell me about Rust programming.",
        )
        .await;

        let resp = search_messages(store, "Rust".to_string(), 50).await;
        assert!(resp.success);
        let results = resp.data.unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].message.id, "msg-1");
        assert_eq!(results[0].conversation_id, "conv-1");
        assert_eq!(results[0].conversation_title, "Test Chat");
    }

    #[tokio::test]
    async fn test_service_search_returns_empty_success_when_no_match() {
        let store =
            make_store_with_message("conv-1", "Test Chat", "msg-1", "user", "Hello world").await;

        let resp = search_messages(store, "nonexistent".to_string(), 50).await;
        assert!(resp.success);
        assert!(resp.data.unwrap().is_empty());
    }

    #[tokio::test]
    async fn test_service_delete_message_removes_message() {
        let store =
            make_store_with_message("conv-1", "Test Chat", "msg-1", "user", "Hello world").await;

        let resp = delete_message(store, "conv-1".to_string(), "msg-1".to_string()).await;
        assert!(resp.success);
    }

    #[tokio::test]
    async fn test_service_delete_message_succeeds_even_if_not_found() {
        let store =
            make_store_with_message("conv-1", "Test Chat", "msg-1", "user", "Hello world").await;

        let resp = delete_message(store, "conv-1".to_string(), "nonexistent".to_string()).await;
        assert!(resp.success);
    }

    /// `updated_at` must be stamped from the server clock, not the
    /// client-supplied epoch (client can no longer pin a conversation to the
    /// top of the list with a far-future timestamp).
    #[tokio::test]
    async fn test_update_conversation_stamps_server_time() {
        let store =
            make_store_with_message("conv-1", "Old Title", "msg-1", "user", "Hello world").await;
        let seeded_ts = 1000i64;

        let before_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        let resp =
            update_conversation(store.clone(), "conv-1".to_string(), "New Title".to_string()).await;
        assert!(resp.success);
        let after_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;

        let conv = {
            let guard = store.lock().await;
            guard.get_conversation("conv-1").unwrap()
        };
        assert_eq!(conv.title, "New Title");
        assert!(
            conv.updated_at != seeded_ts,
            "updated_at must be re-stamped, got seed value"
        );
        assert!(
            conv.updated_at >= before_ms && conv.updated_at <= after_ms,
            "updated_at {} not within server-observed window [{}, {}]",
            conv.updated_at,
            before_ms,
            after_ms
        );
    }
}
