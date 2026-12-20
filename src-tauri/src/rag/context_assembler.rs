//! RAG context assembly — formats search results into a system prompt.
//!
//! Ported from `apps/web/src/features/rag/utils/context-assembler.ts`.
//! The output MUST be byte-identical to the TypeScript implementation to
//! ensure deterministic cross-language behaviour.

use crate::generated_validation::MAX_RAG_CONTEXT_CHARS;
use crate::rag::types::{AssembledContext, Citation, SearchResult};

/// Build a RAG system context string from search results.
///
/// This is injected before the main system instruction in chat messages.
/// Results are appended in order until the character budget is exceeded.
pub fn build_rag_system_context(
    results: &[SearchResult],
    project_path: &str,
    max_chars: usize,
) -> (String, Vec<Citation>, usize) {
    if results.is_empty() {
        return (String::new(), Vec::new(), 0);
    }

    let header = format!(
        "You have access to the following codebase context from the project at \"{}\". \
Use this information to answer the user's question. Always reference the file \
path and line numbers when referring to specific code.\n\n",
        project_path
    );

    // The header is part of the assembled output, so it obeys the caller's
    // budget exactly like the source blocks: a budget that cannot hold the
    // header cannot hold any honest context, and emitting the header alone
    // would overrun the budget the caller was promised. The empty assembly
    // (no header, no blocks, no citations) is the truthful result.
    if header.chars().count() > max_chars {
        return (String::new(), Vec::new(), 0);
    }

    let mut context = header.clone();
    let mut total_chars = context.chars().count();
    let mut citations: Vec<Citation> = Vec::new();

    for (i, result) in results.iter().enumerate() {
        let lang_tag = match &result.language {
            Some(lang) => format!("`{}`", lang),
            None => String::new(),
        };

        let source_block = format!(
            "### Source {}: {} (lines {}-{}) {}\n```\n{}\n```\n\n",
            i + 1,
            result.file_path,
            result.start_line,
            result.end_line,
            lang_tag,
            result.content
        );

        let block_chars = source_block.chars().count();
        if total_chars + block_chars > max_chars {
            break;
        }

        context.push_str(&source_block);
        total_chars += block_chars;

        citations.push(Citation {
            file_path: result.file_path.clone(),
            start_line: result.start_line,
            end_line: result.end_line,
            language: result.language.clone(),
        });
    }

    // Token estimate: ~3 chars per token (conservative for code, which
    // typically packs 2.5-3.5 chars per token). Uses characters, not bytes,
    // so multi-byte UTF-8 (e.g. Arabic, CJK) doesn't inflate the estimate.
    let token_count = context.chars().count() / 3;

    (context, citations, token_count)
}

