//! Core logger implementation for Musaed's structured tracing domain.
//!
//! This module provides the channel-based logging infrastructure that
//! supports both `log` and `tracing` crates through a unified backend.

use chrono;
use log::LevelFilter;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::OnceLock;
use tauri::Manager;
use tracing::field::{Field, Visit};
use tracing::{self, Event, Subscriber};
use tracing_subscriber::layer::Layer;

static LOGGER: OnceLock<ChannelLogger> = OnceLock::new();

/// Bounded channel capacity for log messages. When the writer thread falls
/// behind, new messages are dropped rather than queued unboundedly — lossy
/// logging must never OOM the app (Rust #14).
const LOG_CHANNEL_CAPACITY: usize = 4096;

/// Roll the log file once it exceeds this many bytes (5 MiB).
const LOG_MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;

/// Number of rotated log files to retain (musaed.log, musaed.log.1, ...).
const LOG_ROTATION_KEEP: usize = 3;

/// Envelope for log messages sent through the channel.
pub enum LogMsg {
    Line(String),
    Flush,
    /// Flush request that acknowledges on the carried sender once the
    /// writer thread has drained every message queued ahead of it.
    FlushAck(tokio::sync::oneshot::Sender<()>),
}

/// Formats one backend log record as a single sanitized line.
///
/// User-controlled values (conversation titles, search queries) can contain
/// newlines and control bytes; the shared entry sanitizer collapses them so
/// one record can never forge additional `[timestamp] level` lines, strips
/// ANSI escapes, and bounds the record length. The
/// `[timestamp] level - payload` layout stays stable for the log-tail parser.
fn format_log_line(timestamp: &str, level: &str, payload: Option<&str>) -> String {
    let raw = match payload {
        Some(payload) => format!("[{timestamp}] {level} - {payload}"),
        None => format!("[{timestamp}] {level}"),
    };
    format!("{}\n", super::sanitizer::sanitize_log_entry(&raw))
}

/// Visitor to collect fields from a tracing event.
#[derive(Default)]
struct Fields {
    parts: Vec<String>,
}

impl Visit for Fields {
    fn record_str(&mut self, field: &Field, value: &str) {
        self.parts.push(format!("{}: {}", field.name(), value));
    }
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        self.parts.push(format!("{}: {:?}", field.name(), value));
    }
    fn record_i64(&mut self, field: &Field, value: i64) {
        self.parts.push(format!("{}: {}", field.name(), value));
    }
    fn record_u64(&mut self, field: &Field, value: u64) {
        self.parts.push(format!("{}: {}", field.name(), value));
    }
    fn record_bool(&mut self, field: &Field, value: bool) {
        self.parts.push(format!("{}: {}", field.name(), value));
    }
}

/// A tracing layer that forwards events to the ChannelLogger's channel.
pub struct TracingLayer {
    tx: mpsc::SyncSender<LogMsg>,
}

impl TracingLayer {
    /// Create a new TracingLayer with a sender.
    pub fn new(tx: mpsc::SyncSender<LogMsg>) -> Self {
        Self { tx }
    }
}

impl<S> Layer<S> for TracingLayer
where
    S: Subscriber,
{
    fn on_event(&self, event: &Event<'_>, _ctx: tracing_subscriber::layer::Context<'_, S>) {
        let timestamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
        let level = event.metadata().level();
        let mut fields = Fields::default();
        event.record(&mut fields);
        let message = if fields.parts.is_empty() {
            format_log_line(&timestamp.to_string(), &level.to_string(), None)
        } else {
            format_log_line(
                &timestamp.to_string(),
                &level.to_string(),
                Some(&fields.parts.join(", ")),
            )
        };
        let _ = self.tx.send(LogMsg::Line(message));
    }
}

pub struct ChannelLogger {
    tx: mpsc::SyncSender<LogMsg>,
}

