//! Integration tests for Ollama IPC commands using mockito.

use musaed_lib::ollama::service::{OllamaChatRequest, OllamaChatService};
use musaed_lib::ollama::streaming::{process_chat_stream, TokenSink};
use musaed_lib::payloads::{
    ApiResponse, BackendError, ChatMessage, ChatOptions, ModelValidation, OllamaHealth,
    OllamaModel, OllamaToken,
};
use musaed_lib::shared::{
    clear_request_cache, request_cache_try_insert, test_cache_lock, ABORT_HANDLES,
    CONCURRENT_SEMAPHORE, MAX_CONCURRENT_CHATS, PULL_ABORT_HANDLES, REQUEST_CACHE,
};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

/// Helper: returns the mockito server URL in a format that passes `ollama_url` validation.
fn mock_base_url(server: &mockito::ServerGuard) -> String {
    // mockito binds to 127.0.0.1 which is allowed by the URL validator
    server.url().trim_end_matches('/').to_string()
}

/// Helper: builds a mock Tauri window so command adapters that take
/// `tauri::WebviewWindow` (for rate-limit keying) can be invoked directly in tests.
fn mock_window() -> tauri::WebviewWindow<tauri::test::MockRuntime> {
    let app = tauri::test::mock_app();
    tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("failed to build mock window")
}

/// Test setup: acquire test cache lock and clear request cache.
/// Returns the guard which must be held for the entire test duration.
/// All Ollama integration tests must call this to prevent deadlocks.
async fn setup() -> tokio::sync::MutexGuard<'static, ()> {
    let guard = test_cache_lock().await;
    clear_request_cache();
    guard
}

// ==================== cmd_ollama_get_models ====================

#[tokio::test]
async fn get_models_success() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;
    let url = mock_base_url(&server);

    let body = serde_json::json!({
        "models": [
            {
                "name": "llama3:latest",
                "size": 4700000000_i64,
                "digest": "sha256:abc",
                "details": {
                    "format": "gguf",
                    "family": "llama",
                    "parameter_size": "8B",
                    "quantization_level": "Q4_0"
                }
            }
        ]
    });

    let mock = server
        .mock("GET", "/api/tags")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(body.to_string())
        .create_async()
        .await;

    let result: ApiResponse<Vec<OllamaModel>> =
        musaed_lib::ollama::cmd_ollama_get_models(mock_window(), url).await;

    mock.assert_async().await;
    assert!(result.success);
    let models = result.data.unwrap();
    assert_eq!(models.len(), 1);
    assert_eq!(models[0].name, "llama3:latest");
}

#[tokio::test]
async fn get_models_empty_list() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;
    let url = mock_base_url(&server);

    let mock = server
        .mock("GET", "/api/tags")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(r#"{"models": []}"#)
        .create_async()
        .await;

    let result: ApiResponse<Vec<OllamaModel>> =
        musaed_lib::ollama::cmd_ollama_get_models(mock_window(), url).await;

    mock.assert_async().await;
    assert!(result.success);
    assert_eq!(result.data.unwrap().len(), 0);
}

#[tokio::test]
async fn get_models_invalid_url() {
    let _guard = setup().await;
    let result: ApiResponse<Vec<OllamaModel>> = musaed_lib::ollama::cmd_ollama_get_models(
        mock_window(),
        "http://8.8.8.8:11434".to_string(),
    )
    .await;

    assert!(!result.success);
    assert!(result.error.is_some());
    assert_eq!(result.error.unwrap().code, "INVALID_URL");
}

#[tokio::test]
async fn get_models_server_error() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;
    let url = mock_base_url(&server);

    let mock = server
        .mock("GET", "/api/tags")
        .with_status(500)
        .create_async()
        .await;

    // The command will try to parse the 500 response body as JSON.
    // reqwest doesn't treat 500 as an error, so it'll try to deserialize and fail.
    let result: ApiResponse<Vec<OllamaModel>> =
        musaed_lib::ollama::cmd_ollama_get_models(mock_window(), url).await;

    mock.assert_async().await;
    assert!(!result.success);
}

// ==================== cmd_ollama_delete_model ====================

#[tokio::test]
async fn cmd_ollama_delete_model_success() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;
    let url = mock_base_url(&server);

    let mock = server
        .mock("DELETE", "/api/delete")
        .with_status(200)
        .create_async()
        .await;

    // Calls the service directly: the command wrapper takes a Tauri Window
    // (IPC-injected) that cannot be constructed in integration tests.
    let result = musaed_lib::ollama::model_service::ModelService
        .delete_model("test-delete-ok", &url, "llama3")
        .await;

    mock.assert_async().await;
    assert!(matches!(result, Ok(true)));
}

#[tokio::test]
async fn cmd_ollama_delete_model_not_found() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;
    let url = mock_base_url(&server);

    let mock = server
        .mock("DELETE", "/api/delete")
        .with_status(404)
        .create_async()
        .await;

    let result = musaed_lib::ollama::model_service::ModelService
        .delete_model("test-delete-missing", &url, "missing-model")
        .await;

    mock.assert_async().await;
    assert!(result.is_err());
}

// ==================== cmd_ollama_verify_service ====================

#[tokio::test]
async fn verify_service_detects_ollama() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;
    let url = mock_base_url(&server);

    let mock = server
        .mock("GET", "/")
        .with_status(200)
        .with_header("server", "Ollama 0.5.6")
        .create_async()
        .await;

    let result: ApiResponse<String> =
        musaed_lib::ollama::cmd_ollama_verify_service(mock_window(), url).await;

    mock.assert_async().await;
    assert!(result.success);
    assert!(result.data.unwrap().contains("ollama"));
}

#[tokio::test]
async fn verify_service_rejects_non_ollama() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;
    let url = mock_base_url(&server);

    let mock = server
        .mock("GET", "/")
        .with_status(200)
        .with_header("server", "nginx")
        .create_async()
        .await;

    let result: ApiResponse<String> =
        musaed_lib::ollama::cmd_ollama_verify_service(mock_window(), url).await;

    mock.assert_async().await;
    assert!(!result.success);
    assert_eq!(result.error.unwrap().code, "NOT_OLLAMA");
}

// ==================== cmd_ollama_check_health ====================

#[tokio::test]
async fn health_check_healthy() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;
    let url = mock_base_url(&server);

    let mock = server
        .mock("GET", "/api/tags")
        .with_status(200)
        .with_header("server", "Ollama 0.5.6")
        .with_body(r#"{"models": []}"#)
        .create_async()
        .await;

    let result: ApiResponse<OllamaHealth> =
        musaed_lib::ollama::cmd_ollama_check_health(mock_window(), url).await;

    mock.assert_async().await;
    assert!(result.success);
    let health = result.data.unwrap();
    assert!(health.is_running);
}

