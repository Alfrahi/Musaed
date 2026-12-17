import { z } from 'zod';
import {
  LogEntrySchema,
  LogClearTokenSchema,
  VALIDATION_LIMITS,
  RAG_VALIDATION_LIMITS,
  MAX_FILE_PATH_LEN,
  sanitizeError,
  IpcError,
  BackendErrorSchema,
  BackendErrorCode,
  COMMAND_VERSIONS,
  type CommandName,
  type CommandMap,
  // Structured logging types
  type TraceEntryInput,
  IPC_LATENCY_BUDGETS,
  type IpcCallStat,
  type IpcStats,
  // Context menu contracts
  ContextMenuLabelsSchema,
  // Menu bar contracts
  MenuBarLabelsSchema,
} from '@musaed/contracts';
import toast from 'react-hot-toast';
import { translate, getActiveLanguage } from '@/lib/i18n';
import { config } from '@/lib/config';
import { isValidOllamaUrl, sanitizeOllamaUrl } from '@/lib/url-allowlist';
import { generateTraceId } from '@/lib/trace-id';
import { checkIsTauri } from '@/lib/tauri-detection';
import { utf8ByteLength } from '@/lib/utils';
import {
  ipcStats,
  IPC_VIOLATION_HISTORY_MAX,
  IPC_VIOLATION_TRACE_THROTTLE_MS,
  IPC_CALLS_HISTORY_MAX,
  ipcViolationHistory,
  lastViolationTraceAt,
  notifyIpcViolationSubscribers,
  snapshotIpcStats,
  resetIpcStats,
  resetIpcViolations,
  getIpcViolations,
  getIpcViolationsSince,
  subscribeIpcViolations,
  type IpcViolationRecord,
} from '@/lib/ipc-latency';

// Re-export for backward compatibility
export { isValidOllamaUrl, sanitizeOllamaUrl };
export { checkIsTauri };
export type { CommandMap };
export {
  ipcStats,
  snapshotIpcStats,
  resetIpcStats,
  resetIpcViolations,
  getIpcViolations,
  getIpcViolationsSince,
  subscribeIpcViolations,
  type IpcViolationRecord,
};

/**
 * Re-export of the latency budgets from `@musaed/contracts`.
 *
 * The single source of truth lives in `packages/contracts/src/latency.ts` so
 * that command-enum consumers (e.g., feature manifests, diagnostics UI, CI
 * budget checks) can read the same map.
 *
 * @see STANDARDS.md §15 Performance Rules — IPC latency budgets per feature
 */
export { IPC_LATENCY_BUDGETS };
export type { IpcCallStat, IpcStats };

export type { IpcStats as LatencyStats };

/**
 * Dispatches a structured `budget_violation` trace entry through
 * `traceApi.append` so IPC latency violations appear in the same
 * observability pipeline used by other features (STANDARDS.md §14).
 *
 * Throttled per-command at `IPC_VIOLATION_TRACE_THROTTLE_MS` so a
 * persistently over-budget command does not flood the trace store.
 *
 * Returns the dispatched `IpcViolationRecord` when a trace was
 * emitted, or `null` when the violation was suppressed by the
 * throttle window.
 */
function dispatchIpcViolationTrace(
  command: string,
  latencyMs: number,
  budgetMs: number
): IpcViolationRecord | null {
  const now = Date.now();
  const lastAt = lastViolationTraceAt.get(command);
  if (lastAt !== undefined && now - lastAt < IPC_VIOLATION_TRACE_THROTTLE_MS) {
    return null;
  }
  lastViolationTraceAt.set(command, now);

  const traceId = generateTraceId();
  const timestamp = new Date(now).toISOString();
  const overagePct = Math.round(((latencyMs - budgetMs) / budgetMs) * 100);

  const traceInput: TraceEntryInput = {
    traceId,
    feature: 'ipc',
    action: 'budget_violation',
    level: 'WARN',
    status: 'timeout',
    latencyMs,
    message: `[IPC LATENCY VIOLATION] "${command}" took ${latencyMs}ms (budget: ${budgetMs}ms)`,
    source: 'ipc',
    context: {
      command,
      latencyMs,
      budgetMs,
      overagePct,
    },
  };

  // Call cmd_trace_append directly (not via traceApi) to avoid a circular
  // import between transport.ts and trace.ts — trace.ts is built on this file.
  callInternal('cmd_trace_append', { input: traceInput }).catch(() => {
    // Trace emission must never break the IPC pipeline. Errors are
    // silently swallowed in production; the in-process record below
    // still surfaces the violation to the Diagnostics UI.
  });

  const record: IpcViolationRecord = {
    traceId,
    timestamp,
    command,
    latencyMs,
    budgetMs,
    overagePct,
  };

  ipcViolationHistory.push(record);
  if (ipcViolationHistory.length > IPC_VIOLATION_HISTORY_MAX) {
    ipcViolationHistory.shift();
  }
  notifyIpcViolationSubscribers();
  return record;
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    lastViolationTraceAt.clear();
  });
}

