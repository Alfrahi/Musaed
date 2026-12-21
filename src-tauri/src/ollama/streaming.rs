//! Streaming logic for Ollama chat and model-pull SSE endpoints.
//!
//! Contains the `process_chat_stream` helper that reads newline-delimited JSON
//! from Ollama's chat endpoint and emits tokens via a [`TokenSink`].
//!
//! Terminal-state contract for the chat loop: every abnormal stream end — a
//! transport read error, a clean EOF arriving before the `done` completion
//! marker, an idle timeout, or an Ollama error line — emits exactly one
//! error event through the sink before returning, so the frontend tears down
//! immediately instead of waiting for its inactivity watchdog. Cancellation
//! and any event after the `done` marker was seen finish silently: the
//! frontend resolves the stream at its terminal event, so a second terminal
//! event would fall through to the unattributed-error path there (spurious
//! toast + flush-all of the other live streams).
//!
//! `TokenSink` abstracts where emitted tokens/errors go so the streaming path
//! is integration-testable without a Tauri runtime. Production code constructs
//! a [`TauriEmitter`] (which forwards to `tauri::AppHandle::emit`); tests
//! construct a channel-backed sink and assert on the collected events.

use crate::error_codes;
use crate::payloads::{BackendError, ChatMessage, OllamaToken};
use crate::shared::{EVENT_OLLAMA_ERROR, EVENT_OLLAMA_TOKEN};
use futures::StreamExt;
use serde::Deserialize;
use std::time::Duration;
use tauri::{Emitter, Runtime};
use tokio::time;
use tokio_util::codec::{FramedRead, LinesCodec};
use tokio_util::sync::CancellationToken;
use tracing;

/// Sink abstraction for the chat streaming path.
///
/// Each successful NDJSON line from Ollama becomes an [`emit_token`](Self::emit_token)
/// call; a stream-level error (e.g. idle timeout, Ollama `{"error": ...}` line)
/// becomes an [`emit_error`](Self::emit_error) call. Implementations are
/// responsible for delivering the event to the right consumer (Tauri frontend,
/// test channel, ...).
///
/// The trait is kept synchronous and fallible-but-swallowing to mirror the
/// existing production behavior, which uses `let _ = app.emit(...)` and never
/// propagates emit failures back into the stream loop.
pub trait TokenSink: Send + Sync {
    fn emit_token(&self, token: &OllamaToken);
    fn emit_error(&self, error: &BackendError);
}

/// Production [`TokenSink`] that forwards tokens and errors to the Tauri
/// frontend via `AppHandle::emit`, using the same event names
/// (`EVENT_OLLAMA_TOKEN` / `EVENT_OLLAMA_ERROR`) the frontend listens for.
///
/// Owns a clone of the `AppHandle` so it can be wrapped in `Arc<dyn TokenSink>`
/// and moved into the spawned streaming task without borrowing the command's
/// stack frame.
pub struct TauriEmitter<R: Runtime> {
    app: tauri::AppHandle<R>,
}

impl<R: Runtime> TauriEmitter<R> {
    pub fn new(app: tauri::AppHandle<R>) -> Self {
        Self { app }
    }
}

impl<R: Runtime> TokenSink for TauriEmitter<R> {
    fn emit_token(&self, token: &OllamaToken) {
        // chat_first_token consumes the registered start, so only the first
        // token per request is measured.
        crate::metrics::chat_first_token(&token.request_id);
        let _ = self.app.emit(EVENT_OLLAMA_TOKEN, token);
    }

    fn emit_error(&self, error: &BackendError) {
        if let Some(request_id) = &error.request_id {
            crate::metrics::abandon_chat(request_id);
        }
        let _ = self.app.emit(EVENT_OLLAMA_ERROR, error);
    }
}

/// Distinguishes an absent error field from a present one. An explicitly
/// JSON-null error is still an error line, just like any other present error
/// value, without requiring a generic JSON pass over the whole line.
#[derive(Default)]
struct StreamErrorField(Option<serde_json::Value>);

