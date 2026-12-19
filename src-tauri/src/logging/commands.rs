//! Thin-adapter command handlers for Trace Domain.
//!
//! All business logic — sanitization, token TTL, log writing, log reads —
//! is delegated to sibling modules (`sanitizer`, `tokens`, `service`,
//! `logger`). Each `#[tauri::command]` here is a thin adapter per
//! STANDARDS.md §6: validate inputs at the boundary, delegate, return the
//! ApiResponse. No business logic lives in this file.

use super::{
    logger::ChannelLogger,
    sanitizer,
    tokens::{self, TokenValidation},
    TraceEntryInput,
};
use crate::error_codes;
use crate::payloads::{ApiResponse, BackendError};
use crate::validation::{validation_error, MAX_LOG_CLEAR_TOKEN_LEN, MAX_LOG_ENTRY_LEN};
use std::time::Duration;
use tracing;

// ---------------------------------------------------------------------------
// Log Management Commands
// ---------------------------------------------------------------------------

/// Routes a frontend log entry through the async channel logger.
/// Entries are prefixed with `[FRONTEND]` to distinguish them from backend
/// log lines and make cross-origin injection obvious.
fn append_log_entry(entry: String) {
    let sanitized = sanitizer::sanitize_log_entry(&entry);
    let timestamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
    let line = format!("[{}] [FRONTEND] {}\n", timestamp, sanitized);
    ChannelLogger::log_direct(line);
}

/// Append a log entry from the frontend.
#[tauri::command]
pub async fn cmd_logs_append(window: tauri::Window, entry: String) -> ApiResponse<()> {
    if let Err(e) = crate::rate_limiter::check(window.label(), "cmd_logs_append") {
        return ApiResponse {
            success: false,
            data: None,
            error: Some(e),
        };
    }
    if entry.len() > MAX_LOG_ENTRY_LEN {
        return validation_error(
            error_codes::INVALID_INPUT,
            format!(
                "Log entry exceeds {} bytes (got {})",
                MAX_LOG_ENTRY_LEN,
                entry.len()
            ),
        );
    }
    append_log_entry(entry);
    ApiResponse {
        success: true,
        data: Some(()),
        error: None,
    }
}

/// Generates a random confirmation token for the log-clear operation.
/// Returns a UUID-based token that must be presented within the TTL window.
#[tauri::command]
pub async fn cmd_logs_request_clear_token() -> ApiResponse<String> {
    let token = tokens::request_token();
    // tokens::request_token already emits a tracing::info line with TTL + pending
    // count; the command adapter stays silent to avoid duplicate log noise.
    ApiResponse {
        success: true,
        data: Some(token),
        error: None,
    }
}

/// Clears the log file after validating a confirmation token.
///
/// The caller must first invoke `cmd_logs_request_clear_token` to obtain a
/// token, then present it here within the TTL window. Tokens are single-use —
/// successful or failed validation removes the token from the pending store.
#[tauri::command]
pub async fn cmd_logs_clear<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    token: String,
) -> ApiResponse<()> {
    // Validate token format before lookup
    if token.is_empty() || token.len() > MAX_LOG_CLEAR_TOKEN_LEN {
        return validation_error(
            error_codes::INVALID_TOKEN,
            "Clear token is missing or malformed",
        );
    }

    match tokens::validate_token(&token) {
        TokenValidation::Valid { elapsed } => {
            tracing::info!(
                "Clearing logs (confirmed via token, elapsed={:.1}s)",
                elapsed.as_secs_f64()
            );
        }
        TokenValidation::Expired => {
            // validate_token already logs the rejection; return the IPC error.
            return validation_error(
                error_codes::TOKEN_EXPIRED,
                "Confirmation token has expired. Request a new token and try again.",
            );
        }
        TokenValidation::NotFound => {
            return validation_error(
                error_codes::INVALID_TOKEN,
                "Invalid confirmation token. Request a new token and try again.",
            );
        }
    }

    // Wait (bounded) for the writer to drain pending writes before
    // truncating, so a channel backlog cannot be written back to the file
    // after the clear.
    flush_pending_logs().await;

    let _ = tokio::task::spawn_blocking(move || match super::logger::get_log_path(&app) {
        Ok(path) => {
            // Clears the primary plus every rotated backup; a clear that
            // leaves `musaed.log.1..3` on disk would keep the cleared
            // content readable in the backups.
            if let Err(e) = super::logger::clear_log_files(&path) {
                tracing::error!("Failed to clear log files: {}", e);
            }
        }
        Err(e) => tracing::error!("Failed to resolve log path: {}", e),
    })
    .await;
    ApiResponse {
        success: true,
        data: Some(()),
        error: None,
    }
}

