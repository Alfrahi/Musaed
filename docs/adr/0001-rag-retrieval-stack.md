# ADR 0001 — RAG retrieval stack: FTS5, hand-rolled BM25, and per-project corpus statistics

- **Status:** Accepted
- **Date:** 2026-12-18
- **Scope:** `src-tauri/src/rag` (search, bm25, store)

## Context

Hybrid retrieval must combine vector similarity (sqlite-vec) with lexical
retrieval over the same corpus. Four properties shape the design:

1. **Corpus-wide lexical recall.** The vector search window (top-k by
   distance) can rank an exact keyword match below its cut-off. Retrieval
   therefore needs a lexical candidate leg that scans the whole project
   corpus, not just the vector window.
2. **Comparable BM25 scores across queries.** A BM25 rerank is only stable if
   its inputs — inverse document frequency and average document length — are
   computed over the _whole project corpus_. Scoring each query against its
   own candidate window makes IDF and length normalization non-comparable
   between queries.
3. **Multiple projects in one database.** All projects share one SQLite
   file. Corpus statistics that ignore project boundaries would dilute one
   project's IDF and average length with another's documents.
4. **Identifier-aware matching.** Code retrieval must match natural-language
   queries to identifiers: `getUserById` should be findable with "get user by
   id", which requires tokenization that splits camelCase and snake_case into
   sub-tokens for both documents and queries.

Everything runs locally against a single WAL-mode SQLite database, with one
writer connection serialized by an outer read/write lock and a small pool of
reader connections.

## Decision

The lexical leg is three cooperating pieces, each doing the part the others
cannot:

1. **FTS5 external-content index (`chunks_fts`) for lexical candidate
   retrieval.** The index is maintained by triggers on `chunks` and queried
   with OR-combined quoted terms; its `bm25()` rank (more-negative-is-better)
   is mapped into a bounded (0, 1) score. This rescues pure keyword matches
   the embedding model ranked out of the vector window.
2. **A hand-rolled Okapi BM25 reranker (`bm25.rs`)** that scores the merged
   candidate pool with the identifier-aware tokenizer (camelCase/snake_case
   sub-tokens plus full lowercase forms). Document frequency and average
   length come from precomputed corpus statistics, not the candidate window.
3. **Per-project statistics tables (`bm25_doc_freq`, `bm25_doc_len`)**
   storing, per project, the document frequency of each term and the token
   length of each chunk. They are maintained inside the _same transaction_
   as the chunk writes that change the corpus, aggregated per batch and
   applied with multi-row statements capped at 150 tuples each (bounding
   both statement size and the parameter count conservatively below common
   SQLite variable limits). When the tables are missing or inconsistent for
   a project that has chunks — the state schema migrations leave behind, or
   drift such as a length-row/chunk count mismatch or a wiped term table —
   the next load rebuilds them from `chunks` in one write transaction,
   executed on the writer connection like every other write, re-assessed
   under the writer lock so concurrent loads do not repeat a committed
   rebuild. Chunk rows are streamed during the rebuild (memory bounded by
   vocabulary and chunk count, not corpus bytes). Every load assesses the
   statistics against the corpus first and never serves a state it flagged
   as inconsistent: a rebuild that fails to converge is an explicit error.
   Statistics aggregation on both the insert and removal paths polls the
   abort callback every 100 chunks, and the insert path polls once more
   before the per-file unit returns for commit, so a cancelled indexing run
   rolls back rather than committing partially processed statistics.

## Alternatives considered

- **FTS5 `bm25()` as the only lexical scorer.** Rejected for the rerank leg:
  the default FTS5 tokenizer does not perform the identifier sub-token
  splitting the query path relies on; the FTS5 table spans all projects, so
  its IDF is corpus-global rather than per-project; and the rank is only
  defined for `MATCH` results, not for an arbitrary merged candidate pool.
  It remains in use for candidate retrieval, where none of these constraints
  apply.
