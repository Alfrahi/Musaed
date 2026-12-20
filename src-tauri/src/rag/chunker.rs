//! Chunking strategies for RAG indexing.
//!
//! Supports code-aware chunking (tree-sitter), markdown chunking (heading-based),
//! config chunking, and plain-text chunking (sliding window).

use crate::rag::types::{ChunkType, RawChunk};
use tree_sitter::{Node, Parser, Tree};

// ====================== CONSTANTS ======================

/// Maximum bytes per chunk (≈ 500 tokens for English text).
const MAX_CHUNK_BYTES: usize = 2000;

/// Trailing bytes excluded from the split-search window so a chunk break
/// leaves context behind for the next chunk.
const OVERLAP_BYTES: usize = 200;

/// Minimum bytes for a chunk (below this, merge with adjacent).
const MIN_CHUNK_BYTES: usize = 100;

/// Hard upper limit on chunk bytes — force a split beyond this size.
const ABSOLUTE_MAX_CHUNK_BYTES: usize = 4000;

// ====================== EXTENSION MAPS ======================

const CODE_EXTENSIONS: &[&str] = &[
    "rs", "ts", "tsx", "js", "jsx", "py", "go", "java", "c", "cpp", "h", "hpp", "cs", "rb", "php",
    "swift", "kt", "scala", "sh", "bash", "zsh",
];

const MARKDOWN_EXTENSIONS: &[&str] = &["md", "mdx"];

const CONFIG_EXTENSIONS: &[&str] = &["json", "yaml", "yml", "toml", "xml", "ini", "cfg", "conf"];

// ====================== LANGUAGE DETECTION ======================

/// Maps file extension to a (tree-sitter language, friendly name) pair.
fn language_for_ext(ext: &str) -> Option<(tree_sitter::Language, &'static str)> {
    match ext {
        "rs" => Some((tree_sitter_rust::LANGUAGE.into(), "rust")),
        "ts" | "tsx" => Some((
            tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            "typescript",
        )),
        "js" | "jsx" => Some((
            tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            "javascript",
        )),
        "py" => Some((tree_sitter_python::LANGUAGE.into(), "python")),
        "go" => Some((tree_sitter_go::LANGUAGE.into(), "go")),
        "java" => Some((tree_sitter_java::LANGUAGE.into(), "java")),
        "c" | "h" => Some((tree_sitter_c::LANGUAGE.into(), "c")),
        "cpp" | "hpp" => Some((tree_sitter_cpp::LANGUAGE.into(), "cpp")),
        "json" => Some((tree_sitter_json::LANGUAGE.into(), "json")),
        "yaml" | "yml" => Some((tree_sitter_yaml::LANGUAGE.into(), "yaml")),
        _ => None,
    }
}

/// Determine the chunk type from a file extension.
pub fn chunk_type_for_file(file_path: &str) -> ChunkType {
    let ext = file_path.rsplit('.').next().unwrap_or("").to_lowercase();

    if CODE_EXTENSIONS.contains(&ext.as_str()) {
        ChunkType::Code
    } else if MARKDOWN_EXTENSIONS.contains(&ext.as_str()) {
        ChunkType::Markdown
    } else if CONFIG_EXTENSIONS.contains(&ext.as_str()) {
        ChunkType::Config
    } else {
        ChunkType::Text
    }
}

// ====================== CHUNKER TRAIT ======================

pub trait Chunker: Send + Sync {
    fn chunk(&self, content: &str, file_path: &str) -> Vec<RawChunk>;
}

// ====================== CODE CHUNKER ======================

pub struct CodeChunker;

impl Chunker for CodeChunker {
    fn chunk(&self, content: &str, file_path: &str) -> Vec<RawChunk> {
        let ext = file_path.rsplit('.').next().unwrap_or("").to_lowercase();

        match language_for_ext(&ext) {
            Some((lang, lang_name)) => {
                let mut parser = Parser::new();
                if let Err(e) = parser.set_language(&lang) {
                    tracing::warn!(
                        "tree-sitter grammar '{}' rejected (ABI mismatch?): {}; falling back to text chunking for {}",
                        lang_name,
                        e,
                        file_path
                    );
                }

                match parser.parse(content, None) {
                    Some(tree) => {
                        let chunks = chunk_ast(&tree, content, lang_name);
                        if chunks.is_empty() && !content.trim().is_empty() {
                            TextChunker.chunk(content, file_path)
                        } else {
                            chunks
                        }
                    }
                    None => TextChunker.chunk(content, file_path),
                }
            }
            None => TextChunker.chunk(content, file_path),
        }
    }
}

/// Extract semantic nodes from a tree-sitter AST and produce chunks.
fn chunk_ast(tree: &Tree, source: &str, language: &str) -> Vec<RawChunk> {
    let root = tree.root_node();
    let mut chunks = Vec::new();
    let mut names = Vec::new();
    let mut imports = Vec::new();

    // Collect top-level semantic nodes
    let mut i: u32 = 0;
    let child_count = root.child_count();
    while i < child_count {
        let child = root.child(i).unwrap();
        let kind = child.kind();

        match kind {
            // Import / use statements — collect but don't create separate chunks
            "import_statement" | "import_declaration" | "use_declaration" | "extern_crate_item"
            | "use_item" => {
                let text = node_text(child, source);
                if !text.is_empty() {
                    imports.push(text);
                }
            }
            // Semantic units — create chunks
            "function_definition"
            | "function_declaration"
            | "function_item"
            | "method_definition"
            | "method_declaration"
            | "class_definition"
            | "class_declaration"
            | "struct_item"
            | "enum_item"
            | "impl_item"
            | "trait_item"
            | "type_item"
            | "type_alias_declaration"
            | "interface_declaration"
            | "impl_definition"
            | "declaration"
            | "export_statement"
            | "export_declaration"
            | "lexical_declaration"
            | "variable_declaration" => {
                let text = node_text(child, source);

                // Extract name and enclosing entity
                let mut enclosing_entity = None;
                if let Some(name_node) = child.child_by_field_name("name") {
                    let name = node_text(name_node, source);
                    names.push(name.clone());
                    enclosing_entity = Some(name);
                }

                if text.len() <= ABSOLUTE_MAX_CHUNK_BYTES {
                    let start = child.start_position().row + 1; // 1-based
                    let end = child.end_position().row + 1;

                    chunks.push(RawChunk {
                        content: text,
                        chunk_type: ChunkType::Code,
                        language: Some(language.to_string()),
                        start_line: start,
                        end_line: end,
                        metadata: build_chunk_metadata(
                            &names,
                            &imports,
                            enclosing_entity.as_deref(),
                        ),
                    });
                } else {
                    // Split oversized node at statement boundaries
                    let sub_chunks =
                        split_oversized_node(&child, source, language, &names, &imports);
                    chunks.extend(sub_chunks);
                }
                names.clear();
            }
            // Other top-level items (const, static, etc.) — group small ones together
            _ => {
                let text = node_text(child, source);
                if !text.is_empty() {
                    let start = child.start_position().row + 1;
                    let end = child.end_position().row + 1;

                    chunks.push(RawChunk {
                        content: text,
                        chunk_type: ChunkType::Code,
                        language: Some(language.to_string()),
                        start_line: start,
                        end_line: end,
                        metadata: build_chunk_metadata(&[], &imports, None),
                    });
                }
            }
        }
        i += 1;
    }

    // Top-level nodes outside the matched kinds (and single statements
    // larger than the hard limit) can exceed it; re-split on boundaries.
    let chunks = chunks.into_iter().flat_map(split_oversized_chunk).collect();

    // Merge small adjacent chunks
    merge_small_chunks(chunks)
}