/// Convenience wrapper that assembles context using the default character budget.
pub fn assemble_context(
    results: &[SearchResult],
    project_path: &str,
    max_chars: Option<usize>,
) -> AssembledContext {
    let max = max_chars.unwrap_or(MAX_RAG_CONTEXT_CHARS);
    let (assembled_context, citations, token_count) =
        build_rag_system_context(results, project_path, max);
    AssembledContext {
        assembled_context,
        citations,
        token_count,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rag::types::SearchResult;
    use serde_json::json;

    fn make_result(
        file_path: &str,
        content: &str,
        start_line: usize,
        end_line: usize,
        language: Option<&str>,
    ) -> SearchResult {
        SearchResult {
            chunk_id: 1,
            content: content.to_string(),
            chunk_type: "code".to_string(),
            language: language.map(|s| s.to_string()),
            start_line,
            end_line,
            file_path: file_path.to_string(),
            score: 0.9,
            metadata: json!({}),
        }
    }

    #[test]
    fn empty_results_returns_empty() {
        let (ctx, citations, tokens) = build_rag_system_context(&[], "/project", 20_000);
        assert!(ctx.is_empty());
        assert!(citations.is_empty());
        assert_eq!(tokens, 0);
    }

    #[test]
    fn single_result_formats_correctly() {
        let results = vec![make_result(
            "src/main.rs",
            "fn main() {}",
            1,
            3,
            Some("rust"),
        )];
        let (ctx, citations, tokens) = build_rag_system_context(&results, "/my/project", 20_000);

        assert!(ctx.contains("You have access to the following codebase context"));
        assert!(ctx.contains("### Source 1: src/main.rs (lines 1-3) `rust`"));
        assert!(ctx.contains("fn main() {}"));
        assert!(ctx.contains("/my/project"));
        assert_eq!(citations.len(), 1);
        assert_eq!(citations[0].file_path, "src/main.rs");
        assert!(tokens > 0);
    }

    #[test]
    fn no_language_omits_lang_tag() {
        let results = vec![make_result("README.md", "Hello world", 1, 5, None)];
        let (ctx, _, _) = build_rag_system_context(&results, "/project", 20_000);

        // Header line should have trailing space (empty lang tag) but no backtick-wrapped tag
        assert!(ctx.contains("### Source 1: README.md (lines 1-5) \n"));

        // No source header line should contain a backtick-enclosed language tag
        for line in ctx.lines() {
            if line.starts_with("### Source") {
                assert!(
                    !line.contains('`'),
                    "source header should not have lang tag: {line}"
                );
            }
        }
    }

    #[test]
    fn char_budget_stops_adding_results() {
        // Header (~216 chars) + source prefix (~46 chars) + content + suffix (~6 chars)
        // Total = ~268 + content. With content=19_700, total ≈ 19_968 < 20_000 (first fits).
        // Remaining budget too small for second result, so it is skipped.
        let big_content = "x".repeat(19_700);
        let results = vec![
            make_result("a.rs", &big_content, 1, 100, Some("rust")),
            make_result("b.rs", "small", 1, 5, Some("rust")),
        ];
        let (ctx, citations, _) = build_rag_system_context(&results, "/project", 20_000);

        // The first result alone (~19.7k chars + header + source formatting) should consume
        // most of the 20k budget, so the second result should not fit.
        assert_eq!(citations.len(), 1);
        assert_eq!(citations[0].file_path, "a.rs");
        assert!(!ctx.contains("### Source 2"));
    }

    #[test]
    fn multiple_results_within_budget() {
        let results = vec![
            make_result("a.rs", "fn a() {}", 1, 3, Some("rust")),
            make_result("b.rs", "fn b() {}", 1, 3, Some("rust")),
        ];
        let (ctx, citations, _) = build_rag_system_context(&results, "/project", 20_000);

        assert_eq!(citations.len(), 2);
        assert!(ctx.contains("### Source 1:"));
        assert!(ctx.contains("### Source 2:"));
    }

    #[test]
    fn assemble_context_convenience_fn() {
        let results = vec![make_result("a.rs", "fn a() {}", 1, 3, Some("rust"))];
        let assembled = assemble_context(&results, "/project", None);

        assert!(!assembled.assembled_context.is_empty());
        assert_eq!(assembled.citations.len(), 1);
        assert!(assembled.token_count > 0);
    }

    #[test]
    fn exact_js_header_format() {
        let results = vec![make_result(
            "src/lib.ts",
            "export const x = 1;",
            10,
            12,
            Some("typescript"),
        )];
        let (ctx, _, _) = build_rag_system_context(&results, "/home/user/proj", 20_000);

        // Verify the header exactly matches the JS output
        let expected_header = "You have access to the following codebase context from the project at \"/home/user/proj\". Use this information to answer the user's question. Always reference the file path and line numbers when referring to specific code.\n\n";
        assert!(ctx.starts_with(expected_header));

        // Verify source block format
        assert!(ctx.contains("### Source 1: src/lib.ts (lines 10-12) `typescript`\n```\nexport const x = 1;\n```\n\n"));
    }

    /// A budget too small to hold even the header cannot produce an honest
    /// context: the header is part of the output and must respect the same
    /// budget the blocks do, so the assembly is empty end to end.
    #[test]
    fn sub_header_budget_returns_an_empty_assembly() {
        let results = vec![make_result("a.rs", "fn a() {}", 1, 3, Some("rust"))];
        let (ctx, citations, tokens) = build_rag_system_context(&results, "/project", 10);
        assert!(ctx.is_empty(), "got: {ctx:?}");
        assert!(citations.is_empty());
        assert_eq!(tokens, 0);
    }

    /// `max_chars` = 0 is the degenerate sub-header budget: nothing fits.
    #[test]
    fn zero_budget_returns_an_empty_assembly() {
        let results = vec![make_result("a.rs", "fn a() {}", 1, 3, Some("rust"))];
        let (ctx, citations, tokens) = build_rag_system_context(&results, "/project", 0);
        assert!(ctx.is_empty());
        assert!(citations.is_empty());
        assert_eq!(tokens, 0);
    }

    /// A budget that exactly holds the header produces the header alone —
    /// within budget — with no citations; every block exceeds what remains.
    #[test]
    fn budget_equal_to_header_length_keeps_only_the_header() {
        let results = vec![make_result("a.rs", "fn a() {}", 1, 3, Some("rust"))];
        let header = format!(
            "You have access to the following codebase context from the project at \"{}\". \
Use this information to answer the user's question. Always reference the file \
path and line numbers when referring to specific code.\n\n",
            "/project"
        );
        let budget = header.chars().count();
        let (ctx, citations, tokens) = build_rag_system_context(&results, "/project", budget);
        assert_eq!(ctx, header);
        assert_eq!(ctx.chars().count(), budget);
        assert!(citations.is_empty());
        assert_eq!(tokens, budget / 3);
    }

    /// Golden pin at a normal budget: the assembled output is exactly the
    /// header followed by the formatted source block, with the citation and
    /// token estimate derived from it.
    #[test]
    fn normal_budget_output_is_unchanged_golden() {
        let results = vec![make_result(
            "src/lib.ts",
            "export const x = 1;",
            10,
            12,
            Some("typescript"),
        )];
        let (ctx, citations, tokens) =
            build_rag_system_context(&results, "/home/user/proj", 20_000);
        let expected = "You have access to the following codebase context from the project at \"/home/user/proj\". Use this information to answer the user's question. Always reference the file path and line numbers when referring to specific code.\n\n### Source 1: src/lib.ts (lines 10-12) `typescript`\n```\nexport const x = 1;\n```\n\n";
        assert_eq!(ctx, expected);
        assert_eq!(citations.len(), 1);
        assert_eq!(citations[0].file_path, "src/lib.ts");
        assert_eq!(citations[0].start_line, 10);
        assert_eq!(citations[0].end_line, 12);
        assert_eq!(citations[0].language.as_deref(), Some("typescript"));
        assert_eq!(tokens, expected.chars().count() / 3);
    }

    #[test]
    fn multi_byte_content_measured_by_chars_not_bytes() {
        // Arabic text: each character is 2 bytes in UTF-8 but counts as 1 char.
        let arabic = "ا"; // 1 char, 2 bytes
        let content = arabic.repeat(100); // 100 chars, 200 bytes
        let results = vec![make_result("ar.txt", &content, 1, 100, None)];

        // Total chars: header(216) + source prefix(40) + content(100) + suffix(6) = 362.
        // Total bytes: 462 (200 bytes of Arabic content vs 100 chars).
        let (ctx, citations, tokens) = build_rag_system_context(&results, "/project", 362);
        assert_eq!(
            citations.len(),
            1,
            "multi-byte content should fit char-based budget"
        );

        // A byte-based budget would reject at max=362 (462 bytes > 362).
        // A char-based budget correctly fits (362 chars == 362 max).
        let (_, citations_rejected, _) = build_rag_system_context(&results, "/project", 361);
        assert_eq!(
            citations_rejected.len(),
            0,
            "content should not fit at 361 char budget"
        );

        // Token count uses chars/3, not bytes/4.
        let expected_chars = ctx.chars().count();
        assert_eq!(tokens, expected_chars / 3);
    }
}