impl<'de> Deserialize<'de> for StreamErrorField {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        serde_json::Value::deserialize(deserializer).map(|value| Self(Some(value)))
    }
}

/// Typed wire form of one Ollama NDJSON line. The request id belongs to the
/// local stream rather than the model response, so it is attached only after
/// deserialization. `done` remains optional here so error lines can be
/// decoded; normal token lines still require it in `into_token`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OllamaChatLine {
    #[serde(default)]
    error: StreamErrorField,
    model: Option<String>,
    #[serde(alias = "created_at")]
    created_at: Option<String>,
    message: Option<ChatMessage>,
    done: Option<bool>,
    #[serde(alias = "total_duration")]
    total_duration: Option<u64>,
    #[serde(alias = "load_duration")]
    load_duration: Option<u64>,
    #[serde(alias = "prompt_eval_count")]
    prompt_eval_count: Option<u32>,
    #[serde(alias = "prompt_eval_duration")]
    prompt_eval_duration: Option<u64>,
    #[serde(alias = "eval_count", alias = "completion_tokens")]
    eval_count: Option<u32>,
    #[serde(alias = "eval_duration")]
    eval_duration: Option<u64>,
    #[serde(alias = "prompt_tokens")]
    prompt_tokens: Option<u32>,
    #[serde(alias = "total_tokens")]
    total_tokens: Option<u32>,
}

impl OllamaChatLine {
    fn into_token(self, request_id: &str) -> Result<OllamaToken, &'static str> {
        let done = self.done.ok_or("missing field `done`")?;
        Ok(OllamaToken {
            model: self.model,
            created_at: self.created_at,
            message: self.message,
            done,
            total_duration: self.total_duration,
            load_duration: self.load_duration,
            prompt_eval_count: self.prompt_eval_count,
            prompt_eval_duration: self.prompt_eval_duration,
            eval_count: self.eval_count,
            eval_duration: self.eval_duration,
            prompt_tokens: self.prompt_tokens,
            total_tokens: self.total_tokens,
            request_id: request_id.to_string(),
        })
    }
}