/// Split an oversized AST node at statement boundaries.
fn split_oversized_node(
    node: &Node,
    source: &str,
    language: &str,
    names: &[String],
    imports: &[String],
) -> Vec<RawChunk> {
    // Extract enclosing entity name for sub-chunks
    let enclosing_entity = if !names.is_empty() {
        Some(names[0].as_str())
    } else {
        None
    };

    let mut chunks = Vec::new();
    let mut current_text = String::new();
    let mut current_start = node.start_position().row + 1;

    let child_count = node.child_count();
    for i in 0..child_count {
        let child = node.child(i).unwrap();
        let child_text = node_text(child, source);

        if current_text.len() + child_text.len() > MAX_CHUNK_BYTES && !current_text.is_empty() {
            let end = child.start_position().row; // End before this child
            chunks.push(RawChunk {
                content: std::mem::take(&mut current_text),
                chunk_type: ChunkType::Code,
                language: Some(language.to_string()),
                start_line: current_start,
                end_line: end,
                metadata: build_chunk_metadata(names, imports, enclosing_entity),
            });
            current_start = child.start_position().row + 1;
        }

        current_text.push_str(&child_text);
        current_text.push('\n');
    }

    if !current_text.is_empty() {
        chunks.push(RawChunk {
            content: current_text,
            chunk_type: ChunkType::Code,
            language: Some(language.to_string()),
            start_line: current_start,
            end_line: node.end_position().row + 1,
            metadata: build_chunk_metadata(names, imports, enclosing_entity),
        });
    }

    chunks
}

// ====================== MARKDOWN CHUNKER ======================

pub struct MarkdownChunker;

impl Chunker for MarkdownChunker {
    fn chunk(&self, content: &str, _file_path: &str) -> Vec<RawChunk> {
        let lines: Vec<&str> = content.lines().collect();
        let mut chunks = Vec::new();
        let mut current_section = String::new();
        let mut _current_heading = String::new();
        let mut heading_chain: Vec<String> = Vec::new();
        let mut section_start = 1; // 1-based

        for (current_line, line) in (1..).zip(lines.iter()) {
            let trimmed = line.trim();

            // Detect h2+ headings
            if trimmed.starts_with("## ") {
                // Save previous section
                if !current_section.is_empty() && current_section.len() >= MIN_CHUNK_BYTES {
                    chunks.push(RawChunk {
                        content: std::mem::take(&mut current_section),
                        chunk_type: ChunkType::Markdown,
                        language: None,
                        start_line: section_start,
                        end_line: current_line - 1,
                        metadata: build_markdown_metadata(&heading_chain),
                    });
                    section_start = current_line;
                } else if !current_section.is_empty() {
                    // Section too small, keep accumulating
                }

                // Update heading chain
                let heading_text = trimmed.trim_start_matches('#').trim().to_string();
                let level = trimmed.chars().take_while(|c| *c == '#').count();
                // Keep headings at or above the current level
                heading_chain.retain(|h: &String| {
                    // Keep headings that are above this level (fewer #)
                    let h_level = h.chars().take_while(|c| *c == '#').count();
                    h_level < level
                });
                heading_chain.push(trimmed.to_string());
                _current_heading = heading_text;

                if current_section.is_empty() {
                    section_start = current_line;
                }
            }

            current_section.push_str(line);
            current_section.push('\n');
        }

        // Final section
        if !current_section.is_empty() {
            chunks.push(RawChunk {
                content: current_section,
                chunk_type: ChunkType::Markdown,
                language: None,
                start_line: section_start,
                end_line: lines.len(),
                metadata: build_markdown_metadata(&heading_chain),
            });
        }

        // If no chunks (no headings), treat as single chunk
        if chunks.is_empty() && !content.is_empty() {
            chunks.push(RawChunk {
                content: content.to_string(),
                chunk_type: ChunkType::Markdown,
                language: None,
                start_line: 1,
                end_line: lines.len(),
                metadata: serde_json::json!({}),
            });
        }

        // Sections without heading boundaries (or a heading-less document)
        // can exceed the hard limit; re-split them on boundaries.
        let chunks = chunks.into_iter().flat_map(split_oversized_chunk).collect();

        merge_small_chunks(chunks)
    }
}

// ====================== CONFIG CHUNKER ======================

pub struct ConfigChunker;

impl Chunker for ConfigChunker {
    fn chunk(&self, content: &str, file_path: &str) -> Vec<RawChunk> {
        // Whitespace-only config files carry nothing indexable. They pass
        // discovery's zero-byte skip (a lone newline still has size 1), so
        // without this guard the file becomes one whitespace chunk that is
        // embedded, stored, and searchable. A BOM counts as content: U+FEFF
        // is not whitespace, so a BOM-prefixed file still chunks.
        if content.trim().is_empty() {
            return Vec::new();
        }

        let lines: Vec<&str> = content.lines().collect();

        // Small files: keep whole
        if content.len() <= MAX_CHUNK_BYTES {
            return vec![RawChunk {
                content: content.to_string(),
                chunk_type: ChunkType::Config,
                language: None,
                start_line: 1,
                end_line: lines.len(),
                metadata: serde_json::json!({}),
            }];
        }

        // Large config: split at top-level key boundaries
        let ext = file_path.rsplit('.').next().unwrap_or("").to_lowercase();
        let chunks = match ext.as_str() {
            "yaml" | "yml" => split_yaml(content, &lines),
            "json" => split_json(content, &lines),
            _ => TextChunker.chunk(content, file_path),
        };

        // A single top-level key can carry a value of any size; re-split any
        // chunk that exceeds the hard limit on character boundaries.
        chunks.into_iter().flat_map(split_oversized_chunk).collect()
    }
}

