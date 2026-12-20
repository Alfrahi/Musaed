//! Per-project BM25 statistics persistence.
//!
//! Hybrid search must score candidates against the *whole project corpus*,
//! not the per-query candidate window, or IDF and length normalization become
//! non-comparable across queries. These tables store the per-project
//! document frequency and average length, maintained transactionally on every
//! chunk insert/delete, batched into multi-row statements to bound write
//! amplification on large files, and lazily rebuilt when missing or
//! inconsistent (which also backfills the stats-table migrations without
//! SQL-side tokenization).

use crate::rag::bm25::{tokenize, CorpusStats};
use crate::rag::error::RagResult;
use rusqlite::params;
use std::collections::{BTreeMap, HashMap};

/// Upper bound on tuples bound per generated multi-row statement. At three
/// bound parameters per tuple a full batch binds 300 parameters — headroom
/// below `SQLITE_MAX_VARIABLE_NUMBER` even on custom builds configured
/// below the historical 999 default (some embedded builds use 500).
/// The cap also bounds statement size no matter how many chunks or unique
/// terms one file contributes.
const MAX_TUPLES_PER_STATEMENT: usize = 100;

/// One chunk's statistics contribution: project id, chunk id, and the
/// content whose terms are counted.
type ChunkStatsEntry<'a> = (&'a str, i64, &'a str);

/// Per-chunk `(chunk_id, token length)` rows to write into `bm25_doc_len`.
type DocLenRows = Vec<(i64, i64)>;

/// Per-term document-frequency deltas to apply to `bm25_doc_freq` in one
/// batch (positive on add, negative on remove).
type TermDeltas = Vec<(String, i64)>;

/// Group batch entries by project so each project's rows are written with
/// its own scoped statements. Ordered by project id for a deterministic
/// statement stream. Entries are deduplicated by chunk id per project:
/// statistics maintenance is idempotent per chunk, so a chunk repeated in
/// one batch contributes exactly once — a duplicate can neither
/// double-count document frequencies nor trip the length-row primary key.
/// The first entry for a chunk id wins.
fn group_entries_by_project<'a>(
    entries: &[ChunkStatsEntry<'a>],
) -> BTreeMap<&'a str, Vec<(i64, &'a str)>> {
    let mut groups: BTreeMap<&'a str, Vec<(i64, &'a str)>> = BTreeMap::new();
    let mut seen: std::collections::HashSet<(&'a str, i64)> = std::collections::HashSet::new();
    for &(project_id, chunk_id, content) in entries {
        if seen.insert((project_id, chunk_id)) {
            groups
                .entry(project_id)
                .or_default()
                .push((chunk_id, content));
        }
    }
    groups
}

/// Accumulator for batch corpus statistics: per-chunk token lengths and
/// per-term presence counts. Chunks are pushed one at a time so large
/// corpora stream through without buffering their text; memory is bounded
/// by the vocabulary and the chunk count, not the corpus bytes.
#[derive(Default)]
struct BatchTermStats {
    lens: DocLenRows,
    per_term: HashMap<String, i64>,
}

impl BatchTermStats {
    /// Tokenize one chunk and fold it into the accumulator: its token length
    /// is recorded, and each distinct term's presence count rises by exactly
    /// 1 regardless of how often it repeats inside the chunk — BM25 document
    /// frequency counts documents, not occurrences.
    fn push(&mut self, chunk_id: i64, content: &str) {
        let terms = tokenize(content);
        self.lens.push((chunk_id, terms.len() as i64));
        let mut seen: HashMap<&str, ()> = HashMap::new();
        for term in &terms {
            if seen.insert(term.as_str(), ()).is_none() {
                *self.per_term.entry(term.clone()).or_insert(0) += 1;
            }
        }
    }

    fn into_parts(self) -> (DocLenRows, TermDeltas) {
        // Sorted so a given corpus produces a deterministic statement
        // stream; the upsert itself is order-independent.
        let mut deltas: TermDeltas = self.per_term.into_iter().collect();
        deltas.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        (self.lens, deltas)
    }
}

/// Aggregate a slice of chunks in one pass, polling `check_cancelled` every
/// 100 chunks so tokenizing a large batch honours the same abort cadence as
/// the chunk insert loop. The returned deltas hold the slice's unique terms
/// in memory (one file's vocabulary) — deliberate: the statement cap bounds
/// statements, not memory, and whole-batch aggregation is what makes each
/// term's delta exact in a single upsert.
fn chunk_lengths_and_term_deltas(
    chunks: &[(i64, &str)],
    check_cancelled: &(dyn Fn() -> RagResult<()> + Send + Sync),
) -> RagResult<(DocLenRows, TermDeltas)> {
    let mut stats = BatchTermStats::default();
    for (i, (chunk_id, content)) in chunks.iter().enumerate() {
        if i % 100 == 0 {
            check_cancelled()?;
        }
        stats.push(*chunk_id, content);
    }
    Ok(stats.into_parts())
}

/// Build the `(?1,?2,…),(?n,…)` values list for a multi-row statement of
/// `rows` tuples with `params_per_row` bound parameters each.
fn multi_row_values(rows: usize, params_per_row: usize) -> String {
    (0..rows)
        .map(|i| {
            let base = i * params_per_row;
            let placeholders: Vec<String> = (1..=params_per_row)
                .map(|p| format!("?{}", base + p))
                .collect();
            format!("({})", placeholders.join(","))
        })
        .collect::<Vec<_>>()
        .join(",")
}