/**
 * IPC Bridge — Strict Contract Architecture
 *
 * All Tauri IPC must route through this file. The bridge provides:
 * - Type-safe command dispatch via CommandMap
 * - Structural input checks (field presence, primitive types, cheap length
 *   bounds) that reject obvious garbage before the IPC boundary
 * - Envelope-shape validation of responses; the `data` payload itself is
 *   trusted from serde and the Rust command structs, which are the
 *   authoritative validators for domain shapes, ranges, and semantics
 * - URL security validation for Ollama endpoints
 * - Error sanitization to prevent data leakage
 * - Contract registry guard (COMMAND_VERSIONS) — development-mode check that
 *   every invoked command is registered. Breaking-change detection itself is
 *   delegated to `pnpm validate:contracts --strict`, which cross-checks Rust
 *   #[tauri::command] signatures against the CommandMap declared in
 *   `packages/contracts/src/command-versions.ts` at CI time.
 */

/**
 * Envelope shape returned by every Rust command (`ApiResponse<T>` in
 * `src-tauri/src/payloads/envelope.rs`). The transport validates only this
 * wrapper — `success`, the optional `data` payload, and the optional
 * structured `error` — because serde and the Rust command structs already
 * guarantee the shape of `data` itself.
 */
const IpcResponseEnvelopeSchema = z.object({
  success: z.boolean(),
  data: z.unknown().optional(),
  error: BackendErrorSchema.nullish(),
});

type IpcResponseEnvelope = z.infer<typeof IpcResponseEnvelopeSchema>;

// ============================================================================
// Structural input checks
// ============================================================================

/**
 * Structural gate for a chat message in the model-request payload. Only
 * field presence, primitive types, and cheap length bounds are checked
 * here; role vocabulary and content/image limits are enforced by the
 * backend (`validate_chat_message` + serde deserialization).
 */
const StructuralChatMessageSchema = z.object({
  role: z.string().min(1),
  content: z
    .string()
    .refine(
      (s) => utf8ByteLength(s) <= VALIDATION_LIMITS.MAX_MESSAGE_CONTENT_LEN,
      'Message content exceeds size limit'
    ),
  images: z
    .array(z.string().max(VALIDATION_LIMITS.MAX_IMAGE_B64_LEN))
    .max(VALIDATION_LIMITS.MAX_IMAGES_PER_MESSAGE)
    .optional(),
});

/**
 * Structural gate for the sampling-options bag. The backend owns the
 * allowed ranges for every parameter (`validate_chat_options`).
 */
const StructuralChatOptionsSchema = z.object({
  temperature: z.number().optional(),
  topK: z.number().int().optional(),
  topP: z.number().optional(),
  numPredict: z.number().int().optional(),
  numCtx: z.number().int().optional(),
  stop: z
    .array(z.string().max(VALIDATION_LIMITS.MAX_STOP_SEQUENCE_LEN))
    .max(VALIDATION_LIMITS.MAX_STOP_SEQUENCES)
    .optional(),
});

/**
 * Structural gate for a persisted chat message. Only the serde-required
 * core is checked (id/role/content/timestamp); optional metadata fields
 * pass through to the backend, whose `validate_message` owns their
 * constraints. The content cap is measured in UTF-8 bytes like the
 * backend's limit, so oversized payloads are blocked before IPC
 * serialization regardless of script; the persistence wrapper reports a
 * locally blocked save as a failure, so the user still sees the same
 * save-failed feedback the backend rejection path produces.
 */
const StructuralMessageSchema = z.object({
  id: z.string().min(1),
  role: z.string().min(1),
  content: z
    .string()
    .refine(
      (s) => utf8ByteLength(s) <= VALIDATION_LIMITS.MAX_MESSAGE_CONTENT_LEN,
      'Message content exceeds size limit'
    ),
  timestamp: z.number(),
});

/**
 * Structural gate for a conversation payload. Field names and requiredness
 * mirror the backend `Conversation` serde struct; ranges, id formats, and
 * per-message constraints are the backend's job (`validate_conversation`).
 */
const StructuralConversationSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  model: z.string(),
  settings: z.object({
    temperature: z.number(),
    topK: z.number().int(),
    topP: z.number(),
    numPredict: z.number().int(),
    numCtx: z.number().int(),
    stop: z.array(z.string()),
    systemPrompt: z.string(),
    ollamaUrl: z.string(),
    language: z.string(),
    theme: z.string(),
    hasDetectedLanguage: z.boolean(),
    enterToSend: z.boolean(),
    chatRetentionDays: z.number().int(),
    enableLatex: z.boolean(),
    enableMermaid: z.boolean(),
    density: z.number(),
    sidebarWidth: z.number().int(),
    sidebarCollapsed: z.boolean(),
    showTokenIndicator: z.boolean(),
    closeToTray: z.boolean(),
  }),
  createdAt: z.number(),
  updatedAt: z.number(),
  messages: z.array(StructuralMessageSchema).max(VALIDATION_LIMITS.MAX_MESSAGES_COUNT),
});

/**
 * Structural gate for a trace entry. The backend re-validates the UUID
 * trace-id format, lengths, and context-field constraints
 * (`validate_trace_input`).
 */
const StructuralTraceInputSchema = z.object({
  traceId: z.string().min(1),
  feature: z.string().min(1),
  action: z.string().min(1),
  level: z.string().min(1),
  message: z.string().max(VALIDATION_LIMITS.MAX_TRACE_MESSAGE_LEN),
});

/**
 * Model-name gate shared by the commands that address a model. The backend
 * owns the character-set rule (`is_valid_model_name`); locally only
 * presence and a cheap length bound are enforced.
 */
const StructuralModelNameSchema = z.string().min(1).max(VALIDATION_LIMITS.MAX_MODEL_NAME_LEN);

/**
 * Maps command names to structural Zod checks for the input arguments.
 *
 * These are pass/fail gates only: they pin field presence, primitive types,
 * and cheap length bounds so obviously malformed payloads are rejected
 * before the IPC boundary with a translated toast. Range, format, and
 * semantic validation stays with the backend (generated limits +
 * per-domain validators), which also re-checks everything structurally
 * rejected here. The original arguments — already type-checked against
 * `CommandMap` at the facade layer — are forwarded verbatim; the parsed
 * result is never substituted.
 *
 * Entries are `undefined` when a command takes no user-facing arguments.
 */