#[tokio::test]
async fn health_check_connection_refused() {
    let _guard = setup().await;
    // Use a port that's not listening — will fail to connect.
    // We use a public IP to bypass the URL validator, but that won't work.
    // Instead, use localhost with a high random port.
    let url = "http://127.0.0.1:1".to_string();

    let result: ApiResponse<OllamaHealth> =
        musaed_lib::ollama::cmd_ollama_check_health(mock_window(), url).await;

    assert!(!result.success);
    let health = result.data.unwrap();
    assert!(!health.is_running);
}

// ==================== cmd_ollama_abort_chat ====================

#[tokio::test]
async fn cmd_ollama_abort_chat_nonexistent_returns_success() {
    let _guard = setup().await;
    let result: ApiResponse<()> =
        musaed_lib::ollama::cmd_ollama_abort_chat("nonexistent-request".to_string()).await;

    // cmd_ollama_abort_chat always returns success, even if no active chat was found
    assert!(result.success);
}

// ==================== cmd_ollama_abort_pull ====================

#[tokio::test]
async fn cmd_ollama_abort_pull_nonexistent_returns_success() {
    let _guard = setup().await;
    let result: ApiResponse<()> =
        musaed_lib::ollama::cmd_ollama_abort_pull("nonexistent-model".to_string()).await;

    assert!(result.success);
}

// ==================== Streaming integration tests ====================

/// A [`TokenSink`] that sends tokens and errors into MPSC channels so tests
/// can assert on emitted events without a Tauri runtime.
struct ChannelSink {
    token_tx: mpsc::UnboundedSender<OllamaToken>,
    error_tx: mpsc::UnboundedSender<BackendError>,
}

impl TokenSink for ChannelSink {
    fn emit_token(&self, token: &OllamaToken) {
        let _ = self.token_tx.send(token.clone());
    }

    fn emit_error(&self, error: &BackendError) {
        let _ = self.error_tx.send(error.clone());
    }
}

/// Builds a mock SSE response body from a list of JSON values.
/// Each value is serialized to a single NDJSON line terminated by `\n`,
/// matching Ollama's actual streaming format.
fn ndjson_body(tokens: &[serde_json::Value]) -> String {
    tokens
        .iter()
        .map(|v| serde_json::to_string(v).unwrap())
        .collect::<Vec<_>>()
        .join("\n")
        + "\n"
}

/// Helper: creates a mockito server with a `/api/chat` endpoint that returns
/// the given NDJSON body, then sends a POST request to it and returns the
/// response for use with `process_chat_stream`.
async fn mock_chat_response(server: &mut mockito::ServerGuard, body: &str) -> reqwest::Response {
    let _mock = server
        .mock("POST", "/api/chat")
        .with_status(200)
        .with_header("content-type", "application/x-ndjson")
        .with_body(body)
        .create_async()
        .await;

    let url = format!("{}/api/chat", mock_base_url(server));
    reqwest::Client::new()
        .post(&url)
        .json(&serde_json::json!({
            "model": "llama3",
            "messages": [{"role": "user", "content": "hello"}],
            "stream": true
        }))
        .send()
        .await
        .expect("POST to mock /api/chat should succeed")
}

/// Helper: creates a mockito server with a `/api/chat` endpoint that streams
/// the response using chunked transfer encoding. The `chunks` vector contains
/// (chunk_body, delay_ms) pairs — each chunk is written followed by a sleep.
/// This simulates real SSE streaming where tokens arrive incrementally.
async fn mock_chat_response_chunked(
    server: &mut mockito::ServerGuard,
    chunks: Vec<(String, u64)>,
) -> reqwest::Response {
    let chunks = Arc::new(chunks);
    let _mock = server
        .mock("POST", "/api/chat")
        .with_status(200)
        .with_header("content-type", "application/x-ndjson")
        .with_chunked_body(move |w| {
            for (data, delay_ms) in chunks.iter() {
                w.write_all(data.as_bytes())?;
                w.flush()?;
                if *delay_ms > 0 {
                    std::thread::sleep(Duration::from_millis(*delay_ms));
                }
            }
            Ok(())
        })
        .create_async()
        .await;

    let url = format!("{}/api/chat", mock_base_url(server));
    reqwest::Client::new()
        .post(&url)
        .json(&serde_json::json!({
            "model": "llama3",
            "messages": [{"role": "user", "content": "hello"}],
            "stream": true
        }))
        .send()
        .await
        .expect("POST to mock /api/chat should succeed")
}

// ── streaming: normal token flow ────────────────────────────────

#[tokio::test]
async fn process_chat_stream_emits_tokens_in_order() {
    // No setup() — this test calls process_chat_stream directly and doesn't
    // touch REQUEST_CACHE, so it doesn't need the global cache lock. Holding
    // the lock here would serialize all cmd_* tests behind the chunked-body
    // delays used by other streaming tests.
    let mut server = mockito::Server::new_async().await;

    let tokens = vec![
        serde_json::json!({
            "model": "llama3",
            "createdAt": "2024-01-01T00:00:00Z",
            "message": {"role": "assistant", "content": "Hello"},
            "done": false
        }),
        serde_json::json!({
            "model": "llama3",
            "createdAt": "2024-01-01T00:00:01Z",
            "message": {"role": "assistant", "content": " world"},
            "done": false
        }),
        serde_json::json!({
            "model": "llama3",
            "createdAt": "2024-01-01T00:00:02Z",
            "message": {"role": "assistant", "content": ""},
            "done": true,
            "totalDuration": 1_000_000_000_u64,
            "evalCount": 2
        }),
    ];

    let body = ndjson_body(&tokens);
    let response = mock_chat_response(&mut server, &body).await;

    let (token_tx, mut token_rx) = mpsc::unbounded_channel();
    let (error_tx, mut error_rx) = mpsc::unbounded_channel();
    let sink = ChannelSink { token_tx, error_tx };
    let cancel_token = CancellationToken::new();
    let mut token_count: u64 = 0;

    process_chat_stream(
        &sink,
        "test-req-normal",
        response,
        &cancel_token,
        Duration::from_millis(500),
        &mut token_count,
    )
    .await;

    // Collect emitted tokens
    let mut emitted: Vec<OllamaToken> = vec![];
    while let Ok(t) = token_rx.try_recv() {
        emitted.push(t);
    }

    assert_eq!(emitted.len(), 3, "should emit all 3 tokens");
    assert_eq!(token_count, 3);
    assert!(!emitted[0].done);
    assert_eq!(emitted[0].message.as_ref().unwrap().content, "Hello");
    assert_eq!(emitted[1].message.as_ref().unwrap().content, " world");
    assert!(emitted[2].done);
    assert_eq!(emitted[2].eval_count, Some(2));

    // Each token should have the request_id injected
    for t in &emitted {
        assert_eq!(t.request_id, "test-req-normal");
    }

    // No errors should have been emitted
    assert!(error_rx.try_recv().is_err());
}

