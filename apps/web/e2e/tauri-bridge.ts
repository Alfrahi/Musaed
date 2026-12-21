import { expect, type Page } from '@playwright/test';

/**
 * Scripted Tauri bridge for functional Playwright journeys.
 *
 * The app runs E2E in browser-preview mode (no Rust backend), so the IPC
 * surface the journeys need does not exist. This module installs an init
 * script that — only when the page URL carries the explicit
 * `?e2eBridge=1` flag — provides a minimal, Tauri-shaped environment:
 *
 * - `window.__TAURI_INTERNALS__` with `invoke`, `transformCallback`,
 *   `unregisterCallback`, and webview metadata, so `checkIsTauri()` turns
 *   true and the app's REAL transport (`src/lib/ipc/transport.ts`) plus the
 *   real `@tauri-apps/api` `invoke`/`listen` wrappers run unmocked.
 * - A scripted command table covering every command in the contracts
 *   `CommandMap`; an unknown command throws so contract drift fails loudly
 *   instead of silently stubbing.
 * - The `plugin:event|listen`/`unlisten` protocol over a callback registry
 *   that the test drives through `window.__MUSAED_E2E_BRIDGE__.emit(...)`
 *   (stream tokens, pull progress, RAG indexing events).
 * - A scripted backend database (conversations, RAG projects, models, and
 *   the key-value store the zustand persist adapter uses) that is persisted
 *   to `localStorage`, so a page reload re-reads the mutated state through
 *   the scripted `invoke` — proving the persistence wiring end to end.
 *
 * The script is test-only: it lives in `apps/web/e2e/`, is never imported by
 * app code, and exits before touching any global when the flag is absent,
 * so pages loaded without it behave exactly as in production. The
 * Tauri-shaped global is created only inside the page-context script string
 * — a deliberate, accepted exemption from the module-code Tauri-global ban
 * (the script runs in the webview, mirrors the shape the real Tauri runtime
 * injects, and its no-op gate is exercised at runtime by the flag-less
 * journey).
 */

/**
 * Query parameter that arms the scripted bridge for a navigation. The init
 * script consumes this value through the `__BRIDGE_FLAG_NAME__` placeholder
 * so the gate and the journeys share one source of truth.
 */
export const BRIDGE_FLAG_QUERY = 'e2eBridge';

/** One recorded backend invocation: command name plus the raw args object. */
export interface BridgeCall {
  command: string;
  args: Record<string, unknown>;
}

/** Installed-model fixture shape (mirrors the contracts OllamaModel schema). */
export interface ScriptedModel {
  name: string;
  size?: number;
  digest?: string;
  details?: Record<string, string> | null;
}

/** Snapshot of the scripted backend state exposed to the tests. */
export interface BridgeState {
  calls: BridgeCall[];
  models: ScriptedModel[];
  conversations: Record<
    string,
    { id: string; title: string; messages: Array<{ id: string; role: string; content: string }> }
  >;
  ragProjects: Record<string, { id: string; name: string; status: string }>;
  abortedChatRequestIds: string[];
}

/** Shape of the in-page control channel (`window.__MUSAED_E2E_BRIDGE__`). */
export interface BridgeControl {
  emit(event: string, payload: unknown): void;
  setModels(models: ScriptedModel[]): void;
  state(): BridgeState;
}

/** Chunk fixture served for `cmd_rag_get_file_chunks`. */
export interface ScriptedChunk {
  id: number;
  chunkIndex: number;
  content: string;
  chunkType: string;
  language: string | null;
  startLine: number;
  endLine: number;
  metadata: Record<string, unknown>;
}

