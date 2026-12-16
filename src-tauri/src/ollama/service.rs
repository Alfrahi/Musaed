//! Ollama business logic service.
//!
//! Contains the core domain logic for Ollama operations, extracted from Tauri
//! commands to satisfy the "thin adapter" rule. Commands should only handle
//! Tauri-specific concerns (event emitting, state access) and delegate business
//! rules to this service.

use super::streaming::{process_chat_stream, TokenSink};
use crate::error_codes;
use crate::payloads::{BackendError, ChatMessage, ChatOptions, OllamaHealth, OllamaOptions};
use crate::rate_limiter::RATE_LIMITER;
use crate::shared::{
    acquire_global_permit, ollama_endpoint, request_cache_try_insert, retry_with_backoff,
    ABORT_HANDLES, CONCURRENT_SEMAPHORE, FAST_HTTP_CLIENT, HTTP_CLIENT,
    INITIAL_REQUEST_TIMEOUT_SECS, MAX_TOTAL_IMAGE_SIZE_BYTES, MAX_TOTAL_MESSAGE_CONTENT_SIZE,
    REQUEST_CACHE, STREAM_ABSOLUTE_TIMEOUT_SECS, STREAM_IDLE_TIMEOUT_SECS,
};
use crate::validation::{
    is_valid_model_name, is_valid_request_id, validate_chat_message, validate_chat_options,
    MAX_MESSAGES_COUNT, MAX_TOTAL_IMAGE_B64_LEN,
};
use serde_json::json;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::time;
use tokio_util::sync::CancellationToken;
use tracing;

pub struct OllamaChatService;

/// Parameters required for an Ollama chat operation. Bundles arguments that were
/// previously passed individually to `OllamaChatService::chat`.
///
/// Using a struct reduces the function signature length and makes future
/// extensions (e.g., adding new fields) easier without breaking callers.
pub struct OllamaChatRequest {
    pub sink: Arc<dyn TokenSink>,
    pub window_label: String,
    pub base_url: String,
    pub model: String,
    pub messages: Vec<ChatMessage>,
    pub options: ChatOptions,
    pub request_id: String,
}