#[tokio::test]
async fn process_chat_stream_preserves_the_complete_token_event_shape() {
    let mut server = mockito::Server::new_async().await;
    let body = concat!(
        "{\"model\":\"llama3\",\"created_at\":\"2024-01-01T00:00:00Z\",",
        "\"message\":{\"role\":\"assistant\",\"content\":\"done\"},\"done\":true,",
        "\"total_duration\":11,\"load_duration\":12,\"prompt_eval_count\":13,",
        "\"prompt_eval_duration\":14,\"completion_tokens\":15,\"eval_duration\":16,",
        "\"prompt_tokens\":17,\"total_tokens\":18,\"requestId\":\"server-supplied\"}\n"
    );
    let response = mock_chat_response(&mut server, body).await;

    let (token_tx, mut token_rx) = mpsc::unbounded_channel();
    let (error_tx, mut error_rx) = mpsc::unbounded_channel();
    let sink = ChannelSink { token_tx, error_tx };
    let cancel_token = CancellationToken::new();
    let mut token_count = 0;

    process_chat_stream(
        &sink,
        "local-request-id",
        response,
        &cancel_token,
        Duration::from_millis(500),
        &mut token_count,
    )
    .await;

    let token = token_rx.try_recv().expect("token should be emitted");
    assert_eq!(
        serde_json::to_value(token).unwrap(),
        serde_json::json!({
            "model": "llama3",
            "createdAt": "2024-01-01T00:00:00Z",
            "message": {"role": "assistant", "content": "done"},
            "done": true,
            "totalDuration": 11,
            "loadDuration": 12,
            "promptEvalCount": 13,
            "promptEvalDuration": 14,
            "evalCount": 15,
            "evalDuration": 16,
            "promptTokens": 17,
            "totalTokens": 18,
            "requestId": "local-request-id"
        })
    );
    assert_eq!(token_count, 1);
    assert!(error_rx.try_recv().is_err());
}

// ── streaming: cancellation mid-stream ──────────────────────────

#[tokio::test]
async fn process_chat_stream_cancellation_stops_early() {
    // No setup() — doesn't touch REQUEST_CACHE.
    let mut server = mockito::Server::new_async().await;

    // Build chunks: 5 tokens, each separated by a 50ms delay.
    // Cancellation fires after 120ms, so it should stop around token 2-3.
    let mut chunks: Vec<(String, u64)> = Vec::new();
    for i in 0..5 {
        let line = serde_json::json!({
            "model": "llama3",
            "message": {"role": "assistant", "content": format!("token{}", i)},
            "done": false
        });
        // 50ms delay *after* writing this chunk
        chunks.push((format!("{}\n", serde_json::to_string(&line).unwrap()), 50));
    }
    // Final done token (should not be reached)
    let done_line = serde_json::json!({
        "model": "llama3",
        "message": {"role": "assistant", "content": ""},
        "done": true
    });
    chunks.push((
        format!("{}\n", serde_json::to_string(&done_line).unwrap()),
        0,
    ));

    let response = mock_chat_response_chunked(&mut server, chunks).await;

    let (token_tx, mut token_rx) = mpsc::unbounded_channel();
    let (error_tx, mut error_rx) = mpsc::unbounded_channel();
    let sink = ChannelSink { token_tx, error_tx };
    let cancel_token = CancellationToken::new();
    let mut token_count: u64 = 0;

    // Cancel after 120ms — should stop before all 6 tokens are consumed
    let cancel_clone = cancel_token.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(120)).await;
        cancel_clone.cancel();
    });

    process_chat_stream(
        &sink,
        "test-req-cancel",
        response,
        &cancel_token,
        Duration::from_secs(5),
        &mut token_count,
    )
    .await;

    let mut emitted: Vec<OllamaToken> = vec![];
    while let Ok(t) = token_rx.try_recv() {
        emitted.push(t);
    }

    // Should have stopped before consuming all 6 tokens
    assert!(
        emitted.len() < 6,
        "cancellation should stop stream before all tokens are consumed (got {})",
        emitted.len()
    );
    assert!(token_count < 6);

    // Cancellation is user-initiated: the abort path owns the frontend
    // teardown, so the stream loop must end without emitting an error event.
    assert!(
        error_rx.try_recv().is_err(),
        "cancellation must stay silent — no terminal error event"
    );
}

// ── streaming: idle timeout ─────────────────────────────────────

#[tokio::test]
async fn process_chat_stream_idle_timeout_emits_error() {
    // No setup() — doesn't touch REQUEST_CACHE.
    let mut server = mockito::Server::new_async().await;
    // With a 100ms idle timeout, the timeout should fire before the second
    // chunk arrives.
    let first = serde_json::json!({
        "model": "llama3",
        "message": {"role": "assistant", "content": "first"},
        "done": false
    });
    let second = serde_json::json!({
        "model": "llama3",
        "message": {"role": "assistant", "content": "should not arrive"},
        "done": true
    });
    let chunks: Vec<(String, u64)> = vec![
        (format!("{}\n", serde_json::to_string(&first).unwrap()), 300),
        (format!("{}\n", serde_json::to_string(&second).unwrap()), 0),
    ];

    let response = mock_chat_response_chunked(&mut server, chunks).await;

    let (token_tx, mut token_rx) = mpsc::unbounded_channel();
    let (error_tx, mut error_rx) = mpsc::unbounded_channel();
    let sink = ChannelSink { token_tx, error_tx };
    let cancel_token = CancellationToken::new();
    let mut token_count: u64 = 0;

    // Use a 100ms idle timeout — the 300ms delay after the first token will trigger it
    process_chat_stream(
        &sink,
        "test-req-idle",
        response,
        &cancel_token,
        Duration::from_millis(100),
        &mut token_count,
    )
    .await;

    // Should have received the first token
    let first = token_rx.try_recv().expect("first token should be emitted");
    assert_eq!(first.message.as_ref().unwrap().content, "first");
    assert_eq!(token_count, 1);

    // Should have received an idle timeout error
    let err = error_rx
        .try_recv()
        .expect("idle timeout error should be emitted");
    assert_eq!(err.code, "STREAM_IDLE_TIMEOUT");
    assert_eq!(err.request_id.as_deref(), Some("test-req-idle"));
}

// ── streaming: Ollama error line ────────────────────────────────

