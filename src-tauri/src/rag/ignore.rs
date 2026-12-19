//! .gitignore-aware file walker configuration for RAG indexing.
//!
//! Uses the `ignore` crate (ripgrep's walker) to traverse project directories
//! while respecting .gitignore, .ignore, and custom patterns.

use crate::rag::error::{RagError, RagResult};
use ignore::overrides::OverrideBuilder;
use ignore::WalkBuilder;
use std::path::{Path, PathBuf};
use tracing;

// ====================== DEFAULT IGNORE PATTERNS ======================

/// Patterns that are always excluded from indexing.
const ALWAYS_IGNORE: &[&str] = &[
    // Version control
    ".git",
    ".svn",
    ".hg",
    // Dependency directories
    "node_modules",
    "vendor",
    ".venv",
    "venv",
    "env",
    "__pypackages__",
    // Build output
    "target",
    "dist",
    "build",
    "out",
    ".next",
    ".nuxt",
    ".output",
    "bin",
    "obj",
    // IDE / editor
    ".idea",
    ".vscode",
    "*.swp",
    "*.swo",
    // OS artifacts
    ".DS_Store",
    "Thumbs.db",
    // Secrets / sensitive
    ".env",
    ".env.*",
    "**/secrets/**",
    "**/credentials/**",
    "**/*.pem",
    "**/*.key",
    // Binary files
    "*.png",
    "*.jpg",
    "*.jpeg",
    "*.gif",
    "*.webp",
    "*.ico",
    "*.woff",
    "*.woff2",
    "*.ttf",
    "*.eot",
    "*.mp3",
    "*.mp4",
    "*.zip",
    "*.gz",
    "*.tar",
    "*.so",
    "*.dll",
    "*.dylib",
    "*.exe",
    "*.o",
    "*.a",
    "*.lib",
    "*.pyc",
    "*.class",
    "*.jar",
    "*.wasm",
    // Lock files
    "pnpm-lock.yaml",
    "package-lock.json",
    "yarn.lock",
    "Gemfile.lock",
    "Cargo.lock",
    // Large data files
    "*.sqlite3",
    "*.db",
    "*.parquet",
    "*.csv",
    // Log files
    "*.log",
];

/// Maximum file size to index (1 MB). Larger files are skipped.
const MAX_FILE_SIZE: u64 = 1024 * 1024;

/// Maximum number of files to index per project (safety cap).
const MAX_FILES_PER_PROJECT: usize = 50_000;

/// Binary file check: read first 8KB and look for null bytes.
const BINARY_CHECK_SIZE: usize = 8192;

// ====================== FILE DISCOVERY ======================

/// Result of file discovery.
#[derive(Debug, Clone)]
pub struct DiscoveredFile {
    pub path: PathBuf,
    pub relative_path: String,
    pub size: u64,
}

/// What a directory walk observed, separate from the indexable files it
/// produced.
///
/// `files` is the corpus to index. `enumerated_entries` counts the entries
/// the walker yielded below the root — every directory and file the ignore
/// rules let it list, whether or not the entry ends up indexable. A walk
/// that produced no files is only trustworthy as "the folder holds nothing
/// indexable" when it also enumerated at least one such entry; zero files
/// with zero enumerated entries means the listing itself could not be read
/// (or the folder is truly empty), a state that must not be interpreted as
/// corpus removal by callers deciding on deletions.
#[derive(Debug, Clone)]
pub struct DiscoveryOutcome {
    pub files: Vec<DiscoveredFile>,
    pub enumerated_entries: usize,
}

