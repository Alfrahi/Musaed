//! Vector search and hybrid ranking for RAG.
//!
//! Combines sqlite-vec vector similarity with BM25 keyword matching for
//! high-quality retrieval. Context assembly is handled by `context_assembler.rs`.

use crate::rag::bm25::BM25;
use crate::rag::embedder::OllamaEmbedder;
use crate::rag::error::{RagError, RagResult};
use crate::rag::store::RagStore;
use crate::rag::types::SearchResult;
use std::sync::Arc;
use tokio::sync::RwLock;
use tracing;

/// Default number of results to return.
const DEFAULT_TOP_K: usize = 10;

/// Default minimum cosine similarity threshold.
/// 0.1 let near-random chunks through; 0.3 keeps weak matches out of the
/// assembled context so they stop eating the char budget (RAG R2).
const DEFAULT_THRESHOLD: f32 = 0.3;

/// Weight for vector similarity in hybrid scoring.
const VECTOR_WEIGHT: f32 = 0.6;

/// Weight for BM25 score in hybrid scoring.
const BM25_WEIGHT: f32 = 0.4;

/// Saturation constant for BM25 normalization: `score / (score + k)`.
/// Maps raw BM25 scores (unbounded, typically 0..~20) monotonically into
/// [0, 1) while preserving relative magnitude. Chosen so a strong lexical
/// match (raw score ~5) lands near 0.8 and a weak one (~0.5) near 0.3.
const BM25_SATURATION_K: f32 = 1.5;

/// Combine a candidate's vector-leg score and raw BM25 score into a hybrid
/// score.
///
/// The vector leg is the cosine-similarity score for vector hits, or the
/// FTS5 rank-derived score for lexical-only rescue candidates. BM25 is
/// normalized with a *saturating* transform (`score / (score + k)`) rather
/// than min-max over the candidate window: min-max forces the top candidate
/// to 1.0 and the bottom to 0.0 regardless of how weak the actual match is,
/// which made the 0.4 lexical weight non-comparable across queries. The
/// saturating form is monotonic, bounded to [0, 1), and preserves the
/// magnitude of the raw score.
fn hybrid_score(vector_score: f32, bm25_score: f32) -> f32 {
    let normalized_bm25 = bm25_score / (bm25_score + BM25_SATURATION_K);
    VECTOR_WEIGHT * vector_score + BM25_WEIGHT * normalized_bm25
}

// ====================== SEARCH ENGINE ======================

/// The reason a query vector cannot share the project's vector space.
enum DimensionConflict {
    /// Chunks exist but no dimension is recorded (rows written before
    /// dimension tracking): the stored space is unknowable, and the write
    /// path refuses it for the same reason.
    UnknownSpace,
    /// A dimension is recorded and the query's width differs from it.
    WidthMismatch { recorded: usize, actual: usize },
}

pub struct RagSearchEngine;