/** Fixture overrides a journey can pass on top of the defaults. */
export interface TauriBridgeFixtures {
  appVersion: string;
  health: { isRunning: boolean; version: string; responseTimeMs: number };
  models: ScriptedModel[];
  conversations: BridgeState['conversations'];
  ragProjects: BridgeState['ragProjects'];
  ragFiles: Array<Record<string, unknown>>;
  ragChunks: Record<string, ScriptedChunk[]>;
  assembledContext: {
    assembledContext: string;
    citations: Array<{ filePath: string; startLine: number; endLine: number; language: string }>;
    tokenCount: number;
  };
  dialogFolder: string[];
  title: string;
  kvSeed: Record<string, Record<string, string>>;
}

/** Global settings envelope mirroring the app's schema (language pinned to en). */
const DEFAULT_TEST_SETTINGS = {
  temperature: 0.7,
  topK: 40,
  topP: 0.9,
  numPredict: 2048,
  numCtx: 4096,
  stop: [] as string[],
  systemPrompt: '',
  ollamaUrl: 'http://localhost:11434',
  language: 'en',
  theme: 'system',
  // Pinned so boot does not re-detect the headless locale and overwrite it.
  hasDetectedLanguage: true,
  enterToSend: true,
  chatRetentionDays: 0,
  enableLatex: false,
  enableMermaid: true,
  density: 1.0,
  sidebarWidth: 260,
  sidebarCollapsed: false,
  closeToTray: true,
  showTokenIndicator: true,
};

/** Defaults served by the scripted backend; journeys override slices as needed. */
export const DEFAULT_BRIDGE_FIXTURES: TauriBridgeFixtures = {
  appVersion: '0.2.1',
  health: { isRunning: true, version: '0.1.33', responseTimeMs: 5 },
  models: [
    {
      name: 'qwen2.5:7b',
      size: 4700000000,
      digest: 'e2e-digest-qwen25',
      details: { family: 'qwen2', parameterSize: '7B', quantizationLevel: 'Q4_K_M' },
    },
    {
      name: 'nomic-embed-text',
      size: 274000000,
      digest: 'e2e-digest-nomic',
      details: { family: 'nomic-bert', parameterSize: '137M', quantizationLevel: 'F16' },
    },
  ],
  conversations: {},
  ragProjects: {},
  ragFiles: [],
  ragChunks: {
    '/src/demo-project/src/parser.ts': [
      {
        id: 1,
        chunkIndex: 0,
        content:
          'export function parse(input: string): Result<Node, ParseError> {\n  const tokens = lex(input);\n  if (tokens.length === 0) {\n    return err({ code: "EMPTY", message: "no tokens" });\n  }\n  return ok(buildTree(tokens));\n}',
        chunkType: 'function',
        language: 'typescript',
        startLine: 10,
        endLine: 18,
        metadata: { enclosingEntity: 'parse' },
      },
      {
        id: 2,
        chunkIndex: 1,
        content:
          'function recover(stream: TokenStream): Node {\n  return buildTree(stream.dropMalformed());\n}',
        chunkType: 'function',
        language: 'typescript',
        startLine: 22,
        endLine: 26,
        metadata: {},
      },
    ],
  },
  assembledContext: {
    assembledContext:
      'Relevant project context:\n\nsrc/parser.ts (lines 10-18):\nexport function parse(input: string) ...',
    citations: [
      {
        filePath: '/src/demo-project/src/parser.ts',
        startLine: 10,
        endLine: 42,
        language: 'typescript',
      },
    ],
    tokenCount: 96,
  },
  dialogFolder: ['/src/demo-project'],
  title: 'Scripted Reply Title',
  // The zustand persist adapter reads this envelope through the scripted
  // store commands, mirroring the visual spec's localStorage seeding.
  kvSeed: {
    'settings-state.json': {
      'musaed-settings-storage': JSON.stringify({
        state: { globalSettings: DEFAULT_TEST_SETTINGS },
        version: 5,
      }),
    },
  },
};

/**
 * Static init-script body. The fixtures JSON replaces the placeholder at
 * install time; keeping the script at module level avoids embedding it in a
 * function body so it stays readable and lint-friendly.
 */