/// Walk a project directory respecting ignore patterns.
/// Returns the discoverable files with their sizes, plus the walk-health
/// signal described on [`DiscoveryOutcome`].
pub fn discover_files(
    project_path: &Path,
    extra_ignore_patterns: &[String],
) -> RagResult<DiscoveryOutcome> {
    if !project_path.exists() {
        return Err(RagError::Config(format!(
            "Project path does not exist: {:?}",
            project_path
        )));
    }
    if !project_path.is_dir() {
        return Err(RagError::Config(format!(
            "Project path is not a directory: {:?}",
            project_path
        )));
    }

    let mut builder = WalkBuilder::new(project_path);
    builder
        .hidden(false) // Include hidden files (user may want to index .config files)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .follow_links(false)
        .max_filesize(Some(MAX_FILE_SIZE));

    // Add always-ignore patterns
    let mut override_builder = OverrideBuilder::new(project_path);
    for pattern in ALWAYS_IGNORE {
        override_builder
            .add(&format!("!{}", pattern))
            .map_err(|e| {
                RagError::Config(format!("Invalid ignore pattern '{}': {}", pattern, e))
            })?;
    }

    // Add user-provided extra ignore patterns
    for pattern in extra_ignore_patterns {
        override_builder
            .add(&format!("!{}", pattern))
            .map_err(|e| {
                RagError::Config(format!("Invalid ignore pattern '{}': {}", pattern, e))
            })?;
    }

    let overrides = override_builder
        .build()
        .map_err(|e| RagError::Config(format!("Failed to build ignore overrides: {}", e)))?;

    builder.overrides(overrides);

    let mut files = Vec::new();
    let mut enumerated_entries: usize = 0;
    // Walk errors are reported at warn, but only the first one is logged in
    // full — a single unreadable subtree can otherwise flood the log with
    // near-identical entries. The total count is logged once after the walk
    // so the scale of the failure stays visible.
    let mut walk_error_count: usize = 0;
    let walker = builder.build();

    for entry in walker {
        match entry {
            Ok(entry) => {
                // Count every entry the walker actually yielded below the
                // root (directories and files alike). The root itself is
                // always yielded for a readable directory, so it carries no
                // information; entries below it are what prove the listing
                // was really read.
                if entry.depth() > 0 {
                    enumerated_entries += 1;
                }

                if files.len() >= MAX_FILES_PER_PROJECT {
                    tracing::warn!(
                        "File limit reached ({}) for project {:?}. Remaining files skipped.",
                        MAX_FILES_PER_PROJECT,
                        project_path
                    );
                    break;
                }

                if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                    continue;
                }

                let path = entry.path().to_path_buf();
                // Previously this silently stored `""` as the relative path
                // when `strip_prefix` failed, which corrupted the file record
                // (every key looked like the project root joined with "").
                // Skip the file with a diagnostic instead of recording silent
                // garbage.
                let relative = match path.strip_prefix(project_path) {
                    Ok(p) => {
                        // Canonical stored form: components joined with '/',
                        // independent of the OS separator. The frontend file
                        // browser and chunk lookups rebuild paths with '/', so
                        // the stored value must use the same shape on Windows
                        // (where to_string_lossy would emit '\') for exact
                        // `files.relative_path` matches. Repeated separators
                        // are collapsed as a side effect of component iteration.
                        p.components()
                            .map(|c| c.as_os_str().to_string_lossy())
                            .collect::<Vec<_>>()
                            .join("/")
                    }
                    Err(e) => {
                        tracing::warn!(
                            "Skipping file {:?}: path is not within project root {:?}: {}",
                            path,
                            project_path,
                            e
                        );
                        continue;
                    }
                };

                let metadata = match std::fs::metadata(&path) {
                    Ok(m) => m,
                    Err(e) => {
                        tracing::debug!("Skipping file {:?}: {}", path, e);
                        continue;
                    }
                };

                // Skip empty files
                if metadata.len() == 0 {
                    continue;
                }

                // Check if the file appears to be binary
                if is_binary_file(&path) {
                    tracing::debug!("Skipping binary file: {:?}", path);
                    continue;
                }

                files.push(DiscoveredFile {
                    path,
                    relative_path: relative,
                    size: metadata.len(),
                });
            }
            Err(e) => {
                walk_error_count += 1;
                if walk_error_count == 1 {
                    tracing::warn!(
                        "Filesystem walk error while discovering files in {:?}: {}",
                        project_path,
                        e
                    );
                }
            }
        }
    }

    if walk_error_count > 1 {
        tracing::warn!(
            "Filesystem walk reported {} errors total while discovering files in {:?}",
            walk_error_count,
            project_path
        );
    }

    tracing::info!("Discovered {} files in {:?}", files.len(), project_path);

    Ok(DiscoveryOutcome {
        files,
        enumerated_entries,
    })
}

