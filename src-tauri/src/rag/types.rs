//! RAG-specific payload types shared between Tauri commands and the frontend.

use serde::{Deserialize, Serialize};

// ====================== PROJECT ======================

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RagProject {
    pub id: String,
    pub name: String,
    pub path: String,
    pub embedding_model: String,
    pub ignore_patterns: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
    pub indexed_at: Option<String>,
    pub file_count: u64,
    pub chunk_count: u64,
    pub total_bytes: u64,
    pub status: ProjectStatus,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum ProjectStatus {
    Idle,
    Indexing,
    Ready,
    Error,
    Cancelled,
}

impl ProjectStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            ProjectStatus::Idle => "idle",
            ProjectStatus::Indexing => "indexing",
            ProjectStatus::Ready => "ready",
            ProjectStatus::Error => "error",
            ProjectStatus::Cancelled => "cancelled",
        }
    }
}

// ====================== INDEXING ======================

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct IndexProgress {
    pub project_id: String,
    pub phase: IndexPhase,
    pub current: usize,
    pub total: usize,
    pub message: String,
    /// Explicit retry signal so the frontend never has to infer a retry from
    /// `current`/`total` (which carry phase progress, not attempt state):
    /// 0 = a fresh run, >0 = the attempt number of the retry that emitted
    /// this event. Every emission site sets it; `default` keeps payloads
    /// from an older binary parseable (they read as fresh runs).
    #[serde(default)]
    pub retry_attempt: usize,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum IndexPhase {
    DiscoveringFiles,
    DiffingFiles,
    DeletingStale,
    ReadingFiles,
    ChunkingFiles,
    EmbeddingChunks,
    StoringChunks,
    Completed,
    Failed,
    Cancelled,
}

/// Per-run indexing outcome counters, attached to the completion event so the
/// UI can honestly report what happened on reindex: how many
/// files were new vs changed vs deleted vs untouched, and how many files were
/// skipped (non-UTF-8, unreadable) instead of being silently dropped.
#[derive(Debug, Default, Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IndexSummary {
    pub files_added: u64,
    pub files_modified: u64,
    pub files_deleted: u64,
    pub files_unchanged: u64,
    pub skipped_read_failed: u64,
    pub skipped_non_utf8: u64,
}

