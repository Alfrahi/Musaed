import { vi } from 'vitest';
import { IPC_LATENCY_BUDGETS } from '@musaed/contracts';

/**
 * Test mock for `@/lib/ipc`, installed globally by `vitest.setup.ts` via
 * `vi.mock('./src/lib/ipc', ...)`.
 *
 * PARITY RULE: this file must mirror the real module's export surface
 * (`lib/ipc.ts` barrel + `lib/ipc/transport.ts`) — every exported symbol the
 * real module has is mocked here, and no phantom symbols exist that the real
 * module lacks. Tests needing the real implementation opt out with
 * `vi.unmock('@/lib/ipc')` (see `ipc.latency.test.ts`).
 *
 * Default stubs live in `applyIpcMockDefaults()` instead of chained onto the
 * declarations, because the global setup resets all mocks (call history and
 * implementations) before each test and then calls this function to restore
 * the shared defaults. Tests that need a different behavior stub explicitly
 * in their own `beforeEach`/test body; those overrides are reset per test.
 */

// ── transport: core dispatch ────────────────────────────────────────────
export const callInternal = vi.fn();
export const listen = vi.fn();
export const listenDragDrop = vi.fn();

// ── transport: platform guards / URL policy ─────────────────────────────
export const checkIsTauri = vi.fn();
export const isValidOllamaUrl = vi.fn();
export const sanitizeOllamaUrl = vi.fn();

// ── transport: latency stats (mirrors real in-process state shape) ──────
export interface IpcViolationRecord {
  traceId: string;
  timestamp: string;
  command: string;
  latencyMs: number;
  budgetMs: number;
  overagePct: number;
}

export interface IpcCallStat {
  command: string;
  latencyMs: number;
  budgetMs: number;
  status: 'ok' | 'violation';
}

export interface IpcStats {
  callCount: number;
  violationCount: number;
  calls: IpcCallStat[];
}

export type LatencyStats = IpcStats;

const mockIpcStats: IpcStats = {
  callCount: 0,
  violationCount: 0,
  calls: [],
};

const ipcViolationSubscribers = new Set<() => void>();

export const ipcStats = mockIpcStats;
export const snapshotIpcStats = vi.fn((): IpcStats => ({
  callCount: mockIpcStats.callCount,
  violationCount: mockIpcStats.violationCount,
  calls: [...mockIpcStats.calls],
}));
export const resetIpcStats = vi.fn(() => {
  mockIpcStats.callCount = 0;
  mockIpcStats.violationCount = 0;
  mockIpcStats.calls.length = 0;
});
export const getIpcViolations = vi.fn((): IpcViolationRecord[] => []);
export const getIpcViolationsSince = vi.fn((_traceId: string): IpcViolationRecord[] => []);
export const resetIpcViolations = vi.fn(() => undefined);
export function subscribeIpcViolations(listener: () => void): () => void {
  ipcViolationSubscribers.add(listener);
  return () => {
    ipcViolationSubscribers.delete(listener);
  };
}

// Static shared constant — re-exported verbatim so budget assertions in
// component tests see the production values.
export { IPC_LATENCY_BUDGETS };

// ── ollamaApi (lib/ipc/ollama.ts) ───────────────────────────────────────
export const ollamaApi = {
  getModels: vi.fn(),
  deleteModel: vi.fn(),
  pullModel: vi.fn(),
  abortPull: vi.fn(),
  checkHealth: vi.fn(),
  verifyService: vi.fn(),
  validateModel: vi.fn(),
};

// ── chatApi (lib/ipc/chat.ts) ───────────────────────────────────────────
export const chatApi = {
  chat: vi.fn(),
  abort: vi.fn(),
};

// ── titleApi (lib/ipc/title.ts) ─────────────────────────────────────────
export const titleApi = {
  generate: vi.fn(),
};

// ── logApi (lib/ipc/log.ts) ─────────────────────────────────────────────
export const logApi = {
  append: vi.fn(),
  read: vi.fn(),
  clear: vi.fn(),
};

// ── traceApi (lib/ipc/trace.ts) ─────────────────────────────────────────
export const traceApi = {
  append: vi.fn(),
};