fn split_yaml(content: &str, lines: &[&str]) -> Vec<RawChunk> {
    let mut chunks = Vec::new();
    let mut current = String::new();
    let mut start_line = 1;

    for (i, line) in lines.iter().enumerate() {
        // Top-level keys start at column 0 with no leading whitespace and contain ':'
        let trimmed = line.trim();
        if !trimmed.is_empty()
            && !trimmed.starts_with('-')
            && !trimmed.starts_with('#')
            && line.starts_with(|c: char| !c.is_whitespace())
            && trimmed.contains(':')
        {
            // Start of a new top-level key
            if !current.is_empty() && current.len() >= MIN_CHUNK_BYTES {
                chunks.push(RawChunk {
                    content: std::mem::take(&mut current),
                    chunk_type: ChunkType::Config,
                    language: None,
                    start_line,
                    end_line: i,
                    metadata: serde_json::json!({}),
                });
                start_line = i + 1;
            }
        }
        current.push_str(line);
        current.push('\n');
    }

    if !current.is_empty() {
        chunks.push(RawChunk {
            content: current,
            chunk_type: ChunkType::Config,
            language: None,
            start_line,
            end_line: lines.len(),
            metadata: serde_json::json!({}),
        });
    }

    if chunks.is_empty() {
        chunks.push(RawChunk {
            content: content.to_string(),
            chunk_type: ChunkType::Config,
            language: None,
            start_line: 1,
            end_line: lines.len(),
            metadata: serde_json::json!({}),
        });
    }

    chunks
}

fn split_json(content: &str, lines: &[&str]) -> Vec<RawChunk> {
    // For JSON, try to split at top-level object keys
    let mut chunks = Vec::new();
    let mut depth: i32 = 0;
    let mut current = String::new();
    let mut start_line = 1;
    let mut found_first_key = false;

    for (i, line) in lines.iter().enumerate() {
        for ch in line.chars() {
            match ch {
                '{' | '[' => depth += 1,
                '}' | ']' => depth = depth.saturating_sub(1),
                _ => {}
            }
        }

        current.push_str(line);
        current.push('\n');

        // Split when we return to depth 1 (top-level key boundary)
        if depth == 1 && current.len() >= MIN_CHUNK_BYTES {
            let trimmed = line.trim();
            if trimmed.ends_with(',') || trimmed.ends_with('{') || trimmed.ends_with('[') {
                found_first_key = true;
            }

            if found_first_key
                && current.len() >= MIN_CHUNK_BYTES
                && (trimmed.ends_with(',') || trimmed.ends_with('{'))
            {
                chunks.push(RawChunk {
                    content: std::mem::take(&mut current),
                    chunk_type: ChunkType::Config,
                    language: None,
                    start_line,
                    end_line: i + 1,
                    metadata: serde_json::json!({}),
                });
                start_line = i + 2;
                found_first_key = false;
            }
        }
    }

    if !current.is_empty() {
        chunks.push(RawChunk {
            content: current,
            chunk_type: ChunkType::Config,
            language: None,
            start_line,
            end_line: lines.len(),
            metadata: serde_json::json!({}),
        });
    }

    if chunks.is_empty() {
        chunks.push(RawChunk {
            content: content.to_string(),
            chunk_type: ChunkType::Config,
            language: None,
            start_line: 1,
            end_line: lines.len(),
            metadata: serde_json::json!({}),
        });
    }

    chunks
}

// ====================== TEXT CHUNKER ======================

pub struct TextChunker;

impl Chunker for TextChunker {
    fn chunk(&self, content: &str, _file_path: &str) -> Vec<RawChunk> {
        let lines: Vec<&str> = content.lines().collect();
        let mut chunks = Vec::new();
        let mut current = String::new();
        let mut start_line = 1;

        for (i, line) in lines.iter().enumerate() {
            let line_num = i + 1; // 1-based

            if current.len() + line.len() + 1 > MAX_CHUNK_BYTES && !current.is_empty() {
                // Try to break at sentence boundary
                let break_point = find_sentence_break(&current);
                if break_point >= MIN_CHUNK_BYTES {
                    let (before, after) = current.split_at(break_point);
                    // The retained tail is a slice of the accumulated buffer,
                    // so it continues a line already inside the buffer — not
                    // the line about to be appended. The buffer holds whole
                    // `lines()` entries joined with '\n' (`lines()` strips a
                    // trailing '\r' and reassembly appends '\n', so '\r' and
                    // unicode separators never appear as line breaks here);
                    // counting the newlines in the discarded prefix therefore
                    // names the exact line the tail continues, whatever split
                    // kind fired.
                    let break_line = start_line + before.matches('\n').count();
                    chunks.push(RawChunk {
                        content: before.to_string(),
                        chunk_type: ChunkType::Text,
                        language: None,
                        start_line,
                        // The split piece ends where its own content ends: a
                        // mid-line break keeps its last character on the line
                        // the tail continues, while a break that kept the
                        // terminating newline ends on the previous line.
                        end_line: if before.ends_with('\n') {
                            break_line - 1
                        } else {
                            break_line
                        },
                        metadata: serde_json::json!({ "wordCount": before.split_whitespace().count() }),
                    });
                    current = after.to_string();
                    start_line = break_line;
                } else {
                    // The whole accumulated text is emitted, so its word
                    // count is the real one, not a placeholder.
                    let word_count = current.split_whitespace().count();
                    chunks.push(RawChunk {
                        content: std::mem::take(&mut current),
                        chunk_type: ChunkType::Text,
                        language: None,
                        start_line,
                        end_line: line_num - 1,
                        metadata: serde_json::json!({ "wordCount": word_count }),
                    });
                    start_line = line_num;
                }
            }

            current.push_str(line);
            current.push('\n');

            // A single line can push `current` past the hard limit when no
            // natural break exists; force-split on a character boundary so
            // chunk sizes stay bounded.
            while current.len() > ABSOLUTE_MAX_CHUNK_BYTES {
                let cut = floor_to_char_boundary(&current, ABSOLUTE_MAX_CHUNK_BYTES);
                let head: String = current.drain(..cut).collect();
                let word_count = head.split_whitespace().count();
                chunks.push(RawChunk {
                    content: head,
                    chunk_type: ChunkType::Text,
                    language: None,
                    start_line,
                    end_line: line_num,
                    metadata: serde_json::json!({ "wordCount": word_count }),
                });
                start_line = line_num;
            }
        }

        if !current.is_empty() {
            let word_count = current.split_whitespace().count();
            chunks.push(RawChunk {
                content: current,
                chunk_type: ChunkType::Text,
                language: None,
                start_line,
                end_line: lines.len(),
                metadata: serde_json::json!({ "wordCount": word_count }),
            });
        }

        chunks
    }
}

// ====================== STRATEGY SELECTOR ======================

/// Get the appropriate chunker for a given file path.
pub fn get_chunker_for_file(file_path: &str) -> Box<dyn Chunker> {
    match chunk_type_for_file(file_path) {
        ChunkType::Code => Box::new(CodeChunker),
        ChunkType::Markdown => Box::new(MarkdownChunker),
        ChunkType::Config => Box::new(ConfigChunker),
        ChunkType::Text => Box::new(TextChunker),
    }
}