impl ChannelLogger {
    fn new(tx: mpsc::SyncSender<LogMsg>) -> Self {
        Self { tx }
    }

    pub fn global() -> &'static ChannelLogger {
        LOGGER.get().expect("Logger not initialized")
    }

    /// Send a pre-formatted line directly through the channel.
    /// Used by logging commands to route frontend entries through the same writer.
    pub fn log_direct(line: String) {
        if let Some(logger) = LOGGER.get() {
            let _ = logger.tx.send(LogMsg::Line(line));
        }
    }
}

/// Whether the channel logger has been installed by app setup. Callers use
/// this to skip flush-waiting entirely before initialization (the state can
/// never change mid-run) instead of misreading it as "channel full".
pub fn channel_logger_available() -> bool {
    LOGGER.get().is_some()
}

/// Requests a flush and returns a receiver that resolves once the writer
/// thread has flushed everything queued ahead of the request. Returns
/// `None` when the channel is momentarily full — callers that need the
/// ack must retry until their deadline, because a full channel drains as
/// the writer consumes messages. Returns `None` only after the caller has
/// ruled out the uninitialized case via [`channel_logger_available`].
pub fn flush_channel_logger_acked() -> Option<tokio::sync::oneshot::Receiver<()>> {
    let logger = LOGGER.get()?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    logger.tx.try_send(LogMsg::FlushAck(tx)).ok()?;
    Some(rx)
}

impl log::Log for ChannelLogger {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.level() <= LevelFilter::Info
    }

    fn log(&self, record: &log::Record) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let timestamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
        let message = format_log_line(
            &timestamp.to_string(),
            &record.level().to_string(),
            Some(&record.args().to_string()),
        );

        let _ = self.tx.send(LogMsg::Line(message.clone()));

        #[cfg(debug_assertions)]
        {
            let _ = std::io::stderr().write_all(message.as_bytes());
            let _ = std::io::stderr().flush();
        }
    }

    fn flush(&self) {
        let _ = self.tx.send(LogMsg::Flush);
    }
}

/// Rotates the log file: `musaed.log` → `musaed.log.1` → `musaed.log.2` …
/// keeping at most [`LOG_ROTATION_KEEP`] backups. Returns a fresh append
/// handle to the (now empty) primary log path.
fn rotate_log_file(log_path: &Path) -> std::io::Result<std::fs::File> {
    // Shift existing backups up by one, oldest first.
    for i in (1..LOG_ROTATION_KEEP).rev() {
        let from = log_path.with_extension(format!("log.{}", i));
        let to = log_path.with_extension(format!("log.{}", i + 1));
        if from.exists() {
            let _ = std::fs::remove_file(&to);
            let _ = std::fs::rename(&from, &to);
        }
    }
    // Move the current file to .1, then reopen a fresh primary.
    let backup = log_path.with_extension("log.1");
    let _ = std::fs::remove_file(&backup);
    if log_path.exists() {
        let _ = std::fs::rename(log_path, &backup);
    }
    OpenOptions::new().create(true).append(true).open(log_path)
}

/// Background writer thread: owns the file handle, drains the channel, and
/// flushes periodically to avoid per-write syscall overhead. Rolls the file
/// once it exceeds [`LOG_MAX_FILE_BYTES`] so a single unbounded musaed.log
/// can't fill the disk (Tauri F4).
fn writer_thread(mut file: std::fs::File, log_path: PathBuf, rx: mpsc::Receiver<LogMsg>) {
    // Flush every N messages to amortize syscall cost.
    const FLUSH_INTERVAL: usize = 64;
    let mut unflushed: usize = 0;
    let mut bytes_written: u64 = 0;

    for msg in rx.iter() {
        match msg {
            LogMsg::Line(line) => {
                let _ = file.write_all(line.as_bytes());
                bytes_written += line.len() as u64;
                unflushed += 1;
                if unflushed >= FLUSH_INTERVAL {
                    let _ = file.flush();
                    unflushed = 0;
                }
                if bytes_written >= LOG_MAX_FILE_BYTES {
                    let _ = file.flush();
                    match rotate_log_file(&log_path) {
                        Ok(fresh) => {
                            file = fresh;
                            bytes_written = 0;
                            unflushed = 0;
                        }
                        Err(e) => {
                            // Rotation failed — keep writing to the current
                            // handle rather than dropping logs entirely.
                            tracing::warn!("Log rotation failed: {}", e);
                        }
                    }
                }
            }
            LogMsg::Flush => {
                let _ = file.flush();
                unflushed = 0;
            }
            LogMsg::FlushAck(ack) => {
                let _ = file.flush();
                unflushed = 0;
                // Acknowledge only after the flush so the waiter knows the
                // bytes are on disk. A dropped receiver (timed-out waiter)
                // is not an error.
                let _ = ack.send(());
            }
        }
    }
}