impl IndexSummary {
    pub fn skipped_total(&self) -> u64 {
        self.skipped_read_failed + self.skipped_non_utf8
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct IndexComplete {
    pub project_id: String,
    pub indexed_at: String,
    pub file_count: u64,
    pub chunk_count: u64,
    pub total_bytes: u64,
    pub summary: IndexSummary,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct IndexError {
    pub project_id: String,
    pub message: String,
}

// ====================== SEARCH ======================

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub chunk_id: i64,
    pub content: String,
    pub chunk_type: String,
    pub language: Option<String>,
    pub start_line: usize,
    pub end_line: usize,
    pub file_path: String,
    pub score: f32,
    pub metadata: serde_json::Value,
}

// ====================== STATS ======================

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProjectStats {
    pub file_count: u64,
    pub chunk_count: u64,
    pub total_bytes: u64,
    pub embedding_dimension: usize,
    pub index_size_bytes: u64,
    pub last_indexed: Option<String>,
}

// ====================== CHUNKS ======================

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ChunkRecord {
    pub id: i64,
    pub chunk_index: usize,
    pub content: String,
    pub chunk_type: String,
    pub language: Option<String>,
    pub start_line: usize,
    pub end_line: usize,
    pub metadata: serde_json::Value,
}

// ====================== CONTEXT ASSEMBLY ======================

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Citation {
    pub file_path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub language: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AssembledContext {
    pub assembled_context: String,
    pub citations: Vec<Citation>,
    pub token_count: usize,
}

// ====================== INTERNAL DB TYPES ======================

/// Internal row representation for the `files` table.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRecord {
    pub id: Option<i64>,
    pub project_id: String,
    pub relative_path: String,
    pub file_hash: String,
    pub file_size: u64,
    pub modified_at: String,
    pub chunk_count: usize,
}

/// Internal row representation for the `chunks` table.
#[derive(Debug, Clone)]
pub struct ChunkRow {
    pub id: Option<i64>,
    pub project_id: String,
    pub file_id: i64,
    pub chunk_index: usize,
    pub content: String,
    pub chunk_type: String,
    pub language: Option<String>,
    pub start_line: usize,
    pub end_line: usize,
    pub metadata: serde_json::Value,
}

/// Raw chunk produced by the chunker before DB insertion.
#[derive(Debug, Clone)]
pub struct RawChunk {
    pub content: String,
    pub chunk_type: ChunkType,
    pub language: Option<String>,
    pub start_line: usize,
    pub end_line: usize,
    pub metadata: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum ChunkType {
    Code,
    Markdown,
    Text,
    Config,
}

impl ChunkType {
    pub fn as_str(&self) -> &'static str {
        match self {
            ChunkType::Code => "code",
            ChunkType::Markdown => "markdown",
            ChunkType::Text => "text",
            ChunkType::Config => "config",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_status_serialization() {
        let status = ProjectStatus::Indexing;
        let json = serde_json::to_string(&status).unwrap();
        assert!(json.contains("\"indexing\""));
        let back: ProjectStatus = serde_json::from_str(&json).unwrap();
        assert_eq!(back, ProjectStatus::Indexing);
    }

    #[test]
    fn rag_project_camel_case() {
        let project = RagProject {
            id: "test-id".to_string(),
            name: "Test".to_string(),
            path: "/test".to_string(),
            embedding_model: "nomic-embed-text-v2-moe".to_string(),
            ignore_patterns: vec![],
            created_at: "2024-01-01".to_string(),
            updated_at: "2024-01-01".to_string(),
            indexed_at: None,
            file_count: 0,
            chunk_count: 0,
            total_bytes: 0,
            status: ProjectStatus::Idle,
        };
        let json = serde_json::to_string(&project).unwrap();
        assert!(json.contains("\"embeddingModel\""));
        assert!(json.contains("\"ignorePatterns\""));
        assert!(json.contains("\"createdAt\""));
        assert!(json.contains("\"indexedAt\":null"));
    }

    #[test]
    fn index_phase_roundtrip() {
        let phase = IndexPhase::EmbeddingChunks;
        let json = serde_json::to_string(&phase).unwrap();
        assert!(json.contains("\"embeddingChunks\""));
        let back: IndexPhase = serde_json::from_str(&json).unwrap();
        assert_eq!(back, IndexPhase::EmbeddingChunks);
    }

    #[test]
    fn index_progress_serializes_the_camel_case_retry_attempt() {
        let progress = IndexProgress {
            project_id: "p".to_string(),
            phase: IndexPhase::DiscoveringFiles,
            current: 2,
            total: 3,
            message: "Retrying indexing (attempt 2/3)...".to_string(),
            retry_attempt: 2,
        };
        let json = serde_json::to_string(&progress).unwrap();
        assert!(json.contains("\"retryAttempt\":2"));
        let back: IndexProgress = serde_json::from_str(&json).unwrap();
        assert_eq!(back.retry_attempt, 2);
    }

    #[test]
    fn index_progress_without_the_retry_attempt_field_parses_as_a_fresh_run() {
        let legacy = serde_json::json!({
            "projectId": "p",
            "phase": "discoveringFiles",
            "current": 2,
            "total": 3,
            "message": "Retrying indexing (attempt 2/3)..."
        });
        let parsed: IndexProgress = serde_json::from_value(legacy).unwrap();
        assert_eq!(parsed.retry_attempt, 0);
    }

    #[test]
    fn chunk_type_as_str() {
        assert_eq!(ChunkType::Code.as_str(), "code");
        assert_eq!(ChunkType::Markdown.as_str(), "markdown");
        assert_eq!(ChunkType::Text.as_str(), "text");
        assert_eq!(ChunkType::Config.as_str(), "config");
    }

    #[test]
    fn search_result_serialization() {
        let result = SearchResult {
            chunk_id: 42,
            content: "fn main() {}".to_string(),
            chunk_type: "code".to_string(),
            language: Some("rust".to_string()),
            start_line: 1,
            end_line: 10,
            file_path: "src/main.rs".to_string(),
            score: 0.95,
            metadata: serde_json::json!({}),
        };
        let json = serde_json::to_string(&result).unwrap();
        assert!(json.contains("\"chunkId\":42"));
        assert!(json.contains("\"startLine\":1"));
        assert!(json.contains("\"filePath\":\"src/main.rs\""));
    }
}