const CommandInputSchemas: {
  [K in keyof CommandMap]: z.ZodTypeAny | undefined;
} = {
  cmd_ollama_get_models: undefined,
  cmd_ollama_chat: z.object({
    baseUrl: z.string(),
    model: StructuralModelNameSchema,
    messages: z
      .array(StructuralChatMessageSchema)
      .max(VALIDATION_LIMITS.MAX_MESSAGES_COUNT, 'Too many messages'),
    options: StructuralChatOptionsSchema,
    requestId: z.string().min(1).max(VALIDATION_LIMITS.MAX_REQUEST_ID_LEN),
  }),
  cmd_ollama_abort_chat: z.object({
    requestId: z.string().min(1).max(VALIDATION_LIMITS.MAX_REQUEST_ID_LEN),
  }),
  cmd_ollama_delete_model: z.object({ baseUrl: z.string(), name: StructuralModelNameSchema }),
  cmd_ollama_pull_model: z.object({ baseUrl: z.string(), name: StructuralModelNameSchema }),
  cmd_ollama_abort_pull: z.object({ name: StructuralModelNameSchema }),
  cmd_ollama_check_health: undefined,
  cmd_ollama_verify_service: undefined,
  cmd_ollama_validate_model: z.object({ baseUrl: z.string(), name: StructuralModelNameSchema }),
  cmd_ollama_generate_title: z.object({
    baseUrl: z.string(),
    model: StructuralModelNameSchema,
    userMessage: z
      .string()
      .max(VALIDATION_LIMITS.MAX_TITLE_INPUT_LEN, 'userMessage exceeds size limit'),
    assistantMessage: z
      .string()
      .max(VALIDATION_LIMITS.MAX_TITLE_INPUT_LEN, 'assistantMessage exceeds size limit'),
    language: z.string().min(1),
  }),
  cmd_logs_append: z.object({ entry: LogEntrySchema }),
  cmd_logs_request_clear_token: undefined,
  cmd_logs_clear: z.object({ token: LogClearTokenSchema }),

  // Tracing command input schemas
  cmd_trace_append: z.object({ input: StructuralTraceInputSchema }),
  cmd_trace_start: z.object({
    traceId: z.string().min(1),
    feature: z.string().min(1).max(VALIDATION_LIMITS.MAX_FEATURE_NAME_LEN),
    action: z.string().min(1).max(VALIDATION_LIMITS.MAX_ACTION_NAME_LEN),
  }),
  cmd_trace_complete: z.object({
    traceId: z.string().min(1),
    status: z.string().min(1),
    message: z.string().optional(),
    context: z.record(z.string(), z.unknown()).optional(),
  }),
  cmd_trace_get_context: z.object({ traceId: z.string().min(1) }),

  // Dialog command input schemas
  cmd_dialog_ask: z.object({
    title: z.string().min(1).max(VALIDATION_LIMITS.MAX_TITLE_INPUT_LEN),
    message: z.string().min(1).max(VALIDATION_LIMITS.MAX_MESSAGE_CONTENT_LEN),
    kind: z.string().optional(),
  }),

  // Opener command input schemas
  cmd_opener_open_url: z.object({
    url: z.string().min(1).max(VALIDATION_LIMITS.MAX_MESSAGE_CONTENT_LEN),
  }),

  // File dialog command input schemas
  cmd_dialog_open_file: z.object({
    filters: z
      .array(
        z.object({
          name: z.string().min(1),
          extensions: z.array(z.string().min(1)),
        })
      )
      .optional(),
    multiple: z.boolean().optional(),
    directory: z.boolean().optional(),
    defaultPath: z.string().optional(),
  }),
  cmd_dialog_save_file: z.object({
    filters: z
      .array(
        z.object({
          name: z.string().min(1),
          extensions: z.array(z.string().min(1)),
        })
      )
      .optional(),
    defaultPath: z.string().optional(),
  }),

  // Store command input schemas
  cmd_store_load: z.object({
    file: z.string().min(1).max(VALIDATION_LIMITS.MAX_STORE_FILENAME_LEN),
  }),
  cmd_store_get: z.object({
    file: z.string().min(1).max(VALIDATION_LIMITS.MAX_STORE_FILENAME_LEN),
    key: z.string().min(1).max(VALIDATION_LIMITS.MAX_STORE_KEY_LEN),
  }),
  cmd_store_set: z.object({
    file: z.string().min(1).max(VALIDATION_LIMITS.MAX_STORE_FILENAME_LEN),
    key: z.string().min(1).max(VALIDATION_LIMITS.MAX_STORE_KEY_LEN),
    // Cap the serialized size of the value, not just its shape, so a
    // compromised frontend can't flood the key-value store with huge blobs.
    value: z
      .unknown()
      .refine(
        (v) => JSON.stringify(v)?.length <= VALIDATION_LIMITS.MAX_STORE_VALUE_LEN,
        `value exceeds ${VALIDATION_LIMITS.MAX_STORE_VALUE_LEN} bytes when serialized`
      ),
  }),
  cmd_store_save: z.object({
    file: z.string().min(1).max(VALIDATION_LIMITS.MAX_STORE_FILENAME_LEN),
  }),
  cmd_store_delete: z.object({
    file: z.string().min(1).max(VALIDATION_LIMITS.MAX_STORE_FILENAME_LEN),
    key: z.string().min(1).max(VALIDATION_LIMITS.MAX_STORE_KEY_LEN),
  }),

  // Filesystem command input schemas
  cmd_fs_read_text_file: z.object({
    path: z.string().min(1).max(MAX_FILE_PATH_LEN),
  }),
  cmd_fs_read_file: z.object({
    path: z.string().min(1).max(MAX_FILE_PATH_LEN),
  }),
  cmd_fs_write_text_file: z.object({
    path: z.string().min(1).max(MAX_FILE_PATH_LEN),
    content: z.string().max(RAG_VALIDATION_LIMITS.MAX_FILE_WRITE_LEN),
  }),

  // RAG command input schemas
  cmd_rag_add_project: z.object({
    name: z.string().min(1).max(RAG_VALIDATION_LIMITS.MAX_PROJECT_NAME_LEN),
    path: z.string().min(1).max(RAG_VALIDATION_LIMITS.MAX_PROJECT_PATH_LEN),
    embeddingModel: StructuralModelNameSchema,
    ignorePatterns: z
      .array(z.string().max(RAG_VALIDATION_LIMITS.MAX_IGNORE_PATTERN_LEN))
      .max(RAG_VALIDATION_LIMITS.MAX_IGNORE_PATTERNS),
  }),
  cmd_rag_remove_project: z.object({ projectId: z.string().min(1) }),
  cmd_rag_update_project: z.object({
    projectId: z.string().min(1),
    name: z.string().min(1).max(RAG_VALIDATION_LIMITS.MAX_PROJECT_NAME_LEN).optional(),
    ignorePatterns: z
      .array(z.string().max(RAG_VALIDATION_LIMITS.MAX_IGNORE_PATTERN_LEN))
      .max(RAG_VALIDATION_LIMITS.MAX_IGNORE_PATTERNS)
      .optional(),
  }),
  cmd_rag_list_projects: undefined,
  cmd_rag_index_project: z.object({
    projectId: z.string().min(1),
    force: z.boolean().optional(),
    baseUrl: z.string().optional(),
  }),
  cmd_rag_abort_index: z.object({ projectId: z.string().min(1) }),
  cmd_rag_reindex_project: z.object({
    projectId: z.string().min(1),
    baseUrl: z.string().optional(),
  }),
  cmd_rag_retry_index_project: z.object({
    projectId: z.string().min(1),
    baseUrl: z.string().optional(),
  }),
  cmd_rag_get_file_chunks: z.object({
    projectId: z.string().min(1),
    filePath: z.string().min(1).max(MAX_FILE_PATH_LEN),
  }),
  cmd_rag_list_files: z.object({
    projectId: z.string().min(1),
  }),
  cmd_rag_set_embedding_model: z.object({
    projectId: z.string().min(1),
    modelName: StructuralModelNameSchema,
  }),
  cmd_rag_assemble_context: z.object({
    projectId: z.string().min(1),
    query: z.string().min(1).max(RAG_VALIDATION_LIMITS.MAX_SEARCH_QUERY_LEN),
    topK: z.number().int().optional(),
    threshold: z.number().optional(),
    maxChars: z.number().int().optional(),
    baseUrl: z.string().optional(),
  }),
  cmd_conversations_list: undefined,
  cmd_conversation_get: z.object({ id: z.string().min(1) }),
  cmd_conversation_create: z.object({
    conversation: StructuralConversationSchema,
  }),
  cmd_message_append: z.object({
    conversationId: z.string().min(1),
    message: StructuralMessageSchema,
  }),
  cmd_message_delete: z.object({
    conversationId: z.string().min(1),
    messageId: z.string().min(1),
  }),
  cmd_conversation_delete: z.object({ id: z.string().min(1) }),
  cmd_conversations_clear: undefined,
  cmd_conversation_update: z.object({
    id: z.string().min(1),
    title: z.string().min(1),
    updatedAt: z.number(),
  }),
  cmd_conversation_search: z.object({
    query: z.string().min(1).max(VALIDATION_LIMITS.MAX_SEARCH_QUERY_LEN),
    limit: z.number().int(),
  }),

  // Migration input schemas — the backend parses the target and rejects
  // unsupported databases (`parse_target`).
  cmd_run_migrations: z.object({
    target: z.string().min(1),
    targetVersion: z.number().int().optional(),
    allowRollback: z.boolean(),
  }),
  cmd_rollback_migrations: z.object({
    target: z.string().min(1),
    toVersion: z.number().int(),
  }),
  cmd_get_migration_status: z.object({
    target: z.string().min(1),
  }),
  cmd_list_migrations: z.object({
    target: z.string().min(1),
  }),

  // Context menu input schema — validates the request from the frontend
  // before it reaches the Rust command adapter. Fields match the Rust
  // `cmd_context_menu_show` signature exactly (kind, labels, x, y); the
  // backend's serde enums reject unsupported kinds.
  cmd_context_menu_show: z.object({
    kind: z.string().min(1),
    labels: ContextMenuLabelsSchema,
    x: z.number(),
    y: z.number(),
  }),

  // App metadata — no user-facing args; the Rust command reads only the
  // Tauri-injected AppHandle.
  cmd_get_app_version: undefined,

  // System tray — no user-facing args; reads the three abort-handle maps.
  cmd_tray_get_background_status: undefined,

  // Menu bar — translated labels for the custom menu items.
  cmd_menu_rebuild: z.object({ labels: MenuBarLabelsSchema }),

  // Metrics — no user-facing args; drains in-process latency samples.
  cmd_metrics_snapshot: undefined,
};

