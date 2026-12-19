use crate::conversation::connection::open_connection;
use crate::conversation::models::{Conversation, Message, MessageError, MessageSearchResult};
use rusqlite::{params, Connection, Result as SqlResult};
use std::path::Path;
use std::sync::Mutex;

/// Serialize a JSON column for writing; failure returns Err rather than
/// persisting `{}`-shaped corruption that surfaces later as data loss.
fn serde_json_column<T: serde::Serialize>(v: &T) -> Result<String, rusqlite::Error> {
    serde_json::to_string(v).map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))
}

/// Deserialize a JSON column on read; logs the raw value before defaulting
/// so corrupt data is diagnosable (never silently dropped).
fn serde_read_json<T: serde::de::DeserializeOwned + Default>(column: &str, raw: String) -> T {
    match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(column, raw = %raw, error = %e, "corrupt JSON column; using default");
            T::default()
        }
    }
}

/// Insert-or-replace a single message row. Shared by `add_message` and
/// `add_message_batch` so the column list and upsert clause live in one place.
fn upsert_message(conn: &Connection, conversation_id: &str, msg: &Message) -> SqlResult<()> {
    // prepare_cached: this upsert runs on the streaming append hot path;
    // re-preparing the 18-parameter statement per call is wasted work.
    let mut stmt = conn.prepare_cached(
        "INSERT INTO messages (id, conversation_id, role, content, timestamp, model, done,
                              request_id, images, eval_count, prompt_eval_count,
                              completion_tokens, prompt_tokens, total_tokens,
                              total_duration, eval_duration, rag_sources, error)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
         ON CONFLICT(id) DO UPDATE SET
             content = excluded.content,
             model = excluded.model,
             done = excluded.done,
             request_id = excluded.request_id,
             images = excluded.images,
             eval_count = excluded.eval_count,
             prompt_eval_count = excluded.prompt_eval_count,
             completion_tokens = excluded.completion_tokens,
             prompt_tokens = excluded.prompt_tokens,
             total_tokens = excluded.total_tokens,
             total_duration = excluded.total_duration,
             eval_duration = excluded.eval_duration,
             rag_sources = excluded.rag_sources,
             error = excluded.error",
    )?;
    let images_json = match &msg.images {
        Some(v) => Some(serde_json_column(v)?),
        None => None,
    };
    let rag_sources_json = match &msg.rag_sources {
        Some(v) => Some(serde_json_column(v)?),
        None => None,
    };
    let error_json = match &msg.error {
        Some(v) => Some(serde_json_column(v)?),
        None => None,
    };
    stmt.execute(params![
        &msg.id,
        conversation_id,
        &msg.role,
        &msg.content,
        &msg.timestamp,
        &msg.model,
        &msg.done,
        &msg.request_id,
        &images_json,
        &msg.eval_count,
        &msg.prompt_eval_count,
        &msg.completion_tokens,
        &msg.prompt_tokens,
        &msg.total_tokens,
        &msg.total_duration,
        &msg.eval_duration,
        &rag_sources_json,
        &error_json,
    ])?;
    Ok(())
}

/// Minimum query length the FTS5 trigram tokenizer can match. Shorter
/// queries fall back to the LIKE path — the scan is cheap enough at that
/// length and 1–2 character searches keep working.
const FTS_MIN_QUERY_LEN: usize = 3;

/// Map a `messages` row (the canonical 17-column projection shared by every
/// query below) to a `Message`. JSON columns go through [`serde_read_json`]
/// so corrupt rows log the raw payload instead of silently defaulting.
fn row_to_message(row: &rusqlite::Row<'_>) -> rusqlite::Result<Message> {
    Ok(Message {
        id: row.get(0)?,
        role: row.get(1)?,
        content: row.get(2)?,
        timestamp: row.get(3)?,
        model: row.get(4)?,
        done: row.get(5)?,
        request_id: row.get(6)?,
        images: row
            .get::<_, Option<String>>(7)?
            .map(|s| serde_read_json("messages.images", s)),
        eval_count: row.get(8)?,
        prompt_eval_count: row.get(9)?,
        completion_tokens: row.get(10)?,
        prompt_tokens: row.get(11)?,
        total_tokens: row.get(12)?,
        total_duration: row.get(13)?,
        eval_duration: row.get(14)?,
        rag_sources: row
            .get::<_, Option<String>>(15)?
            .map(|s| serde_read_json("messages.rag_sources", s)),
        error: row.get::<_, Option<String>>(16)?.and_then(|s| {
            match serde_json::from_str::<MessageError>(&s) {
                Ok(e) => Some(e),
                Err(err) => {
                    tracing::warn!(
                        column = "messages.error",
                        raw = %s,
                        error = %err,
                        "corrupt JSON column; using None"
                    );
                    None
                }
            }
        }),
    })
}