impl RagSearchEngine {
    /// Search for relevant chunks given a natural language query.
    pub async fn search(
        store: Arc<RwLock<RagStore>>,
        project_id: &str,
        query: &str,
        base_url: &str,
        embedding_model: &str,
        top_k: Option<usize>,
        threshold: Option<f32>,
    ) -> RagResult<Vec<SearchResult>> {
        let top_k = top_k.unwrap_or(DEFAULT_TOP_K);
        let threshold = threshold.unwrap_or(DEFAULT_THRESHOLD);

        tracing::debug!(
            "RAG Search: project={}, query='{}', model={}, threshold={}",
            project_id,
            query,
            embedding_model,
            threshold
        );

        // Embed the query via Ollama (no store lock held across this network
        // call).
        let embedder = OllamaEmbedder::new(base_url, embedding_model);
        let mut query_embedding = embedder.embed_query(query).await?;

        // Vector search in SQLite — brief read guard only for the vector
        // lookup; the BM25 rerank below runs on the owned candidate list
        // without holding the lock so the pool slot is released.
        //
        // Also pull corpus-wide lexical (FTS5) candidates under the same
        // guard: pure keyword matches the embedding model ranked below the
        // vector window are rescued into the hybrid pool here (RAG R1).
        let candidates = {
            let s = store.read().await;

            // The query and the stored vectors must come from the same
            // space. Stored vectors always carry the project's recorded
            // dimension — the indexing pipeline aligns the record before it
            // writes, and validates every write against it — so a model
            // that changed its output width under the same name would
            // otherwise produce plausible-looking distances across
            // mismatched spaces and silently degrade every ranking. This
            // mirrors the indexing-side guard (same remedy), and only fires
            // when the index actually holds chunks — an empty or
            // never-indexed project has no space to mismatch. Both search
            // entry points (search and context assembly) route through here.
            match Self::query_dimension_conflict(&s, project_id, &query_embedding).await? {
                // An unknown recorded space cannot be resolved by re-embedding
                // the query — only a re-index can — so fail without the
                // cache-clear retry.
                Some(DimensionConflict::UnknownSpace) => {
                    return Err(Self::dimension_conflict_error(
                        project_id,
                        embedding_model,
                        &DimensionConflict::UnknownSpace,
                    ))
                }
                // The query vector may be a cache entry from before the
                // model's output changed (cache keys carry no dimension).
                // Drop this scope's cached vectors and re-embed once — with
                // the store guard released, since this is a network call —
                // before rejecting, so a rolled-back model whose fresh
                // output matches the recorded dimension still gets served.
                Some(DimensionConflict::WidthMismatch { .. }) => {
                    drop(s);
                    OllamaEmbedder::clear_query_cache_for(base_url, embedding_model);
                    query_embedding = embedder.embed_query(query).await?;

                    let s = store.read().await;
                    match Self::query_dimension_conflict(&s, project_id, &query_embedding).await? {
                        Some(conflict) => {
                            return Err(Self::dimension_conflict_error(
                                project_id,
                                embedding_model,
                                &conflict,
                            ))
                        }
                        None => {
                            Self::gather_candidates(
                                &s,
                                project_id,
                                query,
                                &query_embedding,
                                top_k,
                                threshold,
                            )
                            .await?
                        }
                    }
                }
                None => {
                    Self::gather_candidates(
                        &s,
                        project_id,
                        query,
                        &query_embedding,
                        top_k,
                        threshold,
                    )
                    .await?
                }
            }
        };

        tracing::debug!("RAG Search: found {} vector candidates", candidates.len());

        // If no candidates, return early
        if candidates.is_empty() {
            tracing::info!("RAG Search: no candidates found for query '{}'", query);
            return Ok(vec![]);
        }

        tracing::info!(
            "RAG Search: found {} candidates for query '{}'",
            candidates.len(),
            query
        );

        // BM25 rerank — no store lock held. Score against the *whole project
        // corpus* (not the per-query candidate window) so IDF and length
        // normalization are stable and comparable across queries.
        let corpus_stats = store.read().await.load_corpus_stats(project_id).await?;

        let documents: Vec<(usize, String)> = candidates
            .iter()
            .map(|c| (c.chunk_id as usize, c.content.clone()))
            .collect();

        // Initialize BM25 from corpus statistics.
        let bm25 = BM25::from_corpus(&documents, &corpus_stats);

        // Compute BM25 scores for each candidate.
        let bm25_scores: Vec<f32> = candidates
            .iter()
            .map(|c| {
                let score = bm25.score(query, c.chunk_id as usize);
                if score.is_finite() {
                    score
                } else {
                    tracing::warn!(
                        "RAG Search: non-finite BM25 score ({}) for chunk {}, falling back to 0.0",
                        score,
                        c.chunk_id
                    );
                    0.0
                }
            })
            .collect();

        // Rerank candidates using hybrid scoring (vector + BM25).
        let mut reranked = candidates
            .into_iter()
            .zip(bm25_scores)
            .map(|(mut candidate, bm25_score)| {
                let hybrid = hybrid_score(candidate.score, bm25_score);
                candidate.score = if hybrid.is_finite() {
                    hybrid
                } else {
                    tracing::warn!(
                        "RAG Search: non-finite hybrid score for chunk {}, falling back to 0.0",
                        candidate.chunk_id
                    );
                    0.0
                };
                candidate
            })
            .collect::<Vec<_>>();

        // Sort by hybrid score with deterministic tiebreaker
        reranked.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.chunk_id.cmp(&b.chunk_id))
        });

        // Return top_k results
        Ok(reranked.into_iter().take(top_k).collect())
    }

    /// Returns the conflict that makes the query vector unable to share a
    /// vector space with the project's stored vectors: chunks exist and
    /// either no dimension is recorded for them (unknown legacy space) or
    /// the recorded one differs from the query's width.
    async fn query_dimension_conflict(
        s: &RagStore,
        project_id: &str,
        query_embedding: &[f32],
    ) -> RagResult<Option<DimensionConflict>> {
        let stats = s.get_project_stats(project_id).await?;
        if stats.chunk_count == 0 {
            return Ok(None);
        }
        if stats.embedding_dimension == 0 {
            return Ok(Some(DimensionConflict::UnknownSpace));
        }
        if stats.embedding_dimension != query_embedding.len() {
            return Ok(Some(DimensionConflict::WidthMismatch {
                recorded: stats.embedding_dimension,
                actual: query_embedding.len(),
            }));
        }
        Ok(None)
    }

    /// The user-facing error for a query that cannot share the index's
    /// vector space. Both variants are permanent: retrying cannot change
    /// the recorded space, only a re-index can.
    fn dimension_conflict_error(
        project_id: &str,
        embedding_model: &str,
        conflict: &DimensionConflict,
    ) -> RagError {
        match conflict {
            DimensionConflict::UnknownSpace => RagError::Config(format!(
                "the index of project '{}' was built by an older version and its vector space is unknown; re-index the project to rebuild it with model '{}'",
                project_id, embedding_model
            )),
            DimensionConflict::WidthMismatch { recorded, actual } => RagError::Config(format!(
                "embedding model '{}' produces {}-dimensional query vectors, but the project's index was built with {}-dimensional vectors; re-index the project to rebuild it in the new vector space",
                embedding_model, actual, recorded
            )),
        }
    }

    /// Pull the vector-leg candidates and the corpus-wide lexical rescue
    /// candidates under one read-guard scope.
    async fn gather_candidates(
        s: &RagStore,
        project_id: &str,
        query: &str,
        query_embedding: &[f32],
        top_k: usize,
        threshold: f32,
    ) -> RagResult<Vec<SearchResult>> {
        let mut pool = s
            .search_similar(project_id, query_embedding, top_k * 2, threshold)
            .await?;

        match s.search_lexical(project_id, query, top_k * 2).await {
            Ok(lexical) => {
                for hit in lexical {
                    // Keep the strong vector score on overlap; lexical-only
                    // candidates keep their FTS5 rank-derived score so the
                    // rescue leg is not capped at 0.4·BM25norm (RAG R1).
                    if !pool.iter().any(|c| c.chunk_id == hit.chunk_id) {
                        pool.push(hit);
                    }
                }
            }
            Err(e) => {
                // Lexical leg is additive — vector-only search still works.
                tracing::warn!("RAG Search: lexical candidate lookup failed: {}", e);
            }
        }
        Ok(pool)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lexical_only_candidate_can_exceed_bm25_weight_cap() {
        // A lexical-only rescue candidate keeps its FTS5 rank-derived vector
        // leg (e.g. 0.9 for a strong match) instead of 0.0, so its hybrid
        // score is no longer capped at 0.4·BM25norm.
        let strong = hybrid_score(0.9, 5.0);
        assert!(
            strong > BM25_WEIGHT,
            "rescue leg must exceed the 0.4 cap, got {strong}"
        );
        // A weak lexical match still ranks low.
        let weak = hybrid_score(0.1, 0.2);
        assert!(weak < strong);
    }

    #[test]
    fn hybrid_score_is_bounded_and_monotonic() {
        // Higher vector leg and higher BM25 both raise the hybrid score.
        assert!(hybrid_score(0.8, 3.0) > hybrid_score(0.5, 3.0));
        assert!(hybrid_score(0.5, 3.0) > hybrid_score(0.5, 1.0));
        // Bounded to [0, 1].
        assert!(hybrid_score(0.0, 0.0) >= 0.0);
        assert!(hybrid_score(1.0, 100.0) <= 1.0);
    }
}
