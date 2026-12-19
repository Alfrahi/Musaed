//! Ollama embedding client for RAG.
//!
//! Wraps the `/api/embed` endpoint for batched embedding generation.

use crate::rag::error::RagResult;
use crate::shared::{acquire_global_permit, ollama_endpoint, retry_with_backoff, HTTP_CLIENT};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use tokio_util::sync::CancellationToken;
use tracing;

/// Query-embedding cache. A RAG search is bounded below by the Ollama
/// round-trip in `embed_query`; repeat searches for the same text (retries,
/// context assembly right after a search) skip it entirely.
static QUERY_EMBED_CACHE: OnceLock<Mutex<HashMap<String, Vec<f32>>>> = OnceLock::new();

// ponytail: eviction is clear-at-cap, not per-entry LRU — adequate for a
// single-user desktop app. If hit rate matters, swap in the `lru` crate.
const QUERY_EMBED_CACHE_CAP: usize = 128;

fn query_embed_cache() -> &'static Mutex<HashMap<String, Vec<f32>>> {
    QUERY_EMBED_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Known embedding models that require a task-specific prefix (`search_query:`
/// for queries, `search_document:` for documents).  This is an **exact-match
/// allowlist** rather than a substring match on "nomic" so that custom
/// fine-tunes or unrelated models whose names happen to contain "nomic" are
/// not incorrectly prefixed.
const PREFIX_MODELS: &[&str] = &[
    "nomic-embed-text",
    "nomic-embed-text-v1",
    "nomic-embed-text-v1.5",
    "nomic-embed-text-v2-moe",
];

/// Returns true if `model` is a known model that requires the
/// `search_query:` / `search_document:` prefix on embedding inputs.
fn needs_prefix(model: &str) -> bool {
    let lower = model.to_lowercase();
    PREFIX_MODELS.iter().any(|m| lower == *m)
}

/// Progress callback for batched embedding: `(batch_index, total_batches, chunks_embedded)`.
type EmbedProgressFn = Box<dyn Fn(usize, usize, usize) + Send + Sync>;

/// Default batch size for embedding requests.
const DEFAULT_BATCH_SIZE: usize = 64;

/// Maximum number of retries for embedding calls.
const EMBED_MAX_RETRIES: u32 = 3;

/// Initial backoff in milliseconds for embedding retries.
const EMBED_BACKOFF_MS: u64 = 1000;

// ====================== REQUEST / RESPONSE TYPES ======================

#[derive(Debug, Serialize)]
struct EmbedRequest {
    model: String,
    input: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct EmbedResponse {
    embeddings: Vec<Vec<f32>>,
}

// ====================== EMBEDDER ======================

pub struct OllamaEmbedder {
    base_url: String,
    model: String,
    batch_size: usize,
    dimension: Option<usize>,
}

impl OllamaEmbedder {
    /// Drop the cached query embeddings for one base URL and model.
    ///
    /// Cache entries are keyed by base URL, model name, and input text — the
    /// key carries no notion of the model's output dimension, so entries
    /// produced by one dimension of a model keep serving hits after the
    /// model's output changes under the same name. Clearing the
    /// (base URL, model) scope once that scope's current output has been
    /// validated forces later query embeddings for it to be freshly
    /// generated, without evicting the entries of other scopes.
    pub fn clear_query_cache_for(base_url: &str, model: &str) {
        let prefix = format!("{}\u{1f}{}\u{1f}", base_url, model);
        query_embed_cache()
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|key, _| !key.starts_with(&prefix));
    }

    pub fn new(base_url: &str, model: &str) -> Self {
        Self {
            base_url: base_url.to_string(),
            model: model.to_string(),
            batch_size: DEFAULT_BATCH_SIZE,
            dimension: None,
        }
    }

    /// Embed a single text (for query embedding).
    pub async fn embed_query(&self, text: &str) -> RagResult<Vec<f32>> {
        let input = if needs_prefix(&self.model) {
            format!("search_query: {}", text)
        } else {
            text.to_string()
        };

        // \x1f separates key fields so model/base_url text can never collide.
        let cache_key = format!("{}\u{1f}{}\u{1f}{}", self.base_url, self.model, input);
        if let Some(hit) = query_embed_cache()
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&cache_key)
        {
            return Ok(hit.clone());
        }

        let embedding = self.embed_query_uncached(&input).await?;

        let mut cache = query_embed_cache()
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if cache.len() >= QUERY_EMBED_CACHE_CAP {
            cache.clear();
        }
        cache.insert(cache_key, embedding.clone());

        Ok(embedding)
    }

    /// Perform the server round-trip for a single query input. This is the
    /// cache-miss path of [`OllamaEmbedder::embed_query`]; it never reads the
    /// query cache, so callers that must observe the live server state keep
    /// working through it.
    async fn embed_query_uncached(&self, input: &str) -> RagResult<Vec<f32>> {
        let results = self.embed_batch_internal(vec![input.to_string()]).await?;
        results.into_iter().next().ok_or_else(|| {
            crate::rag::error::RagError::EmbedFailed("No embedding returned".to_string())
        })
    }

    /// Embed a batch of texts (for indexing).
    pub async fn embed_batch(&self, texts: Vec<String>) -> RagResult<Vec<Vec<f32>>> {
        if texts.is_empty() {
            return Ok(vec![]);
        }

        let inputs = if needs_prefix(&self.model) {
            texts
                .into_iter()
                .map(|t| format!("search_document: {}", t))
                .collect()
        } else {
            texts
        };

        self.embed_batch_internal(inputs).await
    }

    /// Internal helper for embedding after prefixing.
    async fn embed_batch_internal(&self, texts: Vec<String>) -> RagResult<Vec<Vec<f32>>> {
        if texts.is_empty() {
            return Ok(vec![]);
        }

        let _permit = acquire_global_permit()
            .await
            .map_err(|e| crate::rag::error::RagError::Http(e.to_string()))?;

        let endpoint = ollama_endpoint(&self.base_url, "api/embed").map_err(|e| {
            crate::rag::error::RagError::Config(format!("Invalid Ollama URL: {}", e))
        })?;

        let request = EmbedRequest {
            model: self.model.clone(),
            input: texts,
        };
        let input_count = request.input.len();

        let body_str = serde_json::to_string(&request)?;

        let response = retry_with_backoff(
            || {
                let body = body_str.clone();
                let client = &HTTP_CLIENT;
                let url = &endpoint;
                async move {
                    client
                        .post(url)
                        .header("Content-Type", "application/json")
                        .body(body)
                        .send()
                        .await
                }
            },
            EMBED_MAX_RETRIES,
            EMBED_BACKOFF_MS,
        )
        .await
        .map_err(|e| {
            crate::rag::error::RagError::Http(format!("Embedding request failed: {}", e))
        })?;

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_else(|e| {
                tracing::warn!("Failed to read embedding error response body: {}", e);
                String::new()
            });
            return Err(crate::rag::error::RagError::EmbedFailed(format!(
                "Embedding request returned status {}: {}",
                status, body
            )));
        }

        let embed_response: EmbedResponse = response.json().await.map_err(|e| {
            crate::rag::error::RagError::EmbedFailed(format!(
                "Failed to parse embedding response: {}",
                e
            ))
        })?;

        // The server must return exactly one vector per input. A short or
        // over-long array would silently shift every subsequent chunk's
        // embedding onto the wrong chunk, so fail the batch immediately —
        // the transient classification lets the indexing service's retry
        // re-embed instead of storing a misaligned pool.
        if embed_response.embeddings.len() != input_count {
            return Err(crate::rag::error::RagError::EmbedFailed(format!(
                "embedding count mismatch: sent {} inputs but the server returned {} vectors",
                input_count,
                embed_response.embeddings.len()
            )));
        }

        // A correct count with wrong vector lengths is the same class of
        // embedder fault (e.g. a proxy switching models mid-run): once the
        // model's dimension is known, every vector must match it, and until
        // it is known the batch must at least be internally consistent —
        // mixed lengths cannot share one vector space. Both fail the batch
        // as a transient embedding error so the indexing retry re-embeds.
        match self.dimension {
            Some(expected) => {
                if let Some(bad_idx) = embed_response
                    .embeddings
                    .iter()
                    .position(|v| v.len() != expected)
                {
                    return Err(crate::rag::error::RagError::EmbedFailed(format!(
                        "embedding dimension mismatch: model '{}' produces {}-dimensional vectors but vector {} has {}",
                        self.model,
                        expected,
                        bad_idx,
                        embed_response.embeddings[bad_idx].len()
                    )));
                }
            }
            None => {
                let first_len = embed_response.embeddings[0].len();
                if first_len == 0 {
                    return Err(crate::rag::error::RagError::EmbedFailed(
                        "server returned zero-dimension embedding vectors".to_string(),
                    ));
                }
                if let Some(bad_idx) = embed_response
                    .embeddings
                    .iter()
                    .position(|v| v.len() != first_len)
                {
                    return Err(crate::rag::error::RagError::EmbedFailed(format!(
                        "inconsistent embedding dimensions within a batch: vector 0 has {} dimensions but vector {} has {}",
                        first_len,
                        bad_idx,
                        embed_response.embeddings[bad_idx].len()
                    )));
                }
            }
        }

        // Detect dimension from first response
        if self.dimension.is_none() {
            if let Some(first) = embed_response.embeddings.first() {
                tracing::info!(
                    "Detected embedding dimension: {} for model {}",
                    first.len(),
                    self.model
                );
            }
        }

        Ok(embed_response.embeddings)
    }

    /// Borrowing batch embedding for pipeline callers whose chunk texts
    /// already exist and must not be re-cloned whole-corpus: only the
    /// per-request batch is materialized as owned strings (the HTTP body
    /// needs them), one batch at a time. Prefixing behavior matches
    /// [`Self::embed_batch`].
    async fn embed_batch_borrowed(&self, texts: &[&str]) -> RagResult<Vec<Vec<f32>>> {
        if texts.is_empty() {
            return Ok(vec![]);
        }

        let inputs: Vec<String> = if needs_prefix(&self.model) {
            texts
                .iter()
                .map(|t| format!("search_document: {t}"))
                .collect()
        } else {
            texts.iter().map(|t| (*t).to_string()).collect()
        };

        self.embed_batch_internal(inputs).await
    }

    /// Embed many chunks with automatic batching.
    /// Calls `progress_fn` after each batch with (batch_index, total_batches, chunks_embedded).
    ///
    /// The input is borrowed: the caller keeps owning the chunk texts, and
    /// only one request batch is materialized at a time.
    ///
    /// When `cancel` is supplied, it is checked before every batch. This keeps
    /// a user-initiated indexing abort from waiting for the entire embedding
    /// queue; the in-flight HTTP batch still completes, but no further batch is
    /// sent.
    pub async fn embed_chunks(
        &mut self,
        chunks: &[&str],
        progress_fn: Option<EmbedProgressFn>,
        cancel: Option<&CancellationToken>,
    ) -> RagResult<Vec<Vec<f32>>> {
        if chunks.is_empty() {
            return Ok(vec![]);
        }

        let total_batches = chunks.len().div_ceil(self.batch_size);
        let mut all_embeddings = Vec::with_capacity(chunks.len());

        for (batch_idx, batch_start) in (0..chunks.len()).step_by(self.batch_size).enumerate() {
            if let Some(token) = cancel {
                if token.is_cancelled() {
                    return Err(crate::rag::error::RagError::Cancelled(
                        "by user request".to_string(),
                    ));
                }
            }

            let batch_end = std::cmp::min(batch_start + self.batch_size, chunks.len());
            let batch: Vec<&str> = chunks[batch_start..batch_end].to_vec();

            let embeddings = self.embed_batch_borrowed(&batch).await?;
            all_embeddings.extend(embeddings);

            // Detect dimension from first batch
            if self.dimension.is_none() && !all_embeddings.is_empty() {
                self.dimension = Some(all_embeddings[0].len());
            }

            if let Some(ref cb) = progress_fn {
                cb(batch_idx + 1, total_batches, all_embeddings.len());
            }
        }

        Ok(all_embeddings)
    }

    /// Detect the embedding dimension from the model by embedding a test string.
    pub async fn detect_dimension(&mut self) -> RagResult<usize> {
        if let Some(dim) = self.dimension {
            return Ok(dim);
        }

        // Deliberately uncached: this probes the model, so it must hit the
        // server even if an identical query embedding was cached.
        let embedding = self.embed_batch(vec!["test".to_string()]).await?;
        let embedding = embedding.into_iter().next().ok_or_else(|| {
            crate::rag::error::RagError::EmbedFailed("No embedding returned".to_string())
        })?;
        let dim = embedding.len();
        if dim == 0 {
            // Transient: a zero-dimension vector is a broken server or
            // proxy, not an incompatible model — a retry against a working
            // server can succeed. Persisting it would disable the recorded
            // dimension checks on every later write.
            return Err(crate::rag::error::RagError::EmbedFailed(
                "server returned a zero-dimension embedding vector".to_string(),
            ));
        }
        self.dimension = Some(dim);
        Ok(dim)
    }

    /// Get the detected dimension (if any).
    pub fn dimension(&self) -> Option<usize> {
        self.dimension
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_embedder_creation() {
        let embedder = OllamaEmbedder::new("http://localhost:11434", "nomic-embed-text-v2-moe");
        assert_eq!(embedder.model, "nomic-embed-text-v2-moe");
        assert_eq!(embedder.batch_size, DEFAULT_BATCH_SIZE);
        assert!(embedder.dimension.is_none());
    }

    #[test]
    fn test_needs_prefix_known_nomic_models() {
        assert!(needs_prefix("nomic-embed-text"));
        assert!(needs_prefix("nomic-embed-text-v1"));
        assert!(needs_prefix("nomic-embed-text-v1.5"));
        assert!(needs_prefix("nomic-embed-text-v2-moe"));
        // Case-insensitive
        assert!(needs_prefix("NOMIC-EMBED-TEXT"));
        assert!(needs_prefix("Nomic-Embed-Text-v2-MoE"));
    }

    #[test]
    fn test_needs_prefix_rejects_substring_match() {
        // The old `contains("nomic")` logic would have matched these;
        // the allowlist must NOT.
        assert!(!needs_prefix("my-nomic-finetune"));
        assert!(!needs_prefix("nomic-code"));
        assert!(!needs_prefix("bge-m3"));
        assert!(!needs_prefix("mxbai-embed-large"));
        assert!(!needs_prefix("all-MiniLM-L6-v2"));
    }

    // One server round-trip is enough to verify that a cancelled token stops
    // the batch loop: the callback fires after the first batch and cancels, so
    // no request for the second batch may be issued.
    #[tokio::test]
    async fn cancelled_token_stops_the_batch_loop_after_the_current_batch() {
        let mut server = mockito::Server::new_async().await;
        let request_count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let server_requests = std::sync::Arc::clone(&request_count);
        let mock = server
            .mock("POST", "/api/embed")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body_from_request(move |req| {
                server_requests.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let parsed: serde_json::Value = req
                    .utf8_lossy_body()
                    .ok()
                    .and_then(|b| serde_json::from_str(&b).ok())
                    .unwrap_or_else(|| serde_json::json!({"input": []}));
                let count = parsed["input"]
                    .as_array()
                    .map(|a| a.len())
                    .unwrap_or(1)
                    .max(1);
                let embeddings: Vec<Vec<f32>> = (0..count).map(|_| vec![0.5f32; 8]).collect();
                serde_json::json!({ "embeddings": embeddings })
                    .to_string()
                    .into_bytes()
            })
            .create_async()
            .await;

        let url = server.url().trim_end_matches('/').to_string();
        let mut embedder = OllamaEmbedder::new(&url, "test-model");
        let token = CancellationToken::new();
        let cancel_from_callback = token.clone();
        let chunks: Vec<String> = (0..65).map(|i| format!("chunk {i}")).collect();
        let chunk_refs: Vec<&str> = chunks.iter().map(|s| s.as_str()).collect();

        let result = embedder
            .embed_chunks(
                &chunk_refs,
                Some(Box::new(move |_batch_idx, _total, _done| {
                    cancel_from_callback.cancel();
                })),
                Some(&token),
            )
            .await;

        assert!(
            matches!(result, Err(crate::rag::error::RagError::Cancelled(_))),
            "expected cancellation, got {result:?}"
        );
        assert_eq!(
            request_count.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "cancellation must prevent the second embedding request"
        );
        mock.assert();
    }

    // A stand-in /api/embed that counts requests and answers every input
    // with a fixed 8-dimensional vector.
    #[tokio::test]
    async fn cleared_query_cache_scope_forces_a_fresh_embedding_round_trip() {
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = hits.clone();
        let mut server = mockito::Server::new_async().await;
        let _mock = server
            .mock("POST", "/api/embed")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body_from_request(move |req| {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let parsed: serde_json::Value = req
                    .utf8_lossy_body()
                    .ok()
                    .and_then(|b| serde_json::from_str(&b).ok())
                    .unwrap_or_else(|| serde_json::json!({"input": []}));
                let count = parsed["input"]
                    .as_array()
                    .map(|a| a.len())
                    .unwrap_or(1)
                    .max(1);
                let embeddings: Vec<Vec<f32>> = (0..count).map(|_| vec![0.5f32; 8]).collect();
                serde_json::json!({ "embeddings": embeddings })
                    .to_string()
                    .into_bytes()
            })
            .create_async()
            .await;

        let url = server.url().trim_end_matches('/').to_string();
        let embedder = OllamaEmbedder::new(&url, "test-model");
        let first = embedder.embed_query("same text").await.unwrap();
        // The identical repeat is answered from the cache.
        let second = embedder.embed_query("same text").await.unwrap();
        assert_eq!(first, second);
        assert_eq!(
            hits.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "a repeated query must be served from the cache"
        );

        OllamaEmbedder::clear_query_cache_for(&url, "test-model");
        let _ = embedder.embed_query("same text").await.unwrap();
        assert_eq!(
            hits.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "a cleared cache scope must force a fresh server round-trip"
        );
    }
}