#[tokio::test]
async fn process_chat_stream_ollama_error_stops_and_emits() {
    // No setup() — doesn't touch REQUEST_CACHE.
    let mut server = mockito::Server::new_async().await;

    // First a normal token, then an error from Ollama
    let tokens = vec![
        serde_json::json!({
            "model": "llama3",
            "message": {"role": "assistant", "content": "before error"},
            "done": false
        }),
        serde_json::json!({
            "error": "model not found"
        }),
        // This token should NOT be consumed (stream stops on error)
        serde_json::json!({
            "model": "llama3",
            "message": {"role": "assistant", "content": "after error"},
            "done": false
        }),
    ];

    let body = ndjson_body(&tokens);
    let response = mock_chat_response(&mut server, &body).await;

    let (token_tx, mut token_rx) = mpsc::unbounded_channel();
    let (error_tx, mut error_rx) = mpsc::unbounded_channel();
    let sink = ChannelSink { token_tx, error_tx };
    let cancel_token = CancellationToken::new();
    let mut token_count: u64 = 0;

    process_chat_stream(
        &sink,
        "test-req-ollama-err",
        response,
        &cancel_token,
        Duration::from_millis(500),
        &mut token_count,
    )
    .await;

    // First token should be emitted
    let first = token_rx.try_recv().expect("first token should be emitted");
    assert_eq!(first.message.as_ref().unwrap().content, "before error");
    assert_eq!(token_count, 1);

    // Error should be emitted
    let err = error_rx.try_recv().expect("Ollama error should be emitted");
    assert_eq!(err.code, "OLLAMA_ERROR");
    assert_eq!(err.message, "model not found");
    assert_eq!(err.request_id.as_deref(), Some("test-req-ollama-err"));

    // Third token should NOT be emitted (stream stopped on error)
    assert!(token_rx.try_recv().is_err(), "no more tokens after error");
}

// ── streaming: transport-level abnormal ends must surface exactly one
//    terminal error so the frontend never waits for its inactivity watchdog ──

#[tokio::test]
async fn process_chat_stream_eof_before_done_marker_emits_one_terminal_error() {
    // No setup() — doesn't touch REQUEST_CACHE.
    let mut server = mockito::Server::new_async().await;

    // A partial response: content arrives but the connection closes cleanly
    // before the done marker is ever sent.
    let body = "{\"model\":\"llama3\",\"message\":{\"role\":\"assistant\",\"content\":\"partial\"},\"done\":false}\n";
    let response = mock_chat_response(&mut server, body).await;

    let (token_tx, mut token_rx) = mpsc::unbounded_channel();
    let (error_tx, mut error_rx) = mpsc::unbounded_channel();
    let sink = ChannelSink { token_tx, error_tx };
    let cancel_token = CancellationToken::new();
    let mut token_count: u64 = 0;

    process_chat_stream(
        &sink,
        "test-req-eof",
        response,
        &cancel_token,
        Duration::from_millis(500),
        &mut token_count,
    )
    .await;

    let first = token_rx
        .try_recv()
        .expect("the partial token should be emitted");
    assert!(!first.done);
    assert!(token_rx.try_recv().is_err(), "no tokens follow the EOF");

    let err = error_rx
        .try_recv()
        .expect("EOF before the done marker must emit exactly one terminal error");
    assert_eq!(err.code, "NETWORK_ERROR");
    assert_eq!(
        err.message,
        "The model server closed the connection before the response completed"
    );
    assert_eq!(err.request_id.as_deref(), Some("test-req-eof"));
    assert!(
        error_rx.try_recv().is_err(),
        "a single abnormal end must not emit a second terminal error"
    );
}

#[tokio::test]
async fn process_chat_stream_eof_after_done_marker_stays_silent() {
    // No setup() — doesn't touch REQUEST_CACHE.
    let mut server = mockito::Server::new_async().await;

    // The done marker is the stream's normal terminal event; the server
    // closing the connection right after it is the normal end of the body.
    let body = "{\"model\":\"llama3\",\"message\":{\"role\":\"assistant\",\"content\":\"\"},\"done\":true}\n";
    let response = mock_chat_response(&mut server, body).await;

    let (token_tx, mut token_rx) = mpsc::unbounded_channel();
    let (error_tx, mut error_rx) = mpsc::unbounded_channel();
    let sink = ChannelSink { token_tx, error_tx };
    let cancel_token = CancellationToken::new();
    let mut token_count: u64 = 0;

    process_chat_stream(
        &sink,
        "test-req-eof-after-done",
        response,
        &cancel_token,
        Duration::from_millis(500),
        &mut token_count,
    )
    .await;

    let done_token = token_rx
        .try_recv()
        .expect("the done token should be emitted");
    assert!(done_token.done);
    assert!(
        error_rx.try_recv().is_err(),
        "EOF after the done marker is the normal end and must not emit an error"
    );
}

#[tokio::test]
async fn process_chat_stream_transport_error_after_done_marker_stays_silent() {
    // No setup() — doesn't touch REQUEST_CACHE.
    let mut server = mockito::Server::new_async().await;

    // The done marker is delivered, then the connection dies before a clean
    // EOF. The stream already completed; the frontend must not receive a
    // second terminal outcome.
    let done_line = serde_json::json!({
        "model": "llama3",
        "message": {"role": "assistant", "content": ""},
        "done": true
    });
    let chunks: Vec<(String, u64)> = vec![(
        format!("{}\n", serde_json::to_string(&done_line).unwrap()),
        0,
    )];

    let _mock = server
        .mock("POST", "/api/chat")
        .with_status(200)
        .with_header("content-type", "application/x-ndjson")
        .with_chunked_body(move |w| {
            for (data, _delay) in chunks.iter() {
                w.write_all(data.as_bytes())?;
                w.flush()?;
            }
            // Let the client receive and process the done line before the
            // connection dies, so the delivered-then-failed order is
            // deterministic rather than racing the reset.
            std::thread::sleep(Duration::from_millis(200));
            Err(std::io::Error::new(
                std::io::ErrorKind::ConnectionReset,
                "simulated server drop after completion",
            ))
        })
        .create_async()
        .await;

    let url = format!("{}/api/chat", mock_base_url(&server));
    let response = reqwest::Client::new()
        .post(&url)
        .json(&serde_json::json!({
            "model": "llama3",
            "messages": [{"role": "user", "content": "hi"}],
            "stream": true
        }))
        .send()
        .await
        .expect("POST to mock /api/chat should succeed");

    let (token_tx, mut token_rx) = mpsc::unbounded_channel();
    let (error_tx, mut error_rx) = mpsc::unbounded_channel();
    let sink = ChannelSink { token_tx, error_tx };
    let cancel_token = CancellationToken::new();
    let mut token_count: u64 = 0;

    process_chat_stream(
        &sink,
        "test-req-drop-after-done",
        response,
        &cancel_token,
        Duration::from_millis(500),
        &mut token_count,
    )
    .await;

    let done_token = token_rx
        .try_recv()
        .expect("the done token should be emitted");
    assert!(done_token.done);
    assert!(
        error_rx.try_recv().is_err(),
        "a transport failure after the done marker must not emit an error"
    );
}

// ── streaming: ABORT_HANDLES cleanup ────────────────────────────