/**
 * Return-value checks that guard genuinely local concerns.
 *
 * Response payloads are trusted from serde and the Rust command structs
 * (validated against this frontend's `CommandMap` by
 * `pnpm validate:contracts --strict`), so the transport only checks the
 * response envelope. The entries below stay because their commands return
 * `data: null` for a meaningful local outcome — a dismissed file dialog or
 * a missing store key — and the local flow must keep receiving `null`
 * instead of the void-success `true` normalization.
 *
 * The required half of the type below is derived from `CommandMap`: every
 * command whose return type includes `null` must keep an entry here, so a
 * future nullable-return command cannot silently acquire the `true`
 * normalization. TypeScript enforces this at type-check time.
 */
type CommandReturnSchemaMap = {
  [K in keyof CommandMap]?: z.ZodType<CommandMap[K]['return']> | undefined;
};

type NullableReturnCommands = {
  [K in keyof CommandMap]: null extends CommandMap[K]['return'] ? K : never;
}[keyof CommandMap];

const CommandReturnSchemas: CommandReturnSchemaMap & {
  [K in NullableReturnCommands]: z.ZodType<CommandMap[K]['return']>;
} = {
  // File dialog commands — `null` means the user dismissed the dialog.
  cmd_dialog_open_file: z.array(z.string()).nullable(),
  cmd_dialog_save_file: z.string().nullable(),

  // Store lookup — `null` means the key does not exist.
  cmd_store_get: z.unknown().nullable(),
};