/// Write one document-length row per chunk using multi-row inserts.
fn insert_doc_len_rows(
    tx: &rusqlite::Transaction<'_>,
    project_id: &str,
    lens: &[(i64, i64)],
) -> RagResult<()> {
    for batch in lens.chunks(MAX_TUPLES_PER_STATEMENT) {
        let sql = format!(
            "INSERT INTO bm25_doc_len (project_id, chunk_id, len) VALUES {}",
            multi_row_values(batch.len(), 3)
        );
        let mut batch_params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(batch.len() * 3);
        for (chunk_id, len) in batch {
            batch_params.push(&project_id);
            batch_params.push(chunk_id);
            batch_params.push(len);
        }
        tx.execute(&sql, rusqlite::params_from_iter(batch_params))?;
    }
    Ok(())
}

/// Apply per-term document-frequency deltas using multi-row upserts.
///
/// Positive deltas apply chunks being added; negative deltas apply chunks
/// being removed (a term absent from the table can transiently receive a
/// negative row, which the removal path's non-positive-count cleanup
/// deletes). On conflict the stored count is adjusted by the delta, so the
/// written rows match per-chunk maintenance while using one statement per
/// [`MAX_TUPLES_PER_STATEMENT`] terms instead of one per term.
fn upsert_doc_freq_deltas(
    tx: &rusqlite::Transaction<'_>,
    project_id: &str,
    deltas: &[(String, i64)],
) -> RagResult<()> {
    for batch in deltas.chunks(MAX_TUPLES_PER_STATEMENT) {
        let sql = format!(
            "INSERT INTO bm25_doc_freq (project_id, term, doc_count) VALUES {} \
             ON CONFLICT(project_id, term) DO UPDATE SET doc_count = doc_count + excluded.doc_count",
            multi_row_values(batch.len(), 3)
        );
        let mut batch_params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(batch.len() * 3);
        for (term, delta) in batch {
            batch_params.push(&project_id);
            batch_params.push(term);
            batch_params.push(delta);
        }
        tx.execute(&sql, rusqlite::params_from_iter(batch_params))?;
    }
    Ok(())
}

/// Delete the document-length rows of the given chunk ids using multi-row
/// statements (project id + ids bound per statement).
fn delete_doc_len_rows(
    tx: &rusqlite::Transaction<'_>,
    project_id: &str,
    chunk_ids: &[i64],
) -> RagResult<()> {
    for batch in chunk_ids.chunks(MAX_TUPLES_PER_STATEMENT) {
        let placeholders: Vec<String> = (0..batch.len()).map(|i| format!("?{}", i + 2)).collect();
        let sql = format!(
            "DELETE FROM bm25_doc_len WHERE project_id = ?1 AND chunk_id IN ({})",
            placeholders.join(",")
        );
        let mut batch_params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(batch.len() + 1);
        batch_params.push(&project_id);
        for chunk_id in batch {
            batch_params.push(chunk_id);
        }
        tx.execute(&sql, rusqlite::params_from_iter(batch_params))?;
    }
    Ok(())
}

/// Drop term rows whose document count fell to zero or below, scoped to the
/// terms the current batch touched. Scoping keeps the cost proportional to
/// the batch's vocabulary (primary-key lookups) instead of scanning the
/// project's whole term table, and leaves unrelated rows — including any
/// pre-existing non-positive ones — visible to the drift checks.
fn delete_nonpositive_doc_freq(
    tx: &rusqlite::Transaction<'_>,
    project_id: &str,
    terms: &[String],
) -> RagResult<()> {
    for batch in terms.chunks(MAX_TUPLES_PER_STATEMENT) {
        let placeholders: Vec<String> = (0..batch.len()).map(|i| format!("?{}", i + 2)).collect();
        let sql = format!(
            "DELETE FROM bm25_doc_freq \
             WHERE project_id = ?1 AND doc_count <= 0 AND term IN ({})",
            placeholders.join(",")
        );
        let mut batch_params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(batch.len() + 1);
        batch_params.push(&project_id);
        for term in batch {
            batch_params.push(term);
        }
        tx.execute(&sql, rusqlite::params_from_iter(batch_params))?;
    }
    Ok(())
}