impl OllamaChatService {
    /// Executes an Ollama chat request with full business logic:
    /// - Validation
    /// - Rate limiting (global + per-project concurrency)
    /// - Duplicate request detection
    /// - Retry with backoff
    /// - Streaming with timeout and abort support
    ///
    /// Returns `Ok(())` on successful spawn of the streaming task.
    /// Returns `Err(BackendError)` on any failure before or during HTTP request.
    pub async fn chat(&self, req: OllamaChatRequest) -> Result<(), BackendError> {
        RATE_LIMITER.check_rate_limit(&req.window_label, "cmd_ollama_chat")?;
        tracing::info!(
            "Starting chat request: request_id={}, model={}",
            req.request_id,
            req.model
        );
        let start = Instant::now();

        validate_chat_inputs(&req)?;
        let url = ollama_endpoint(&req.base_url, "api/chat")
            .map_err(|msg| BackendError::new(error_codes::INVALID_URL, msg))?;

        // Duplicate detection MUST run before acquiring any permits.
        // If the cache check happened after the global permit / semaphore, a
        // duplicate arriving while the first request was still waiting on a
        // permit would be rejected even though the first request had not yet
        // claimed its slot — and if that first request then failed, the
        // duplicate had been incorrectly rejected. Checking the cache first
        // guarantees only the request that actually claims the slot is
        // tracked, and any later failure path cleans up its own cache entry.
        if !request_cache_try_insert(req.request_id.clone()) {
            tracing::warn!("Duplicate request detected: {}", req.request_id);
            return Err(BackendError::new(
                error_codes::DUPLICATE_REQUEST,
                "Request already in progress",
            )
            .with_request_id(req.request_id.clone()));
        }

        // From here on the cache entry is owned by this request and MUST be
        // removed on every error path to avoid leaking a dedup entry that
        // would block future retries.
        let _global_permit = acquire_global_permit().await.map_err(|msg| {
            REQUEST_CACHE.remove(&req.request_id);
            BackendError::new(error_codes::RATE_LIMITED, msg)
        })?;

        let permit = CONCURRENT_SEMAPHORE.acquire().await.map_err(|_| {
            REQUEST_CACHE.remove(&req.request_id);
            BackendError::new(error_codes::RATE_LIMITED, "Too many concurrent requests")
        })?;

        let cancel_token = Arc::new(CancellationToken::new());
        ABORT_HANDLES.insert(req.request_id.clone(), cancel_token.clone());

        let response = send_chat_request(&req, &url).await?;

        let request_id = req.request_id.clone();
        let sink = req.sink.clone();

        tokio::spawn(async move {
            let _permit = permit;
            let _global = _global_permit;

            tracing::debug!("Starting streaming for request_id: {}", request_id);

            let stream_start = Instant::now();
            let mut token_count = 0;

            let stream_result = time::timeout(
                Duration::from_secs(STREAM_ABSOLUTE_TIMEOUT_SECS),
                process_chat_stream(
                    sink.as_ref(),
                    &request_id,
                    response,
                    &cancel_token,
                    Duration::from_secs(STREAM_IDLE_TIMEOUT_SECS),
                    &mut token_count,
                ),
            )
            .await;

            if stream_result.is_err() {
                tracing::warn!(
                    "Chat stream timed out after {} seconds for request_id: {}",
                    STREAM_ABSOLUTE_TIMEOUT_SECS,
                    request_id
                );
                sink.emit_error(
                    &BackendError::new(error_codes::STREAM_TIMEOUT, "Chat stream timed out")
                        .with_request_id(request_id.clone()),
                );
            }

            tracing::info!(
                "Stream completed for request_id: {} (tokens: {}, duration: {:?})",
                request_id,
                token_count,
                stream_start.elapsed()
            );

            ABORT_HANDLES.remove(&request_id);
            REQUEST_CACHE.remove(&request_id);
        });

        tracing::info!(
            "Chat request initiated successfully in {:?}",
            start.elapsed()
        );
        Ok(())
    }

    /// Performs a health check against the Ollama server.
    pub async fn health_check(&self, base_url: String) -> Result<OllamaHealth, BackendError> {
        tracing::info!("Checking Ollama health: {}", base_url);
        let start = Instant::now();

        let _global_permit = match acquire_global_permit().await {
            Ok(p) => p,
            Err(msg) => {
                return Err(BackendError::new(error_codes::RATE_LIMITED, msg));
            }
        };

        let url = match ollama_endpoint(&base_url, "api/tags") {
            Ok(u) => u,
            Err(msg) => return Err(BackendError::new(error_codes::INVALID_URL, msg)),
        };

        match FAST_HTTP_CLIENT.get(&url).send().await {
            Ok(resp) => {
                let response_time = start.elapsed().as_millis() as u64;

                // Extract version from Server header (e.g., "Ollama 0.5.6")
                let version = resp
                    .headers()
                    .get("server")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| {
                        let lower = s.to_ascii_lowercase();
                        // Extract version number after "ollama"
                        lower
                            .strip_prefix("ollama")
                            .or_else(|| lower.strip_prefix("ollama "))
                            .map(|v| v.trim().to_string())
                            .filter(|v| !v.is_empty())
                    });

                tracing::info!(
                    "Ollama health check passed ({}ms){}",
                    response_time,
                    version
                        .as_deref()
                        .map(|v| format!(", version: {}", v))
                        .unwrap_or_default()
                );
                Ok(OllamaHealth {
                    is_running: true,
                    version,
                    response_time_ms: response_time,
                })
            }
            Err(e) => {
                if e.is_timeout() {
                    tracing::warn!("Ollama health check timed out");
                    Err(
                        BackendError::new(error_codes::HEALTH_CHECK_TIMEOUT, "Request timed out")
                            .retryable(),
                    )
                } else {
                    tracing::warn!("Ollama health check failed: {}", e);
                    Err(
                        BackendError::new(error_codes::HEALTH_CHECK_FAILED, e.to_string())
                            .retryable(),
                    )
                }
            }
        }
    }
}