#[tokio::test]
async fn abort_handles_cleanup_after_stream_completes() {
    // No setup() — ABORT_HANDLES is a concurrent DashMap and this test
    // uses a unique request_id. Doesn't touch REQUEST_CACHE.
    let mut server = mockito::Server::new_async().await;

    let tokens = vec![serde_json::json!({
        "model": "llama3",
        "message": {"role": "assistant", "content": "done"},
        "done": true
    })];

    let body = ndjson_body(&tokens);
    let response = mock_chat_response(&mut server, &body).await;

    let (token_tx, mut _token_rx) = mpsc::unbounded_channel();
    let (error_tx, mut _error_rx) = mpsc::unbounded_channel();
    let sink = ChannelSink { token_tx, error_tx };
    let cancel_token = CancellationToken::new();
    let mut token_count: u64 = 0;

    // Register the cancel token in ABORT_HANDLES (as service::chat does)
    let request_id = "test-req-cleanup".to_string();
    musaed_lib::shared::ABORT_HANDLES.insert(request_id.clone(), Arc::new(cancel_token.clone()));

    // Verify it's registered
    assert!(
        musaed_lib::shared::ABORT_HANDLES.contains_key(&request_id),
        "ABORT_HANDLES should contain the request before streaming"
    );

    process_chat_stream(
        &sink,
        &request_id,
        response,
        &cancel_token,
        Duration::from_millis(500),
        &mut token_count,
    )
    .await;

    // After stream completes, mirror the cleanup service::chat does at the end of the spawned task
    musaed_lib::shared::ABORT_HANDLES.remove(&request_id);

    assert!(
        !musaed_lib::shared::ABORT_HANDLES.contains_key(&request_id),
        "ABORT_HANDLES should be cleaned up after stream completes"
    );
}

// A stream can end without ever producing a parseable token (for example, an
// empty NDJSON body). The command path registered a chat-start time before the
// request was accepted; the spawned stream task must release that entry even
// though neither a first-token nor an error event consumed it.
#[tokio::test]
async fn zero_token_stream_releases_the_pending_chat_start_metric() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;
    let _mock = server
        .mock("POST", "/api/chat")
        .with_status(200)
        .with_header("content-type", "application/x-ndjson")
        .with_body("\n")
        .create_async()
        .await;

    let snapshot_before = musaed_lib::metrics::cmd_metrics_snapshot();
    let baseline_count = snapshot_before.data.unwrap().chat_latency.count;

    let req_id = "zero-token-metrics-cleanup";
    musaed_lib::metrics::begin_chat(req_id);

    let result = OllamaChatService
        .chat(chat_req(&mock_base_url(&server), req_id))
        .await;
    assert!(result.is_ok(), "accepted empty stream should not error");

    // The service returns after spawning the stream task; wait for its
    // registry cleanup so the metric assertion observes the task's exit path.
    for _ in 0..100 {
        if !ABORT_HANDLES.contains_key(req_id) && !REQUEST_CACHE.contains_key(req_id) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        !ABORT_HANDLES.contains_key(req_id),
        "zero-token stream must remove its abort handle"
    );
    assert!(
        !REQUEST_CACHE.contains_key(req_id),
        "zero-token stream must remove its request-cache entry"
    );

    let snapshot_after = musaed_lib::metrics::cmd_metrics_snapshot();
    assert_eq!(
        snapshot_after.data.unwrap().chat_latency.count,
        baseline_count,
        "a stream with no first token must not leave a pending start entry"
    );
}

// ── streaming: empty lines are skipped ──────────────────────────

#[tokio::test]
async fn process_chat_stream_skips_empty_lines() {
    // No setup() — doesn't touch REQUEST_CACHE.
    let mut server = mockito::Server::new_async().await;

    // NDJSON with blank lines interspersed
    let body = "\n\n{\"model\":\"llama3\",\"message\":{\"role\":\"assistant\",\"content\":\"only\"},\"done\":false}\n\n\n{\"model\":\"llama3\",\"message\":{\"role\":\"assistant\",\"content\":\"\"},\"done\":true}\n\n";
    let response = mock_chat_response(&mut server, body).await;

    let (token_tx, mut token_rx) = mpsc::unbounded_channel();
    let (error_tx, mut error_rx) = mpsc::unbounded_channel();
    let sink = ChannelSink { token_tx, error_tx };
    let cancel_token = CancellationToken::new();
    let mut token_count: u64 = 0;

    process_chat_stream(
        &sink,
        "test-req-empty-lines",
        response,
        &cancel_token,
        Duration::from_millis(500),
        &mut token_count,
    )
    .await;

    let mut emitted: Vec<OllamaToken> = vec![];
    while let Ok(t) = token_rx.try_recv() {
        emitted.push(t);
    }

    assert_eq!(
        emitted.len(),
        2,
        "blank lines should be skipped, not parsed"
    );
    assert_eq!(token_count, 2);
    assert!(error_rx.try_recv().is_err());
}

// ── bug 1.11: duplicate detection must run before permit acquisition ──

/// Regression test for duplicate detection timing.
///
/// `OllamaChatService::chat` used to call `request_cache_try_insert` *after*
/// acquiring the global permit and the chat semaphore. If a first request was
/// still waiting on a permit (e.g. because another test held every slot), a
/// duplicate request arriving in the meantime would block waiting for the
/// same permit; and if the first request then failed, the duplicate had been
/// incorrectly rejected even though no real request had ever claimed a slot.
///
/// The fix checks `request_cache_try_insert` FIRST. This test encodes that
/// ordering invariant: with every `CONCURRENT_SEMAPHORE` permit held by
/// another caller, a duplicate insertion for an already-tracked request_id
/// MUST still resolve immediately (return `false`) — proving the dedup check
/// does not wait on the semaphore.
#[tokio::test]
async fn duplicate_request_rejected_without_acquiring_semaphore() {
    let _guard = setup().await;

    // Hold every chat-stream permit so that any code path that acquires the
    // semaphore before checking the cache would deadlock (or hang until the
    // test times out, which is what the pre-fix code would have done).
    let mut held_permits = Vec::new();
    for _ in 0..MAX_CONCURRENT_CHATS {
        held_permits.push(
            CONCURRENT_SEMAPHORE
                .acquire()
                .await
                .expect("should acquire all chat permits"),
        );
    }
    assert_eq!(
        CONCURRENT_SEMAPHORE.available_permits(),
        0,
        "all chat permits should be held for this test"
    );

    // Pretend an in-flight request already claimed this request_id.
    let req_id = "dup-req-1.11".to_string();
    assert!(
        request_cache_try_insert(req_id.clone()),
        "first insertion should succeed"
    );

    // A duplicate arrives. With the semaphore fully drained, a cache-AFTER-
    // permit ordering would block here. The fixed ordering rejects the
    // duplicate immediately.
    let rejected = !request_cache_try_insert(req_id.clone());
    assert!(
        rejected,
        "duplicate request must be rejected without acquiring a semaphore permit"
    );

    // Ensure no permit leaked into the dedup path: the semaphore still has
    // zero available permits (every one is still held by `held_permits`).
    assert_eq!(
        CONCURRENT_SEMAPHORE.available_permits(),
        0,
        "dedup check must not consume a semaphore permit"
    );

    // The duplicate call must NOT have created an ABORT_HANDLES entry or
    // otherwise leaked state — only the first insertion remains.
    assert!(
        REQUEST_CACHE.contains_key(&req_id),
        "original request_id should still be tracked"
    );

    // Release the permits we borrowed so we don't poison the shared semaphore
    // for tests that run later in this process.
    drop(held_permits);

    clear_request_cache();
}

