//! Streaming model-pull progress processor (NDJSON over HTTP).
//!
//! Extracted from `model_service.rs` to keep the service thin.
//!
//! Terminal-state contract: a pull always ends in exactly one observable
//! outcome. [`process_pull_stream`] returns a [`PullStreamOutcome`] describing
//! how the stream ended and emits a `pull-error` event for every ending the
//! frontend must react to — cancellation, an Ollama error line, a transport
//! read error, or a clean close arriving before the `success` status line.
//! Only a stream whose `success` line was delivered is [`PullStreamOutcome::Completed`]
//! and stays silent; callers can treat it as the sole success signal.

use crate::payloads::{PullProgress, PullStreamError};
use crate::shared::{EVENT_PULL_ERROR, EVENT_PULL_PROGRESS, PULL_PROGRESS_THROTTLE_MS};
use futures::StreamExt;
use serde_json::json;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Runtime};
use tokio::time;
use tokio_util::codec::{FramedRead, LinesCodec};
use tokio_util::sync::CancellationToken;

/// How a model-pull stream ended.
///
/// Exactly one outcome per pull: `Completed` (the `success` status line was
/// observed), `Cancelled` (the user aborted), or `Failed` (everything else —
/// Ollama error line, transport read error, or EOF before `success`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PullStreamOutcome {
    Completed,
    Cancelled,
    Failed,
}