/// Check if a file appears to be binary by reading the first few KB and looking
/// for null bytes.
fn is_binary_file(path: &Path) -> bool {
    match std::fs::File::open(path) {
        Ok(mut file) => {
            use std::io::Read;
            let mut buf = [0u8; BINARY_CHECK_SIZE];
            match file.read(&mut buf) {
                Ok(n) => {
                    let slice = &buf[..n];
                    slice.contains(&0)
                }
                Err(_) => true,
            }
        }
        Err(_) => true,
    }
}

/// Check if a file extension is supported for text-based indexing.
pub fn is_text_file(path: &Path) -> bool {
    match path.extension() {
        Some(ext) => {
            let ext_str = ext.to_string_lossy().to_lowercase();
            // Check against the binary extensions in ALWAYS_IGNORE
            let binary_exts = [
                "png", "jpg", "jpeg", "gif", "webp", "ico", "woff", "woff2", "ttf", "eot", "mp3",
                "mp4", "zip", "gz", "tar", "so", "dll", "dylib", "exe", "o", "a", "lib", "pyc",
                "class", "jar", "wasm",
            ];
            !binary_exts.contains(&ext_str.as_str())
        }
        None => true, // No extension — could be a text file (e.g., Makefile)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn setup_test_dir() -> PathBuf {
        let id = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("musaed_rag_ignore_test_{id}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        fs::create_dir_all(dir.join(".git/objects")).unwrap();
        fs::create_dir_all(dir.join("dist")).unwrap();

        fs::write(dir.join("src/main.rs"), "fn main() {}").unwrap();
        fs::write(dir.join("src/lib.rs"), "pub fn lib() {}").unwrap();
        fs::write(dir.join("node_modules/pkg/index.js"), "module.exports = {}").unwrap();
        fs::write(dir.join(".git/objects/abc"), "git object").unwrap();
        fs::write(dir.join("dist/bundle.js"), "compiled bundle").unwrap();
        fs::write(dir.join("README.md"), "# Test").unwrap();

        dir
    }

    #[test]
    fn test_discover_files_respects_gitignore() {
        let dir = setup_test_dir();
        let outcome = discover_files(&dir, &[]).unwrap();

        let paths: Vec<&str> = outcome
            .files
            .iter()
            .map(|f| f.relative_path.as_str())
            .collect();

        // Should include source files
        assert!(paths.iter().any(|p| p.contains("main.rs")));
        assert!(paths.iter().any(|p| p.contains("README.md")));

        // Should NOT include node_modules or .git or dist
        assert!(!paths.iter().any(|p| p.contains("node_modules")));
        assert!(!paths.iter().any(|p| p.contains(".git")));
        assert!(!paths.iter().any(|p| p.contains("dist")));

        // Cleanup
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_discover_files_extra_ignore_patterns() {
        let dir = setup_test_dir();
        let outcome = discover_files(&dir, &["*.rs".to_string()]).unwrap();

        let paths: Vec<&str> = outcome
            .files
            .iter()
            .map(|f| f.relative_path.as_str())
            .collect();

        // .rs files should be excluded by extra pattern
        assert!(!paths.iter().any(|p| p.ends_with(".rs")));

        // Cleanup
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_relative_paths_are_forward_slash_separated() {
        let dir = setup_test_dir();
        fs::create_dir_all(dir.join("src/deep")).unwrap();
        fs::write(dir.join("src/deep/module.rs"), "pub fn deep() {}").unwrap();

        let outcome = discover_files(&dir, &[]).unwrap();

        let nested = outcome
            .files
            .iter()
            .find(|f| f.relative_path.ends_with("module.rs"))
            .expect("nested file must be discovered");
        assert_eq!(nested.relative_path, "src/deep/module.rs");
        // For names without backslashes, the stored form must never carry
        // the Windows separator: it has to match the '/'-joined paths the
        // frontend rebuilds for lookups. (Names that CONTAIN a backslash are
        // legitimate on POSIX and covered by the dedicated test below.)
        assert!(
            outcome
                .files
                .iter()
                .all(|f| !f.relative_path.contains('\\')),
            "backslash found in {:?}",
            outcome
                .files
                .iter()
                .map(|f| &f.relative_path)
                .collect::<Vec<_>>()
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// On POSIX, backslash is a legal filename character: the walker must
    /// preserve it inside the single component rather than treat it as a
    /// separator (which is undefined behavior only Windows paths have).
    #[cfg(unix)]
    #[test]
    fn test_posix_filename_containing_backslash_stays_one_component() {
        let dir = setup_test_dir();
        fs::write(dir.join("a\\b.rs"), "fn main() {}").unwrap();

        let outcome = discover_files(&dir, &[]).unwrap();

        let named = outcome
            .files
            .iter()
            .find(|f| f.relative_path == "a\\b.rs")
            .expect("backslash-named file must be discovered");
        assert_eq!(named.relative_path, "a\\b.rs");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_discover_nonexistent_path() {
        let result = discover_files(Path::new("/nonexistent/path/12345"), &[]);
        assert!(result.is_err());
    }

    /// The walk-health signal behind the empty-listing rule: a directory
    /// holding content the ignore rules let the walker list must report
    /// enumerated entries below the root even when none of it is indexable
    /// (here: only an empty subdirectory and an ignored log file).
    #[test]
    fn test_discovery_reports_enumerated_entries_when_nothing_is_indexable() {
        let dir = setup_test_dir();
        // Strip everything indexable, leave listable content behind.
        fs::remove_file(dir.join("src/main.rs")).unwrap();
        fs::remove_file(dir.join("src/lib.rs")).unwrap();
        fs::remove_file(dir.join("README.md")).unwrap();
        fs::write(dir.join("run.log"), "ignored log line\n").unwrap();

        let outcome = discover_files(&dir, &[]).unwrap();
        assert!(
            outcome.files.is_empty(),
            "no indexable files remain: {:?}",
            outcome.files
        );
        assert!(
            outcome.enumerated_entries > 0,
            "the walk listed real directory content, which must be visible as enumerated entries"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// An empty project directory enumerates nothing below the root: zero
    /// files plus zero enumerated entries is exactly the ambiguous shape the
    /// indexing pipeline must refuse to act on (it is indistinguishable
    /// from a walk whose listing could not be read).
    #[test]
    fn test_discovery_of_empty_directory_enumerates_nothing_below_root() {
        let dir = setup_test_dir();
        for entry in [
            "src/main.rs",
            "src/lib.rs",
            "node_modules/pkg/index.js",
            ".git/objects/abc",
            "dist/bundle.js",
            "README.md",
        ] {
            fs::remove_file(dir.join(entry)).unwrap();
        }
        for entry in ["src", "node_modules", ".git", "dist"] {
            fs::remove_dir_all(dir.join(entry)).unwrap();
        }

        let outcome = discover_files(&dir, &[]).unwrap();
        assert!(outcome.files.is_empty());
        assert_eq!(
            outcome.enumerated_entries, 0,
            "a truly empty directory must not report enumerated entries below the root"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// A root whose listing cannot be read yields no files and no
    /// enumerated entries — the same zero/zero shape as an empty folder,
    /// which is why callers must refuse deletions on it rather than treat
    /// it as corpus removal.
    #[cfg(unix)]
    #[test]
    fn test_unreadable_root_walk_enumerates_nothing() {
        let dir = setup_test_dir();
        for entry in ["src/main.rs", "src/lib.rs", "README.md"] {
            fs::remove_file(dir.join(entry)).unwrap();
        }
        for entry in ["src", "node_modules", ".git", "dist"] {
            fs::remove_dir_all(dir.join(entry)).unwrap();
        }
        std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o000))
            .unwrap();

        // chmod-based permission tests are meaningless when running as root
        // (or with an equivalent capability): the mode does not restrict the
        // listing there, so the scenario cannot be exercised.
        if std::fs::read_dir(&dir).is_ok() {
            std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o755))
                .unwrap();
            let _ = fs::remove_dir_all(&dir);
            return;
        }

        let outcome = discover_files(&dir, &[]).unwrap();
        assert!(outcome.files.is_empty());
        assert_eq!(outcome.enumerated_entries, 0);

        std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_is_text_file() {
        assert!(is_text_file(Path::new("main.rs")));
        assert!(is_text_file(Path::new("config.json")));
        assert!(!is_text_file(Path::new("image.png")));
        assert!(!is_text_file(Path::new("lib.dll")));
    }
}