/// Processes the SSE stream from Ollama's chat endpoint, emitting tokens via
/// the provided [`TokenSink`].
///
/// Loop semantics:
/// - Cancellation: returns as soon as `cancel_token` fires; no error is
///   emitted (the abort path owns the frontend teardown).
/// - Idle timeout: if no line arrives within `idle_timeout`, emits a
///   `STREAM_IDLE_TIMEOUT` error and returns — unless the `done` marker was
///   already delivered or the request was cancelled, in which case the
///   timeout is an epilogue to an already-resolved stream and stays silent.
///   Production callers pass
///   [`STREAM_IDLE_TIMEOUT_SECS`](crate::shared::STREAM_IDLE_TIMEOUT_SECS);
///   passing it as a parameter keeps the function testable without depending
///   on a multi-minute constant.
/// - Read error: emits a `NETWORK_ERROR` terminal error (unless the `done`
///   marker was already delivered or the request was cancelled) and returns.
/// - Stream end (`None`): emits a `NETWORK_ERROR` terminal error when EOF
///   arrives before the `done` marker; after the marker this is the normal
///   end and stays silent.
/// - Ollama error line (`{"error": ...}`): emits the error and returns —
///   with the same post-done/cancellation silence as the other arms.
///
/// The absolute timeout (`STREAM_ABSOLUTE_TIMEOUT_SECS`) is **not** enforced
/// here; the caller wraps this future in `tokio::time::timeout` (see
/// `service::chat`) so the surrounding spawned task can run cleanup.
pub async fn process_chat_stream<S: TokenSink + ?Sized>(
    sink: &S,
    request_id: &str,
    response: reqwest::Response,
    cancel_token: &CancellationToken,
    idle_timeout: Duration,
    token_count: &mut u64,
) {
    let stream = response.bytes_stream();
    // Cap line length at 1 MiB to prevent unbounded memory allocation from
    // a malformed or malicious SSE stream (resource-exhaustion mitigation).
    let mut lines = FramedRead::new(
        tokio_util::io::StreamReader::new(stream.map(|res| res.map_err(std::io::Error::other))),
        LinesCodec::new_with_max_length(1_048_576),
    );

    // Set once a token carrying `done: true` has been emitted. The completion
    // marker is the stream's normal terminal event; once it has been
    // delivered, any later transport failure, EOF, idle timeout, or Ollama
    // error line is an epilogue to an already-terminated stream and must
    // stay silent, so the frontend never receives a second terminal outcome
    // for one stream.
    let mut saw_done = false;

    loop {
        tokio::select! {
            _ = cancel_token.cancelled() => {
                tracing::info!("Stream cancelled for request_id: {}", request_id);
                break;
            }
            next = time::timeout(idle_timeout, lines.next()) => {
                match next {
                    Ok(Some(Ok(line))) => {
                        if line.trim().is_empty() {
                            continue;
                        }

                        match serde_json::from_str::<OllamaChatLine>(&line) {
                            Ok(line_data) => {
                                if let Some(err) = line_data.error.0.as_ref() {
                                    let msg = err.as_str().map(str::to_owned).unwrap_or_else(|| err.to_string());
                                    // An error line after the done marker is
                                    // an epilogue to an already-terminated
                                    // stream (the frontend resolved it at the
                                    // marker and no longer tracks the request
                                    // id) — a second terminal event would be
                                    // treated as unattributed there.
                                    if !saw_done && !cancel_token.is_cancelled() {
                                        sink.emit_error(
                                            &BackendError::new(error_codes::OLLAMA_ERROR, msg)
                                                .with_request_id(request_id.to_string()),
                                        );
                                    }
                                    break;
                                }

                                match line_data.into_token(request_id) {
                                    Ok(token) => {
                                        if token.done {
                                            saw_done = true;
                                        }
                                        *token_count += 1;
                                        sink.emit_token(&token);
                                    }
                                    Err(e) => tracing::warn!("Failed to parse token: {}", e),
                                }
                            }
                            Err(e) => tracing::warn!("Failed to parse JSON line: {}", e),
                        }
                    }
                    Ok(Some(Err(e))) => {
                        tracing::error!("Stream read error: {}", e);
                        // A mid-stream transport failure ends the response
                        // abnormally: surface it as the stream's single
                        // terminal error so the frontend tears down right
                        // away. Skip the emission when the stream already
                        // completed (done marker seen) or the user already
                        // cancelled — either way a terminal outcome was
                        // delivered through another path.
                        if !saw_done && !cancel_token.is_cancelled() {
                            sink.emit_error(
                                &BackendError::new(
                                    error_codes::NETWORK_ERROR,
                                    "The connection to the model server was interrupted",
                                )
                                .with_request_id(request_id.to_string()),
                            );
                        }
                        break;
                    }
                    Ok(None) => {
                        // Clean EOF before the completion marker: the server
                        // closed the connection without finishing the
                        // response. Emit the terminal error so the frontend
                        // recovers immediately. EOF after the marker is the
                        // normal end and stays silent.
                        if !saw_done && !cancel_token.is_cancelled() {
                            sink.emit_error(
                                &BackendError::new(
                                    error_codes::NETWORK_ERROR,
                                    "The model server closed the connection before the response completed",
                                )
                                .with_request_id(request_id.to_string()),
                            );
                        }
                        break;
                    }
                    Err(_) => {
                        tracing::warn!("Idle timeout on stream for request_id: {}", request_id);
                        // A timeout after the done marker means the server
                        // (or a proxy) held the completed response open
                        // without data — the stream is already resolved and
                        // must not receive a second terminal event.
                        if !saw_done && !cancel_token.is_cancelled() {
                            sink.emit_error(
                                &BackendError::new(error_codes::STREAM_IDLE_TIMEOUT, "No data received for too long")
                                    .with_request_id(request_id.to_string()),
                            );
                        }
                        break;
                    }
                }
            }
        }
    }
}