const BRIDGE_SCRIPT_TEMPLATE = `(function () {
  // Activation gate: only navigate with the explicit flag to arm the bridge.
  // Every other load exits here with no globals touched.
  var params = new URLSearchParams(window.location.search);
  if (params.get('__BRIDGE_FLAG_NAME__') !== '1') return;

  var CFG = __BRIDGE_FIXTURES_JSON__;

  var DB_KEY = '__musaed_e2e_bridge_db__';
  var KV_KEY = '__musaed_e2e_bridge_kv__';

  function readJson(key, fallback) {
    try {
      var raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (err) {
      return fallback;
    }
  }

  // Scripted backend database. Seeds once per browser context (localStorage
  // is empty), then survives page reloads so mutations round-trip through
  // the scripted invoke instead of vanishing with the page.
  var db = readJson(DB_KEY, null) || {
    models: CFG.models,
    conversations: CFG.conversations,
    ragProjects: CFG.ragProjects,
  };
  var kv = readJson(KV_KEY, null) || CFG.kvSeed;

  function persistScriptedState() {
    try {
      window.localStorage.setItem(DB_KEY, JSON.stringify(db));
      window.localStorage.setItem(KV_KEY, JSON.stringify(kv));
    } catch (err) {
      // Storage unavailable: keep the state in memory for this page load.
    }
  }
  persistScriptedState();

  var calls = [];
  var abortedChatRequestIds = [];
  var nextCallbackId = 1;
  var nextEventId = 1;
  var nextDeliveryId = 1;
  var nextProjectId = 1;
  var callbacks = new Map();
  var listenerOwners = new Map();
  var eventCallbacks = new Map();

  function addListener(event, callbackId) {
    var eventId = nextEventId++;
    listenerOwners.set(eventId, { event: event, callbackId: callbackId });
    var set = eventCallbacks.get(event);
    if (!set) {
      set = new Set();
      eventCallbacks.set(event, set);
    }
    set.add(callbackId);
    return eventId;
  }

  function removeListener(eventId) {
    var owner = listenerOwners.get(eventId);
    if (!owner) return;
    listenerOwners.delete(eventId);
    var set = eventCallbacks.get(owner.event);
    if (set) {
      set.delete(owner.callbackId);
      if (set.size === 0) eventCallbacks.delete(owner.event);
    }
  }

  function ok(data) {
    return { success: true, data: data === undefined ? null : data };
  }

  // Error envelope mirroring the backend's ApiResponse: a failure carries a
  // null payload and a structured BackendError (canonical error-code string,
  // message, camelCase metadata) exactly as the Rust commands report them.
  function failure(code, message) {
    return {
      success: false,
      data: null,
      error: {
        code: code,
        message: message,
        requestId: null,
        context: null,
        isRetryable: false,
      },
    };
  }

  function upsertMessage(conversationId, message) {
    var conversation = db.conversations[conversationId];
    if (!conversation) return;
    var messages = conversation.messages;
    for (var i = 0; i < messages.length; i++) {
      if (messages[i].id === message.id) {
        messages[i] = message;
        persistScriptedState();
        return;
      }
    }
    messages.push(message);
    persistScriptedState();
  }

  // Command table mirroring the backend envelope contract: every response is
  // { success, data, error? }. An unregistered command throws so drift
  // between the app and this table fails loudly in the journey.
  var responders = {
    'plugin:event|listen': function (args) {
      return ok(addListener(args.event, args.handler));
    },
    'plugin:event|unlisten': function (args) {
      removeListener(args.eventId);
      return ok(null);
    },

    'cmd_ollama_get_models': function () {
      return ok(db.models);
    },
    'cmd_ollama_chat': function () {
      return ok(true);
    },
    'cmd_ollama_abort_chat': function (args) {
      abortedChatRequestIds.push(args.requestId);
      return ok(null);
    },
    'cmd_ollama_delete_model': function () {
      return ok(true);
    },
    'cmd_ollama_pull_model': function () {
      return ok(null);
    },
    'cmd_ollama_abort_pull': function () {
      return ok(null);
    },
    'cmd_ollama_check_health': function () {
      return ok(CFG.health);
    },
    'cmd_ollama_verify_service': function () {
      return ok('ok');
    },
    'cmd_ollama_validate_model': function (args) {
      return ok({
        isValid: true,
        modelName: args.name,
        details: null,
        contextLength: 4096,
        defaultParams: null,
      });
    },
    'cmd_ollama_generate_title': function () {
      return ok(CFG.title);
    },

    'cmd_logs_append': function () {
      return ok(null);
    },
    'cmd_logs_read': function () {
      return ok([]);
    },
    'cmd_logs_request_clear_token': function () {
      return ok('e2e-clear-token');
    },
    'cmd_logs_clear': function () {
      return ok(null);
    },
    'cmd_trace_append': function () {
      return ok(null);
    },

    'cmd_dialog_ask': function () {
      return ok(true);
    },
    'cmd_dialog_open_file': function (args) {
      return ok(args.directory ? CFG.dialogFolder : null);
    },
    'cmd_dialog_save_file': function () {
      return ok(null);
    },
    'cmd_opener_open_url': function () {
      return ok(true);
    },

    'cmd_store_load': function () {
      return ok(true);
    },
    'cmd_store_get': function (args) {
      var file = kv[args.file];
      if (!file || !(args.key in file)) return ok(null);
      return ok(file[args.key]);
    },
    'cmd_store_set': function (args) {
      if (!kv[args.file]) kv[args.file] = {};
      kv[args.file][args.key] = args.value;
      persistScriptedState();
      return ok(true);
    },
    'cmd_store_save': function () {
      return ok(true);
    },
    'cmd_store_delete': function (args) {
      var file = kv[args.file];
      if (file && args.key in file) {
        delete file[args.key];
        persistScriptedState();
      }
      return ok(true);
    },

    'cmd_fs_read_text_file': function () {
      return ok('');
    },
    'cmd_fs_read_file': function () {
      return ok('');
    },
    'cmd_fs_write_text_file': function () {
      return ok(true);
    },

    'cmd_conversations_list': function () {
      return ok(Object.keys(db.conversations).map(function (id) { return db.conversations[id]; }));
    },
    'cmd_conversation_get': function (args) {
      var conversation = db.conversations[args.id];
      if (!conversation) {
        return failure('CONVERSATION_NOT_FOUND', 'conversation not found: ' + args.id);
      }
      return ok(conversation);
    },
    'cmd_conversation_create': function (args) {
      db.conversations[args.conversation.id] = args.conversation;
      persistScriptedState();
      return ok(args.conversation.id);
    },
    'cmd_message_append': function (args) {
      upsertMessage(args.conversationId, args.message);
      return ok(null);
    },
    'cmd_message_delete': function (args) {
      var conversation = db.conversations[args.conversationId];
      if (conversation) {
        conversation.messages = conversation.messages.filter(function (m) {
          return m.id !== args.messageId;
        });
        persistScriptedState();
      }
      return ok(null);
    },
    'cmd_conversation_delete': function (args) {
      delete db.conversations[args.id];
      persistScriptedState();
      return ok(null);
    },
    'cmd_conversations_clear': function () {
      db.conversations = {};
      persistScriptedState();
      return ok(null);
    },
    'cmd_conversation_update': function (args) {
      var conversation = db.conversations[args.id];
      if (conversation) {
        conversation.title = args.title;
        conversation.updatedAt = args.updatedAt;
        persistScriptedState();
      }
      return ok(null);
    },
    'cmd_conversation_search': function () {
      return ok([]);
    },

    'cmd_rag_add_project': function (args) {
      var now = new Date().toISOString();
      var slug =
        args.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/(^-+|-+$)/g, '') || 'project';
      var project = {
        id: slug + '-' + nextProjectId++,
        name: args.name,
        path: args.path,
        embeddingModel: args.embeddingModel,
        ignorePatterns: args.ignorePatterns,
        createdAt: now,
        updatedAt: now,
        indexedAt: null,
        fileCount: 0,
        chunkCount: 0,
        totalBytes: 0,
        status: 'idle',
      };
      db.ragProjects[project.id] = project;
      persistScriptedState();
      return ok(project);
    },
    'cmd_rag_list_projects': function () {
      return ok(Object.keys(db.ragProjects).map(function (id) { return db.ragProjects[id]; }));
    },
    'cmd_rag_remove_project': function (args) {
      delete db.ragProjects[args.projectId];
      persistScriptedState();
      return ok(true);
    },
    'cmd_rag_update_project': function (args) {
      var project = db.ragProjects[args.projectId];
      if (!project) {
        return failure('RAG_NOT_FOUND', 'project not found: ' + args.projectId);
      }
      if (args.name !== undefined) project.name = args.name;
      if (args.ignorePatterns !== undefined) project.ignorePatterns = args.ignorePatterns;
      project.updatedAt = new Date().toISOString();
      persistScriptedState();
      return ok(project);
    },
    'cmd_rag_index_project': function () {
      return ok(true);
    },
    'cmd_rag_abort_index': function () {
      return ok(true);
    },
    'cmd_rag_reindex_project': function () {
      return ok(true);
    },
    'cmd_rag_retry_index_project': function () {
      return ok(true);
    },
    'cmd_rag_get_file_chunks': function (args) {
      return ok(CFG.ragChunks[args.filePath] || []);
    },
    'cmd_rag_list_files': function () {
      return ok(CFG.ragFiles);
    },
    'cmd_rag_set_embedding_model': function () {
      return ok(true);
    },
    'cmd_rag_assemble_context': function () {
      return ok(CFG.assembledContext);
    },

    'cmd_run_migrations': function () {
      return ok({ success: true, fromVersion: 3, toVersion: 3, appliedMigrations: [] });
    },
    'cmd_rollback_migrations': function () {
      return ok({ success: true, fromVersion: 3, toVersion: 3, appliedMigrations: [] });
    },
    'cmd_get_migration_status': function () {
      return ok({
        target: 'conversations',
        currentVersion: 3,
        latestVersion: 3,
        needsMigration: false,
      });
    },
    'cmd_list_migrations': function () {
      return ok([]);
    },

    'cmd_context_menu_show': function () {
      return ok({ selectedItem: null });
    },
    'cmd_get_app_version': function () {
      return ok(CFG.appVersion);
    },
    'cmd_tray_get_background_status': function () {
      return ok({ tasks: [], hasActiveTasks: false });
    },
    'cmd_menu_rebuild': function () {
      return ok(true);
    },
    'cmd_metrics_snapshot': function () {
      return ok({
        chatLatency: { count: 0, meanMs: 0, p95Ms: 0, p99Ms: 0 },
        ragIndexDuration: { count: 0, meanMs: 0, p95Ms: 0, p99Ms: 0 },
      });
    },
  };

  function respond(command, args) {
    var responder = responders[command];
    if (!responder) {
      throw new Error('[scripted backend] no responder registered for command "' + command + '"');
    }
    calls.push({ command: command, args: args });
    return Promise.resolve(responder(args));
  }

  // Minimal Tauri-shaped global. checkIsTauri() keys on invoke being a
  // function; the @tauri-apps/api wrappers call exactly these members.
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback: function (callback) {
      var id = nextCallbackId++;
      callbacks.set(id, callback);
      return id;
    },
    unregisterCallback: function (id) {
      callbacks.delete(id);
    },
    invoke: function (command, args) {
      return respond(command, args || {});
    },
  };
  // The event plugin's unlisten path calls this before the unlisten invoke.
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: function (_event, eventId) {
      removeListener(eventId);
    },
  };

  // Test-controlled event channel and state probe.
  window.__MUSAED_E2E_BRIDGE__ = {
    emit: function (event, payload) {
      var set = eventCallbacks.get(event);
      if (!set) return;
      var delivery = { event: event, id: nextDeliveryId++, payload: payload };
      Array.from(set).forEach(function (callbackId) {
        var callback = callbacks.get(callbackId);
        if (callback) callback(delivery);
      });
    },
    setModels: function (models) {
      db.models = models;
      persistScriptedState();
    },
    state: function () {
      return {
        calls: calls.map(function (call) {
          return { command: call.command, args: call.args };
        }),
        models: db.models,
        conversations: db.conversations,
        ragProjects: db.ragProjects,
        abortedChatRequestIds: abortedChatRequestIds.slice(),
      };
    },
  };
})();`;