/// Resolves the path to the application log file, creating directories if needed.
pub fn get_log_path<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to get app data dir: {}", e))?;

    let log_dir = data_dir.join("musaed").join("logs");
    std::fs::create_dir_all(&log_dir).map_err(|e| e.to_string())?;
    Ok(log_dir.join("musaed.log"))
}

/// Lists the rotated-backup paths for a primary log path, oldest first
/// (`musaed.log.1` … `musaed.log.LOG_ROTATION_KEEP`), derived with the same
/// `with_extension` convention [`rotate_log_file`] uses so the clear path and
/// rotation can never disagree about which files exist.
pub(crate) fn rotated_log_paths(log_path: &Path) -> Vec<PathBuf> {
    (1..=LOG_ROTATION_KEEP)
        .map(|i| log_path.with_extension(format!("log.{i}")))
        .collect()
}

/// Empties the primary log file and removes every rotated backup inside one
/// blocking section.
///
/// The primary is truncated FIRST: rotation only ever relocates the current
/// primary's contents into a backup, so once the primary is emptied no
/// concurrent rotation can repopulate a backup with cleared content. Deleting
/// the backups before truncation would allow exactly that rotation — moving
/// the not-yet-truncated primary into `.1` — to resurrect the cleared bytes.
/// Missing files (no backups yet, or no primary) are not errors.
pub(crate) fn clear_log_files(log_path: &Path) -> std::io::Result<()> {
    if log_path.exists() {
        std::fs::write(log_path, b"")?;
    }
    for backup in rotated_log_paths(log_path) {
        let _ = std::fs::remove_file(backup);
    }
    Ok(())
}

/// Reads the most recent `max_lines` lines from the log file, scanning at
/// most `max_bytes` from the end of the file. Returns an empty Vec when the
/// file does not exist yet or cannot be read; a diagnostics read must never
/// fail loudly just because the log file is missing or locked.
///
/// When the scan window starts mid-file, the first segment of the window can
/// be a torn line (or a torn multi-byte character, converted lossily). The
/// byte preceding the window is probed to tell that case apart from a window
/// that happens to open exactly on a line boundary: a torn segment is
/// dropped, a boundary-aligned window keeps its complete first line.
pub fn read_log_tail(log_path: &Path, max_lines: usize, max_bytes: u64) -> Vec<String> {
    use std::io::{Read, Seek, SeekFrom};

    let Ok(mut file) = std::fs::File::open(log_path) else {
        return Vec::new();
    };
    let len = match file.metadata() {
        Ok(meta) => meta.len(),
        Err(_) => return Vec::new(),
    };
    let start = len.saturating_sub(max_bytes);
    // Probe the byte just before the window. If it is a newline, the window
    // opens exactly at a line boundary and its first line is complete; any
    // other byte (or a failed probe, conservatively) means the first segment
    // is a continuation of an older line and must be dropped.
    let mut boundary_aligned = false;
    if start > 0 {
        let mut probe = [0u8; 1];
        if file.seek(SeekFrom::Start(start - 1)).is_ok() && file.read_exact(&mut probe).is_ok() {
            boundary_aligned = probe[0] == b'\n';
        }
        if file.seek(SeekFrom::Start(start)).is_err() {
            return Vec::new();
        }
    }
    let mut bytes = Vec::new();
    if file.read_to_end(&mut bytes).is_err() {
        return Vec::new();
    }
    let content = String::from_utf8_lossy(&bytes);

    let mut lines: Vec<String> = content.lines().map(Into::into).collect();
    if start > 0 && !boundary_aligned && !lines.is_empty() {
        lines.remove(0);
    }
    if lines.len() > max_lines {
        lines.drain(..lines.len() - max_lines);
    }
    lines
}

