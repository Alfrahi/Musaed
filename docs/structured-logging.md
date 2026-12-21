# Structured Logging System

Append-only structured logging with a bounded read-back path for the diagnostics UI. Implements the observability model from STANDARDS.md §13.

## Architecture

```
┌──────────────────────────┐     ┌─────────────┐     ┌──────────────────┐     ┌──────────────┐
│  Frontend (TypeScript)   │ → │  IPC Layer  │ → │  Rust Commands   │ → │  Rotating     │
│  logger.ts / ipc/trace.ts│     │  ipc.ts     │     │  logging/        │     │  log file     │
└──────────────────────────┘     └─────────────┘     └──────────────────┘     └──────────────┘
                                                          │  ▲
                                       cmd_logs_read ─────┘  └── LogViewer (settings)
```

The model is deliberately append-only: every entry is written once to the rotating log file and never mutated or deleted by the app itself. There is no server-side span registry or trace-context state; correlation across entries is achieved purely through the `traceId` field each entry carries. The only read path is the bounded tail read consumed by the Log Viewer, and the only destructive operation is the token-confirmed clear.

## Log Entry Fields

Every structured trace entry includes:

```typescript
{
  timestamp: string;      // ISO 8601, assigned by the backend on receipt
  traceId: string;        // UUID v4 — groups related entries
  spanId: string;         // UUID v4, assigned by the backend when omitted
  parentSpanId?: string;  // optional, caller-supplied
  feature: string;        // Feature domain (e.g., "chat", "rag", "ollama")
  action: string;         // Action name (e.g., "sendMessage", "indexProject")
  level: LogLevel;        // DEBUG | INFO | WARN | ERROR
  status?: TraceStatus;   // success | error | cancelled | timeout
  latencyMs?: number;     // Operation duration in milliseconds
  message: string;        // Human-readable description
  source: Source;         // frontend | backend | ipc
  context?: Record<string, unknown>; // Optional metadata
}
```

## Frontend Usage

### Trace API (append-only)

The frontend trace API lives in `apps/web/src/lib/ipc/trace.ts` and exposes a single operation:

```typescript
import { traceApi } from '@/lib/ipc/trace';

// Append a complete structured entry (fire-and-forget)
await traceApi.append({
  traceId, // generated via generateTraceId()
  feature: 'chat',
  action: 'sendMessage',
  level: 'INFO',
  status: 'success',
  latencyMs: 45,
  message: 'Message sent',
  source: 'frontend',
  context: { messageId: 'msg-123' },
});
```

The IPC latency layer uses the same pipeline: `callInternal` dispatches a `budget_violation` entry through `cmd_trace_append` whenever a command exceeds its latency budget (throttled per command), which is what feeds the violations panel in the diagnostics UI.

### One-Off Logging