/**
 * Commands declared `void` in the contract map. Only these get the
 * void-success normalization on the response path; typed commands keep a
 * `null` payload as `null` so callers fall into their designed
 * not-found/failure handling. The record's keys are type-exact: a
 * void-return command missing here, or a typed command listed here,
 * fails type-check.
 */
type VoidReturnCommands = {
  [K in keyof CommandMap]: CommandMap[K]['return'] extends void ? K : never;
}[keyof CommandMap];

const VOID_RETURN_COMMANDS: { [K in VoidReturnCommands]: true } = {
  cmd_ollama_abort_chat: true,
  cmd_ollama_pull_model: true,
  cmd_ollama_abort_pull: true,
  cmd_logs_append: true,
  cmd_logs_clear: true,
  cmd_trace_append: true,
  cmd_trace_complete: true,
  cmd_message_append: true,
  cmd_message_delete: true,
  cmd_conversation_delete: true,
  cmd_conversations_clear: true,
  cmd_conversation_update: true,
};

// ============================================================================
// URL Security — Ollama base-url allowlist (see url-allowlist.ts)
// ============================================================================

const IPC_TIMEOUT_MULTIPLIER = 3;
const IPC_DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Creates a timeout promise for an IPC call using a 3× latency budget cushion.
 * The budget measures *expected* latency (violations are observability); the
 * timeout catches *hung* calls (reliability). Commands without an explicit
 * budget get a generous default so they can't hang forever but aren't killed
 * eagerly.
 */
function createIpcTimeout(command: string, budgetMs: number): Promise<never> {
  const timeoutMs = budgetMs > 0 ? budgetMs * IPC_TIMEOUT_MULTIPLIER : IPC_DEFAULT_TIMEOUT_MS;
  return new Promise<never>((_, reject) => {
    setTimeout(() => {
      reject(
        new IpcError({
          code: BackendErrorCode.Timeout,
          message: `IPC call "${command}" timed out after ${timeoutMs}ms`,
          requestId: undefined,
          context: undefined,
          isRetryable: true,
        })
      );
    }, timeoutMs);
  });
}

/**
 * Internal helper to perform typed IPC calls via Tauri.
 * Handles input/output validation, URL security checks, and error sanitization.
 * @param command - The command key from CommandMap
 * @param args - The arguments object for the command
 * @param options - Optional flags (e.g., quiet suppresses toast errors)
 * @returns The validated return value from the Rust backend, or null if call was blocked
 * @throws {Error} If the backend returns an error or validation fails
 */
function invalidResponseError(command: string, raw: unknown): IpcError {
  console.error(`[IPC] Invalid response from "${command}":`, raw);
  return new IpcError({
    code: BackendErrorCode.InvalidResponse,
    message: `Backend returned invalid data for "${command}": ${raw instanceof Error ? raw.message : String(raw)}`,
    requestId: undefined,
    context: undefined,
    isRetryable: false,
  });
}