// ── dialogApi (lib/ipc/dialog.ts) ───────────────────────────────────────
export const dialogApi = {
  ask: vi.fn(),
  openFile: vi.fn(),
  saveFile: vi.fn(),
};

// ── openerApi (lib/ipc/opener.ts) ───────────────────────────────────────
export const openerApi = {
  openUrl: vi.fn(),
};

// ── storeApi (lib/ipc/store.ts) ─────────────────────────────────────────
export const storeApi = {
  load: vi.fn(),
  get: vi.fn(),
  set: vi.fn(),
  save: vi.fn(),
  delete: vi.fn(),
};

// ── fsApi (lib/ipc/fs.ts) ───────────────────────────────────────────────
export const fsApi = {
  readTextFile: vi.fn(),
  readFile: vi.fn(),
  writeTextFile: vi.fn(),
};

// ── ragApi (lib/ipc/rag.ts) ─────────────────────────────────────────────
export const ragApi = {
  addProject: vi.fn(),
  removeProject: vi.fn(),
  updateProject: vi.fn(),
  listProjects: vi.fn(),
  indexProject: vi.fn(),
  abortIndex: vi.fn(),
  reindexProject: vi.fn(),
  retryIndexProject: vi.fn(),
  search: vi.fn(),
  getFileChunks: vi.fn(),
  listFiles: vi.fn(),
  setEmbeddingModel: vi.fn(),
  assembleContext: vi.fn(),
};

// ── conversationApi (lib/ipc/conversation.ts) ───────────────────────────
export const conversationApi = {
  listConversations: vi.fn(),
  getConversation: vi.fn(),
  createConversation: vi.fn(),
  appendMessage: vi.fn(),
  deleteMessage: vi.fn(),
  deleteConversation: vi.fn(),
  clearAllConversations: vi.fn(),
  updateConversation: vi.fn(),
  searchMessages: vi.fn(),
};

// ── migrationApi (lib/ipc/migration.ts) ─────────────────────────────────
export const migrationApi = {
  run: vi.fn(),
  rollback: vi.fn(),
  status: vi.fn(),
  list: vi.fn(),
};

// ── contextMenuApi (lib/ipc/contextMenu.ts) ─────────────────────────────
export const contextMenuApi = {
  show: vi.fn(),
};

// ── appApi (lib/ipc/app.ts) ─────────────────────────────────────────────
export const appApi = {
  getVersion: vi.fn(),
};

// ── trayApi (lib/ipc/tray.ts) ───────────────────────────────────────────
export const trayApi = {
  getBackgroundStatus: vi.fn(),
};

// ── menuBarApi (lib/ipc/menuBar.ts) ─────────────────────────────────────
export const menuBarApi = {
  rebuild: vi.fn(),
};

// ── metricsApi (lib/ipc/metrics.ts) ─────────────────────────────────────
export const metricsApi = {
  snapshot: vi.fn(),
};

/**
 * Re-applies the shared default stubs after a per-test mock reset so every
 * test starts from the same baseline: IPC calls resolve benignly, the
 * transport reports a Tauri environment, and listeners return an unlisten
 * function. Called once at module load and again by the global setup after
 * each `vi.resetAllMocks()`.
 */