/// Validate all chat inputs: model name, request ID, message count, message
/// content, options, and total image size.
fn validate_chat_inputs(req: &OllamaChatRequest) -> Result<(), BackendError> {
    if !is_valid_model_name(&req.model) {
        return Err(BackendError::new(
            error_codes::INVALID_INPUT,
            format!("Invalid model name: {:?}", req.model),
        ));
    }
    if !is_valid_request_id(&req.request_id) {
        return Err(BackendError::new(
            error_codes::INVALID_INPUT,
            format!("Invalid request_id: {:?}", req.request_id),
        ));
    }
    if req.messages.len() > MAX_MESSAGES_COUNT {
        return Err(BackendError::new(
            error_codes::INVALID_INPUT,
            format!(
                "Too many messages: {} (max {})",
                req.messages.len(),
                MAX_MESSAGES_COUNT
            ),
        ));
    }
    for msg in &req.messages {
        if let Err(e) = validate_chat_message(msg) {
            return Err(BackendError::new(error_codes::INVALID_INPUT, e));
        }
    }
    if let Err(e) = validate_chat_options(&req.options) {
        return Err(BackendError::new(error_codes::INVALID_INPUT, e));
    }

    // Global cap on total text content across all messages. The per-message
    // `MAX_MESSAGE_CONTENT_LEN` check above is insufficient on its own: a
    // compromised renderer could distribute content across many messages to
    // bypass it. `checked_add` guards against integer overflow on the sum.
    let total_content_len = req
        .messages
        .iter()
        .try_fold(0usize, |acc, m| acc.checked_add(m.content.len()));
    match total_content_len {
        Some(total) if total > MAX_TOTAL_MESSAGE_CONTENT_SIZE => {
            return Err(BackendError::new(
                error_codes::INVALID_INPUT,
                format!(
                    "Total message content exceeds {} MiB limit",
                    MAX_TOTAL_MESSAGE_CONTENT_SIZE / 1024 / 1024
                ),
            ));
        }
        None => {
            return Err(BackendError::new(
                error_codes::INVALID_INPUT,
                "Total message content size overflowed",
            ));
        }
        _ => {}
    }

    let total_b64_len: usize = req
        .messages
        .iter()
        .filter_map(|m| m.images.as_ref())
        .flatten()
        .map(|s| s.len())
        .sum();

    if total_b64_len > MAX_TOTAL_IMAGE_B64_LEN {
        return Err(BackendError::new(
            error_codes::FILE_TOO_LARGE,
            format!(
                "Total image size exceeds {} MiB limit",
                MAX_TOTAL_IMAGE_SIZE_BYTES / 1024 / 1024
            ),
        ));
    }

    Ok(())
}

/// Build the `/api/chat` request body. Options are converted to
/// [`OllamaOptions`] because Ollama matches option keys exactly against its
/// snake_case tags and silently drops unknown ones — sending the camelCase
/// IPC shape would disable every parameter except `temperature` and `stop`.
fn build_chat_payload(
    model: &str,
    messages: &[ChatMessage],
    options: &ChatOptions,
) -> serde_json::Value {
    json!({
        "model": model,
        "messages": messages,
        "options": OllamaOptions::from(options),
        "stream": true
    })
}

/// Extract the human-readable reason from an Ollama error body. Ollama
/// wraps errors as `{"error": "..."}`; anything else is returned verbatim.
fn ollama_error_message(body: String) -> String {
    serde_json::from_str::<serde_json::Value>(&body)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(String::from))
        .filter(|m| !m.is_empty())
        .unwrap_or(body)
}