async function awaitIpcResponse<K extends keyof CommandMap>(
  command: K,
  invokePromise: Promise<unknown>,
  callStart: number,
  budgetMs: number
): Promise<IpcResponseEnvelope> {
  let response: unknown;
  try {
    response = await Promise.race([invokePromise, createIpcTimeout(command, budgetMs)]);
  } catch (parseErr) {
    // Invoke-layer rejections (backend argument errors, transport failures)
    // are not malformed responses — surface them unchanged so the outer
    // catch sanitizes them exactly as before. Only record latency + log.
    if (!(parseErr instanceof IpcError)) {
      recordIpcLatency(command, Math.round(performance.now() - callStart), budgetMs);
      console.error(`[IPC] invoke rejected for "${command}":`, parseErr);
    }
    throw parseErr;
  }
  const envelope = IpcResponseEnvelopeSchema.safeParse(response);
  if (!envelope.success) {
    recordIpcLatency(command, Math.round(performance.now() - callStart), budgetMs);
    throw invalidResponseError(command, response);
  }
  return envelope.data;
}

export async function callInternal<K extends keyof CommandMap>(
  command: K,
  args: CommandMap[K]['args'],
  options?: { quiet?: boolean; throwOnError?: boolean }
): Promise<CommandMap[K]['return'] | null> {
  // Dev-only contract registry check (ensures command is registered)
  if (!config.isProd) {
    const _guard: CommandName = command; // type check only; will throw if not assignable
    if (!(command in COMMAND_VERSIONS)) {
      // In development, warn about unregistered commands to prevent contract drift
      console.warn(`[IPC] Command "${command}" is not listed in COMMAND_VERSIONS contract map`);
    }
  }

  if (
    args &&
    'baseUrl' in args &&
    typeof args.baseUrl === 'string' &&
    !isValidOllamaUrl(args.baseUrl)
  ) {
    if (!options?.quiet) {
      toast.error(translate('error.securityBlock', getActiveLanguage()));
    }
    return null;
  }

  // Input validation via Zod schemas
  const inputSchema = CommandInputSchemas[command];
  if (inputSchema) {
    const inputResult = inputSchema.safeParse(args);
    if (!inputResult.success) {
      // Prevent raw Zod errors from leaking - extract only safe error message
      const safeMessage = inputResult.error.issues[0]?.message ?? 'Request validation failed';
      console.error(`[IPC] Input validation failed for "${command}"`);
      if (!options?.quiet) {
        toast.error(
          translate('error.invalidRequest', getActiveLanguage(), { message: safeMessage })
        );
      }
      return null;
    }
  }

  if (!checkIsTauri()) return null;

  const budgetMs = IPC_LATENCY_BUDGETS[command] ?? 0;
  const callStart = performance.now();

  try {
    const { invoke: tauriInvoke } = await import('@tauri-apps/api/core');
    const invokePromise = tauriInvoke<unknown>(command, args);
    const response = await awaitIpcResponse(command, invokePromise, callStart, budgetMs);

    const schema = CommandReturnSchemas[command];
    const latencyMs = Math.round(performance.now() - callStart);

    if (response.success) {
      if (schema) {
        const result = schema.safeParse(response.data);
        if (!result.success) {
          console.error(`[IPC] Response validation failed for "${command}"`, result.error.issues);
          throw new IpcError({
            code: BackendErrorCode.InvalidResponse,
            message: `Invalid response shape from backend for "${command}"`,
            requestId: undefined,
            context: undefined,
            isRetryable: false,
          });
        }
        recordIpcLatency(command, latencyMs, budgetMs);
        return result.data;
      }
      // Serde + the Rust command structs own the payload shape; forward it
      // untouched. Void-style commands arrive as `data: null` and normalize
      // to `true` so truthiness checks in callers keep working; on typed
      // commands a null payload stays null, so a malformed response falls
      // into the caller's failure handling instead of a lying `true`.
      recordIpcLatency(command, latencyMs, budgetMs);
      if (command in VOID_RETURN_COMMANDS) {
        return response.data ?? true;
      }
      return response.data;
    }

    if (response.error) {
      recordIpcLatency(command, latencyMs, budgetMs);
      const sanitized = sanitizeError(response.error);
      // Callers that need to react to the specific failure (e.g. the chat
      // send pipeline must surface Ollama's real error in the conversation
      // view) opt into thrown errors instead of the null + toast default.
      // The toast is skipped here to avoid double-reporting — the caller
      // owns the user-facing error for this call.
      if (options?.throwOnError) {
        throw new IpcError(sanitized);
      }
      if (!options?.quiet) {
        toast.error(
          translate('error.backendError', getActiveLanguage(), { message: sanitized.message })
        );
      }
      return null;
    }
    throw new IpcError({
      code: BackendErrorCode.InternalError,
      message: `IPC call "${command}" returned no success/error payload`,
      requestId: undefined,
      context: undefined,
      isRetryable: false,
    });
  } catch (err) {
    const latencyMs = Math.round(performance.now() - callStart);
    recordIpcLatency(command, latencyMs, budgetMs);
    // Re-throw IpcError instances unchanged (they already carry the
    // structured fields from sanitizeError); sanitize anything else so
    // callers always catch a typed, context-carrying IpcError.
    if (err instanceof IpcError) {
      throw err;
    }
    throw new IpcError(sanitizeError(err));
  }
}