- **Single-stack retrieval (FTS5 only, or vector only).** Each leg has a
  recall mode the other lacks: exact keyword matches that embeddings rank
  poorly, and semantic matches no keyword query surfaces. The 0.6/0.4
  vector/BM25 weighting with a saturating normalization
  (`score / (score + k)`) keeps the legs comparable and bounded.
- **Computing statistics per query from `chunks`** (no statistics tables).
  This would re-tokenize the whole corpus on every search — O(corpus) work
  per query instead of O(batch) per indexed file.
- **Maintaining statistics from SQL triggers.** Would require duplicating the
  Rust tokenizer in SQL or shipping a custom SQLite tokenizer. Maintaining
  the tables in Rust inside the existing write transaction keeps one
  tokenizer and one atomicity boundary.

## Consequences

- Rankings are stable and comparable across queries: IDF and average length
  are whole-corpus and per-project by construction.
- Write amplification per indexed file scales with statement slices, not
  with the number of unique terms per chunk; the per-file transaction still
  guarantees statistics can never drift from `chunks` (a failure rolls the
  chunk writes and the statistics back together).
- The rebuild cost is paid lazily, only for a project whose statistics are
  missing or inconsistent, and holds the writer slot for one O(corpus)
  tokenize-and-write pass on that first load; subsequent loads are read-only
  pool reads. Under the services layer's read/write lock a search already
  excludes indexing, so the writer-slot hold adds no cross-feature
  contention beyond the rebuild cost itself — a one-time latency spike on
  the first search after a migration or drift event. Priming the tables at
  indexing time (which already owns the writer) remains a possible future
  refinement if that spike ever needs to move off the query path.
- Drift detection is structural, not a full content reconciliation:
  length-row/chunk count mismatches, length rows pointing at missing chunks
  (count equality plus no orphans implies exact chunk-id set equality),
  non-positive or over-corpus term frequencies, wiped term tables, negative
  token lengths, and orphaned statistics on empty projects all trigger the
  rebuild. Per-term values are not recomputed from chunk text on every load
  — the rebuild itself is that reconciliation once a signature fires. One
  residual is accepted deliberately: a _partial_ term-table loss (some
  frequency rows deleted while others survive with plausible counts) is not
  detectable without persisted per-project term totals to compare against
  (additional state that could itself drift) or re-tokenizing the corpus on
  every load (O(corpus) per search). All application write paths maintain
  the tables transactionally, so this residual requires out-of-band database
  modification; clearing the tables to force a full rebuild is the remedy.
- The tokenizer must stay shared between indexing, statistics maintenance,
  and query scoring (single `tokenize` function); divergent tokenization on
  any side would silently skew document frequencies.
- The vector leg's candidate window is scoped per project the same way the
  lexical statistics are: `vec_chunks.project_id` is a vec0 `PARTITION KEY`
  (migration v7 rebuilt the table; fresh databases are created partitioned),
  so sqlite-vec computes the top-k window per partition and the query's
  `project_id` constraint is pushed into the KNN scan. Before the key
  existed, the window was cut across the shared table — another project's
  vectors could crowd a queried project's best matches out of the top-k
  result set. Scoping both legs at the storage layer keeps hybrid ranking
  consistent: a project's candidates are always that project's corpus, under
  either scoring path.

## Migration and rollback considerations

Schema migrations create the statistics tables empty; the lazy rebuild
backfills them from `chunks` on first load, so upgraded databases converge
without a SQL-side tokenizer. The tables hold no data that is not derivable
from `chunks`: either or both can be dropped and are regenerated on the next
load — dropping only the length table trips the count-mismatch trigger,
dropping only the term table trips the wiped-terms trigger, and dropping
both is the migration case. Orphaned rows on an empty project are cleared by
the same rebuild. Reverting the retrieval design itself would mean
removing the rerank leg and the statistics tables; the FTS5 index and vector
index are independent of it.
