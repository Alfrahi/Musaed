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
 */

// ── transport: core dispatch ────────────────────────────────────────────
export const callInternal = vi.fn().mockResolvedValue(null);
export const listen = vi.fn().mockResolvedValue(() => {});
export const listenDragDrop = vi.fn().mockResolvedValue(() => {});

// ── transport: platform guards / URL policy ─────────────────────────────
export const checkIsTauri = vi.fn().mockReturnValue(true);
export const isValidOllamaUrl = vi.fn().mockReturnValue(true);
export const sanitizeOllamaUrl = vi.fn().mockImplementation((url: string) => url);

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
  getModels: vi.fn().mockResolvedValue([
    { name: 'llama3', size: 1000, digest: 'abc123' },
    { name: 'mistral', size: 2000, digest: 'def456' },
  ]),
  deleteModel: vi.fn().mockResolvedValue(true),
  pullModel: vi.fn().mockResolvedValue(undefined),
  abortPull: vi.fn().mockResolvedValue(undefined),
  checkHealth: vi.fn().mockResolvedValue(null),
  verifyService: vi.fn().mockResolvedValue('ok'),
  validateModel: vi.fn().mockResolvedValue(null),
};

// ── chatApi (lib/ipc/chat.ts) ───────────────────────────────────────────
export const chatApi = {
  chat: vi.fn().mockResolvedValue(true),
  abort: vi.fn().mockResolvedValue(undefined),
};

// ── titleApi (lib/ipc/title.ts) ─────────────────────────────────────────
export const titleApi = {
  generate: vi.fn().mockResolvedValue(''),
};

// ── logApi (lib/ipc/log.ts) ─────────────────────────────────────────────
export const logApi = {
  append: vi.fn().mockResolvedValue(undefined),
  clear: vi.fn().mockResolvedValue(undefined),
};

// ── traceApi (lib/ipc/trace.ts) ─────────────────────────────────────────
export const traceApi = {
  append: vi.fn().mockResolvedValue(undefined),
  start: vi.fn().mockResolvedValue(null),
  complete: vi.fn().mockResolvedValue(undefined),
  getContext: vi.fn().mockResolvedValue(null),
};

// ── dialogApi (lib/ipc/dialog.ts) ───────────────────────────────────────
export const dialogApi = {
  ask: vi.fn().mockResolvedValue(true),
  openFile: vi.fn().mockResolvedValue(null),
  saveFile: vi.fn().mockResolvedValue(null),
};

// ── openerApi (lib/ipc/opener.ts) ───────────────────────────────────────
export const openerApi = {
  openUrl: vi.fn().mockResolvedValue(true),
};

// ── storeApi (lib/ipc/store.ts) ─────────────────────────────────────────
export const storeApi = {
  load: vi.fn().mockResolvedValue(true),
  get: vi.fn().mockResolvedValue(null),
  set: vi.fn().mockResolvedValue(true),
  save: vi.fn().mockResolvedValue(true),
  delete: vi.fn().mockResolvedValue(true),
};

// ── fsApi (lib/ipc/fs.ts) ───────────────────────────────────────────────
export const fsApi = {
  readTextFile: vi.fn().mockResolvedValue(null),
  readFile: vi.fn().mockResolvedValue(null),
  writeTextFile: vi.fn().mockResolvedValue(true),
};

// ── ragApi (lib/ipc/rag.ts) ─────────────────────────────────────────────
export const ragApi = {
  addProject: vi.fn().mockResolvedValue(null),
  removeProject: vi.fn().mockResolvedValue(true),
  updateProject: vi.fn().mockResolvedValue(null),
  listProjects: vi.fn().mockResolvedValue([]),
  indexProject: vi.fn().mockResolvedValue(true),
  abortIndex: vi.fn().mockResolvedValue(true),
  reindexProject: vi.fn().mockResolvedValue(true),
  retryIndexProject: vi.fn().mockResolvedValue(true),
  search: vi.fn().mockResolvedValue([]),
  getFileChunks: vi.fn().mockResolvedValue([]),
  listFiles: vi.fn().mockResolvedValue([]),
  setEmbeddingModel: vi.fn().mockResolvedValue(true),
  assembleContext: vi
    .fn()
    .mockResolvedValue({ assembled_context: '', citations: [], token_count: 0 }),
};

// ── conversationApi (lib/ipc/conversation.ts) ───────────────────────────
export const conversationApi = {
  listConversations: vi.fn().mockResolvedValue([]),
  getConversation: vi.fn().mockResolvedValue(null),
  createConversation: vi.fn().mockResolvedValue('conv1'),
  appendMessage: vi.fn().mockResolvedValue(undefined),
  deleteMessage: vi.fn().mockResolvedValue(undefined),
  deleteConversation: vi.fn().mockResolvedValue(undefined),
  clearAllConversations: vi.fn().mockResolvedValue(undefined),
  updateConversation: vi.fn().mockResolvedValue(undefined),
  searchMessages: vi.fn().mockResolvedValue([]),
};

// ── migrationApi (lib/ipc/migration.ts) ─────────────────────────────────
export const migrationApi = {
  run: vi.fn().mockResolvedValue({
    success: true,
    fromVersion: 1,
    toVersion: 1,
    appliedMigrations: [],
  }),
  rollback: vi.fn().mockResolvedValue({
    success: true,
    fromVersion: 1,
    toVersion: 1,
    appliedMigrations: [],
  }),
  status: vi.fn().mockResolvedValue({
    target: 'conversations',
    currentVersion: 1,
    latestVersion: 1,
    needsMigration: false,
  }),
  list: vi.fn().mockResolvedValue([]),
};

// ── contextMenuApi (lib/ipc/contextMenu.ts) ─────────────────────────────
export const contextMenuApi = {
  show: vi.fn().mockResolvedValue({ selectedItem: null }),
};

// ── appApi (lib/ipc/app.ts) ─────────────────────────────────────────────
export const appApi = {
  getVersion: vi.fn().mockResolvedValue('0.0.0-test'),
};

// ── trayApi (lib/ipc/tray.ts) ───────────────────────────────────────────
export const trayApi = {
  getBackgroundStatus: vi.fn().mockResolvedValue({ tasks: [], hasActiveTasks: false }),
};

// ── menuBarApi (lib/ipc/menuBar.ts) ─────────────────────────────────────
export const menuBarApi = {
  rebuild: vi.fn().mockResolvedValue(true),
};

// ── metricsApi (lib/ipc/metrics.ts) ─────────────────────────────────────
export const metricsApi = {
  snapshot: vi.fn().mockResolvedValue({
    chatLatency: { count: 0, meanMs: 0, p95Ms: 0, p99Ms: 0 },
    searchLatency: { count: 0, meanMs: 0, p95Ms: 0, p99Ms: 0 },
    ragIndexDuration: { count: 0, meanMs: 0, p95Ms: 0, p99Ms: 0 },
  }),
};