/**
 * Records IPC call latency and checks against budget thresholds.
 * Violations are reported as structured WARN entries via logApi.
 * All calls are recorded in ipcStats for monitoring and CI enforcement.
 */
function recordIpcLatency(command: string, latencyMs: number, budgetMs: number): void {
  ipcStats.callCount++;

  const status = budgetMs > 0 && latencyMs > budgetMs ? 'violation' : 'ok';
  ipcStats.calls.push({ command, latencyMs, budgetMs, status });
  if (ipcStats.calls.length > IPC_CALLS_HISTORY_MAX) {
    ipcStats.calls.shift();
  }

  if (status === 'violation') {
    ipcStats.violationCount++;
    const dispatched = dispatchIpcViolationTrace(command, latencyMs, budgetMs);
    if (dispatched === null) {
      // Throttled — still emit a dev-only console line so the
      // violation is visible without spamming the trace store.
      if (typeof window === 'undefined') {
        console.warn(
          `[IPC LATENCY VIOLATION] "${command}" took ${latencyMs}ms (budget: ${budgetMs}ms)`
        );
      }
    } else if (typeof window === 'undefined') {
      // In non-window runtimes (e.g., SSR, vitest jsdom without
      // window) mirror the violation to stdout for visibility.
      console.warn(
        `[IPC LATENCY VIOLATION] "${command}" took ${latencyMs}ms (budget: ${budgetMs}ms)`
      );
    }
  }
}

/**
 * Subscribes to a Tauri event from the backend.
 * If a Zod schema is provided, payloads are validated before being passed to the handler.
 * Invalid payloads are logged and discarded.
 * @param event - The event name string
 * @param handler - Callback function to process validated event payloads
 * @param schema - Optional Zod schema for payload validation
 * @returns A function that unsubscribes from the event when called
 */
export async function listen<T>(
  event: string,
  handler: (payload: T) => void,
  schema?: z.ZodType<T>
): Promise<() => void> {
  if (!checkIsTauri()) return () => {};

  const { listen: tauriListen } = await import('@tauri-apps/api/event');
  return await tauriListen<T>(event, (e) => {
    if (schema) {
      const result = schema.safeParse(e.payload);
      if (result.success) {
        handler(result.data);
      } else {
        // Prevent raw Zod errors from leaking
        console.error(`[IPC] Event "${event}" payload validation failed`);
      }
    } else {
      handler(e.payload);
    }
  });
}

/**
 * Wrapper around Tauri's drag-drop event listener.
 *
 * Encapsulates the `@tauri-apps/api/webview` import so that no other module
 * needs to reach outside the IPC layer for drag-drop events (STANDARDS §5).
 *
 * @param handler - Callback receiving the typed drag-drop event
 * @returns A function that unsubscribes from the event when called
 */
export async function listenDragDrop(
  handler: (
    event:
      | {
          type: 'enter';
          paths: string[];
          position: { x: number; y: number };
        }
      | {
          type: 'over';
          position: { x: number; y: number };
        }
      | {
          type: 'drop';
          paths: string[];
          position: { x: number; y: number };
        }
      | {
          type: 'leave';
        }
  ) => void
): Promise<() => void> {
  if (!checkIsTauri()) return () => {};

  const { getCurrentWebview } = await import('@tauri-apps/api/webview');
  return await getCurrentWebview().onDragDropEvent((event) => {
    const { type } = event.payload;
    switch (type) {
      case 'enter':
        handler({
          type,
          paths: event.payload.paths,
          position: event.payload.position,
        });
        break;
      case 'over':
        handler({
          type,
          position: event.payload.position,
        });
        break;
      case 'drop':
        handler({
          type,
          paths: event.payload.paths,
          position: event.payload.position,
        });
        break;
      case 'leave':
        handler({ type });
        break;
    }
  });
}