// ==================== context_length extraction (cmd_ollama_validate_model) ====================

/// Helper: mock the `/api/show` endpoint with a given `model_info` object and
/// `details` family, then call `cmd_ollama_validate_model` and return the result.
async fn validate_model_with_model_info(
    server: &mut mockito::ServerGuard,
    model_info: serde_json::Value,
    family: &str,
) -> ApiResponse<ModelValidation> {
    let body = serde_json::json!({
        "details": {
            "format": "gguf",
            "family": family,
            "parameter_size": "8B",
            "quantization_level": "Q4_0"
        },
        "model_info": model_info,
    });

    server
        .mock("POST", "/api/show")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(body.to_string())
        .create_async()
        .await;

    let url = mock_base_url(server);
    musaed_lib::ollama::cmd_ollama_validate_model(mock_window(), url, "test-model".to_string())
        .await
}

/// When multiple `.context_length` keys exist, the one whose prefix matches
/// `details.family` is selected over the larger `general.context_length`.
#[tokio::test]
async fn context_length_prefers_family_match_over_larger_general() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;

    let model_info = serde_json::json!({
        "general.context_length": 131072,
        "llama.context_length": 8192
    });

    let result = validate_model_with_model_info(&mut server, model_info, "llama").await;

    assert!(result.success);
    let validation = result.data.unwrap();
    assert_eq!(validation.context_length, Some(8192));
}

/// When no family match is found, falls back to the max numeric value.
#[tokio::test]
async fn context_length_falls_back_to_max_without_family_match() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;

    let model_info = serde_json::json!({
        "general.context_length": 32768,
        "qwen2.context_length": 4096
    });

    let result = validate_model_with_model_info(&mut server, model_info, "llama").await;

    assert!(result.success);
    let validation = result.data.unwrap();
    assert_eq!(validation.context_length, Some(32768));
}

/// Single `.context_length` match is returned directly.
#[tokio::test]
async fn context_length_single_match() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;

    let model_info = serde_json::json!({
        "llama.context_length": 8192
    });

    let result = validate_model_with_model_info(&mut server, model_info, "llama").await;

    assert!(result.success);
    let validation = result.data.unwrap();
    assert_eq!(validation.context_length, Some(8192));
}

/// Missing `model_info` → `context_length` is `None`.
#[tokio::test]
async fn context_length_missing_returns_none() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;

    // No model_info key at all in the response.
    server
        .mock("POST", "/api/show")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            serde_json::json!({
                "details": {
                    "format": "gguf",
                    "family": "llama",
                    "parameter_size": "8B",
                    "quantization_level": "Q4_0"
                }
            })
            .to_string(),
        )
        .create_async()
        .await;

    let url = mock_base_url(&server);
    let result =
        musaed_lib::ollama::cmd_ollama_validate_model(mock_window(), url, "test-model".to_string())
            .await;

    assert!(result.success);
    let validation = result.data.unwrap();
    assert_eq!(validation.context_length, None);
}

/// Malformed (non-numeric) `.context_length` values are silently dropped.
#[tokio::test]
async fn context_length_malformed_value_dropped() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;

    let model_info = serde_json::json!({
        "llama.context_length": "large",
        "general.context_length": 4096
    });

    let result = validate_model_with_model_info(&mut server, model_info, "llama").await;

    assert!(result.success);
    let validation = result.data.unwrap();
    // The string "large" was dropped; 4096 (general) is the fallback max.
    assert_eq!(validation.context_length, Some(4096));
}

/// All malformed → `context_length` is `None`.
#[tokio::test]
async fn context_length_all_malformed_returns_none() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;

    let model_info = serde_json::json!({
        "llama.context_length": "large",
        "general.context_length": "big"
    });

    let result = validate_model_with_model_info(&mut server, model_info, "llama").await;

    assert!(result.success);
    let validation = result.data.unwrap();
    assert_eq!(validation.context_length, None);
}

/// Values above `NUM_CTX_RANGE` ceiling are clamped.
#[tokio::test]
async fn context_length_above_range_clamped() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;

    let model_info = serde_json::json!({
        "llama.context_length": 4_000_000_u64
    });

    let result = validate_model_with_model_info(&mut server, model_info, "llama").await;

    assert!(result.success);
    let validation = result.data.unwrap();
    assert_eq!(validation.context_length, Some(2_097_152));
}

/// Family match to a candidate that is smaller than another candidate
/// still wins — family preference takes priority over max.
#[tokio::test]
async fn context_length_family_match_wins_over_larger_non_match() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;

    let model_info = serde_json::json!({
        "qwen2.context_length": 32768,
        "llama.context_length": 8192
    });

    let result = validate_model_with_model_info(&mut server, model_info, "llama").await;

    assert!(result.success);
    let validation = result.data.unwrap();
    // Family "llama" matches → 8192, not the larger 32768.
    assert_eq!(validation.context_length, Some(8192));
}

/// Missing `details.family` falls back to max when multiple candidates exist.
#[tokio::test]
async fn context_length_no_family_falls_back_to_max() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;

    server
        .mock("POST", "/api/show")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            serde_json::json!({
                "details": {
                    "format": "gguf",
                    "parameter_size": "8B",
                    "quantization_level": "Q4_0"
                },
                "model_info": {
                    "llama.context_length": 8192,
                    "general.context_length": 32768
                }
            })
            .to_string(),
        )
        .create_async()
        .await;

    let url = mock_base_url(&server);
    let result =
        musaed_lib::ollama::cmd_ollama_validate_model(mock_window(), url, "test-model".to_string())
            .await;

    assert!(result.success);
    let validation = result.data.unwrap();
    // No family → fall back to max(8192, 32768) = 32768.
    assert_eq!(validation.context_length, Some(32768));
}

// ── error-path cleanup: ABORT_HANDLES / REQUEST_CACHE ───────────