pub struct ConversationStore {
    conn: Mutex<Connection>,
}

impl ConversationStore {
    pub fn new(db_path: &Path) -> Result<Self, String> {
        let conn = open_connection(db_path)?;

        Ok(ConversationStore {
            conn: Mutex::new(conn),
        })
    }

    /// Synchronous connection access for callers that already hold the
    /// store lock (e.g. migrations). Poisoned mutex is recovered rather than
    /// panicking into the UI.
    pub fn lock_conn(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn list_conversations(&self) -> SqlResult<Vec<Conversation>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, title, model, settings, created_at, updated_at FROM conversations \
             ORDER BY updated_at DESC",
        )?;
        let conversations = stmt
            .query_map([], |row| {
                Ok(Conversation {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    model: row.get(2)?,
                    settings: serde_read_json("conversations.settings", row.get::<_, String>(3)?),
                    created_at: row.get(4)?,
                    updated_at: row.get(5)?,
                    messages: vec![],
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(conversations)
    }

    pub fn get_conversation(&self, id: &str) -> SqlResult<Conversation> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, title, model, settings, created_at, updated_at FROM conversations WHERE id = ?1",
        )?;
        stmt.query_row(params![id], |row| {
            Ok(Conversation {
                id: row.get(0)?,
                title: row.get(1)?,
                model: row.get(2)?,
                settings: serde_read_json("conversations.settings", row.get::<_, String>(3)?),
                created_at: row.get(4)?,
                updated_at: row.get(5)?,
                messages: vec![],
            })
        })
    }

    pub fn create_conversation(&self, conv: &Conversation) -> SqlResult<()> {
        let settings_json = serde_json_column(&conv.settings)?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO conversations (id, title, model, settings, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                &conv.id,
                &conv.title,
                &conv.model,
                &settings_json,
                conv.created_at,
                conv.updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn get_conversation_with_messages(&self, id: &str) -> SqlResult<Conversation> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, title, model, settings, created_at, updated_at FROM conversations WHERE id = ?1",
        )?;
        let mut conv = stmt.query_row(params![id], |row| {
            Ok(Conversation {
                id: row.get(0)?,
                title: row.get(1)?,
                model: row.get(2)?,
                settings: serde_read_json("conversations.settings", row.get::<_, String>(3)?),
                created_at: row.get(4)?,
                updated_at: row.get(5)?,
                messages: vec![],
            })
        })?;

        let mut stmt_msg = conn.prepare(
            "SELECT id, role, content, timestamp, model, done, request_id, images,
                    eval_count, prompt_eval_count, completion_tokens, prompt_tokens, total_tokens,
                    total_duration, eval_duration, rag_sources, error
             FROM messages WHERE conversation_id = ?1 ORDER BY timestamp ASC",
        )?;
        let msgs = stmt_msg
            .query_map(params![id], row_to_message)?
            .collect::<Result<Vec<_>, _>>()?;

        conv.messages = msgs;
        Ok(conv)
    }

    /// Delete a conversation and all of its messages.
    ///
    /// The two DELETEs are wrapped in a single transaction so that a crash
    /// between statements cannot leave the database in an inconsistent state
    /// (e.g. messages gone but the conversation row remaining as an orphan
    /// shell). Although the schema declares `ON DELETE CASCADE`, manual
    /// DELETEs bypass the cascade and statements are applied independently;
    /// the transaction makes the operation atomic. Mirrors the pattern used
    /// by `rag::store::files::delete_file`.
    pub fn delete_conversation(&self, id: &str) -> SqlResult<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM messages WHERE conversation_id = ?1",
            params![id],
        )?;
        tx.execute("DELETE FROM conversations WHERE id = ?1", params![id])?;
        tx.commit()?;
        Ok(())
    }

    pub fn delete_message(&self, conversation_id: &str, message_id: &str) -> SqlResult<()> {
        let conn = self.lock_conn();
        conn.execute(
            "DELETE FROM messages WHERE id = ?1 AND conversation_id = ?2",
            params![message_id, conversation_id],
        )?;
        Ok(())
    }

    /// Delete every conversation and message in the database.
    ///
    /// Wrapped in a transaction for the same reason as `delete_conversation`:
    /// a crash between the two DELETEs would otherwise leave the DB in a
    /// partial state (e.g. all messages gone but conversations remaining).
    pub fn clear_all_conversations(&self) -> SqlResult<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM messages", params![])?;
        tx.execute("DELETE FROM conversations", params![])?;
        tx.commit()?;
        Ok(())
    }

    pub fn update_conversation(&self, id: &str, title: &str, updated_at: i64) -> SqlResult<()> {
        let conn = self.lock_conn();
        conn.execute(
            "UPDATE conversations SET title = ?1, updated_at = ?2 WHERE id = ?3",
            params![title, updated_at, id],
        )?;
        Ok(())
    }

    pub fn add_message(&self, conversation_id: &str, msg: &Message) -> SqlResult<()> {
        let conn = self.lock_conn();
        upsert_message(&conn, conversation_id, msg)
    }

    /// Upsert many messages, reporting each item's outcome aligned with
    /// `items`. Used by the write batcher so a burst of IPC appends costs one
    /// lock acquisition instead of one per message. Each item commits in its
    /// own transaction: appends are independent user-visible writes, so one
    /// failing item (e.g. an append targeting a conversation deleted
    /// mid-flight, rejected by the foreign key) errors alone and never
    /// discards its siblings in the same flush. Every `Ok` item is committed
    /// before this returns, so a success result still implies the row is
    /// durably visible.
    pub fn add_message_batch(&self, items: &[(String, Message)]) -> Vec<SqlResult<()>> {
        let mut conn = self.lock_conn();
        items
            .iter()
            .map(|(conversation_id, msg)| {
                let tx = conn.transaction()?;
                match upsert_message(&tx, conversation_id, msg) {
                    // Committing consumes the transaction; dropping it
                    // un-committed rolls this item's statements back, so a
                    // failed item leaves no partial writes behind.
                    Ok(()) => tx.commit(),
                    Err(e) => Err(e),
                }
            })
            .collect()
    }

    /// Search messages across all conversations using SQL LIKE on content.
    /// Returns results grouped by conversation, ordered by most recent match.
    ///
    /// The `query` is treated as a literal substring: `%` and `_` characters
    /// in the query are escaped (with `\`) so they match literally rather than
    /// acting as SQL LIKE wildcards. The `\` escape character itself is also
    /// escaped. The pattern is then wrapped in `%...%` for substring matching.
    pub fn search_messages(
        &self,
        query: &str,
        limit: usize,
    ) -> SqlResult<Vec<MessageSearchResult>> {
        let conn = self.lock_conn();
        let limit_i64 = limit as i64;

        // Two paths with identical substring-match semantics:
        // - queries of >= FTS_MIN_QUERY_LEN chars go through the trigram FTS
        //   index instead of scanning every message row;
        // - shorter queries keep the LIKE scan (trigram needs >= 3 chars).
        let (sql, pattern) = if query.chars().count() >= FTS_MIN_QUERY_LEN {
            // FTS5 trigram MATCH: wrap in double quotes for literal phrase
            // matching (preserves LIKE substring semantics); `"` inside the
            // query is doubled to escape it.
            let fts_pattern = format!("\"{}\"", query.replace('"', "\"\""));
            (
                "SELECT m.id, m.role, m.content, m.timestamp, m.model, m.done,
                        m.request_id, m.images, m.eval_count, m.prompt_eval_count,
                        m.completion_tokens, m.prompt_tokens, m.total_tokens,
                        m.total_duration, m.eval_duration, m.rag_sources, m.error,
                        c.id AS conv_id, c.title AS conv_title
                 FROM messages_fts
                 JOIN messages m ON m.rowid = messages_fts.rowid
                 JOIN conversations c ON m.conversation_id = c.id
                 WHERE messages_fts MATCH ?1
                 ORDER BY m.timestamp DESC
                 LIMIT ?2",
                fts_pattern,
            )
        } else {
            // Escape LIKE pattern metacharacters so the user query is matched
            // literally. Order matters: backslash must be escaped first so we
            // don't double-escape the escape characters we add for `%`/`_`.
            let escaped = query
                .replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_");
            (
                "SELECT m.id, m.role, m.content, m.timestamp, m.model, m.done,
                        m.request_id, m.images, m.eval_count, m.prompt_eval_count,
                        m.completion_tokens, m.prompt_tokens, m.total_tokens,
                        m.total_duration, m.eval_duration, m.rag_sources, m.error,
                        c.id AS conv_id, c.title AS conv_title
                 FROM messages m
                 JOIN conversations c ON m.conversation_id = c.id
                 WHERE m.content LIKE ?1 ESCAPE '\\'
                 ORDER BY m.timestamp DESC
                 LIMIT ?2",
                format!("%{}%", escaped),
            )
        };

        let mut stmt = conn.prepare(sql)?;

        let results = stmt
            .query_map(params![pattern, limit_i64], |row| {
                Ok(MessageSearchResult {
                    message: row_to_message(row)?,
                    conversation_id: row.get(17)?,
                    conversation_title: row.get(18)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(results)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::conversation::models::{ChatSettings, Conversation, Message};
    use tempfile::tempdir;

    /// Build a `ConversationStore` backed by a fresh temp-directory SQLite DB.
    async fn make_store() -> ConversationStore {
        let dir = tempdir().unwrap();
        ConversationStore::new(&dir.path().join("test.sqlite3")).unwrap()
    }

    fn make_conv(id: &str) -> Conversation {
        Conversation {
            id: id.into(),
            title: "t".into(),
            model: "m".into(),
            settings: ChatSettings::default(),
            created_at: 0,
            updated_at: 0,
            messages: vec![],
        }
    }

    fn make_msg(id: &str, content: &str) -> Message {
        Message {
            id: id.into(),
            role: "user".into(),
            content: content.into(),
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
        }
    }

    /// Helper: insert a conversation + one message into the store.
    async fn seed_message(
        store: &ConversationStore,
        conv_id: &str,
        conv_title: &str,
        msg_id: &str,
        role: &str,
        content: &str,
        timestamp: i64,
    ) {
        let conv = Conversation {
            id: conv_id.to_string(),
            title: conv_title.to_string(),
            model: "test-model".to_string(),
            settings: ChatSettings::default(),
            created_at: timestamp,
            updated_at: timestamp,
            messages: vec![],
        };
        store.create_conversation(&conv).unwrap();
        let msg = Message {
            id: msg_id.to_string(),
            role: role.to_string(),
            content: content.to_string(),
            images: None,
            timestamp,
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
    }

    #[tokio::test]
    async fn test_search_returns_matching_messages() {
        let store = make_store().await;
        seed_message(
            &store,
            "conv-1",
            "First Chat",
            "msg-1",
            "user",
            "What is the capital of France?",
            1000,
        )
        .await;
        seed_message(
            &store,
            "conv-2",
            "Second Chat",
            "msg-2",
            "assistant",
            "The capital of France is Paris.",
            2000,
        )
        .await;

        let results = store.search_messages("France", 50).unwrap();
        assert_eq!(results.len(), 2);
        // Ordered by timestamp DESC — most recent first.
        assert_eq!(results[0].message.id, "msg-2");
        assert_eq!(results[0].conversation_id, "conv-2");
        assert_eq!(results[0].conversation_title, "Second Chat");
        assert_eq!(results[1].message.id, "msg-1");
        assert_eq!(results[1].conversation_title, "First Chat");
    }

    #[tokio::test]
    async fn test_search_returns_empty_when_no_match() {
        let store = make_store().await;
        seed_message(
            &store,
            "conv-1",
            "Chat",
            "msg-1",
            "user",
            "Hello world",
            1000,
        )
        .await;

        let results = store.search_messages("nonexistent term", 50).unwrap();
        assert!(results.is_empty());
    }

    #[tokio::test]
    async fn test_search_respects_limit() {
        let store = make_store().await;
        // Seed 5 messages across 5 conversations, all matching "alpha".
        for i in 0..5 {
            let ts = (i as i64) * 1000;
            seed_message(
                &store,
                &format!("conv-{i}"),
                &format!("Chat {i}"),
                &format!("msg-{i}"),
                "user",
                "alpha content",
                ts,
            )
            .await;
        }

        let results = store.search_messages("alpha", 3).unwrap();
        assert_eq!(results.len(), 3);
        // Most recent 3 (timestamps 4000, 3000, 2000).
        assert_eq!(results[0].message.id, "msg-4");
        assert_eq!(results[1].message.id, "msg-3");
        assert_eq!(results[2].message.id, "msg-2");
    }

    #[tokio::test]
    async fn test_search_matches_case_insensitively() {
        let store = make_store().await;
        seed_message(
            &store,
            "conv-1",
            "Chat",
            "msg-1",
            "user",
            "The Quick Brown Fox",
            1000,
        )
        .await;

        // SQL LIKE is case-insensitive for ASCII by default.
        let results = store.search_messages("quick brown", 50).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].message.id, "msg-1");
    }

    #[tokio::test]
    async fn test_search_escapes_percent_wildcard() {
        let store = make_store().await;
        // Message containing a literal percent sign.
        seed_message(
            &store,
            "conv-1",
            "Sales Chat",
            "msg-1",
            "assistant",
            "Revenue growth was 50% this quarter.",
            1000,
        )
        .await;
        // Message without a percent sign.
        seed_message(
            &store,
            "conv-2",
            "Other Chat",
            "msg-2",
            "user",
            "No special characters here",
            2000,
        )
        .await;

        // Searching for the literal "50%" should match ONLY the first message
        // — if `%` were not escaped, LIKE would treat it as a wildcard and
        // match any content containing "50" followed by anything.
        let results = store.search_messages("50%", 50).unwrap();
        assert_eq!(results.len(), 1, "should match only the percent message");
        assert_eq!(results[0].message.id, "msg-1");
    }

    #[tokio::test]
    async fn test_search_escapes_underscore_wildcard() {
        let store = make_store().await;
        // Message containing a literal underscore.
        seed_message(
            &store,
            "conv-1",
            "Code Chat",
            "msg-1",
            "user",
            "The variable is named my_var in the code.",
            1000,
        )
        .await;
        // A different message that contains "myXvar" (no underscore) —
        // should NOT match "my_var" if `_` is escaped. Without escaping,
        // `_` matches any single character, so "myXvar" would match.
        seed_message(
            &store,
            "conv-2",
            "Other Chat",
            "msg-2",
            "assistant",
            "The value is myXvar here.",
            2000,
        )
        .await;

        let results = store.search_messages("my_var", 50).unwrap();
        assert_eq!(results.len(), 1, "underscore should match literally");
        assert_eq!(results[0].message.id, "msg-1");
    }

    #[tokio::test]
    async fn test_search_escapes_backslash() {
        let store = make_store().await;
        // Message containing a literal backslash.
        seed_message(
            &store,
            "conv-1",
            "Path Chat",
            "msg-1",
            "user",
            "Windows path C:\\Users\\test in the logs.",
            1000,
        )
        .await;

        // Searching for the literal backslash sequence should find it.
        let results = store.search_messages("C:\\Users", 50).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].message.id, "msg-1");
    }

    #[tokio::test]
    async fn test_search_finds_upserted_content() {
        let store = make_store().await;
        seed_message(
            &store,
            "conv-1",
            "Chat",
            "msg-1",
            "user",
            "alpha content",
            1000,
        )
        .await;

        // Upsert the same message id with new content — the FTS triggers must
        // move the index entry so the old text no longer matches.
        let updated = Message {
            id: "msg-1".to_string(),
            role: "user".to_string(),
            content: "replacement zebra".to_string(),
            images: None,
            timestamp: 1000,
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
        store.add_message("conv-1", &updated).unwrap();

        assert!(store
            .search_messages("alpha content", 50)
            .unwrap()
            .is_empty());
        let hits = store.search_messages("zebra", 50).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].message.id, "msg-1");
    }

    #[tokio::test]
    async fn test_search_short_query_uses_like_fallback() {
        let store = make_store().await;
        seed_message(&store, "conv-1", "Chat", "msg-1", "user", "ok fine", 1000).await;

        // 2-char query is below the trigram minimum — must still match via
        // the LIKE fallback path.
        let results = store.search_messages("ok", 50).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].message.id, "msg-1");
    }

    /// `delete_conversation` must remove both the conversation row and all
    /// of its messages in a single atomic operation. After the call, neither
    /// the conversation nor any message referencing it may remain.
    #[tokio::test]
    async fn test_delete_conversation_removes_conversation_and_messages() {
        let store = make_store().await;
        seed_message(
            &store,
            "conv-1",
            "To Delete",
            "msg-1",
            "user",
            "hello",
            1000,
        )
        .await;
        seed_message(&store, "conv-2", "Kept", "msg-2", "assistant", "hi", 2000).await;

        store.delete_conversation("conv-1").unwrap();

        // The deleted conversation's row must be gone.
        assert!(store.get_conversation("conv-1").is_err());

        // Its messages must be gone — search by an ID-only probe. We verify
        // via search_messages using a common substring: only conv-2's message
        // should remain.
        let remaining = store.search_messages("hi", 50).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].conversation_id, "conv-2");

        // The surviving conversation must still be fetched with its message.
        let conv2 = store.get_conversation_with_messages("conv-2").unwrap();
        assert_eq!(conv2.messages.len(), 1);
        assert_eq!(conv2.messages[0].id, "msg-2");
    }

    /// `clear_all_conversations` must remove every conversation and every
    /// message. Both deletions must succeed atomically; after the call,
    /// listing conversations returns an empty vector and message search
    /// finds nothing.
    #[tokio::test]
    async fn test_clear_all_conversations_empties_database() {
        let store = make_store().await;
        seed_message(&store, "conv-1", "First", "msg-1", "user", "alpha", 1000).await;
        seed_message(
            &store,
            "conv-2",
            "Second",
            "msg-2",
            "assistant",
            "beta alpha",
            2000,
        )
        .await;

        store.clear_all_conversations().unwrap();

        assert!(store.list_conversations().unwrap().is_empty());
        // Any leftover messages would still match a substring search.
        assert!(store.search_messages("alpha", 50).unwrap().is_empty());
        assert!(store.search_messages("beta", 50).unwrap().is_empty());
    }

    /// Each item in a batch commit independently: an append targeting a
    /// conversation that no longer exists (rejected by the foreign key) fails
    /// alone while its sibling in the same call commits, with outcomes aligned
    /// to input order.
    #[tokio::test]
    async fn test_batch_write_isolates_a_deleted_conversation_item() {
        let store = make_store().await;
        store.create_conversation(&make_conv("c-kept")).unwrap();
        store.create_conversation(&make_conv("c-deleted")).unwrap();
        // The conversation was deleted while its append was already queued.
        store.delete_conversation("c-deleted").unwrap();

        let results = store.add_message_batch(&[
            ("c-deleted".to_string(), make_msg("m-doomed", "doomed")),
            ("c-kept".to_string(), make_msg("m-kept", "survives")),
        ]);
        assert!(
            results[0].is_err(),
            "deleted conversation's item must fail: {:?}",
            results[0]
        );
        assert!(
            results[1].is_ok(),
            "sibling item must commit in the same call: {:?}",
            results[1]
        );

        // Durability per item: each successful item is committed before the
        // results return, and the failed item left no row behind.
        let kept = store.get_conversation_with_messages("c-kept").unwrap();
        assert_eq!(kept.messages.len(), 1);
        assert_eq!(kept.messages[0].content, "survives");
        let doomed_rows;
        {
            let conn = store.lock_conn();
            doomed_rows = conn
                .query_row(
                    "SELECT COUNT(*) FROM messages WHERE id = 'm-doomed'",
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap();
        }
        assert_eq!(doomed_rows, 0);

        // When every item is poisoned, all results fail and nothing commits.
        let all_failed = store.add_message_batch(&[
            ("c-deleted".to_string(), make_msg("m-x", "x")),
            ("c-deleted".to_string(), make_msg("m-y", "y")),
        ]);
        assert!(all_failed.iter().all(|r| r.is_err()));
        let extra_rows;
        {
            let conn = store.lock_conn();
            extra_rows = conn
                .query_row(
                    "SELECT COUNT(*) FROM messages WHERE id IN ('m-x', 'm-y')",
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap();
        }
        assert_eq!(extra_rows, 0);
    }
}