/// Add a batch of chunks to the corpus statistics for their projects.
///
/// Batches the writes instead of issuing one statement per unique term per
/// chunk: document lengths land in multi-row inserts and the per-term
/// document-frequency deltas are aggregated across the whole batch before
/// multi-row upserts apply them, so the statement count scales with batch
/// slices rather than unique terms. The resulting rows are identical to
/// per-chunk maintenance.
///
/// Must be called inside the same transaction as the chunk inserts so a
/// crash or failure cannot leave stats out of sync with `chunks`.
/// `check_cancelled` is polled every 100 chunks during aggregation, matching
/// the insert loop's abort cadence; a cancellation error aborts the whole
/// per-file unit like any other failure.
pub(super) fn add_chunks_stats(
    tx: &rusqlite::Transaction<'_>,
    entries: &[ChunkStatsEntry<'_>],
    check_cancelled: &(dyn Fn() -> RagResult<()> + Send + Sync),
) -> RagResult<()> {
    for (project_id, chunks) in group_entries_by_project(entries) {
        let (lens, deltas) = chunk_lengths_and_term_deltas(&chunks, check_cancelled)?;
        insert_doc_len_rows(tx, project_id, &lens)?;
        upsert_doc_freq_deltas(tx, project_id, &deltas)?;
    }
    Ok(())
}

/// Remove a batch of chunks from the corpus statistics for their projects.
///
/// Mirrors [`add_chunks_stats`] with batched statements: document-length rows
/// are deleted with multi-row id lists, and the per-term decrements are
/// aggregated across the batch (a term present in N removed chunks
/// decrements by exactly N) before multi-row upserts with negative deltas
/// apply them. A term missing from the table transiently receives a negative
/// row; a cleanup scoped to the batch's own terms then drops the counts that
/// fell to zero or below, matching the end state of the per-term
/// decrement-and-delete it replaces.
///
/// Must be called inside the same transaction as the chunk delete.
/// `check_cancelled` is polled every 100 chunks during aggregation, matching
/// the add path's abort cadence; a cancellation error aborts the whole unit
/// like any other failure.
pub(super) fn remove_chunks_stats(
    tx: &rusqlite::Transaction<'_>,
    entries: &[ChunkStatsEntry<'_>],
    check_cancelled: &(dyn Fn() -> RagResult<()> + Send + Sync),
) -> RagResult<()> {
    for (project_id, chunks) in group_entries_by_project(entries) {
        let chunk_ids: Vec<i64> = chunks.iter().map(|(chunk_id, _)| *chunk_id).collect();
        delete_doc_len_rows(tx, project_id, &chunk_ids)?;

        // Decrement by one per chunk containing the term — the mirror of the
        // add-side presence aggregation. Token lengths are computed but not
        // needed on this side.
        let (_, deltas) = chunk_lengths_and_term_deltas(&chunks, check_cancelled)?;
        let negative_deltas: Vec<(String, i64)> =
            deltas.into_iter().map(|(term, n)| (term, -n)).collect();
        upsert_doc_freq_deltas(tx, project_id, &negative_deltas)?;

        // Drop terms that no longer occur in any document of this project,
        // touching only the terms this batch decremented.
        let touched_terms: Vec<String> =
            negative_deltas.into_iter().map(|(term, _)| term).collect();
        delete_nonpositive_doc_freq(tx, project_id, &touched_terms)?;
    }
    Ok(())
}

/// Remove all corpus statistics for a project.
///
/// Must be called inside the same transaction that deletes the project's
/// chunks (project deletion or embedding-model reset).
pub(super) fn clear_project_stats(tx: &rusqlite::Transaction, project_id: &str) -> RagResult<()> {
    tx.execute(
        "DELETE FROM bm25_doc_len WHERE project_id = ?1",
        params![project_id],
    )?;
    tx.execute(
        "DELETE FROM bm25_doc_freq WHERE project_id = ?1",
        params![project_id],
    )?;
    Ok(())
}

/// Outcome of assessing a project's corpus statistics against its chunks.
pub(super) enum CorpusAssessment {
    /// The statistics are consistent with the corpus and can be served.
    Fresh(CorpusStats),
    /// The statistics are missing, orphaned, or inconsistent with the
    /// corpus and must be rebuilt before they can be served.
    NeedsRebuild,
}

/// Assess a project's corpus statistics in one pass, returning them when
/// they are consistent with `chunks` and flagging them for rebuild
/// otherwise. Detection covers these drift signatures, in check order:
///
/// 1. Orphaned statistics on an empty project (no chunks but leftover
///    rows): serving them would leak stale terms into a fresh corpus, so
///    the rebuild (which clears the project's rows) must run first.
/// 2. `bm25_doc_len` row count differs from the chunk count — every chunk
///    owns exactly one length row.
/// 3. A length row references a chunk that does not exist in the project
///    (same-count wrong-id drift). Count equality plus no orphaned rows
///    implies exact chunk-id set equality — length-row chunk ids are unique
///    per primary key — so no reverse anti-join is needed.
/// 4. Any non-positive document frequency (would be dropped by the read
///    filter and silently skew IDF), or a term frequency above the chunk
///    count (a term cannot appear in more chunks than exist; such a value
///    can even invert IDF).
/// 5. No positive document frequencies although at least one chunk has
///    tokens — a wiped or zeroed term table. When every chunk is empty the
///    term table is legitimately empty.
/// 6. A negative token length (zero is legitimate for empty chunks;
///    negative is corruption and would skew the average).
///
/// This is a structural reconciliation, not a full content one: per-term
/// values are not recomputed from chunk text on every load — the rebuild
/// itself is that reconciliation once a signature fires. In particular, a
/// PARTIAL term-table loss (some frequency rows deleted while others
/// survive with plausible counts) is not detectable without either stored
/// per-project term totals to compare against (more persisted state to keep
/// consistent) or re-tokenizing the corpus on every load (O(corpus) per
/// search); both are deliberately out of scope. All application write paths
/// maintain the tables transactionally, so this residual requires
/// out-of-band database modification; clearing the tables to force a full
/// rebuild remains the remedy.
pub(super) fn assess_corpus_stats(
    conn: &rusqlite::Connection,
    project_id: &str,
) -> RagResult<CorpusAssessment> {
    let doc_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM chunks WHERE project_id = ?1",
        params![project_id],
        |row| row.get(0),
    )?;

    if doc_count == 0 {
        let has_orphans: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM bm25_doc_len WHERE project_id = ?1) \
             OR EXISTS(SELECT 1 FROM bm25_doc_freq WHERE project_id = ?1)",
            params![project_id],
            |row| row.get(0),
        )?;
        return Ok(if has_orphans {
            CorpusAssessment::NeedsRebuild
        } else {
            CorpusAssessment::Fresh(CorpusStats::default())
        });
    }

    let stats_rows: i64 = conn.query_row(
        "SELECT COUNT(*) FROM bm25_doc_len WHERE project_id = ?1",
        params![project_id],
        |row| row.get(0),
    )?;
    if stats_rows != doc_count {
        return Ok(CorpusAssessment::NeedsRebuild);
    }

    let has_orphan_length_rows: bool = conn.query_row(
        "SELECT EXISTS(\
             SELECT 1 FROM bm25_doc_len l \
             LEFT JOIN chunks c ON c.id = l.chunk_id AND c.project_id = l.project_id \
             WHERE l.project_id = ?1 AND c.id IS NULL)",
        params![project_id],
        |row| row.get(0),
    )?;
    if has_orphan_length_rows {
        return Ok(CorpusAssessment::NeedsRebuild);
    }

    // One pass over the term table builds the frequency map and checks its
    // invariants at the same time.
    let mut doc_freq: HashMap<String, usize> = HashMap::new();
    let mut has_nonpositive = false;
    let mut max_doc_count: i64 = 0;
    {
        let mut stmt =
            conn.prepare("SELECT term, doc_count FROM bm25_doc_freq WHERE project_id = ?1")?;
        let rows = stmt.query_map(params![project_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?;
        for row in rows {
            let (term, n) = row?;
            if n <= 0 {
                has_nonpositive = true;
                continue;
            }
            max_doc_count = max_doc_count.max(n);
            doc_freq.insert(term, n as usize);
        }
    }
    if has_nonpositive || max_doc_count > doc_count {
        return Ok(CorpusAssessment::NeedsRebuild);
    }

    // A negative token length is not a legitimate value (zero-length chunks
    // are fine, negative is corruption) and would skew the average — fold
    // the check into the same scan that computes the average.
    let (total_len, min_len): (i64, i64) = conn.query_row(
        "SELECT COALESCE(SUM(len), 0), COALESCE(MIN(len), 0) FROM bm25_doc_len WHERE project_id = ?1",
        params![project_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if min_len < 0 {
        return Ok(CorpusAssessment::NeedsRebuild);
    }

    if doc_freq.is_empty() {
        let has_tokenized_chunk: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM bm25_doc_len WHERE project_id = ?1 AND len > 0)",
            params![project_id],
            |row| row.get(0),
        )?;
        if has_tokenized_chunk {
            return Ok(CorpusAssessment::NeedsRebuild);
        }
    }

    Ok(CorpusAssessment::Fresh(CorpusStats {
        doc_freq,
        doc_count: doc_count as usize,
        avg_doc_len: total_len as f32 / doc_count as f32,
    }))
}

/// Rebuild the corpus statistics for a single project from the `chunks`
/// table, replacing the project's rows atomically in a write transaction.
/// Deletes are scoped to this project so other projects' stats are
/// preserved. Chunk rows are streamed and folded into the accumulator one
/// at a time — memory stays bounded by vocabulary and chunk count, not
/// corpus bytes — and the read runs on the same transaction as the writes,
/// so the rebuilt statistics describe exactly the chunk snapshot they
/// replace.
pub(super) fn rebuild_project_stats(
    conn: &rusqlite::Connection,
    project_id: &str,
) -> RagResult<()> {
    let tx = conn.unchecked_transaction()?;

    let mut stats = BatchTermStats::default();
    {
        let mut stmt = tx.prepare("SELECT id, content FROM chunks WHERE project_id = ?1")?;
        let rows = stmt.query_map(params![project_id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (chunk_id, content) = row?;
            stats.push(chunk_id, &content);
        }
    }
    let (lens, deltas) = stats.into_parts();

    // The stats tables are populated atomically; the upserts land exact
    // counts (the project's rows were just cleared, so each delta is the
    // final count).
    tx.execute(
        "DELETE FROM bm25_doc_len WHERE project_id = ?1",
        params![project_id],
    )?;
    tx.execute(
        "DELETE FROM bm25_doc_freq WHERE project_id = ?1",
        params![project_id],
    )?;
    insert_doc_len_rows(&tx, project_id, &lens)?;
    upsert_doc_freq_deltas(&tx, project_id, &deltas)?;
    tx.commit()?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rag::store::connection::{SCHEMA_SQL_CORE, SCHEMA_VEC_SQL};

    fn test_conn() -> rusqlite::Connection {
        // The schema includes the sqlite-vec virtual table, so the extension
        // must be registered before the connection opens (auto-extension
        // dispatch runs at open time); registration is idempotent.
        super::super::connection::load_vec_extension().unwrap();
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA_SQL_CORE).unwrap();
        conn.execute_batch(SCHEMA_VEC_SQL).unwrap();
        conn
    }

    fn doc_freq_rows(conn: &rusqlite::Connection, project: &str) -> Vec<(String, i64)> {
        let mut stmt = conn
            .prepare(
                "SELECT term, doc_count FROM bm25_doc_freq WHERE project_id = ?1 ORDER BY term",
            )
            .unwrap();
        stmt.query_map(params![project], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    }

    fn doc_len_rows(conn: &rusqlite::Connection, project: &str) -> Vec<(i64, i64)> {
        let mut stmt = conn
            .prepare(
                "SELECT chunk_id, len FROM bm25_doc_len WHERE project_id = ?1 ORDER BY chunk_id",
            )
            .unwrap();
        stmt.query_map(params![project], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    }

    /// Insert a project, a file row, and the given chunk contents so the
    /// foreign keys of the `chunks` rows resolve.
    fn seed_chunks(conn: &rusqlite::Connection, project: &str, file_id: i64, contents: &[&str]) {
        conn.execute(
            "INSERT INTO projects (id, name, path, embedding_model, created_at, updated_at) \
             VALUES (?1, 'P', '/p', 'm', 't', 't')",
            params![project],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO files (id, project_id, relative_path, file_hash, file_size, modified_at) \
             VALUES (?1, ?2, 'f.rs', 'h', 1, 't')",
            params![file_id, project],
        )
        .unwrap();
        for (i, content) in contents.iter().enumerate() {
            conn.execute(
                "INSERT INTO chunks (project_id, file_id, chunk_index, content) \
                 VALUES (?1, ?2, ?3, ?4)",
                params![project, file_id, i as i64, *content],
            )
            .unwrap();
        }
    }

    fn needs_rebuild(conn: &rusqlite::Connection, project: &str) -> bool {
        matches!(
            assess_corpus_stats(conn, project).unwrap(),
            CorpusAssessment::NeedsRebuild
        )
    }

    fn fresh_stats(conn: &rusqlite::Connection, project: &str) -> CorpusStats {
        match assess_corpus_stats(conn, project).unwrap() {
            CorpusAssessment::Fresh(stats) => stats,
            CorpusAssessment::NeedsRebuild => panic!("expected fresh statistics for {project}"),
        }
    }

    #[test]
    fn batched_add_and_remove_round_trip_exact_counts() {
        let conn = test_conn();

        // Add two chunks in one batch. Lengths come from the tokenizer
        // ("alpha beta alpha" → 3 tokens); document frequency counts chunks,
        // so the repeated "alpha" inside chunk 1 still counts once.
        let tx = conn.unchecked_transaction().unwrap();
        add_chunks_stats(
            &tx,
            &[("p", 1, "alpha beta alpha"), ("p", 2, "alpha gamma")],
            &|| Ok(()),
        )
        .unwrap();
        assert_eq!(doc_len_rows(&tx, "p"), vec![(1, 3), (2, 2)]);
        assert_eq!(
            doc_freq_rows(&tx, "p"),
            vec![
                ("alpha".to_string(), 2),
                ("beta".to_string(), 1),
                ("gamma".to_string(), 1)
            ]
        );
        tx.commit().unwrap();

        // Removing chunk 1 in one batch decrements the shared term by exactly
        // its presence count and drops the term only chunk 1 carried.
        let tx = conn.unchecked_transaction().unwrap();
        remove_chunks_stats(&tx, &[("p", 1, "alpha beta alpha")], &|| Ok(())).unwrap();
        assert_eq!(doc_len_rows(&tx, "p"), vec![(2, 2)]);
        assert_eq!(
            doc_freq_rows(&tx, "p"),
            vec![("alpha".to_string(), 1), ("gamma".to_string(), 1)]
        );
        tx.commit().unwrap();
    }

    #[test]
    fn removing_unknown_terms_leaves_no_residual_rows() {
        // A removal naming terms the tables never saw must not plant negative
        // counts: the decrement rides the same upsert, and the non-positive
        // cleanup removes any row it transiently created.
        let conn = test_conn();
        let tx = conn.unchecked_transaction().unwrap();
        add_chunks_stats(&tx, &[("p", 1, "alpha")], &|| Ok(())).unwrap();
        remove_chunks_stats(&tx, &[("p", 99, "omega delta")], &|| Ok(())).unwrap();
        assert_eq!(doc_freq_rows(&tx, "p"), vec![("alpha".to_string(), 1)]);
        assert_eq!(doc_len_rows(&tx, "p"), vec![(1, 1)]);
        tx.commit().unwrap();
    }

    #[test]
    fn mixed_project_batches_stay_isolated() {
        let conn = test_conn();
        let tx = conn.unchecked_transaction().unwrap();
        add_chunks_stats(
            &tx,
            &[
                ("pa", 1, "alpha"),
                ("pb", 2, "beta"),
                ("pa", 3, "alpha gamma"),
            ],
            &|| Ok(()),
        )
        .unwrap();
        assert_eq!(
            doc_freq_rows(&tx, "pa"),
            vec![("alpha".to_string(), 2), ("gamma".to_string(), 1)]
        );
        assert_eq!(doc_freq_rows(&tx, "pb"), vec![("beta".to_string(), 1)]);
        tx.commit().unwrap();
    }

    #[test]
    fn rebuild_restores_exact_counts_and_scopes_deletes_to_the_project() {
        let conn = test_conn();
        seed_chunks(&conn, "p", 1, &["alpha beta", "alpha gamma", "delta"]);

        rebuild_project_stats(&conn, "p").unwrap();
        assert_eq!(
            doc_freq_rows(&conn, "p"),
            vec![
                ("alpha".to_string(), 2),
                ("beta".to_string(), 1),
                ("delta".to_string(), 1),
                ("gamma".to_string(), 1)
            ]
        );
        let stats = fresh_stats(&conn, "p");
        assert_eq!(stats.doc_count, 3);
        assert!((stats.avg_doc_len - 5.0 / 3.0).abs() < 1e-6);

        // A rebuild must not touch other projects' rows.
        conn.execute(
            "INSERT INTO bm25_doc_freq (project_id, term, doc_count) VALUES ('q', 'keep', 7)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO bm25_doc_len (project_id, chunk_id, len) VALUES ('q', 50, 4)",
            [],
        )
        .unwrap();
        rebuild_project_stats(&conn, "p").unwrap();
        assert_eq!(doc_freq_rows(&conn, "q"), vec![("keep".to_string(), 7)]);
        assert_eq!(doc_len_rows(&conn, "q"), vec![(50, 4)]);
    }

    #[test]
    fn rebuild_needed_only_when_chunks_exist_without_stats() {
        let conn = test_conn();

        // No chunks and no statistics — nothing to rebuild.
        assert!(!needs_rebuild(&conn, "p"));

        // Chunks without statistics rows — rebuild needed.
        seed_chunks(&conn, "p", 1, &["alpha"]);
        assert!(needs_rebuild(&conn, "p"));

        // Fully populated statistics — no rebuild.
        conn.execute(
            "INSERT INTO bm25_doc_len (project_id, chunk_id, len) VALUES ('p', 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO bm25_doc_freq (project_id, term, doc_count) VALUES ('p', 'alpha', 1)",
            [],
        )
        .unwrap();
        assert!(!needs_rebuild(&conn, "p"));

        // All chunks gone but a stale term row left behind: the orphaned
        // statistics must be rebuilt (cleared) so a later fresh corpus does
        // not inherit them.
        conn.execute("DELETE FROM chunks", []).unwrap();
        conn.execute("DELETE FROM bm25_doc_len", []).unwrap();
        assert!(needs_rebuild(&conn, "p"));

        // Rebuilding clears the orphans; the empty project then assesses as
        // fresh default statistics.
        rebuild_project_stats(&conn, "p").unwrap();
        assert!(!needs_rebuild(&conn, "p"));
        let stats = fresh_stats(&conn, "p");
        assert!(stats.doc_freq.is_empty());
        assert_eq!(stats.doc_count, 0);
        assert_eq!(stats.avg_doc_len, 0.0);
        assert_eq!(doc_freq_rows(&conn, "p"), Vec::<(String, i64)>::new());
        assert_eq!(doc_len_rows(&conn, "p"), Vec::<(i64, i64)>::new());
    }

    #[test]
    fn rebuild_trigger_detects_partial_and_stale_length_rows() {
        let conn = test_conn();
        seed_chunks(&conn, "p", 1, &["alpha beta", "gamma"]);

        // Partial length rows: one row per chunk is required, two chunks
        // have only one — a rebuild must fire even though the table is
        // non-empty.
        conn.execute(
            "INSERT INTO bm25_doc_len (project_id, chunk_id, len) VALUES ('p', 1, 2)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO bm25_doc_freq (project_id, term, doc_count) VALUES ('p', 'alpha', 1)",
            [],
        )
        .unwrap();
        assert!(needs_rebuild(&conn, "p"));

        // Complete length rows plus a stale extra row from a deleted chunk
        // also mismatch the chunk count.
        conn.execute(
            "INSERT INTO bm25_doc_len (project_id, chunk_id, len) VALUES ('p', 2, 1), ('p', 99, 1)",
            [],
        )
        .unwrap();
        assert!(needs_rebuild(&conn, "p"));

        // Removing the stale row restores a consistent signature: counts
        // match and the term table is populated.
        conn.execute("DELETE FROM bm25_doc_len WHERE chunk_id = 99", [])
            .unwrap();
        assert!(!needs_rebuild(&conn, "p"));
    }

    #[test]
    fn rebuild_trigger_detects_same_count_wrong_chunk_ids() {
        let conn = test_conn();
        seed_chunks(&conn, "p", 1, &["alpha beta", "gamma"]);

        // One valid row missing, one stale row present: the counts match
        // (2 rows, 2 chunks) but chunk 2 has no length row and chunk 99 does
        // not exist — the anti-join must catch what the count cannot.
        conn.execute_batch(
            "INSERT INTO bm25_doc_len (project_id, chunk_id, len) VALUES ('p', 1, 2), ('p', 99, 5);
             INSERT INTO bm25_doc_freq (project_id, term, doc_count) VALUES ('p', 'alpha', 1);",
        )
        .unwrap();
        assert!(needs_rebuild(&conn, "p"));

        // Correcting the stale row to point at the real chunk restores a
        // consistent signature.
        conn.execute("DELETE FROM bm25_doc_len WHERE chunk_id = 99", [])
            .unwrap();
        conn.execute(
            "INSERT INTO bm25_doc_len (project_id, chunk_id, len) VALUES ('p', 2, 1)",
            [],
        )
        .unwrap();
        assert!(!needs_rebuild(&conn, "p"));
        assert_eq!(fresh_stats(&conn, "p").avg_doc_len, 1.5);
    }

    #[test]
    fn rebuild_trigger_detects_wiped_term_table_only_when_chunks_have_tokens() {
        let conn = test_conn();
        seed_chunks(&conn, "p", 1, &["alpha"]);
        conn.execute(
            "INSERT INTO bm25_doc_len (project_id, chunk_id, len) VALUES ('p', 1, 1)",
            [],
        )
        .unwrap();

        // Length rows complete but the term table is empty while a chunk
        // carries tokens — serving this would degrade scoring to uniform
        // IDF, so a rebuild must fire.
        assert!(needs_rebuild(&conn, "p"));

        // Once the term table is populated the signature is consistent.
        conn.execute(
            "INSERT INTO bm25_doc_freq (project_id, term, doc_count) VALUES ('p', 'alpha', 1)",
            [],
        )
        .unwrap();
        assert!(!needs_rebuild(&conn, "p"));

        // A corpus whose chunks are all empty legitimately has no terms:
        // no rebuild, and no rebuild loop on every load.
        let conn = test_conn();
        seed_chunks(&conn, "p", 1, &["", "   "]);
        conn.execute_batch(
            "INSERT INTO bm25_doc_len (project_id, chunk_id, len) VALUES ('p', 1, 0), ('p', 2, 0);",
        )
        .unwrap();
        assert!(!needs_rebuild(&conn, "p"));
    }

    #[test]
    fn rebuild_trigger_detects_nonpositive_and_overcount_frequencies() {
        let conn = test_conn();
        seed_chunks(&conn, "p", 1, &["alpha"]);
        conn.execute(
            "INSERT INTO bm25_doc_len (project_id, chunk_id, len) VALUES ('p', 1, 1)",
            [],
        )
        .unwrap();

        // Only zero/negative frequency rows: they would be dropped by the
        // read filter and served as an empty term table, so they must not
        // count as "terms present" — a rebuild must fire.
        conn.execute_batch(
            "INSERT INTO bm25_doc_freq (project_id, term, doc_count) VALUES
                ('p', 'alpha', 0), ('p', 'beta', -2);",
        )
        .unwrap();
        assert!(needs_rebuild(&conn, "p"));

        // A frequency above the chunk count is impossible for well-formed
        // statistics and can invert IDF — also a rebuild trigger, even when
        // other rows are positive.
        conn.execute_batch(
            "DELETE FROM bm25_doc_freq;
             INSERT INTO bm25_doc_freq (project_id, term, doc_count) VALUES ('p', 'alpha', 5);",
        )
        .unwrap();
        assert!(needs_rebuild(&conn, "p"));

        // Well-formed positive frequencies assess as fresh.
        conn.execute("UPDATE bm25_doc_freq SET doc_count = 1", [])
            .unwrap();
        assert!(!needs_rebuild(&conn, "p"));
        assert_eq!(fresh_stats(&conn, "p").doc_freq.get("alpha"), Some(&1));
    }

    #[test]
    fn assessment_flags_missing_statistics_for_rebuild_instead_of_serving_them() {
        let conn = test_conn();
        seed_chunks(&conn, "p", 1, &["alpha"]);

        // Chunks exist but no statistics were written: the assessment must
        // demand a rebuild rather than return empty statistics that would
        // silently zero out lexical scoring.
        assert!(needs_rebuild(&conn, "p"));

        // After the rebuild the same assessment succeeds with exact values.
        rebuild_project_stats(&conn, "p").unwrap();
        let stats = fresh_stats(&conn, "p");
        assert_eq!(stats.doc_count, 1);
        assert_eq!(stats.doc_freq.get("alpha"), Some(&1));
    }

    #[test]
    fn assessment_of_project_without_chunks_is_default() {
        let conn = test_conn();
        let stats = fresh_stats(&conn, "p");
        assert!(stats.doc_freq.is_empty());
        assert_eq!(stats.doc_count, 0);
        assert_eq!(stats.avg_doc_len, 0.0);
    }

    #[test]
    fn batched_add_spans_statement_boundaries_with_exact_rows() {
        // 320 chunks (unique term each plus one shared term) exceed the
        // 150-tuple statement cap for both the length rows and the term
        // deltas, so several statements are required. Assert the RAW tables
        // so no later rebuild can mask a maintenance defect.
        let conn = test_conn();
        let contents: Vec<String> = (0..320).map(|i| format!("shared ztok{i}")).collect();
        let entries: Vec<ChunkStatsEntry<'_>> = contents
            .iter()
            .enumerate()
            .map(|(i, content)| ("p", (i + 1) as i64, content.as_str()))
            .collect();
        let tx = conn.unchecked_transaction().unwrap();
        add_chunks_stats(&tx, &entries, &|| Ok(())).unwrap();
        tx.commit().unwrap();

        let lengths = doc_len_rows(&conn, "p");
        assert_eq!(lengths.len(), 320, "one length row per chunk");
        assert!(
            lengths.iter().all(|(_, len)| *len == 2),
            "every chunk has exactly two tokens"
        );
        let frequencies = doc_freq_rows(&conn, "p");
        assert_eq!(
            frequencies.len(),
            321,
            "320 unique terms plus the shared one"
        );
        assert_eq!(
            frequencies.first(),
            Some(&("shared".to_string(), 320)),
            "the shared term appears in every chunk exactly once"
        );
        assert!(frequencies.iter().skip(1).all(|(_, count)| *count == 1));
    }

    #[test]
    fn batched_statistics_aggregation_honours_cancellation() {
        // The statistics pass polls the abort callback during aggregation;
        // a cancellation on the second poll (the loop's first poll is the
        // only one before it) must abort the pass with the callback's error.
        let conn = test_conn();
        let contents: Vec<String> = (0..120).map(|i| format!("shared ztok{i}")).collect();
        let entries: Vec<ChunkStatsEntry<'_>> = contents
            .iter()
            .enumerate()
            .map(|(i, content)| ("p", (i + 1) as i64, content.as_str()))
            .collect();
        let polls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let polls_for_callback = std::sync::Arc::clone(&polls);
        let check = move || {
            if polls_for_callback.fetch_add(1, std::sync::atomic::Ordering::SeqCst) >= 1 {
                Err(crate::rag::error::RagError::Cancelled(
                    "aborted during statistics aggregation".to_string(),
                ))
            } else {
                Ok(())
            }
        };
        let tx = conn.unchecked_transaction().unwrap();
        let result = add_chunks_stats(&tx, &entries, &check);
        assert!(
            matches!(result, Err(crate::rag::error::RagError::Cancelled(_))),
            "cancellation during aggregation must surface, got: {result:?}"
        );
        drop(tx); // rollback, as the caller would on error

        // Nothing was committed: the cancelled pass left no statistics rows.
        assert_eq!(doc_len_rows(&conn, "p"), Vec::<(i64, i64)>::new());
        assert_eq!(doc_freq_rows(&conn, "p"), Vec::<(String, i64)>::new());
    }

    #[test]
    fn duplicate_chunk_entries_contribute_exactly_once() {
        // A chunk repeated in one batch must not double-count document
        // frequencies or trip the length-row primary key — the first entry
        // for a chunk id wins.
        let conn = test_conn();
        let tx = conn.unchecked_transaction().unwrap();
        add_chunks_stats(
            &tx,
            &[
                ("p", 1, "alpha beta"),
                ("p", 1, "alpha beta"),
                ("p", 2, "alpha"),
            ],
            &|| Ok(()),
        )
        .unwrap();
        assert_eq!(doc_len_rows(&tx, "p"), vec![(1, 2), (2, 1)]);
        assert_eq!(
            doc_freq_rows(&tx, "p"),
            vec![("alpha".to_string(), 2), ("beta".to_string(), 1)]
        );
        tx.commit().unwrap();

        // A repeated chunk in a removal batch decrements exactly once.
        let tx = conn.unchecked_transaction().unwrap();
        remove_chunks_stats(
            &tx,
            &[("p", 1, "alpha beta"), ("p", 1, "alpha beta")],
            &|| Ok(()),
        )
        .unwrap();
        assert_eq!(doc_len_rows(&tx, "p"), vec![(2, 1)]);
        assert_eq!(doc_freq_rows(&tx, "p"), vec![("alpha".to_string(), 1)]);
        tx.commit().unwrap();
    }

    #[test]
    fn batched_statistics_removal_honours_cancellation() {
        // The removal pass polls the abort callback during aggregation, so
        // an abort rolls the whole unit back instead of committing a
        // partially processed deletion.
        let conn = test_conn();
        let contents: Vec<String> = (0..120).map(|i| format!("shared ztok{i}")).collect();
        let entries: Vec<ChunkStatsEntry<'_>> = contents
            .iter()
            .enumerate()
            .map(|(i, content)| ("p", (i + 1) as i64, content.as_str()))
            .collect();
        let tx = conn.unchecked_transaction().unwrap();
        add_chunks_stats(&tx, &entries, &|| Ok(())).unwrap();
        tx.commit().unwrap();

        let check = || {
            Err(crate::rag::error::RagError::Cancelled(
                "aborted during statistics removal".to_string(),
            ))
        };
        let tx = conn.unchecked_transaction().unwrap();
        let result = remove_chunks_stats(&tx, &entries, &check);
        assert!(
            matches!(result, Err(crate::rag::error::RagError::Cancelled(_))),
            "cancellation during removal aggregation must surface, got: {result:?}"
        );
        drop(tx); // rollback, as the caller would on error

        // The statistics are untouched by the aborted removal.
        assert_eq!(doc_len_rows(&conn, "p").len(), 120);
        assert_eq!(doc_freq_rows(&conn, "p").len(), 121);
    }

    #[test]
    fn negative_token_length_is_detected_as_drift() {
        let conn = test_conn();
        seed_chunks(&conn, "p", 1, &["alpha"]);
        conn.execute_batch(
            "INSERT INTO bm25_doc_len (project_id, chunk_id, len) VALUES ('p', 1, -3);
             INSERT INTO bm25_doc_freq (project_id, term, doc_count) VALUES ('p', 'alpha', 1);",
        )
        .unwrap();

        // A negative length would corrupt the average, so it must trigger a
        // rebuild; zero lengths on empty chunks remain legitimate.
        assert!(needs_rebuild(&conn, "p"));

        rebuild_project_stats(&conn, "p").unwrap();
        assert!(!needs_rebuild(&conn, "p"));
        assert_eq!(fresh_stats(&conn, "p").avg_doc_len, 1.0);
    }
}