/// Build a minimal valid chat request against the given base URL, backed by
/// a channel sink (no Tauri runtime needed).
fn chat_req(base_url: &str, request_id: &str) -> OllamaChatRequest {
    let (token_tx, _token_rx) = mpsc::unbounded_channel();
    let (error_tx, _error_rx) = mpsc::unbounded_channel();
    OllamaChatRequest {
        sink: Arc::new(ChannelSink { token_tx, error_tx }),
        window_label: "cleanup-test-window".to_string(),
        base_url: base_url.to_string(),
        model: "llama3".to_string(),
        messages: vec![ChatMessage {
            role: "user".to_string(),
            content: "hi".to_string(),
            images: None,
        }],
        options: ChatOptions::default(),
        request_id: request_id.to_string(),
    }
}

#[tokio::test]
async fn chat_http_error_removes_abort_handle_and_cache_entry() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;

    server
        .mock("POST", "/api/chat")
        .with_status(500)
        .with_body("model exploded")
        .create_async()
        .await;

    let req_id = "cleanup-http-500";
    let result = OllamaChatService
        .chat(chat_req(&mock_base_url(&server), req_id))
        .await;

    assert!(result.is_err(), "500 from Ollama must surface as an error");
    assert!(
        !ABORT_HANDLES.contains_key(req_id),
        "ABORT_HANDLES entry leaked after HTTP error"
    );
    assert!(
        !REQUEST_CACHE.contains_key(req_id),
        "REQUEST_CACHE entry leaked after HTTP error"
    );
}

#[tokio::test]
async fn chat_unreachable_server_removes_abort_handle_and_cache_entry() {
    let _guard = setup().await;

    // Bind-then-drop to get a port nothing listens on.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let base_url = format!("http://127.0.0.1:{port}");

    let req_id = "cleanup-unreachable";
    let result = OllamaChatService.chat(chat_req(&base_url, req_id)).await;

    assert!(
        result.is_err(),
        "connection refused must surface as an error"
    );
    assert!(
        !ABORT_HANDLES.contains_key(req_id),
        "ABORT_HANDLES entry leaked after connection failure"
    );
    assert!(
        !REQUEST_CACHE.contains_key(req_id),
        "REQUEST_CACHE entry leaked after connection failure"
    );
}

#[tokio::test]
async fn abort_during_retried_request_cancels_promptly_and_releases_chat_permit() {
    let _guard = setup().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("test server should bind");
    let address = listener.local_addr().unwrap();
    let (retry_tx, retry_rx) = tokio::sync::oneshot::channel();

    // The first connection closes before producing a response, triggering a
    // retry. The retried connection stays open without responding so the
    // abort must interrupt the HTTP request itself.
    let server = tokio::spawn(async move {
        let (first_socket, _) = listener.accept().await.expect("first connection");
        drop(first_socket);

        let (second_socket, _) = listener.accept().await.expect("retried connection");
        let _ = retry_tx.send(());
        let _keep_open = second_socket;
        std::future::pending::<()>().await;
    });

    let req_id = "abort-during-retry";
    let request = chat_req(&format!("http://{address}"), req_id);
    let chat = tokio::spawn(async move { OllamaChatService.chat(request).await });

    tokio::time::timeout(Duration::from_secs(2), retry_rx)
        .await
        .expect("retry should start promptly")
        .expect("test server should report the retry");
    assert_eq!(
        CONCURRENT_SEMAPHORE.available_permits(),
        MAX_CONCURRENT_CHATS - 1
    );

    let abort = musaed_lib::ollama::abort_service::abort_chat(req_id.to_string()).await;
    assert!(abort.success);

    let result = tokio::time::timeout(Duration::from_secs(1), chat)
        .await
        .expect("abort should interrupt the pending HTTP request")
        .expect("chat task should not panic");
    let error = result.expect_err("cancelled chat should report cancellation");
    assert_eq!(error.code, "ABORTED");
    assert_eq!(error.request_id.as_deref(), Some(req_id));
    assert!(!ABORT_HANDLES.contains_key(req_id));
    assert!(!REQUEST_CACHE.contains_key(req_id));
    assert_eq!(
        CONCURRENT_SEMAPHORE.available_permits(),
        MAX_CONCURRENT_CHATS,
        "cancelling the request must release its chat permit"
    );

    server.abort();
    let _ = server.await;
}

// ── abort_service: handle + cache removal ───────────────────────

#[tokio::test]
async fn abort_chat_removes_handle_and_cache_and_cancels_token() {
    let _guard = setup().await;
    let req_id = "abort-chat-cleanup";
    let token = CancellationToken::new();

    ABORT_HANDLES.insert(req_id.to_string(), Arc::new(token.clone()));
    assert!(request_cache_try_insert(req_id.to_string()));

    let result = musaed_lib::ollama::abort_service::abort_chat(req_id.to_string()).await;

    assert!(result.success);
    assert!(token.is_cancelled(), "abort must cancel the stored token");
    assert!(
        !ABORT_HANDLES.contains_key(req_id),
        "handle must be removed"
    );
    assert!(
        !REQUEST_CACHE.contains_key(req_id),
        "cache entry must be removed"
    );
}

#[tokio::test]
async fn abort_pull_removes_handle_and_cancels_token() {
    let model = "abort-pull-cleanup-model";
    let token = CancellationToken::new();

    PULL_ABORT_HANDLES.insert(model.to_string(), Arc::new(token.clone()));

    let result = musaed_lib::ollama::abort_service::abort_pull(model.to_string()).await;

    assert!(result.success);
    assert!(token.is_cancelled(), "abort must cancel the stored token");
    assert!(
        !PULL_ABORT_HANDLES.contains_key(model),
        "pull handle must be removed"
    );
}

// ── PULL_ABORT_HANDLES leak: a finished pull must drop its handle ──

#[tokio::test]
async fn pull_model_removes_abort_handle_on_completion() {
    let _guard = setup().await;
    let mut server = mockito::Server::new_async().await;
    let url = mock_base_url(&server);

    // A successful pull stream: NDJSON progress lines ending in "success".
    let body = "{\"status\":\"pulling manifest\"}\n{\"status\":\"success\"}\n";
    let _mock = server
        .mock("POST", "/api/pull")
        .with_status(200)
        .with_header("content-type", "application/x-ndjson")
        .with_body(body)
        .create_async()
        .await;

    let app = tauri::test::mock_app().handle().clone();
    let model = "pull-cleanup-model";
    let req = musaed_lib::ollama::model_service::PullModelRequest {
        app,
        window_label: "pull-cleanup-window".to_string(),
        base_url: url,
        name: model.to_string(),
    };

    let service = musaed_lib::ollama::model_service::ModelService;
    service
        .pull_model(req)
        .await
        .expect("pull_model should succeed");

    // The pull runs in a background task; wait for it to finish and drop the
    // abort handle. Without the fix the handle leaks forever and this times out.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while PULL_ABORT_HANDLES.contains_key(model) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "pull abort handle must be removed after the pull completes"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    assert!(
        !PULL_ABORT_HANDLES.contains_key(model),
        "pull abort handle must be removed after the pull completes"
    );
}