/// Send the initial HTTP request to the Ollama chat endpoint with retry.
async fn send_chat_request(
    req: &OllamaChatRequest,
    url: &str,
) -> Result<reqwest::Response, BackendError> {
    let payload = build_chat_payload(&req.model, &req.messages, &req.options);

    let url_owned = url.to_string();
    let response = match retry_with_backoff(
        || {
            let url = url_owned.clone();
            let payload = payload.clone();
            async move {
                HTTP_CLIENT
                    .post(url)
                    .json(&payload)
                    .timeout(Duration::from_secs(INITIAL_REQUEST_TIMEOUT_SECS))
                    .send()
                    .await
            }
        },
        2,
        500,
    )
    .await
    {
        Ok(resp) => resp,
        Err(e) => {
            tracing::error!("Failed to send chat request: {}", e);
            ABORT_HANDLES.remove(&req.request_id);
            REQUEST_CACHE.remove(&req.request_id);
            return Err(
                BackendError::new(error_codes::INTERNAL_ERROR, e.to_string())
                    .with_request_id(req.request_id.clone())
                    .with_context("Failed to connect to Ollama chat endpoint".to_string())
                    .retryable(),
            );
        }
    };

    if !response.status().is_success() {
        let status = response.status().as_u16();
        let error_text = response.text().await.unwrap_or_default();
        tracing::error!("Ollama returned error status {}: {}", status, error_text);

        // Ollama error bodies are JSON (`{"error": "llama runner process has
        // terminated: exit status 2"}`). Unwrap the envelope so the UI shows
        // the actual reason instead of raw JSON.
        let message = ollama_error_message(error_text);

        ABORT_HANDLES.remove(&req.request_id);
        REQUEST_CACHE.remove(&req.request_id);
        return Err(BackendError::new(error_codes::OLLAMA_ERROR, message)
            .with_request_id(req.request_id.clone())
            .with_context(format!("HTTP Status: {}", status)));
    }

    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Wire-format regression test: Ollama matches option keys exactly
    /// against its snake_case JSON tags and silently warns+skips unknown
    /// keys, so the outgoing chat body must carry snake_case option keys.
    #[test]
    fn chat_payload_sends_snake_case_options_to_ollama() {
        let options = ChatOptions {
            temperature: Some(0.75),
            top_k: Some(40),
            top_p: Some(0.75),
            num_predict: Some(512),
            num_ctx: Some(8192),
            stop: None,
        };

        let payload = build_chat_payload("llama3", &[], &options);

        assert_eq!(payload["model"], "llama3");
        assert_eq!(payload["stream"], true);
        assert_eq!(payload["options"]["num_ctx"], 8192);
        assert_eq!(payload["options"]["num_predict"], 512);
        assert_eq!(payload["options"]["top_k"], 40);
        assert_eq!(payload["options"]["top_p"], 0.75);
        assert_eq!(payload["options"]["temperature"], 0.75);
        for camel in ["numCtx", "numPredict", "topK", "topP"] {
            assert!(
                payload["options"].get(camel).is_none(),
                "camelCase key {} must never reach the wire",
                camel
            );
        }
    }

    #[test]
    fn chat_payload_omits_unset_options() {
        let payload = build_chat_payload("llama3", &[], &ChatOptions::default());
        assert!(
            payload["options"].as_object().unwrap().is_empty(),
            "unset options must be omitted, got: {}",
            payload["options"]
        );
    }

    #[test]
    fn chat_payload_carries_messages() {
        let messages = vec![ChatMessage {
            role: "user".to_string(),
            content: "hello".to_string(),
            images: None,
        }];
        let payload = build_chat_payload("llama3", &messages, &ChatOptions::default());
        assert_eq!(payload["messages"][0]["role"], "user");
        assert_eq!(payload["messages"][0]["content"], "hello");
    }

    #[test]
    fn ollama_error_envelope_is_unwrapped() {
        let body = r#"{"error":"llama runner process has terminated: exit status 2"}"#;
        assert_eq!(
            ollama_error_message(body.to_string()),
            "llama runner process has terminated: exit status 2"
        );
    }

    #[test]
    fn ollama_error_non_json_is_returned_verbatim() {
        assert_eq!(ollama_error_message("boom".to_string()), "boom");
    }

    #[test]
    fn ollama_error_empty_field_falls_back_to_body() {
        let body = r#"{"error":""}"#.to_string();
        assert_eq!(ollama_error_message(body.clone()), body);
    }

    // ── F4: global per-request message-content size limit ─────────────

    struct NoopSink;
    impl TokenSink for NoopSink {
        fn emit_token(&self, _token: &crate::payloads::OllamaToken) {}
        fn emit_error(&self, _error: &BackendError) {}
    }

    fn chat_request(messages: Vec<ChatMessage>) -> OllamaChatRequest {
        OllamaChatRequest {
            sink: Arc::new(NoopSink),
            window_label: "main".to_string(),
            base_url: "http://localhost:11434".to_string(),
            model: "llama3".to_string(),
            messages,
            options: ChatOptions::default(),
            request_id: "req-1".to_string(),
        }
    }

    fn msg(content: &str) -> ChatMessage {
        ChatMessage {
            role: "user".to_string(),
            content: content.to_string(),
            images: None,
        }
    }

    #[test]
    fn total_content_exactly_at_limit_is_accepted() {
        // Distribute content across messages (each under the 64 KiB per-message
        // cap) so the sum is exactly at the global limit.
        let per_message = 64 * 1024; // 64 KiB, at the per-message limit
        let full = MAX_TOTAL_MESSAGE_CONTENT_SIZE / per_message; // 160 messages
        let remainder = MAX_TOTAL_MESSAGE_CONTENT_SIZE % per_message; // 0
        assert_eq!(remainder, 0, "10 MiB is an exact multiple of 64 KiB");
        let mut messages: Vec<ChatMessage> =
            (0..full).map(|_| msg(&"x".repeat(per_message))).collect();
        assert_eq!(
            messages.iter().map(|m| m.content.len()).sum::<usize>(),
            MAX_TOTAL_MESSAGE_CONTENT_SIZE
        );
        // Add one empty message to keep the count realistic without changing the sum.
        messages.push(msg(""));
        let req = chat_request(messages);
        assert!(validate_chat_inputs(&req).is_ok());
    }

    #[test]
    fn total_content_one_byte_over_limit_is_rejected() {
        let content = "x".repeat(MAX_TOTAL_MESSAGE_CONTENT_SIZE + 1);
        let req = chat_request(vec![msg(&content)]);
        let err = validate_chat_inputs(&req).unwrap_err();
        assert_eq!(err.code, error_codes::INVALID_INPUT);
    }

    #[test]
    fn total_content_distributed_across_many_messages_is_rejected() {
        // Each message is well under the per-message 64 KiB cap, but the sum
        // exceeds the global cap — proving the per-message check alone is
        // insufficient.
        let per_message = 64 * 1024; // 64 KiB, at the per-message limit
        let count = MAX_TOTAL_MESSAGE_CONTENT_SIZE / per_message + 2;
        let messages: Vec<ChatMessage> =
            (0..count).map(|_| msg(&"y".repeat(per_message))).collect();
        let req = chat_request(messages);
        let err = validate_chat_inputs(&req).unwrap_err();
        assert_eq!(err.code, error_codes::INVALID_INPUT);
    }

    #[test]
    fn total_content_many_small_messages_under_limit_is_accepted() {
        let messages: Vec<ChatMessage> = (0..1000).map(|i| msg(&format!("msg {i}"))).collect();
        let req = chat_request(messages);
        assert!(validate_chat_inputs(&req).is_ok());
    }

    #[test]
    fn total_content_empty_messages_are_accepted() {
        let req = chat_request(vec![msg(""), msg("")]);
        assert!(validate_chat_inputs(&req).is_ok());
    }

    #[test]
    fn total_content_unicode_is_counted_by_bytes() {
        // Multi-byte UTF-8: the byte length (not char count) is what matters
        // for the size cap.
        let content = "é".repeat(MAX_TOTAL_MESSAGE_CONTENT_SIZE / 2 + 1);
        assert!(content.len() > MAX_TOTAL_MESSAGE_CONTENT_SIZE);
        let req = chat_request(vec![msg(&content)]);
        let err = validate_chat_inputs(&req).unwrap_err();
        assert_eq!(err.code, error_codes::INVALID_INPUT);
    }
}