For simple, non-structured logging use the `logger` utility in `apps/web/src/lib/logger.ts`. It sanitizes messages (redacts paths/URLs via the contract's `sanitizeError`), truncates messages at 2048 chars, redacts the structured context through the contract's `redactContext` (every string leaf and object key, so nested paths, URLs, and credentials never reach disk verbatim), bounds the serialized context at 4096 characters — beyond it the context degrades to a bounded `preview` value — and persists through `cmd_logs_append` when running inside Tauri:

```typescript
import { logger } from '@/lib/logger';

logger.info('Model loaded successfully', { model: 'llama3:latest', loadTimeMs: 234 });
logger.error('Indexing failed', { projectId: '123', reason: 'Database locked' });
logger.warn('...');
logger.debug('...'); // suppressed in production builds
```

Trace IDs are generated with `generateTraceId()` from `apps/web/src/lib/trace-id.ts` (UUID v4, with a deterministic fallback for environments without `crypto.randomUUID`).

## Backend Usage (Rust)

The Rust logging domain lives in `src-tauri/src/logging/` (module `crate::logging`). It defines the types `LogLevel`, `TraceStatus`, `TraceSource`, `TraceEntry`, and `TraceEntryInput` in `mod.rs`, and the thin-adapter service functions in `service.rs`.

### Appending a trace entry

The `cmd_trace_append` command validates the input (`validate_trace_input`: UUID trace id, feature/action/message lengths, context field-count and key-length caps), bounds every context value by its serialized length (`bound_context_values` — an oversized value becomes the `[CONTEXT TRUNCATED]` placeholder instead of failing the record), assigns `timestamp` and a `spanId` when the caller omitted one, serializes the entry to a JSON line, and writes it through the channel logger.

Backend code emits a trace entry through `emit_trace`:

```rust
use crate::logging::{emit_trace, TraceEntry, LogLevel, TraceSource};

let entry = TraceEntry { /* ... */ };
emit_trace(entry);
```

### Log file infrastructure

`logger.rs` owns the channel-based writer: log lines flow through a bounded channel to a dedicated writer thread that flushes periodically and rotates the file (`musaed.log` → `musaed.log.1` → `musaed.log.2`) at 5 MiB, keeping three backups. `get_log_path` resolves the log file location (`<app_data_dir>/musaed/logs/musaed.log`) and is shared by the read and clear commands.

Frontend-originated entries are written with a `[FRONTEND]` prefix and pass through `sanitizer::sanitize_log_entry` first, so cross-origin injection into the log stream is visible and sensitive content is redacted. Every backend record rendered by `format_log_line` (`[timestamp] LEVEL - payload`) goes through the same sanitizer: multi-line payloads collapse into a single line, ANSI escapes are stripped, and the record is length-bounded, so a user-controlled value (a conversation title, a search query) can never forge additional log lines.

## IPC Surface

Three command groups cover the whole log lifecycle:

- `cmd_logs_append` / `cmd_trace_append` — write plain log lines / structured entries
- `cmd_logs_read` — read the tail of the rotating log file (bounded server-side to the most recent lines)
- `cmd_logs_request_clear_token` + `cmd_logs_clear` — two-step destructive clear: the frontend requests a single-use, TTL-bounded confirmation token and must present it to clear the file. The clear waits up to 250 ms for pending channel writes to be flushed — retrying the flush request while the channel is full — before truncating, so the backlog cannot reappear after the clear.

## Reading Logs (Log Viewer)

The settings Log Viewer fetches the real log file through `cmd_logs_read`:

1. The command waits up to 250 ms for the writer thread to acknowledge a flush of pending channel writes (retrying the flush request while the channel is full), then reads at most 5 MiB from the end of the file — the writer's rotation threshold, so the window covers the current file — on the blocking thread pool and returns at most the last 1000 lines (oldest first). Lines torn by the scan window are dropped so the viewer only shows complete lines. A missing log file is an empty result; a failure to resolve the log location is reported as an error so the UI can toast it.
2. `useLogActions.fetchLogs` puts the returned lines into the viewer state; the Log Viewer parses each line as JSON when possible (structured trace entries render with level badges and context blocks) and falls back to raw text otherwise (plain backend/frontend log lines).

## Validation Limits

Trace entries are validated against these constraints (see `src-tauri/src/generated_validation.rs`):

| Field            | Limit       | Description                                                                                                                                            |
| ---------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `feature`        | 1-64 chars  | Feature domain name                                                                                                                                    |
| `action`         | 1-128 chars | Action name                                                                                                                                            |
| `message`        | 1-10 KiB    | Human-readable message                                                                                                                                 |
| `context` fields | ≤50         | Number of key-value pairs                                                                                                                              |
| `context` value  | ≤2 KiB      | Serialized length per value (every JSON kind); oversized values are replaced with `[CONTEXT TRUNCATED]` after validation instead of failing the record |
| `traceId`        | —           | Must parse as a UUID                                                                                                                                   |

## Best Practices

### DO

✅ Append structured entries for lifecycle events worth diagnosing later
✅ Add contextual metadata that helps debugging
✅ Keep feature names consistent across your codebase
✅ Treat every entry as complete on its own — there is no open/close span state to pair

### DON'T

❌ Log sensitive data (PII, credentials, tokens)
❌ Use trace logging for business logic
❌ Mix the structured trace API with direct `logApi.append()` calls
❌ Omit the `feature` or `action` fields

## Log Output Format

The log file contains a mix of line formats:

- Plain backend log lines: `[2026-12-18 15:20:47.123] INFO - message text`
- Frontend log lines: `[2026-12-18 15:20:47.123] [FRONTEND] sanitized message`
- Structured trace entries as single-line JSON:

```json
{
  "timestamp": "2026-06-15T10:30:45.123Z",
  "traceId": "550e8400-e29b-41d4-a716-446655440000",
  "spanId": "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
  "feature": "chat",
  "action": "sendMessage",
  "level": "INFO",
  "status": "success",
  "latencyMs": 45,
  "message": "Message sent successfully",
  "source": "frontend",
  "context": { "messageId": "msg-123", "characterCount": 256 }
}
```

## Analysis and Querying

The structured format enables direct analysis on disk:

```bash
# Find all errors in chat feature
grep '"feature":"chat".*"level":"ERROR"' musaed.log

# Extract latency statistics for an action
jq 'select(.action == "sendMessage") | .latencyMs' musaed.log | stats

# Trace a specific request end-to-end
grep '"traceId":"550e8400-e29b-41d4-a716-446655440000"' musaed.log
```

## Integration with Observability

The structured logging system integrates with:

- **File-based persistence**: All entries written to `<app_data_dir>/musaed/logs/musaed.log` (resolved by `get_log_path` in `src-tauri/src/logging/logger.rs`), with rotation (`musaed.log.1`, `musaed.log.2`, …)
- **Console output**: Debug builds echo entries to stdout/stderr with `[TRACE:LEVEL]` prefixes
- **Diagnostics UI**: The settings Log Viewer reads the file tail through `cmd_logs_read`; the IPC latency/violations panel subscribes to the in-process violation records emitted alongside the persisted trace entries

## Error Handling

Failed trace emission never throws — errors are silently swallowed to avoid interrupting user workflows. In development, errors are logged to console.

```typescript
// This will not throw, even if IPC fails
await traceApi.append(invalidEntry);

// Development console will show:
// [logger] Tauri log persistence failed ...
```
