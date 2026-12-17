//! Domain service for Ollama health checks.
//!
//! Owns the full health-probe flow: rate-limit gate, global-concurrency
//! permit, `/api/tags` request, and `Server`-header version extraction.
//! The command adapter in [`super::commands`] only forwards the window label
//! and base URL here.

use crate::error_codes;
use crate::payloads::{ApiResponse, BackendError, OllamaHealth};
use crate::rate_limiter::RATE_LIMITER;
use crate::shared::{acquire_global_permit, ollama_endpoint, FAST_HTTP_CLIENT};
use tracing;

/// Perform an Ollama health check and return an `ApiResponse<OllamaHealth>`.
///
/// On success the full health struct (running flag, version, response time)
/// is returned. On failure a fallback `OllamaHealth` with `is_running: false`
/// and the measured response time is returned alongside the structured
/// error, so callers always keep a latency reading for the UI.
pub async fn check_health(window_label: &str, base_url: String) -> ApiResponse<OllamaHealth> {
    if let Err(e) = RATE_LIMITER.check_rate_limit(window_label, "cmd_ollama_check_health") {
        return ApiResponse {
            success: false,
            data: None,
            error: Some(e),
        };
    }
    tracing::info!("Checking Ollama health: {}", base_url);
    let start = std::time::Instant::now();

    match probe_health(base_url).await {
        Ok(health) => ApiResponse {
            success: true,
            data: Some(health),
            error: None,
        },
        Err(e) => {
            let elapsed = start.elapsed().as_millis() as u64;
            ApiResponse {
                success: false,
                data: Some(OllamaHealth {
                    is_running: false,
                    version: None,
                    response_time_ms: elapsed,
                }),
                error: Some(e),
            }
        }
    }
}

/// Probe the Ollama `/api/tags` endpoint. The version is extracted from the
/// `Server` response header (e.g. `"Ollama 0.5.6"`).
async fn probe_health(base_url: String) -> Result<OllamaHealth, BackendError> {
    let start = std::time::Instant::now();

    let _global_permit = match acquire_global_permit().await {
        Ok(p) => p,
        Err(msg) => return Err(BackendError::new(error_codes::RATE_LIMITED, msg)),
    };

    let url = match ollama_endpoint(&base_url, "api/tags") {
        Ok(u) => u,
        Err(msg) => return Err(BackendError::new(error_codes::INVALID_URL, msg)),
    };

    match FAST_HTTP_CLIENT.get(&url).send().await {
        Ok(resp) => {
            let response_time = start.elapsed().as_millis() as u64;

            let version = resp
                .headers()
                .get("server")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| {
                    let lower = s.to_ascii_lowercase();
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
                Err(BackendError::new(error_codes::HEALTH_CHECK_FAILED, e.to_string()).retryable())
            }
        }
    }
}