export function applyIpcMockDefaults(): void {
  // transport: core dispatch
  callInternal.mockResolvedValue(null);
  listen.mockResolvedValue(() => {});
  listenDragDrop.mockResolvedValue(() => {});

  // transport: platform guards / URL policy
  checkIsTauri.mockReturnValue(true);
  isValidOllamaUrl.mockReturnValue(true);
  sanitizeOllamaUrl.mockImplementation((url: string) => url);

  // ollamaApi
  ollamaApi.getModels.mockResolvedValue([
    { name: 'llama3', size: 1000, digest: 'abc123' },
    { name: 'mistral', size: 2000, digest: 'def456' },
  ]);
  ollamaApi.deleteModel.mockResolvedValue(true);
  ollamaApi.pullModel.mockResolvedValue(undefined);
  ollamaApi.abortPull.mockResolvedValue(undefined);
  ollamaApi.checkHealth.mockResolvedValue(null);
  ollamaApi.verifyService.mockResolvedValue('ok');
  ollamaApi.validateModel.mockResolvedValue(null);

  // chatApi
  chatApi.chat.mockResolvedValue(true);
  chatApi.abort.mockResolvedValue(undefined);

  // titleApi
  titleApi.generate.mockResolvedValue('');

  // logApi
  logApi.append.mockResolvedValue(undefined);
  logApi.read.mockResolvedValue([]);
  logApi.clear.mockResolvedValue(undefined);

  // traceApi
  traceApi.append.mockResolvedValue(undefined);

  // dialogApi
  dialogApi.ask.mockResolvedValue(true);
  dialogApi.openFile.mockResolvedValue(null);
  dialogApi.saveFile.mockResolvedValue(null);

  // openerApi
  openerApi.openUrl.mockResolvedValue(true);

  // storeApi
  storeApi.load.mockResolvedValue(true);
  storeApi.get.mockResolvedValue(null);
  storeApi.set.mockResolvedValue(true);
  storeApi.save.mockResolvedValue(true);
  storeApi.delete.mockResolvedValue(true);

  // fsApi
  fsApi.readTextFile.mockResolvedValue(null);
  fsApi.readFile.mockResolvedValue(null);
  fsApi.writeTextFile.mockResolvedValue(true);

  // ragApi
  ragApi.addProject.mockResolvedValue(null);
  ragApi.removeProject.mockResolvedValue(true);
  ragApi.updateProject.mockResolvedValue(null);
  ragApi.listProjects.mockResolvedValue([]);
  ragApi.indexProject.mockResolvedValue(true);
  ragApi.abortIndex.mockResolvedValue(true);
  ragApi.reindexProject.mockResolvedValue(true);
  ragApi.retryIndexProject.mockResolvedValue(true);
  ragApi.search.mockResolvedValue([]);
  ragApi.getFileChunks.mockResolvedValue([]);
  ragApi.listFiles.mockResolvedValue([]);
  ragApi.setEmbeddingModel.mockResolvedValue(true);
  ragApi.assembleContext.mockResolvedValue({
    assembled_context: '',
    citations: [],
    token_count: 0,
  });

  // conversationApi
  conversationApi.listConversations.mockResolvedValue([]);
  conversationApi.getConversation.mockResolvedValue(null);
  conversationApi.createConversation.mockResolvedValue('conv1');
  conversationApi.appendMessage.mockResolvedValue(undefined);
  conversationApi.deleteMessage.mockResolvedValue(undefined);
  conversationApi.deleteConversation.mockResolvedValue(undefined);
  conversationApi.clearAllConversations.mockResolvedValue(undefined);
  conversationApi.updateConversation.mockResolvedValue(undefined);
  conversationApi.searchMessages.mockResolvedValue([]);

  // migrationApi
  migrationApi.run.mockResolvedValue({
    success: true,
    fromVersion: 1,
    toVersion: 1,
    appliedMigrations: [],
  });
  migrationApi.rollback.mockResolvedValue({
    success: true,
    fromVersion: 1,
    toVersion: 1,
    appliedMigrations: [],
  });
  migrationApi.status.mockResolvedValue({
    target: 'conversations',
    currentVersion: 1,
    latestVersion: 1,
    needsMigration: false,
  });
  migrationApi.list.mockResolvedValue([]);

  // contextMenuApi
  contextMenuApi.show.mockResolvedValue({ selectedItem: null });

  // appApi
  appApi.getVersion.mockResolvedValue('0.0.0-test');

  // trayApi
  trayApi.getBackgroundStatus.mockResolvedValue({ tasks: [], hasActiveTasks: false });

  // menuBarApi
  menuBarApi.rebuild.mockResolvedValue(true);

  // metricsApi
  metricsApi.snapshot.mockResolvedValue({
    chatLatency: { count: 0, meanMs: 0, p95Ms: 0, p99Ms: 0 },
    ragIndexDuration: { count: 0, meanMs: 0, p95Ms: 0, p99Ms: 0 },
  });
}

applyIpcMockDefaults();