/**
 * Installs the scripted bridge on the page. The init script arms itself only
 * for navigations whose URL carries the explicit flag query parameter, so
 * any load without the flag (including the production no-op check journey)
 * runs the app's normal browser-preview behavior.
 */
export async function installTauriBridge(
  page: Page,
  overrides: Partial<TauriBridgeFixtures> = {}
): Promise<void> {
  const fixtures: TauriBridgeFixtures = { ...DEFAULT_BRIDGE_FIXTURES, ...overrides };
  // Function-form replacements: `$` sequences inside the substituted text
  // must be treated as literal text, not replacement-pattern syntax.
  const source = BRIDGE_SCRIPT_TEMPLATE.replace(
    '__BRIDGE_FLAG_NAME__',
    () => BRIDGE_FLAG_QUERY
  ).replace('__BRIDGE_FIXTURES_JSON__', () => JSON.stringify(fixtures));
  await page.addInitScript({ content: source });
}

/**
 * Reads the scripted backend snapshot; null when the bridge is not armed.
 * Evaluate callbacks are serialized without their module closure, so the
 * control-channel key must appear as an in-page literal here.
 */
export async function readBridgeState(page: Page): Promise<BridgeState | null> {
  return page.evaluate(() => {
    const control = (window as unknown as Record<string, BridgeControl | undefined>)[
      '__MUSAED_E2E_BRIDGE__'
    ];
    return control ? control.state() : null;
  });
}