/// Maximum number of log lines returned by `cmd_logs_read`. Bounds the IPC
/// payload so the diagnostics view stays cheap regardless of on-disk size.
const LOG_READ_MAX_LINES: usize = 1000;

/// Upper bound on how many bytes the log-tail read scans from the end of the
/// file. Sized to match the writer's rotation threshold (5 MiB, see
/// `LOG_MAX_FILE_BYTES` in `logger.rs`) so the window covers the current
/// file even at its pre-rotation maximum and the line cap — not the byte
/// cap — is what limits the result.
const LOG_READ_MAX_BYTES: u64 = 5 * 1024 * 1024;

/// How long the read/clear paths wait for the writer thread to acknowledge
/// a flush before proceeding anyway. Kept well under the command latency
/// budget so a stuck writer cannot turn a diagnostics read into a timeout.
const LOG_FLUSH_ACK_TIMEOUT: Duration = Duration::from_millis(250);

/// How often the flush-wait loop retries enqueueing the ack request while
/// the channel is full. The writer drains continuously, so capacity frees
/// quickly; the loop is bounded by [`LOG_FLUSH_ACK_TIMEOUT`] regardless.
const LOG_FLUSH_RETRY_INTERVAL: Duration = Duration::from_millis(10);

/// Requests an acknowledged flush of the channel logger and waits (bounded
/// by [`LOG_FLUSH_ACK_TIMEOUT`]) for the writer to drain everything queued
/// ahead of it. When the channel is full, the enqueue is retried until the
/// deadline instead of skipping the wait — otherwise a burst of log writes
/// would defeat the freshness guarantee for reads and let a clear truncate
/// a file the writer is about to write the backlog back into. A missing
/// logger (pre-setup) cannot change mid-run and skips the wait entirely.
async fn flush_pending_logs() {
    use std::time::Instant;

    if !super::logger::channel_logger_available() {
        return;
    }
    let deadline = Instant::now() + LOG_FLUSH_ACK_TIMEOUT;
    loop {
        if let Some(ack) = super::logger::flush_channel_logger_acked() {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let _ = tokio::time::timeout(remaining, ack).await;
            return;
        }
        if Instant::now() >= deadline {
            return;
        }
        tokio::time::sleep(LOG_FLUSH_RETRY_INTERVAL).await;
    }
}

/// Returns the most recent lines of the rotating log file (oldest first).
///
/// The read is bounded by [`LOG_READ_MAX_LINES`] and [`LOG_READ_MAX_BYTES`]
/// and runs on the blocking thread pool like the clear path, since both
/// touch the filesystem. The pending channel writes are flushed (and the
/// flush acknowledged, bounded by [`LOG_FLUSH_ACK_TIMEOUT`]) first so a
/// refresh sees the entries logged immediately before the call.
///
/// A missing log file is a successful empty read; a failure to resolve the
/// log location is a real error the frontend reports, so a broken
/// diagnostics surface is distinguishable from an empty log.
#[tauri::command]
pub async fn cmd_logs_read<R: tauri::Runtime>(
    window: tauri::Window<R>,
    app: tauri::AppHandle<R>,
) -> ApiResponse<Vec<String>> {
    if let Err(e) = crate::rate_limiter::check(window.label(), "cmd_logs_read") {
        return ApiResponse {
            success: false,
            data: None,
            error: Some(e),
        };
    }
    flush_pending_logs().await;
    let read_result =
        tokio::task::spawn_blocking(move || match super::logger::get_log_path(&app) {
            Ok(path) => Ok(super::logger::read_log_tail(
                &path,
                LOG_READ_MAX_LINES,
                LOG_READ_MAX_BYTES,
            )),
            Err(e) => {
                tracing::error!("Failed to resolve log path: {}", e);
                Err(e)
            }
        })
        .await;
    match read_result {
        Ok(Ok(lines)) => ApiResponse {
            success: true,
            data: Some(lines),
            error: None,
        },
        Ok(Err(e)) => ApiResponse {
            success: false,
            data: None,
            error: Some(BackendError::new(error_codes::FILE_SYSTEM_ERROR, e)),
        },
        Err(join_err) => {
            tracing::error!("Log tail read task failed: {}", join_err);
            ApiResponse {
                success: false,
                data: None,
                error: Some(BackendError::new(
                    error_codes::INTERNAL_ERROR,
                    "Failed to read the log file",
                )),
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Trace domain commands
// ---------------------------------------------------------------------------

/// Append a structured trace entry (frontend entry point).
#[tauri::command]
pub async fn cmd_trace_append(window: tauri::Window, input: TraceEntryInput) -> ApiResponse<()> {
    if let Err(e) = crate::rate_limiter::check(window.label(), "cmd_trace_append") {
        return ApiResponse {
            success: false,
            data: None,
            error: Some(e),
        };
    }
    crate::logging::service::append(input).await
}