/// Convenience function to chunk a file's content.
pub fn chunk_content(content: &str, file_path: &str) -> Vec<RawChunk> {
    let chunker = get_chunker_for_file(file_path);
    chunker.chunk(content, file_path)
}

// ====================== HELPERS ======================

/// Round a byte index down to the nearest UTF-8 character boundary of
/// `text`. Indices derived from byte-length arithmetic (such as
/// `len() / 2` or `len() - n`) can land inside a multi-byte sequence,
/// and slicing at such an index panics, so callers snap the index to a
/// boundary first. For ASCII input this is the identity.
fn floor_to_char_boundary(text: &str, index: usize) -> usize {
    let mut idx = index.min(text.len());
    while idx > 0 && !text.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

/// Split a chunk whose content exceeds the hard byte limit into pieces of at
/// most that limit, cutting on character boundaries and preserving the
/// chunk's type, language, and metadata. Line ranges of pieces cut mid-line
/// are approximate.
fn split_oversized_chunk(mut chunk: RawChunk) -> Vec<RawChunk> {
    if chunk.content.len() <= ABSOLUTE_MAX_CHUNK_BYTES {
        return vec![chunk];
    }

    let mut pieces = Vec::new();
    let content = std::mem::take(&mut chunk.content);
    let mut rest: &str = &content;
    let mut start_line = chunk.start_line;

    while rest.len() > ABSOLUTE_MAX_CHUNK_BYTES {
        let cut = floor_to_char_boundary(rest, ABSOLUTE_MAX_CHUNK_BYTES);
        let (head, tail) = rest.split_at(cut);
        let piece_lines = head.matches('\n').count();
        pieces.push(RawChunk {
            content: head.to_string(),
            chunk_type: chunk.chunk_type.clone(),
            language: chunk.language.clone(),
            start_line,
            end_line: start_line + piece_lines,
            metadata: chunk.metadata.clone(),
        });
        start_line += piece_lines;
        rest = tail;
    }

    if !rest.is_empty() {
        pieces.push(RawChunk {
            content: rest.to_string(),
            chunk_type: chunk.chunk_type,
            language: chunk.language,
            start_line,
            end_line: chunk.end_line,
            metadata: chunk.metadata,
        });
    }

    pieces
}

fn node_text(node: Node, source: &str) -> String {
    let start = node.start_byte();
    let end = node.end_byte();
    if end > source.len() || start > end {
        return String::new();
    }
    source[start..end].to_string()
}

fn build_chunk_metadata(
    names: &[String],
    imports: &[String],
    enclosing_entity: Option<&str>,
) -> serde_json::Value {
    let mut map = serde_json::Map::new();

    if !names.is_empty() {
        map.insert(
            "names".to_string(),
            serde_json::Value::Array(
                names
                    .iter()
                    .map(|n| serde_json::Value::String(n.clone()))
                    .collect(),
            ),
        );
    }

    if !imports.is_empty() {
        let imports_str = imports.join("\n");
        // Truncate imports to avoid oversized metadata. Cut on a character
        // boundary so multi-byte import text is never split mid-character.
        let truncated = if imports_str.len() > 500 {
            let cut = floor_to_char_boundary(&imports_str, 500);
            format!("{}...", &imports_str[..cut])
        } else {
            imports_str
        };
        map.insert("imports".to_string(), serde_json::Value::String(truncated));
    }

    if let Some(entity) = enclosing_entity {
        map.insert(
            "enclosingEntity".to_string(),
            serde_json::Value::String(entity.to_string()),
        );
    }

    serde_json::Value::Object(map)
}

fn build_markdown_metadata(heading_chain: &[String]) -> serde_json::Value {
    let mut map = serde_json::Map::new();
    if !heading_chain.is_empty() {
        map.insert(
            "headings".to_string(),
            serde_json::Value::Array(
                heading_chain
                    .iter()
                    .map(|h| serde_json::Value::String(h.clone()))
                    .collect(),
            ),
        );
    }
    serde_json::Value::Object(map)
}

/// Find a good sentence break point within a string, searching backwards from
/// the end of the split-search window for the last sentence-ending punctuation
/// followed by whitespace. Returns 0 when no usable break exists.
fn find_sentence_break(text: &str) -> usize {
    let byte_limit = if text.len() > MAX_CHUNK_BYTES {
        text.len().saturating_sub(OVERLAP_BYTES)
    } else {
        text.len() / 2
    };
    // The limit is derived from byte length and can fall inside a
    // multi-byte UTF-8 sequence; snap it to a boundary before slicing.
    let search_end = floor_to_char_boundary(text, byte_limit);

    // Every break search stays inside this window so a split leaves the
    // trailing overlap region as the seed of the next chunk.
    let window = &text[..search_end];

    // Search backwards for the last sentence-ending punctuation followed by
    // whitespace. Advance past the whole punctuation character so multi-byte
    // sentence marks stay safe if the pattern set grows beyond ASCII.
    if let Some(pos) = window.rfind(['.', '!', '?']) {
        let after_punct = pos + text[pos..].chars().next().map_or(1, char::len_utf8);
        if pos > MIN_CHUNK_BYTES {
            let after = &text[after_punct..];
            if after.starts_with(char::is_whitespace) {
                return after_punct;
            }
        }
    }

    // Fallback: find last newline
    if let Some(pos) = window.rfind('\n') {
        if pos > MIN_CHUNK_BYTES && pos < text.len() - 1 {
            return pos + 1;
        }
    }

    // Fallback: find last space
    if let Some(pos) = window.rfind(' ') {
        if pos > MIN_CHUNK_BYTES && pos < text.len() - 1 {
            return pos + 1;
        }
    }

    0
}

/// Merge adjacent chunks that are below the minimum size threshold.
fn merge_small_chunks(chunks: Vec<RawChunk>) -> Vec<RawChunk> {
    if chunks.len() <= 1 {
        return chunks;
    }

    let mut merged = Vec::new();
    let mut current = chunks[0].clone();

    for next in chunks.iter().skip(1) {
        if current.content.len() < MIN_CHUNK_BYTES
            && current.content.len() + next.content.len() <= MAX_CHUNK_BYTES
        {
            // Merge
            current.content.push('\n');
            current.content.push_str(&next.content);
            current.end_line = next.end_line;
            // Update metadata to merge names
            if let Some(names) = next.metadata.get("names") {
                let current_names = current
                    .metadata
                    .get("names")
                    .cloned()
                    .unwrap_or(serde_json::json!([]));
                if let serde_json::Value::Array(mut arr) = current_names {
                    if let serde_json::Value::Array(new_names) = names {
                        arr.extend(new_names.iter().cloned());
                    }
                    current
                        .metadata
                        .as_object_mut()
                        .unwrap()
                        .insert("names".to_string(), serde_json::Value::Array(arr));
                }
            }
        } else {
            merged.push(current);
            current = next.clone();
        }
    }

    merged.push(current);
    merged
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_chunk_type_for_file() {
        assert_eq!(chunk_type_for_file("main.rs"), ChunkType::Code);
        assert_eq!(chunk_type_for_file("app.tsx"), ChunkType::Code);
        assert_eq!(chunk_type_for_file("README.md"), ChunkType::Markdown);
        assert_eq!(chunk_type_for_file("config.json"), ChunkType::Config);
        assert_eq!(chunk_type_for_file("notes.txt"), ChunkType::Text);
    }

    #[test]
    fn test_text_chunker_basic() {
        let content = "Hello world. This is a test.\nSecond paragraph here.\nThird line.";
        let chunker = TextChunker;
        let chunks = chunker.chunk(content, "test.txt");
        assert!(!chunks.is_empty());
        assert_eq!(chunks[0].chunk_type, ChunkType::Text);
        assert_eq!(chunks[0].start_line, 1);
    }

    #[test]
    fn test_text_chunker_large_content() {
        let content = (0..200)
            .map(|i| format!("Line {} with some content.", i))
            .collect::<Vec<_>>()
            .join("\n");
        let chunker = TextChunker;
        let chunks = chunker.chunk(&content, "large.txt");
        assert!(
            chunks.len() > 1,
            "Large text should be split into multiple chunks"
        );
        for chunk in &chunks {
            assert!(
                chunk.content.len() <= ABSOLUTE_MAX_CHUNK_BYTES + 200,
                "Chunk too large: {} chars",
                chunk.content.len()
            );
        }
    }

    #[test]
    fn test_markdown_chunker_headings() {
        let content = r#"# Main Title

Some intro text.

## Section One

Content for section one.

## Section Two

Content for section two.
"#;
        let chunker = MarkdownChunker;
        let chunks = chunker.chunk(content, "doc.md");
        assert!(!chunks.is_empty());
        assert_eq!(chunks[0].chunk_type, ChunkType::Markdown);
    }

    #[test]
    fn test_markdown_chunker_no_headings() {
        let content = "Just some text\nwithout headings\nbut multiple lines.";
        let chunker = MarkdownChunker;
        let chunks = chunker.chunk(content, "notes.md");
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].chunk_type, ChunkType::Markdown);
    }

    #[test]
    fn test_config_chunker_small() {
        let content = r#"{"key": "value"}"#;
        let chunker = ConfigChunker;
        let chunks = chunker.chunk(content, "config.json");
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].chunk_type, ChunkType::Config);
    }

    #[test]
    fn test_code_chunker_rust() {
        let content = r#"use std::io;

fn main() {
    println!("Hello");
}

struct Foo {
    bar: i32,
}
"#;
        let chunker = CodeChunker;
        let chunks = chunker.chunk(content, "main.rs");
        assert!(!chunks.is_empty());
        assert_eq!(chunks[0].chunk_type, ChunkType::Code);
        assert_eq!(chunks[0].language.as_deref(), Some("rust"));
    }

    #[test]
    fn test_code_chunker_fallback_to_text() {
        let content = "This is some code-like text but in an unknown extension.";
        let chunker = CodeChunker;
        let chunks = chunker.chunk(content, "file.xyz");
        // Should fall back to TextChunker since .xyz has no grammar
        assert!(!chunks.is_empty());
    }

    #[test]
    fn test_get_chunker_for_file() {
        let _code_chunker = get_chunker_for_file("main.rs");
        let _md_chunker = get_chunker_for_file("readme.md");
        let _config_chunker = get_chunker_for_file("package.json");
        let _text_chunker = get_chunker_for_file("notes.txt");
    }

    #[test]
    fn test_chunk_content_convenience() {
        let content = "Hello world";
        let chunks = chunk_content(content, "test.txt");
        assert!(!chunks.is_empty());
    }

    #[test]
    fn test_find_sentence_break() {
        // A break is only returned when it sits inside the search window
        // (the first half of a sub-limit text) and past MIN_CHUNK_BYTES.
        let text = "Word. ".repeat(40); // 240 bytes, window = first 120 bytes
        let pos = find_sentence_break(&text);
        assert!(pos > 0, "Should find a sentence break");
        assert!(pos < text.len(), "Break should not be at the end");
        assert!(pos > MIN_CHUNK_BYTES);
        assert!(
            pos * 2 <= text.len(),
            "break must stay inside the search window"
        );
        assert!(text[..pos].ends_with('.'));
    }

    #[test]
    fn test_merge_small_chunks() {
        let chunks = vec![
            RawChunk {
                content: "ab".to_string(), // Too small
                chunk_type: ChunkType::Code,
                language: Some("rust".to_string()),
                start_line: 1,
                end_line: 2,
                metadata: serde_json::json!({"names": ["fn a"]}),
            },
            RawChunk {
                content: "fn long_function() { /* lots of code */ }".to_string(),
                chunk_type: ChunkType::Code,
                language: Some("rust".to_string()),
                start_line: 3,
                end_line: 5,
                metadata: serde_json::json!({"names": ["fn long_function"]}),
            },
        ];

        let merged = merge_small_chunks(chunks);
        // The first small chunk should be merged with the second
        assert_eq!(merged.len(), 1);
        assert!(merged[0].content.contains("ab"));
        assert!(merged[0].content.contains("fn long_function"));
    }

    #[test]
    fn test_text_chunker_empty_content() {
        let content = "";
        let chunker = TextChunker;
        let chunks = chunker.chunk(content, "empty.txt");
        assert!(chunks.is_empty());
    }

    #[test]
    fn test_text_chunker_single_line() {
        let content = "Single line without newline";
        let chunker = TextChunker;
        let chunks = chunker.chunk(content, "single.txt");
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].content.trim(), content);
        assert_eq!(chunks[0].start_line, 1);
        assert_eq!(chunks[0].end_line, 1);
    }

    #[test]
    fn test_text_chunker_only_newlines() {
        let content = "\n\n\n";
        let chunker = TextChunker;
        let chunks = chunker.chunk(content, "newlines.txt");
        assert!(!chunks.is_empty());
    }

    #[test]
    fn test_markdown_chunker_empty_content() {
        let content = "";
        let chunker = MarkdownChunker;
        let chunks = chunker.chunk(content, "empty.md");
        assert!(chunks.is_empty());
    }

    #[test]
    fn test_markdown_chunker_nested_headings() {
        let content = r#"# H1

## H2

### H3

#### H4

Content here.
"#;
        let chunker = MarkdownChunker;
        let chunks = chunker.chunk(content, "nested.md");
        assert!(!chunks.is_empty());
        assert!(chunks[0].content.contains("H2"));
    }

    #[test]
    fn test_markdown_chunker_heading_chain_metadata() {
        let content = r#"# Title

## Section

## Another Section

Content under another section.
"#;
        let chunker = MarkdownChunker;
        let chunks = chunker.chunk(content, "doc.md");
        assert!(!chunks.is_empty());
        let headings = chunks.last().unwrap().metadata.get("headings");
        assert!(headings.is_some());
    }

    #[test]
    fn test_config_chunker_empty() {
        let content = "";
        let chunker = ConfigChunker;
        let chunks = chunker.chunk(content, "empty.json");
        assert!(
            chunks.is_empty(),
            "an empty config file carries nothing indexable"
        );
    }

    #[test]
    fn test_config_chunker_whitespace_only() {
        // A whitespace-only file passes discovery's zero-byte skip (a lone
        // newline still has size 1) but holds nothing indexable: no chunk may
        // be emitted for it, whatever the whitespace kind and whatever its
        // size (the guard must precede the large-file split path too).
        let chunker = ConfigChunker;
        let oversized = format!(" \n{}\n{}", " ".repeat(1000), "\t".repeat(1500));
        assert!(oversized.len() > MAX_CHUNK_BYTES);
        for content in ["\n", " \n\t  \n  ", "\t\t", "   ", oversized.as_str()] {
            for name in ["blank.json", "blank.yaml"] {
                assert!(
                    chunker.chunk(content, name).is_empty(),
                    "{name} with content {content:?} must not produce chunks"
                );
            }
        }
    }

    #[test]
    fn test_config_chunker_bom_is_content() {
        // A BOM is not whitespace: a BOM-prefixed file still produces its
        // chunk instead of being skipped.
        let chunker = ConfigChunker;
        let chunks = chunker.chunk("\u{FEFF}\n", "bom.json");
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].chunk_type, ChunkType::Config);
    }

    #[test]
    fn test_config_chunker_yaml_split() {
        let content = r#"key1: value1
nested:
  key2: value2
key3: value3
"#;
        let chunker = ConfigChunker;
        let chunks = chunker.chunk(content, "config.yaml");
        assert!(!chunks.is_empty());
        assert_eq!(chunks[0].chunk_type, ChunkType::Config);
    }

    #[test]
    fn test_code_chunker_empty_content() {
        let content = "";
        let chunker = CodeChunker;
        let chunks = chunker.chunk(content, "empty.rs");
        assert!(chunks.is_empty());
    }

    #[test]
    fn test_code_chunker_whitespace_only() {
        let content = "   \n\t  \n  ";
        let chunker = CodeChunker;
        let chunks = chunker.chunk(content, "whitespace.rs");
        assert!(chunks.is_empty());
    }

    #[test]
    fn test_code_chunker_typescript() {
        let content = r#"function greet(name: string): void {
    console.log(`Hello, ${name}!`);
}