/// Process a streaming model pull response, emitting progress events.
///
/// Reads newline-delimited JSON from the response body, parses each line as
/// [`PullProgress`], and emits `EVENT_PULL_PROGRESS` events (throttled to
/// `PULL_PROGRESS_THROTTLE_MS`). Handles cancellation, stream errors, and
/// error lines from the Ollama API, and returns how the stream ended.
///
/// Terminal behavior:
/// - Cancellation: emits the existing "Pull cancelled" error and returns
///   [`PullStreamOutcome::Cancelled`].
/// - Ollama error line (`{"error": ...}`): emits the error and returns
///   [`PullStreamOutcome::Failed`].
/// - Transport read error: emits a `pull-error` (unless `success` was already
///   delivered) and returns [`PullStreamOutcome::Failed`].
/// - Clean EOF: with a delivered `success` line this is the normal end
///   ([`PullStreamOutcome::Completed`], silent); without one it is a failure
///   and emits a `pull-error`.
///
/// There is no idle timeout here — a stalled pull simply runs to the caller's
/// absolute timeout, whose error emission is the terminal event in that case.
///
/// This is the pull-stream analogue of `process_chat_stream` in
/// `super::streaming`.
pub(crate) async fn process_pull_stream<R: Runtime>(
    app: &AppHandle<R>,
    name: &str,
    response: reqwest::Response,
    cancel_token: &CancellationToken,
    pull_start: Instant,
) -> PullStreamOutcome {
    let mut last_emit = Instant::now();
    // Set once a parsed status line contains "success". Ollama sends it as the
    // pull's final line and the progress throttle always bypasses for it, so
    // observing it means the pull itself succeeded; whatever the transport
    // does afterwards (read error, clean close) is an epilogue to an already
    // successful pull and must not turn it into a failure.
    let mut saw_success = false;
    // Distinguishes the two transport-level endings so each reports an
    // accurate reason: `true` = the connection errored mid-stream, `false` =
    // the server closed the stream cleanly without a `success` line.
    let mut interrupted = false;

    let stream = response.bytes_stream();
    let mut lines = FramedRead::new(
        tokio_util::io::StreamReader::new(stream.map(|res| res.map_err(std::io::Error::other))),
        LinesCodec::new_with_max_length(1_048_576),
    );

    loop {
        tokio::select! {
            _ = cancel_token.cancelled() => {
                tracing::info!("Pull cancelled for model: {}", name);
                let _ = app.emit(
                    EVENT_PULL_ERROR,
                    &PullStreamError {
                        name: name.to_string(),
                        error: "Pull cancelled".to_string(),
                        duration: pull_start.elapsed().as_secs(),
                    },
                );
                return PullStreamOutcome::Cancelled;
            }
            next = time::timeout(Duration::from_secs(1), lines.next()) => {
                match next {
                    Ok(Some(Ok(line))) => {
                        if let Ok(mut progress_val) =
                            serde_json::from_str::<serde_json::Value>(&line)
                        {
                            if let Some(err) = progress_val.get("error") {
                                let msg = err
                                    .as_str()
                                    .map(str::to_owned)
                                    .unwrap_or_else(|| err.to_string());
                                tracing::error!("Pull stream error for {}: {}", name, msg);
                                let _ = app.emit(
                                    EVENT_PULL_ERROR,
                                    &PullStreamError {
                                        name: name.to_string(),
                                        error: msg,
                                        duration: pull_start.elapsed().as_secs(),
                                    },
                                );
                                return PullStreamOutcome::Failed;
                            }

                            if let Some(obj) = progress_val.as_object_mut() {
                                obj.insert("name".to_string(), json!(name));
                            }

                            if let Ok(p) = serde_json::from_value::<PullProgress>(progress_val) {
                                if p.status.contains("success") {
                                    saw_success = true;
                                }
                                if last_emit.elapsed().as_millis() as u64
                                    > PULL_PROGRESS_THROTTLE_MS
                                    || p.status.contains("success")
                                {
                                    let _ = app.emit(EVENT_PULL_PROGRESS, &p);
                                    last_emit = Instant::now();
                                }
                            }
                        }
                    }
                    Ok(Some(Err(e))) => {
                        tracing::error!("Stream read error: {}", e);
                        interrupted = true;
                        break;
                    }
                    Ok(None) => break,
                    Err(_) => {
                        // Timeout — continue loop to check for cancellation
                    }
                }
            }
        }
    }

    // The loop above only reaches this point through a transport-level end
    // (read error or clean EOF); cancellation and Ollama error lines return
    // directly with their own single error event.
    if saw_success {
        tracing::info!(
            "Model pull completed: {} (duration: {:?})",
            name,
            pull_start.elapsed()
        );
        return PullStreamOutcome::Completed;
    }

    let reason = if interrupted {
        "The connection to the model server was interrupted"
    } else {
        "The model server closed the connection before the pull completed"
    };
    tracing::error!(
        "Model pull ended without completing for {}: {}",
        name,
        reason
    );
    let _ = app.emit(
        EVENT_PULL_ERROR,
        &PullStreamError {
            name: name.to_string(),
            error: reason.to_string(),
            duration: pull_start.elapsed().as_secs(),
        },
    );
    PullStreamOutcome::Failed
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::Listener;

    /// Builds a mock `/api/pull` endpoint returning the given static NDJSON
    /// body and opens a POST request against it, mirroring the caller's
    /// request shape.
    async fn mock_pull_response(
        server: &mut mockito::ServerGuard,
        body: &str,
    ) -> reqwest::Response {
        let _mock = server
            .mock("POST", "/api/pull")
            .with_status(200)
            .with_header("content-type", "application/x-ndjson")
            .with_body(body)
            .create_async()
            .await;

        let url = format!("{}/api/pull", server.url().trim_end_matches('/'));
        reqwest::Client::new()
            .post(&url)
            .json(&serde_json::json!({ "name": "test-model", "stream": true }))
            .send()
            .await
            .expect("POST to mock /api/pull should succeed")
    }

    /// Builds a mock `/api/pull` endpoint streaming a chunked body: each
    /// chunk is written, flushed, and followed by the given delay, so tests
    /// can stage mid-download transport failures or leave the connection
    /// stalled for cancellation.
    async fn mock_pull_response_chunked(
        server: &mut mockito::ServerGuard,
        chunks: Vec<(String, u64)>,
        fail_after_chunks: bool,
    ) -> reqwest::Response {
        let chunks = std::sync::Arc::new(chunks);
        let _mock = server
            .mock("POST", "/api/pull")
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
                if fail_after_chunks {
                    // Abort the transfer without a clean EOF so the client's
                    // body stream surfaces a read error.
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::ConnectionReset,
                        "simulated server drop",
                    ));
                }
                Ok(())
            })
            .create_async()
            .await;

        let url = format!("{}/api/pull", server.url().trim_end_matches('/'));
        reqwest::Client::new()
            .post(&url)
            .json(&serde_json::json!({ "name": "test-model", "stream": true }))
            .send()
            .await
            .expect("POST to mock /api/pull should succeed")
    }

    /// Registers Rust-side listeners for the pull events on a mock app handle
    /// and returns receivers of the decoded JSON payloads.
    fn event_collectors(
        app: &tauri::AppHandle<tauri::test::MockRuntime>,
    ) -> (
        std::sync::mpsc::Receiver<serde_json::Value>,
        std::sync::mpsc::Receiver<serde_json::Value>,
    ) {
        let (error_tx, error_rx) = std::sync::mpsc::channel();
        let (progress_tx, progress_rx) = std::sync::mpsc::channel();
        app.listen(EVENT_PULL_ERROR, move |event| {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(event.payload()) {
                let _ = error_tx.send(v);
            }
        });
        app.listen(EVENT_PULL_PROGRESS, move |event| {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(event.payload()) {
                let _ = progress_tx.send(v);
            }
        });
        (error_rx, progress_rx)
    }

    fn mock_app() -> tauri::AppHandle<tauri::test::MockRuntime> {
        tauri::test::mock_app().handle().clone()
    }

    #[tokio::test]
    async fn transport_error_mid_pull_emits_one_error_and_reports_failed() {
        let app = mock_app();
        let (error_rx, _progress_rx) = event_collectors(&app);
        let mut server = mockito::Server::new_async().await;

        let progress = serde_json::json!({"status": "pulling manifest"});
        let response =
            mock_pull_response_chunked(&mut server, vec![(format!("{}\n", progress), 0)], true)
                .await;

        let outcome = process_pull_stream(
            &app,
            "test-pull-drop",
            response,
            &CancellationToken::new(),
            Instant::now(),
        )
        .await;

        assert_eq!(outcome, PullStreamOutcome::Failed);
        let err = error_rx
            .try_recv()
            .expect("a transport failure must emit exactly one pull-error");
        assert_eq!(err["name"], "test-pull-drop");
        assert_eq!(
            err["error"],
            "The connection to the model server was interrupted"
        );
        assert!(
            error_rx.try_recv().is_err(),
            "a single transport failure must not emit a second pull-error"
        );
    }

    #[tokio::test]
    async fn clean_eof_without_success_line_emits_one_error_and_reports_failed() {
        let app = mock_app();
        let (error_rx, _progress_rx) = event_collectors(&app);
        let mut server = mockito::Server::new_async().await;

        let body = "{\"status\":\"pulling manifest\"}\n";
        let response = mock_pull_response(&mut server, body).await;

        let outcome = process_pull_stream(
            &app,
            "test-pull-eof",
            response,
            &CancellationToken::new(),
            Instant::now(),
        )
        .await;

        assert_eq!(outcome, PullStreamOutcome::Failed);
        let err = error_rx
            .try_recv()
            .expect("EOF before success must emit exactly one pull-error");
        assert_eq!(err["name"], "test-pull-eof");
        assert_eq!(
            err["error"],
            "The model server closed the connection before the pull completed"
        );
        assert!(
            error_rx.try_recv().is_err(),
            "a single transport close must not emit a second pull-error"
        );
    }

    #[tokio::test]
    async fn success_line_then_eof_completes_silently() {
        let app = mock_app();
        let (error_rx, _progress_rx) = event_collectors(&app);
        let mut server = mockito::Server::new_async().await;

        let body = "{\"status\":\"pulling manifest\"}\n{\"status\":\"success\"}\n";
        let response = mock_pull_response(&mut server, body).await;

        let outcome = process_pull_stream(
            &app,
            "test-pull-success",
            response,
            &CancellationToken::new(),
            Instant::now(),
        )
        .await;

        assert_eq!(outcome, PullStreamOutcome::Completed);
        assert!(
            error_rx.try_recv().is_err(),
            "a completed pull must not emit a pull-error, even when the server closes right after success"
        );
    }

    #[tokio::test]
    async fn transport_error_after_success_line_reports_completed_without_error() {
        let app = mock_app();
        let (error_rx, _progress_rx) = event_collectors(&app);
        let mut server = mockito::Server::new_async().await;

        // The success line is delivered, then the connection dies before a
        // clean EOF — the pull itself succeeded, so the outcome must stay
        // Completed and no error event may override the success state. The
        // delay after the success chunk lets the client receive and process
        // it before the connection dies, keeping the order deterministic.
        let chunks = vec![
            ("{\"status\":\"downing\"}\n".to_string(), 0),
            ("{\"status\":\"success\"}\n".to_string(), 200),
        ];
        let response = mock_pull_response_chunked(&mut server, chunks, true).await;

        let outcome = process_pull_stream(
            &app,
            "test-pull-success-drop",
            response,
            &CancellationToken::new(),
            Instant::now(),
        )
        .await;

        assert_eq!(outcome, PullStreamOutcome::Completed);
        assert!(
            error_rx.try_recv().is_err(),
            "a transport failure after success must not emit a pull-error"
        );
    }

    #[tokio::test]
    async fn ollama_error_line_emits_one_error_and_reports_failed() {
        let app = mock_app();
        let (error_rx, _progress_rx) = event_collectors(&app);
        let mut server = mockito::Server::new_async().await;

        let body = "{\"error\":\"no space left on device\"}\n";
        let response = mock_pull_response(&mut server, body).await;

        let outcome = process_pull_stream(
            &app,
            "test-pull-error-line",
            response,
            &CancellationToken::new(),
            Instant::now(),
        )
        .await;

        assert_eq!(outcome, PullStreamOutcome::Failed);
        let err = error_rx
            .try_recv()
            .expect("an Ollama error line must emit exactly one pull-error");
        assert_eq!(err["error"], "no space left on device");
        assert!(
            error_rx.try_recv().is_err(),
            "the error-line ending must emit exactly one pull-error"
        );
    }

    #[tokio::test]
    async fn cancellation_emits_the_cancelled_error_and_reports_cancelled() {
        let app = mock_app();
        let (error_rx, _progress_rx) = event_collectors(&app);
        let mut server = mockito::Server::new_async().await;

        // Keep the connection open without ever finishing the body so the
        // loop sits in its 1-second poll until the cancellation fires.
        let chunks = vec![("{\"status\":\"downloading\"}\n".to_string(), 5_000)];
        let response = mock_pull_response_chunked(&mut server, chunks, false).await;

        let cancel_token = CancellationToken::new();
        let cancel_clone = cancel_token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            cancel_clone.cancel();
        });

        let outcome = process_pull_stream(
            &app,
            "test-pull-cancel",
            response,
            &cancel_token,
            Instant::now(),
        )
        .await;

        assert_eq!(outcome, PullStreamOutcome::Cancelled);
        let err = error_rx
            .try_recv()
            .expect("cancellation must emit exactly one pull-error");
        assert_eq!(err["error"], "Pull cancelled");
        assert!(
            error_rx.try_recv().is_err(),
            "the cancelled ending must emit exactly one pull-error"
        );
    }
}
