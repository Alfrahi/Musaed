//! IPC commands for migration operations
//!
//! Provides Tauri commands for:
//! - Running migrations
//! - Rolling back migrations
//! - Checking migration status
//! - Listing available migrations

use crate::conversation::store::ConversationStore;
use crate::payloads::ApiResponse;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tauri::State;
use tokio::sync::Mutex;

/// Request to run migrations
///
/// Rollback is deliberately not a run option: `run_migrations` never
/// auto-rolls back a failed apply (the failed transaction is simply rolled
/// back by SQLite), and reverting to an older schema is an explicit
/// [`cmd_rollback_migrations`] decision.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunMigrationsRequest {
    /// Target database (conversations)
    pub target: String,
    /// Optional target version (None = latest)
    pub target_version: Option<u32>,
}

/// Response from migration operations
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunMigrationsResponse {
    pub success: bool,
    pub from_version: u32,
    pub to_version: u32,
    pub applied_migrations: Vec<u32>,
    pub error: Option<MigrationErrorDetail>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationErrorDetail {
    pub code: String,
    pub message: String,
}

/// Migration status information
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationStatus {
    pub target: String,
    pub current_version: u32,
    pub latest_version: u32,
    pub needs_migration: bool,
}

/// List available migrations for a target
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationInfo {
    pub version: u32,
    pub description: String,
    pub is_rollbackable: bool,
}

/// Run migrations for a target database
#[tauri::command]
pub async fn cmd_run_migrations(
    window: tauri::Window,
    conversation_store: State<'_, Arc<Mutex<ConversationStore>>>,
    target: String,
    target_version: Option<u32>,
) -> Result<ApiResponse<RunMigrationsResponse>, String> {
    Ok(run_migrations_impl(
        conversation_store.inner().clone(),
        window.label(),
        target,
        target_version,
    )
    .await)
}

/// Run body, decoupled from the `tauri::Window` so it is callable in tests
/// with managed state alone (mirrors [`rollback_migrations_impl`]).
///
/// The limiter check lives here (not in the command wrapper) so the policy
/// is enforced for every caller of the body. The command is idempotent and
/// its work is bounded by the shipped chain, so the window is generous —
/// this binds a scripted flood's disk I/O and write-batcher lock
/// contention, not interactive use.
pub async fn run_migrations_impl(
    conversation_store: Arc<Mutex<ConversationStore>>,
    window_label: &str,
    target: String,
    target_version: Option<u32>,
) -> ApiResponse<RunMigrationsResponse> {
    if let Err(e) = crate::rate_limiter::check(window_label, "cmd_run_migrations") {
        return ApiResponse {
            success: false,
            data: None,
            error: Some(e),
        };
    }
    let request = RunMigrationsRequest {
        target,
        target_version,
    };
    crate::migrations::service::run(conversation_store, request).await
}

/// Rollback to a previous version
#[tauri::command]
pub async fn cmd_rollback_migrations(
    window: tauri::Window,
    conversation_store: State<'_, Arc<Mutex<ConversationStore>>>,
    target: String,
    to_version: u32,
) -> Result<ApiResponse<RunMigrationsResponse>, String> {
    Ok(rollback_migrations_impl(
        conversation_store.inner().clone(),
        window.label(),
        target,
        to_version,
    )
    .await)
}

/// Rollback body, decoupled from the `tauri::Window` so it is callable in
/// tests with managed state alone.
pub async fn rollback_migrations_impl(
    conversation_store: Arc<Mutex<ConversationStore>>,
    window_label: &str,
    target: String,
    to_version: u32,
) -> ApiResponse<RunMigrationsResponse> {
    if let Err(e) = crate::rate_limiter::check(window_label, "cmd_rollback_migrations") {
        return ApiResponse {
            success: false,
            data: None,
            error: Some(e),
        };
    }
    crate::migrations::service::rollback(conversation_store, target, to_version).await
}

/// Get migration status for a target database
#[tauri::command]
pub async fn cmd_get_migration_status(
    conversation_store: State<'_, Arc<Mutex<ConversationStore>>>,
    target: String,
) -> Result<ApiResponse<MigrationStatus>, String> {
    Ok(crate::migrations::service::status(conversation_store.inner().clone(), target).await)
}

/// List available migrations for a target
#[tauri::command]
pub fn cmd_list_migrations(target: String) -> ApiResponse<Vec<MigrationInfo>> {
    crate::migrations::service::list(target)
}