/** Delivers a backend event to every listener registered through the bridge. */
export async function emitBridgeEvent(page: Page, event: string, payload: unknown): Promise<void> {
  await page.evaluate(
    ({ eventName, eventPayload }) => {
      const control = (window as unknown as Record<string, BridgeControl | undefined>)[
        '__MUSAED_E2E_BRIDGE__'
      ];
      control?.emit(eventName, eventPayload);
    },
    { eventName: event, eventPayload: payload }
  );
}

/**
 * Waits until the scripted backend has recorded at least one invocation of
 * `command` and returns the first one. Journeys use this to read, e.g., the
 * app-generated chat requestId before emitting stream events for it.
 */
export async function waitForBridgeCall(page: Page, command: string): Promise<BridgeCall> {
  let matched: BridgeCall[] = [];
  await expect
    .poll(async () => {
      const state = await readBridgeState(page);
      matched = state?.calls.filter((call) => call.command === command) ?? [];
      return matched.length;
    })
    .toBeGreaterThan(0);
  return matched[0];
}

/** Replaces the scripted installed-models list (used by the pull journey). */
export async function setBridgeModels(page: Page, models: BridgeState['models']): Promise<void> {
  await page.evaluate((nextModels) => {
    const control = (window as unknown as Record<string, BridgeControl | undefined>)[
      '__MUSAED_E2E_BRIDGE__'
    ];
    control?.setModels(nextModels);
  }, models);
}

/** Reads the conversation the scripted backend currently persists. */
export async function readScriptedConversation(
  page: Page
): Promise<BridgeState['conversations'][string] | null> {
  const state = await readBridgeState(page);
  const conversations = Object.values(state?.conversations ?? {});
  return conversations.length > 0 ? (conversations[0] ?? null) : null;
}