/// Initializes the file logger and returns the channel sender.
/// This sender can be used to create a tracing layer.
pub fn init_file_logger<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<mpsc::SyncSender<LogMsg>, String> {
    let log_path = get_log_path(app)?;

    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| format!("Failed to create log file: {}", e))?;

    let (tx, rx) = mpsc::sync_channel::<LogMsg>(LOG_CHANNEL_CAPACITY);
    let log_path_display = log_path.display().to_string();

    std::thread::Builder::new()
        .name("musaed-log-writer".into())
        .spawn(move || writer_thread(file, log_path, rx))
        .map_err(|e| format!("Failed to spawn log writer thread: {}", e))?;

    let logger = ChannelLogger::new(tx);

    LOGGER
        .set(logger)
        .map_err(|_| "Logger already initialized".to_string())?;

    log::set_boxed_logger(Box::new(ChannelLogger::global()))
        .map_err(|e| format!("Failed to set logger: {}", e))?;

    #[cfg(debug_assertions)]
    {
        log::set_max_level(LevelFilter::Debug);
    }
    #[cfg(not(debug_assertions))]
    {
        log::set_max_level(LevelFilter::Info);
    }

    log::info!("✅ File logger initialized at: {}", log_path_display);

    Ok(LOGGER.get().unwrap().tx.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::validation::MAX_LOG_ENTRY_LEN;

    /// Writes the given content to a temp log file. The returned guard
    /// removes the directory (and the file) when it goes out of scope.
    fn temp_log(content: &[u8]) -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("musaed.log");
        std::fs::write(&path, content).expect("write log fixture");
        (dir, path)
    }

    #[test]
    fn format_log_line_collapses_multiline_payload_into_one_line() {
        let line = format_log_line(
            "2026-01-01 00:00:00.000",
            "INFO",
            Some("Updating conversation: title=line one\nline two"),
        );
        let trimmed = line.trim_end_matches('\n');
        assert!(trimmed.starts_with("[2026-01-01 00:00:00.000] INFO - "));
        assert!(!trimmed.contains('\n'), "record must stay single-line");
        assert!(trimmed.contains("title=line one line two"));
    }

    #[test]
    fn format_log_line_without_payload_keeps_the_level_only_shape() {
        let line = format_log_line("2026-01-01 00:00:00.000", "WARN", None);
        assert_eq!(line, "[2026-01-01 00:00:00.000] WARN\n");
    }

    #[test]
    fn format_log_line_strips_ansi_escapes_from_payloads() {
        let line = format_log_line(
            "2026-01-01 00:00:00.000",
            "INFO",
            Some("\x1b[31mred\x1b[0m"),
        );
        assert!(line.contains("red"));
        assert!(!line.contains('\x1b'));
    }

    #[test]
    fn format_log_line_truncates_overlong_payloads() {
        let payload = "x".repeat(MAX_LOG_ENTRY_LEN + 500);
        let line = format_log_line("2026-01-01 00:00:00.000", "INFO", Some(&payload));
        let trimmed = line.trim_end_matches('\n');
        assert!(trimmed.ends_with("... [TRUNCATED]"));
        assert!(trimmed.chars().count() <= MAX_LOG_ENTRY_LEN);
    }

    #[test]
    fn tracing_layer_renders_multiline_field_values_as_one_log_line() {
        use tracing_subscriber::layer::SubscriberExt;

        let (tx, rx) = mpsc::sync_channel::<LogMsg>(16);
        let subscriber = tracing_subscriber::registry().with(TracingLayer::new(tx));

        tracing::subscriber::with_default(subscriber, || {
            tracing::info!(
                title = "line one\nline two",
                query = "q1\nq2",
                "Updating conversation"
            );
        });

        let line = match rx.recv() {
            Ok(LogMsg::Line(line)) => line,
            Ok(_) => panic!("expected a log line message"),
            Err(e) => panic!("channel closed before the record arrived: {e}"),
        };
        let trimmed = line.trim_end_matches('\n');
        assert!(
            !trimmed.contains('\n'),
            "record must stay single-line, got: {trimmed:?}"
        );
        assert!(trimmed.contains("title: line one line two"));
        assert!(trimmed.contains("query: q1 q2"));
        assert!(trimmed.contains("message: Updating conversation"));
    }

    #[test]
    fn rotated_log_paths_follow_the_rotation_naming_convention() {
        let paths = rotated_log_paths(Path::new("/data/logs/musaed.log"));
        let names: Vec<String> = paths
            .iter()
            .map(|p| {
                p.file_name()
                    .expect("file name")
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        assert_eq!(names, vec!["musaed.log.1", "musaed.log.2", "musaed.log.3"]);
    }

    #[test]
    fn clear_log_files_empties_the_primary_and_removes_rotated_backups() {
        let dir = tempfile::tempdir().expect("tempdir");
        let log_path = dir.path().join("musaed.log");
        std::fs::write(&log_path, b"cleared-content").expect("write primary");
        for i in 1..=3 {
            std::fs::write(
                dir.path().join(format!("musaed.log.{i}")),
                format!("backup-{i}"),
            )
            .expect("write backup");
        }
        let unrelated = dir.path().join("keep.txt");
        std::fs::write(&unrelated, b"keep").expect("write unrelated file");

        clear_log_files(&log_path).expect("clear");

        assert_eq!(std::fs::read(&log_path).expect("read primary"), b"");
        for i in 1..=3 {
            assert!(!dir.path().join(format!("musaed.log.{i}")).exists());
        }
        assert_eq!(std::fs::read(&unrelated).expect("read unrelated"), b"keep");
    }

    #[test]
    fn clear_log_files_succeeds_when_no_log_files_exist() {
        let dir = tempfile::tempdir().expect("tempdir");
        let log_path = dir.path().join("musaed.log");
        clear_log_files(&log_path).expect("clear without files");
        assert!(!log_path.exists());
    }

    #[test]
    fn rotation_after_a_clear_cannot_restore_cleared_content_into_a_backup() {
        // A rotation running after the clear must only ever relocate the
        // emptied primary: truncation-first ordering means cleared content
        // has nowhere left to be rotated from.
        let dir = tempfile::tempdir().expect("tempdir");
        let log_path = dir.path().join("musaed.log");
        std::fs::write(&log_path, b"cleared-content").expect("write primary");
        clear_log_files(&log_path).expect("clear");

        rotate_log_file(&log_path).expect("rotate after clear");

        let rotated = std::fs::read(dir.path().join("musaed.log.1")).expect("read rotated");
        assert!(rotated.is_empty());
    }

    #[test]
    fn read_log_tail_returns_missing_file_as_empty() {
        let path = std::env::temp_dir().join("musaed-log-tail-missing-does-not-exist.log");
        let _ = std::fs::remove_file(&path);
        assert!(read_log_tail(&path, 10, 1024).is_empty());
    }

    #[test]
    fn read_log_tail_returns_lines_in_original_order() {
        let (_dir, path) = temp_log(b"line-1\nline-2\nline-3\n");
        let lines = read_log_tail(&path, 10, 1024);
        assert_eq!(lines, vec!["line-1", "line-2", "line-3"]);
    }

    #[test]
    fn read_log_tail_limits_to_the_requested_line_count() {
        let (_dir, path) = temp_log(b"line-1\nline-2\nline-3\nline-4\n");
        let lines = read_log_tail(&path, 2, 1024);
        assert_eq!(lines, vec!["line-3", "line-4"]);
    }

    #[test]
    fn read_log_tail_drops_line_torn_by_the_byte_window() {
        let first = "a".repeat(64);
        let content = format!("{first}\nline-2\nline-3\n");
        let (_dir, path) = temp_log(content.as_bytes());
        // The window opens inside line one, so the torn segment must not
        // appear in the result.
        let lines = read_log_tail(&path, 10, (content.len() - first.len()) as u64);
        assert_eq!(lines, vec!["line-2", "line-3"]);
    }

    #[test]
    fn read_log_tail_keeps_first_line_when_window_lands_on_line_boundary() {
        // "aaa\n" is 4 bytes; a window starting at byte 4 opens exactly on
        // the boundary after the first line, so "bbb" is complete and must
        // be kept, not discarded as a torn segment.
        let content = b"aaa\nbbb\nccc\n";
        let (_dir, path) = temp_log(content);
        let lines = read_log_tail(&path, 10, (content.len() - 4) as u64);
        assert_eq!(lines, vec!["bbb", "ccc"]);
    }

    #[test]
    fn read_log_tail_handles_multi_byte_content_without_panic() {
        let mut content: Vec<u8> = Vec::new();
        for i in 0..50 {
            writeln!(content, "[2026-01-01 00:00:{:02}] سطر عربي رقم {i}", i % 60).unwrap();
        }
        let (_dir, path) = temp_log(&content);
        // A generous byte window returns the requested line count with the
        // Arabic text intact.
        let lines = read_log_tail(&path, 10, 4096);
        assert_eq!(lines.len(), 10);
        assert!(lines.iter().all(|l| l.contains("سطر عربي")));
        // A tighter byte window returns fewer, still-complete lines.
        let short = read_log_tail(&path, 10, 256);
        assert!(short.len() < 10);
        assert!(short.iter().all(|l| l.contains("سطر عربي")));
    }

    #[test]
    fn read_log_tail_without_trailing_newline_keeps_last_line() {
        let (_dir, path) = temp_log(b"line-1\nline-2");
        let lines = read_log_tail(&path, 10, 1024);
        assert_eq!(lines, vec!["line-1", "line-2"]);
    }

    #[test]
    fn read_log_tail_on_empty_file_is_empty() {
        let (_dir, path) = temp_log(b"");
        assert!(read_log_tail(&path, 10, 1024).is_empty());
    }

    #[test]
    fn flush_ack_resolves_only_after_pending_lines_reach_the_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let log_path = dir.path().join("musaed.log");
        let file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .expect("open log");
        let (tx, rx) = mpsc::sync_channel::<LogMsg>(64);
        let writer_log_path = log_path.clone();
        std::thread::spawn(move || writer_thread(file, writer_log_path, rx));

        // Queue lines without flushing, then request the acknowledged flush.
        for i in 0..8 {
            tx.send(LogMsg::Line(format!("pending-{i}\n"))).unwrap();
        }
        let (ack_tx, ack_rx) = tokio::sync::oneshot::channel();
        tx.send(LogMsg::FlushAck(ack_tx)).unwrap();

        tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap()
            .block_on(async {
                tokio::time::timeout(std::time::Duration::from_secs(5), ack_rx)
                    .await
                    .expect("flush ack timed out")
                    .expect("ack sender dropped");
            });

        let on_disk = std::fs::read_to_string(&log_path).unwrap();
        for i in 0..8 {
            assert!(on_disk.contains(&format!("pending-{i}")));
        }
    }
}
