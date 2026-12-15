//! Cross-language shape fixtures for the core conversation structs.
//!
//! The JSON files under `tests/fixtures/` are the canonical serialized form
//! of `Message`, `Conversation`, and `ChatSettings` as the Rust backend emits
//! them over IPC (serde, camelCase, optional fields omitted when `None`).
//! This suite pins the Rust serde output to those files; a matching
//! TypeScript suite in `packages/contracts` parses the same files with the
//! zod schemas. A field rename or type change on either side therefore fails
//! at least one of the two suites.
//!
//! Fixture files are formatted for readability; comparisons run on parsed
//! `serde_json::Value` equality, so formatting does not matter, but every
//! field name, value, and type does.

use musaed_lib::conversation::models::{
    ChatSettings, Conversation, Message, MessageError, RagSource,
};
use serde_json::Value;

const MESSAGE_FULL_JSON: &str = include_str!("fixtures/message_full.json");
const MESSAGE_MINIMAL_JSON: &str = include_str!("fixtures/message_minimal.json");
const CHAT_SETTINGS_JSON: &str = include_str!("fixtures/chat_settings.json");
const CONVERSATION_FULL_JSON: &str = include_str!("fixtures/conversation_full.json");
const CONVERSATION_MINIMAL_JSON: &str = include_str!("fixtures/conversation_minimal.json");

/// A message with every optional field populated (metrics, images, RAG
/// sources, and the structured error payload).
fn populated_message() -> Message {
    Message {
        id: "msg-full-0001".into(),
        role: "assistant".into(),
        content: "The reply includes metrics, sources, and an error banner.".into(),
        images: Some(vec!["iVBORw0KGgoAAAANSUhEUg==".into()]),
        timestamp: 1_700_000_000_000,
        model: Some("llama3:latest".into()),
        done: Some(true),
        request_id: Some("req-full-0001".into()),
        eval_count: Some(128),
        completion_tokens: Some(128),
        prompt_eval_count: Some(16),
        prompt_tokens: Some(16),
        total_tokens: Some(144),
        total_duration: Some(1_500_000_000),
        eval_duration: Some(1_200_000_000),
        rag_sources: Some(vec![RagSource {
            file_path: "src/lib/stream.rs".into(),
            start_line: 10,
            end_line: 48,
            language: Some("rust".into()),
        }]),
        error: Some(MessageError {
            code: "OLLAMA_ERROR".into(),
            message: "generation interrupted".into(),
        }),
    }
}

/// A message carrying only the required fields; every optional field must be
/// serialized as an absent key (not `null`), which is the shape the zod
/// schemas are written against.
fn minimal_message() -> Message {
    Message {
        id: "msg-min-0001".into(),
        role: "user".into(),
        content: "What changed in this file?".into(),
        images: None,
        timestamp: 1_700_000_000_500,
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
    }
}

/// Settings where every field differs from `ChatSettings::default()` so a
/// renamed field cannot hide behind a fallback value on either side.
fn populated_settings() -> ChatSettings {
    ChatSettings {
        temperature: 0.35,
        top_k: 80,
        top_p: 0.95,
        num_predict: 1024,
        num_ctx: 8192,
        stop: vec!["</s>".into(), "<|end|>".into()],
        system_prompt: "You are a concise assistant.".into(),
        ollama_url: "http://127.0.0.1:11434".into(),
        language: "ar".into(),
        theme: "dark".into(),
        has_detected_language: true,
        enter_to_send: false,
        chat_retention_days: 30,
        enable_latex: true,
        enable_mermaid: false,
        density: 1.25,
        sidebar_width: 320,
        sidebar_collapsed: true,
        show_token_indicator: false,
        close_to_tray: false,
    }
}

fn populated_conversation() -> Conversation {
    Conversation {
        id: "conv-full-0001".into(),
        title: "Design review".into(),
        model: "llama3:latest".into(),
        settings: populated_settings(),
        created_at: 1_700_000_000_000,
        updated_at: 1_700_000_060_000,
        messages: vec![populated_message(), minimal_message()],
    }
}

fn minimal_conversation() -> Conversation {
    Conversation {
        id: "conv-min-0001".into(),
        title: "New chat".into(),
        model: "llama3:latest".into(),
        // The default settings are part of the cross-language contract too:
        // the companion TypeScript suite re-validates them against the zod
        // schema on every run.
        settings: ChatSettings::default(),
        created_at: 1_700_000_000_000,
        updated_at: 1_700_000_000_000,
        messages: vec![],
    }
}

/// Asserts that `actual` (the freshly serialized struct) is exactly the
/// checked-in fixture when compared as parsed JSON values.
fn assert_serializes_to_fixture(fixture_name: &str, fixture: &str, actual: Value) {
    let expected: Value = serde_json::from_str(fixture)
        .unwrap_or_else(|err| panic!("fixture file {fixture_name} must be valid JSON: {err}"));
    assert_eq!(
        actual,
        expected,
        "{fixture_name}: serialized shape drifted from the checked-in fixture. \
         Update the fixture together with the matching schema change on BOTH \
         sides (this suite and the contracts package suite).\nactual: {}",
        serde_json::to_string_pretty(&actual).unwrap_or_default()
    );
}

#[test]
fn message_with_every_optional_field_serializes_to_the_checked_in_fixture() {
    let actual = serde_json::to_value(populated_message()).expect("message must serialize");
    assert_serializes_to_fixture("message_full.json", MESSAGE_FULL_JSON, actual);
}

#[test]
fn message_without_optional_fields_omits_them_and_matches_the_checked_in_fixture() {
    let actual = serde_json::to_value(minimal_message()).expect("message must serialize");
    assert_serializes_to_fixture("message_minimal.json", MESSAGE_MINIMAL_JSON, actual);
}

#[test]
fn chat_settings_serialize_to_the_checked_in_fixture() {
    let actual = serde_json::to_value(populated_settings()).expect("settings must serialize");
    assert_serializes_to_fixture("chat_settings.json", CHAT_SETTINGS_JSON, actual);
}

#[test]
fn conversation_with_messages_serializes_to_the_checked_in_fixture() {
    let actual =
        serde_json::to_value(populated_conversation()).expect("conversation must serialize");
    assert_serializes_to_fixture("conversation_full.json", CONVERSATION_FULL_JSON, actual);
}

#[test]
fn conversation_with_default_settings_and_no_messages_serializes_to_the_checked_in_fixture() {
    let actual = serde_json::to_value(minimal_conversation()).expect("conversation must serialize");
    assert_serializes_to_fixture(
        "conversation_minimal.json",
        CONVERSATION_MINIMAL_JSON,
        actual,
    );
}