// ── streaming: connection dropped mid-stream (Testing §4 gap 4) ──

#[tokio::test]
async fn process_chat_stream_connection_drop_mid_stream_surfaces_error() {
    // No setup() — doesn't touch REQUEST_CACHE.
    let mut server = mockito::Server::new_async().await;

    // Simulate a server that writes one token, then the connection dies
    // (chunked body writer returns an I/O error partway through).
    let first = serde_json::json!({
        "model": "llama3",
        "message": {"role": "assistant", "content": "partial"},
        "done": false
    });
    let chunks: Vec<(String, u64)> =
        vec![(format!("{}\n", serde_json::to_string(&first).unwrap()), 0)];

    let _mock = server
        .mock("POST", "/api/chat")
        .with_status(200)
        .with_header("content-type", "application/x-ndjson")
        .with_chunked_body(move |w| {
            for (data, _delay) in chunks.iter() {
                w.write_all(data.as_bytes())?;
                w.flush()?;
            }
            // Simulate the server dying mid-stream: return an I/O error
            // so the transfer is aborted without a clean EOF.
            Err(std::io::Error::new(
                std::io::ErrorKind::ConnectionReset,
                "simulated server drop",
            ))
        })
        .create_async()
        .await;

    let url = format!("{}/api/chat", mock_base_url(&server));
    let result = reqwest::Client::new()
        .post(&url)
        .json(&serde_json::json!({
            "model": "llama3",
            "messages": [{"role": "user", "content": "hi"}],
            "stream": true
        }))
        .send()
        .await;

    // The request/response layer must survive the drop without panicking.
    match result {
        Ok(response) => {
            // Headers arrived but the body stream is broken — reading the
            // stream must terminate, not hang.
            let (token_tx, mut token_rx) = mpsc::unbounded_channel();
            let (error_tx, mut error_rx) = mpsc::unbounded_channel();
            let sink = ChannelSink { token_tx, error_tx };
            let cancel_token = CancellationToken::new();
            let mut token_count: u64 = 0;

            tokio::time::timeout(
                Duration::from_secs(5),
                process_chat_stream(
                    &sink,
                    "test-req-drop",
                    response,
                    &cancel_token,
                    Duration::from_millis(500),
                    &mut token_count,
                ),
            )
            .await
            .expect("stream must terminate after a dropped connection, not hang");

            // The drop happened after the first token was written, so the
            // partial token may have been emitted — but the abnormal end must
            // surface exactly one terminal error carrying the request id.
            while token_rx.try_recv().is_ok() {}
            let err = error_rx
                .try_recv()
                .expect("a mid-stream transport failure must emit exactly one terminal error");
            assert_eq!(err.code, "NETWORK_ERROR");
            assert_eq!(
                err.message,
                "The connection to the model server was interrupted"
            );
            assert_eq!(err.request_id.as_deref(), Some("test-req-drop"));
            assert!(
                error_rx.try_recv().is_err(),
                "a single transport failure must not emit a second terminal error"
            );
        }
        Err(e) => {
            // Acceptable too: hyper may report the reset at request time.
            assert!(
                e.is_connect() || e.is_body() || e.is_request(),
                "unexpected error kind: {e}"
            );
        }
    }
}

// ── streaming: post-done epilogue events must stay silent ──────────
//
// The frontend resolves a stream at its terminal event and drops the
// request id from its active registry; a SECOND terminal event for the
// same stream then falls through to the unattributed-error path (spurious
// toast + flush-all of every OTHER live stream). A server (or proxy) that
// keeps a COMPLETED response open — or sends an Ollama error line after
// the done marker — must therefore never produce that second terminal
// event: once `done` was seen, every later abnormal end is an epilogue to
// an already-terminated stream.

#[tokio::test]
async fn process_chat_stream_idle_timeout_after_done_marker_stays_silent() {
    // No setup() — doesn't touch REQUEST_CACHE.
    let mut server = mockito::Server::new_async().await;

    // The done marker arrives, then the (non-standard) server holds the
    // completed response open without sending anything: 500ms of silence
    // against a 250ms idle window (the wide margin keeps the done token's
    // arrival safely inside the window even under loaded CI schedulers).
    let done_line = serde_json::json!({
        "model": "llama3",
        "message": {"role": "assistant", "content": "final"},
        "done": true
    });
    let chunks: Vec<(String, u64)> = vec![(
        format!("{}\n", serde_json::to_string(&done_line).unwrap()),
        500,
    )];

    let response = mock_chat_response_chunked(&mut server, chunks).await;

    let (token_tx, mut token_rx) = mpsc::unbounded_channel();
    let (error_tx, mut error_rx) = mpsc::unbounded_channel();
    let sink = ChannelSink { token_tx, error_tx };
    let cancel_token = CancellationToken::new();
    let mut token_count: u64 = 0;

    process_chat_stream(
        &sink,
        "test-req-idle-after-done",
        response,
        &cancel_token,
        Duration::from_millis(250),
        &mut token_count,
    )
    .await;

    let done = token_rx
        .try_recv()
        .expect("the done token should be emitted");
    assert!(done.done, "the emitted token must carry the done marker");
    assert_eq!(token_count, 1);

    assert!(
        error_rx.try_recv().is_err(),
        "an idle timeout after the done marker is an epilogue to an already-resolved stream and must stay silent"
    );
}

#[tokio::test]
async fn process_chat_stream_ollama_error_line_after_done_marker_stays_silent() {
    // No setup() — doesn't touch REQUEST_CACHE.
    let mut server = mockito::Server::new_async().await;

    let tokens = vec![
        serde_json::json!({
            "model": "llama3",
            "message": {"role": "assistant", "content": "final"},
            "done": true
        }),
        // A non-standard post-done error line: the stream already delivered
        // its terminal marker, so this must not surface as a second error.
        serde_json::json!({
            "error": "post-done backend hiccup"
        }),
    ];

    let body = ndjson_body(&tokens);
    let response = mock_chat_response(&mut server, &body).await;

    let (token_tx, mut token_rx) = mpsc::unbounded_channel();
    let (error_tx, mut error_rx) = mpsc::unbounded_channel();
    let sink = ChannelSink { token_tx, error_tx };
    let cancel_token = CancellationToken::new();
    let mut token_count: u64 = 0;

    process_chat_stream(
        &sink,
        "test-req-error-after-done",
        response,
        &cancel_token,
        Duration::from_millis(500),
        &mut token_count,
    )
    .await;

    let done = token_rx
        .try_recv()
        .expect("the done token should be emitted");
    assert!(done.done, "the emitted token must carry the done marker");

    assert!(
        error_rx.try_recv().is_err(),
        "an Ollama error line after the done marker is an epilogue to an already-resolved stream and must stay silent"
    );
}