const x: number = 42;
"#;
        let chunker = CodeChunker;
        let chunks = chunker.chunk(content, "app.ts");
        assert!(!chunks.is_empty());
        assert_eq!(chunks[0].chunk_type, ChunkType::Code);
        assert_eq!(chunks[0].language.as_deref(), Some("typescript"));
    }

    #[test]
    fn test_code_chunker_python() {
        let content = r#"def hello():
    print("Hello")

class Foo:
    pass
"#;
        let chunker = CodeChunker;
        let chunks = chunker.chunk(content, "main.py");
        assert!(!chunks.is_empty());
        assert_eq!(chunks[0].chunk_type, ChunkType::Code);
        assert_eq!(chunks[0].language.as_deref(), Some("python"));
    }

    #[test]
    fn test_chunk_type_unknown_extension() {
        assert_eq!(chunk_type_for_file("file.xyz"), ChunkType::Text);
        assert_eq!(chunk_type_for_file("noextension"), ChunkType::Text);
        assert_eq!(chunk_type_for_file(".hidden"), ChunkType::Text);
    }

    #[test]
    fn test_chunk_type_case_insensitive() {
        assert_eq!(chunk_type_for_file("main.RS"), ChunkType::Code);
        assert_eq!(chunk_type_for_file("README.MD"), ChunkType::Markdown);
        assert_eq!(chunk_type_for_file("config.JSON"), ChunkType::Config);
    }

    #[test]
    fn test_find_sentence_break_fallback_newline() {
        // With no sentence punctuation, newlines inside the search window
        // (the first half of a sub-limit text) qualify as break points.
        let text = "Line of text here\n".repeat(13); // 234 bytes
        let pos = find_sentence_break(&text);
        assert!(pos > MIN_CHUNK_BYTES);
        assert!(text[..pos].ends_with('\n'));
        assert!(
            pos * 2 <= text.len(),
            "break must stay inside the search window"
        );
    }

    #[test]
    fn test_find_sentence_break_no_breaks() {
        let text = "No sentence breaks here just words";
        let pos = find_sentence_break(text);
        // Returns 0 when no break found (start of text as fallback)
        assert_eq!(pos, 0);
    }

    #[test]
    fn test_merge_single_chunk() {
        let chunks = vec![RawChunk {
            content: "single".to_string(),
            chunk_type: ChunkType::Text,
            language: None,
            start_line: 1,
            end_line: 1,
            metadata: serde_json::json!({}),
        }];

        let merged = merge_small_chunks(chunks);
        assert_eq!(merged.len(), 1);
    }

    #[test]
    fn test_chunker_trait_object_usage() {
        let chunkers: Vec<Box<dyn Chunker>> = vec![
            Box::new(CodeChunker),
            Box::new(MarkdownChunker),
            Box::new(ConfigChunker),
            Box::new(TextChunker),
        ];

        for chunker in chunkers {
            let result = chunker.chunk("test content", "test.txt");
            assert_eq!(
                result.len(),
                1,
                "short content must produce exactly one chunk through the trait object"
            );
            assert_eq!(
                result[0].content.trim(),
                "test content",
                "the chunk must carry the input content"
            );
        }
    }

    // ====================== MULTIBYTE SAFETY TESTS ======================

    #[test]
    fn test_find_sentence_break_multibyte_long_text() {
        // Each "ابت " unit is 7 bytes (three 2-byte Arabic letters plus a
        // 1-byte space); 300 units plus a 12-byte trailing word are 2112
        // bytes, and `len - OVERLAP_BYTES` lands inside a letter. The
        // trailing word keeps the last space strictly inside the text so a
        // word break actually qualifies.
        let text = format!("{}{}", "ابت ".repeat(300), "نهايةا");
        assert!(text.len() > MAX_CHUNK_BYTES);
        let naive_offset = text.len() - OVERLAP_BYTES;
        assert!(
            !text.is_char_boundary(naive_offset),
            "fixture must place the naive byte offset inside a multi-byte character"
        );

        let pos = find_sentence_break(&text);
        assert!(
            text.is_char_boundary(pos),
            "returned break offset must be a char boundary"
        );
        assert!(pos > MIN_CHUNK_BYTES);
        assert!(pos <= text.len());
        assert!(text[..pos].ends_with(' '));
        assert!(
            text.len() - pos >= OVERLAP_BYTES,
            "split must leave the overlap region as the remainder"
        );
    }

    #[test]
    fn test_find_sentence_break_multibyte_short_text() {
        // 281 units of 7 bytes plus a 4-byte trailing word are 1971 bytes;
        // half of that (985) falls inside a multi-byte character. The
        // trailing word keeps the last space strictly inside the text.
        let text = format!("{}{}", "ابت ".repeat(281), "نه");
        assert!(text.len() <= MAX_CHUNK_BYTES);
        let naive_offset = text.len() / 2;
        assert!(
            !text.is_char_boundary(naive_offset),
            "fixture must place the naive byte offset inside a multi-byte character"
        );

        let pos = find_sentence_break(&text);
        assert!(
            text.is_char_boundary(pos),
            "returned break offset must be a char boundary"
        );
        assert!(pos > MIN_CHUNK_BYTES);
        assert!(text[..pos].ends_with(' '));
        assert!(
            pos * 2 <= text.len(),
            "break must stay inside the search window"
        );
    }

    #[test]
    fn test_find_sentence_break_multibyte_without_break_candidates() {
        // 700 three-byte characters are 2100 bytes; the search offset lands
        // mid-character and the text contains no break candidates, so the
        // function must return 0 without panicking.
        let text = "あ".repeat(700);
        assert!(text.len() > MAX_CHUNK_BYTES);
        let naive_offset = text.len() - OVERLAP_BYTES;
        assert!(
            !text.is_char_boundary(naive_offset),
            "fixture must place the naive byte offset inside a multi-byte character"
        );

        assert_eq!(find_sentence_break(&text), 0);
    }

    #[test]
    fn test_find_sentence_break_multibyte_sentence_punctuation() {
        // 100 three-byte characters, then ". ", then 102 more three-byte
        // characters: 608 bytes total, and the half-length offset (304) falls
        // inside the second run, after the ASCII sentence break.
        let text = format!("{}. {}", "あ".repeat(100), "ん".repeat(102));
        assert!(text.len() <= MAX_CHUNK_BYTES);
        let naive_offset = text.len() / 2;
        assert!(
            !text.is_char_boundary(naive_offset),
            "fixture must place the naive byte offset inside a multi-byte character"
        );

        let pos = find_sentence_break(&text);
        assert!(
            text.is_char_boundary(pos),
            "returned break offset must be a char boundary"
        );
        assert!(text[..pos].ends_with('.'));
        assert!(pos > MIN_CHUNK_BYTES);
        assert!(
            pos * 2 <= text.len(),
            "break must stay inside the search window"
        );
    }

    #[test]
    fn test_find_sentence_break_four_byte_long_text() {
        // 300 four-byte characters, then ". ", then 300 more plus one ASCII
        // byte: 2403 bytes total, and `len - OVERLAP_BYTES` lands inside a
        // character of the second run.
        let text = format!("{}. {}x", "😀".repeat(300), "😀".repeat(300));
        assert!(text.len() > MAX_CHUNK_BYTES);
        let naive_offset = text.len() - OVERLAP_BYTES;
        assert!(
            !text.is_char_boundary(naive_offset),
            "fixture must place the naive byte offset inside a multi-byte character"
        );

        let pos = find_sentence_break(&text);
        assert!(
            text.is_char_boundary(pos),
            "returned break offset must be a char boundary"
        );
        assert!(text[..pos].ends_with('.'));
        assert!(pos > MIN_CHUNK_BYTES);
        assert!(
            text.len() - pos >= OVERLAP_BYTES,
            "split must leave the overlap region as the remainder"
        );
    }

    #[test]
    fn test_find_sentence_break_four_byte_short_text() {
        // 150 four-byte characters, then ". ", then 200 more plus one ASCII
        // byte: 1403 bytes total, and the half-length offset lands inside a
        // character of the second run, after the sentence break.
        let text = format!("{}. {}x", "😀".repeat(150), "😀".repeat(200));
        assert!(text.len() <= MAX_CHUNK_BYTES);
        let naive_offset = text.len() / 2;
        assert!(
            !text.is_char_boundary(naive_offset),
            "fixture must place the naive byte offset inside a multi-byte character"
        );

        let pos = find_sentence_break(&text);
        assert!(
            text.is_char_boundary(pos),
            "returned break offset must be a char boundary"
        );
        assert!(text[..pos].ends_with('.'));
        assert!(pos > MIN_CHUNK_BYTES);
        assert!(
            pos * 2 <= text.len(),
            "break must stay inside the search window"
        );
    }

    #[test]
    fn test_text_chunker_preserves_multibyte_arabic_content() {
        // Varying word counts per line keep byte offsets from aligning with
        // character boundaries while the document crosses MAX_CHUNK_BYTES.
        let mut content = String::new();
        for i in 0..40 {
            let words = i % 5 + 4;
            content.push_str(&"ابجد ".repeat(words));
            content.push('\n');
        }
        assert!(content.len() > MAX_CHUNK_BYTES);

        let chunks = TextChunker.chunk(&content, "arabic.txt");
        assert!(chunks.len() > 1, "content above the chunk limit must split");
        for chunk in &chunks {
            assert!(chunk.content.len() <= ABSOLUTE_MAX_CHUNK_BYTES);
        }
        let reconstructed: String = chunks.iter().map(|c| c.content.as_str()).collect();
        assert_eq!(reconstructed, content, "chunking must not lose characters");
    }

    #[test]
    fn test_text_chunker_force_splits_lines_beyond_the_hard_limit() {
        // A single line longer than the hard limit offers no natural break;
        // chunk sizes must stay bounded regardless, with no content lost.
        let ascii_line = format!("{}\n", "word".repeat(2500));
        let emoji_line = format!("{}\n", "😀".repeat(1500));
        for content in [ascii_line, emoji_line] {
            assert!(content.len() > ABSOLUTE_MAX_CHUNK_BYTES);

            let chunks = TextChunker.chunk(&content, "long-line.txt");
            assert!(
                chunks.len() > 1,
                "a line beyond the hard limit must be split"
            );
            for chunk in &chunks {
                assert!(chunk.content.len() <= ABSOLUTE_MAX_CHUNK_BYTES);
            }
            let reconstructed: String = chunks.iter().map(|c| c.content.as_str()).collect();
            assert_eq!(reconstructed, content, "chunking must not lose characters");
        }
    }

    #[test]
    fn test_text_chunker_preserves_multibyte_cjk_content() {
        let line = format!("{}\n", "こんにちは、世界。".repeat(10));
        let content = line.repeat(15);
        assert!(content.len() > MAX_CHUNK_BYTES);

        let chunks = TextChunker.chunk(&content, "cjk.txt");
        assert!(chunks.len() > 1, "content above the chunk limit must split");
        for chunk in &chunks {
            assert!(chunk.content.len() <= ABSOLUTE_MAX_CHUNK_BYTES);
        }
        let reconstructed: String = chunks.iter().map(|c| c.content.as_str()).collect();
        assert_eq!(reconstructed, content, "chunking must not lose characters");
    }

    #[test]
    fn test_markdown_chunker_splits_headingless_content_beyond_hard_limit() {
        // A document with no ## headings accumulates as one section; it must
        // still be split into bounded pieces.
        let content = format!("{}\n", "paragraph text without headings. ".repeat(160));
        assert!(content.len() > ABSOLUTE_MAX_CHUNK_BYTES);

        let chunks = MarkdownChunker.chunk(&content, "long.md");
        assert!(chunks.len() > 1);
        for chunk in &chunks {
            assert!(chunk.content.len() <= ABSOLUTE_MAX_CHUNK_BYTES);
            assert_eq!(chunk.chunk_type, ChunkType::Markdown);
        }
        let reconstructed: String = chunks.iter().map(|c| c.content.as_str()).collect();
        assert_eq!(reconstructed, content, "chunking must not lose characters");
    }

    #[test]
    fn test_code_chunker_splits_single_expression_beyond_hard_limit() {
        // A file whose AST is one top-level expression (e.g. minified code)
        // bypasses statement-boundary splitting and must still be bounded.
        let content = format!("console.log(\"{}\");\n", "a".repeat(5000));
        assert!(content.len() > ABSOLUTE_MAX_CHUNK_BYTES);

        let chunks = CodeChunker.chunk(&content, "minified.js");
        assert!(chunks.len() > 1);
        for chunk in &chunks {
            assert!(chunk.content.len() <= ABSOLUTE_MAX_CHUNK_BYTES);
            assert_eq!(chunk.chunk_type, ChunkType::Code);
        }
        assert_eq!(chunks[0].language.as_deref(), Some("javascript"));
    }

    #[test]
    fn test_config_chunker_splits_single_key_beyond_hard_limit() {
        // One top-level key with a huge nested value forms a single chunk by
        // key boundaries; it must still be split into bounded pieces.
        let content = format!("root:\n  data: {}\n", "v".repeat(5000));
        assert!(content.len() > ABSOLUTE_MAX_CHUNK_BYTES);

        let chunks = ConfigChunker.chunk(&content, "big.yaml");
        assert!(chunks.len() > 1);
        for chunk in &chunks {
            assert!(chunk.content.len() <= ABSOLUTE_MAX_CHUNK_BYTES);
            assert_eq!(chunk.chunk_type, ChunkType::Config);
        }
    }

    #[test]
    fn test_text_chunker_counts_words_when_no_break_exists() {
        // A chunk emitted without a natural break still reports its real
        // word count instead of a hardcoded zero.
        let content = format!("{}\n{}\n", "x".repeat(1990) + " tail", "y".repeat(50));
        let chunks = TextChunker.chunk(&content, "words.txt");
        assert!(chunks.len() > 1);
        assert_eq!(
            chunks[0].metadata.get("wordCount"),
            Some(&serde_json::json!(2))
        );
    }

    #[test]
    fn test_text_chunker_split_tail_keeps_its_true_start_line() {
        // Line 1 holds no break candidates; line 2 carries the only sentence
        // break, and lines 3..9 push the buffer past the limit so the split
        // fires while line 10 is being appended. The retained tail is the
        // rest of line 2 plus lines 3..10, so the second chunk must start on
        // line 2 — the line it actually continues — not on line 10.
        let mut content = String::new();
        content.push_str(&format!("{}\n", "a".repeat(200)));
        content.push_str(&format!("Second line breaks here. {}\n", "b".repeat(175)));
        for _ in 0..7 {
            content.push_str(&format!("{}\n", "c".repeat(200)));
        }
        content.push_str(&format!("{}\n", "d".repeat(191)));
        assert_eq!(content.len(), 2001, "fixture must cross the chunk limit");

        let chunks = TextChunker.chunk(&content, "drift.txt");
        assert_eq!(chunks.len(), 2, "fixture must produce exactly one split");
        assert_eq!(chunks[0].start_line, 1);
        assert_eq!(
            chunks[0].end_line, 2,
            "the first piece ends on the line holding its last character"
        );
        assert_eq!(
            chunks[1].start_line, 2,
            "the tail continues line 2, where the break sits"
        );
        assert_eq!(chunks[1].end_line, 10);
        let tail_first_line = chunks[1].content.lines().next().unwrap_or_default();
        assert!(
            tail_first_line.starts_with(' ') && tail_first_line.contains("bbbb"),
            "the tail must begin with line 2's remainder, got {tail_first_line:?}"
        );

        let reconstructed: String = chunks.iter().map(|c| c.content.as_str()).collect();
        assert_eq!(reconstructed, content, "chunking must not lose characters");
    }

    #[test]
    fn test_text_chunker_line_break_split_ends_before_the_newline_it_swallowed() {
        // No sentence punctuation anywhere: the split falls back to the last
        // newline inside the search window. The piece keeps that newline, so
        // it must end on the line the newline terminates (not on the buffer's
        // last line), and the tail must start on the following line.
        let mut content = String::new();
        for _ in 0..9 {
            content.push_str(&format!("{}\n", "w".repeat(150)));
        }
        content.push_str(&format!("{}\n", "x".repeat(650)));

        let chunks = TextChunker.chunk(&content, "newline-split.txt");
        assert_eq!(chunks.len(), 2, "fixture must produce exactly one split");
        assert_eq!(chunks[0].start_line, 1);
        assert_eq!(
            chunks[0].end_line, 4,
            "the piece ends on the line its trailing newline terminates"
        );
        assert_eq!(chunks[1].start_line, 5, "the tail starts on the next line");
        assert_eq!(chunks[1].end_line, 10);

        let reconstructed: String = chunks.iter().map(|c| c.content.as_str()).collect();
        assert_eq!(reconstructed, content, "chunking must not lose characters");
    }

    #[test]
    fn test_chunk_metadata_truncates_multibyte_imports_on_char_boundary() {
        // Each import is 28 bytes of two-byte Arabic letters; 18 imports
        // joined with newlines are 521 bytes, placing the 500-byte cut
        // inside a letter (the last import starts at byte 493, so byte 500
        // falls mid-character).
        let import = "استخدام".repeat(2);
        assert_eq!(import.len(), 28);
        let imports: Vec<String> = vec![import; 18];
        let joined = imports.join("\n");
        assert_eq!(joined.len(), 521);
        assert!(
            !joined.is_char_boundary(500),
            "fixture must place the 500-byte cut inside a multi-byte character"
        );

        let metadata = build_chunk_metadata(&[], &imports, None);
        let truncated = metadata
            .get("imports")
            .and_then(|v| v.as_str())
            .expect("imports metadata must be a string");
        assert!(truncated.ends_with("..."));
        let body = &truncated[..truncated.len() - 3];
        assert!(
            joined.starts_with(body),
            "truncation must keep a valid character-boundary prefix"
        );
        assert!(body.len() <= 500);
    }
}
