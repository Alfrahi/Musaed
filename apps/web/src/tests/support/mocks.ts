// Shared mocks for conversation hook tests
import { vi } from 'vitest';
import { DEFAULT_MODEL_PARAMS } from '@musaed/contracts';

// Zustand hooks accept an optional selector: `useStore((s) => s.foo)`.
// The mocks below replicate that — when called with a function, they apply
// it to the mock state; when called without, they return the full state.
// This is necessary because hooks like `useTokenUsage` use selectors
// like `useMessageStore((s) => s.messages[convId])` that must return the
// selected value, not the whole store object.
function selectorAware<T>(state: T) {
  return vi.fn((selector?: (s: T) => unknown) => (selector ? selector(state) : state));
}

// Mock translation hook
const mockTranslation = {
  t: vi.fn((key: string, values?: Record<string, string | number | boolean>) => {
    if (key === 'chat.fileLabel' && values?.name) {
      return `File: ${values.name}`;
    }
    if (key === 'chat.contentLabel') {
      return 'Content:';
    }
    if (key === 'chat.fileContextLabel') {
      return 'File Context:';
    }
    return key;
  }),
};

// Mock IPC module. Declarations are bare mocks; default stubs are applied by
// `mockAllDependencies()` so they survive the global per-test mock reset and
// every test starts from the same baseline. Tests stub overrides explicitly.
export const mockIpc = {
  checkIsTauri: vi.fn(() => true),
  chatApi: {
    chat: vi.fn(),
    abort: vi.fn(),
  },
  conversationApi: {
    listConversations: vi.fn(),
    getConversation: vi.fn(),
    createConversation: vi.fn(),
    appendMessage: vi.fn(),
    deleteConversation: vi.fn(),
    clearAllConversations: vi.fn(),
    updateConversation: vi.fn(),
  },
  ragApi: {
    search: vi.fn(),
    assembleContext: vi.fn(),
  },
  ollamaApi: {
    validateModel: vi.fn(),
  },
  store: {
    load: vi.fn(),
  },
  logApi: {
    append: vi.fn(),
    clear: vi.fn(),
  },
};

// Mock stores - direct store access
export const mockStores = {
  uiStore: {
    isStreaming: false,
    isHydrated: true,
    errorMessage: null,
    setStreaming: vi.fn(),
    setHydrated: vi.fn(),
    setErrorMessage: vi.fn(),
  },
  messageStore: {
    addMessage: vi.fn(),
    addMessages: vi.fn(),
    updateLastMessage: vi.fn(),
    updateMessage: vi.fn(),
    removeMessage: vi.fn(),
    setMessages: vi.fn(),
    messages: {
      conv1: [],
    },
    clearMessages: vi.fn(),
    clearAllMessages: vi.fn(),
  },
  streamingStore: {
    appendToken: vi.fn(),
    setPendingMetrics: vi.fn(),
    flushToConversation: vi.fn(),
    startStream: vi.fn((conversationId: string, requestId: string) => {
      mockStores.streamingStore.activeStreams[conversationId] = requestId;
    }),
    stopStream: vi.fn(),
    clearStream: vi.fn(),
    markFlushed: vi.fn(),
    activeStreams: {
      conv1: 'request1',
    } as Record<string, string>,
  },
  modelStore: {
    selectedModel: 'llama3',
    projects: {},
  },
  conversationStore: {
    conversations: {
      conv1: {
        id: 'conv1',
        title: 'Test Conversation',
        model: 'llama3',
        settings: { language: 'en' },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    },
    currentConversationId: 'conv1',
    conversationIds: ['conv1'],
    updateConversation: vi.fn(),
    batchUpdate: vi.fn(),
    // Returns the live store object (like the settings/streaming mocks) so
    // imperative reads see test mutations instead of a frozen snapshot.
    getState: vi.fn(() => mockStores.conversationStore),
  },
  settingsStore: {
    globalSettings: {
      language: 'en',
      ollamaUrl: 'http://localhost:11434',
      numCtx: 4096,
      enterToSend: true,
    },
    getState: vi.fn(),
  },
  ragStore: {
    // Widened so tests can simulate switching the active project.
    activeProjectId: null as string | null,
    projects: {},
    getState: vi.fn(),
  },
};

// Mock store hooks

// Selector reads and imperative `getState()` reads resolve against the SAME
// object, so tests mutating `mockStores.settingsStore` are seen through both
// access paths (the hooks read settings imperatively inside callbacks too).
const mockUseSettingsStore = selectorAware(mockStores.settingsStore);

const mockStoreHooks = {
  // `getState` is attached so hooks that read/clear messages imperatively
  // (e.g. useConversationActions' cleanup on delete) resolve against the same
  // mutable state the tests manipulate.
  useMessageStore: Object.assign(selectorAware(mockStores.messageStore), {
    getState: () => mockStores.messageStore,
  }),
  useStreamingStore: Object.assign(selectorAware(mockStores.streamingStore), {
    getState: () => mockStores.streamingStore,
  }),
  // `getState` is attached so hooks that read the selected model imperatively
  // (e.g. useConversationActions' create flow) resolve against the mock state.
  useModelStore: Object.assign(
    vi.fn(() => ({
      ...mockStores.modelStore,
      selectedModel: mockStores.modelStore.selectedModel,
    })),
    { getState: () => mockStores.modelStore }
  ),
  // `getState` is attached so hooks that read the current conversation
  // imperatively inside callbacks (e.g. useChatInput's send handler) resolve
  // against the same mutable state the tests manipulate.
  useConversationStore: Object.assign(selectorAware(mockStores.conversationStore), {
    getState: () => mockStores.conversationStore,
  }),
  // `getState` is attached so hooks that read settings imperatively inside
  // callbacks (e.g. the Enter-to-send check in useChatInput) resolve against
  // the same mutable state the tests manipulate.
  useSettingsStore: Object.assign(mockUseSettingsStore, {
    getState: () => mockStores.settingsStore,
  }),
  useRagStore: Object.assign(
    vi.fn(() => ({
      ...mockStores.ragStore,
      activeProjectId: mockStores.ragStore.activeProjectId,
      projects: mockStores.ragStore.projects,
    })),
    {
      // Attached so hooks that read the active project imperatively (e.g.
      // the post-await project check in useChatRag) resolve against the same
      // mutable state the tests manipulate.
      getState: () => mockStores.ragStore,
    }
  ),
  useUpdateConversation: vi.fn(() => mockStores.conversationStore.updateConversation),
  useBatchUpdate: vi.fn(() => mockStores.conversationStore.batchUpdate),
  useCurrentConversationId: vi.fn(() => mockStores.conversationStore.currentConversationId),
  useConversations: vi.fn(() => mockStores.conversationStore.conversations),
};

// Mock utilities
export const mockUtils = {
  batchManager: {
    flushAndStop: vi.fn(),
  },
  coordination: {
    coordinateStartStream: vi.fn((conversationId: string, requestId: string) => {
      mockStores.uiStore.setStreaming(true);
      mockStores.streamingStore.startStream(conversationId, requestId);
    }),
    stopStream: vi.fn(),
    flushAndStop: vi.fn(),
    abortActiveStream: vi.fn(),
  },
  persistMessage: vi.fn(),
  logger: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
};

// Mock all dependencies.
//
// `vi.mock` calls MUST live at the top level of the module so they are hoisted
// by Vitest before any test runs (calling them from inside a function would
// still hoist, but Vitest warns and a future version will error). The mock
// value consts above are module-level, so the deferred factory closures below
// see them initialized by the time the mocked modules are first imported.
//
// `mockAllDependencies()` re-applies the shared default stubs. The global test
// setup resets all mocks (call history AND implementations) before each test,
// so consumers call this from their `beforeEach` to restore the baseline
// before applying test-specific overrides.

vi.mock('@/lib/i18n', () => ({
  useTranslation: vi.fn((_lang: string) => mockTranslation),
}));

vi.mock('@/lib/ipc', () => ({
  __esModule: true,
  chatApi: mockIpc.chatApi,
  conversationApi: mockIpc.conversationApi,
  ragApi: mockIpc.ragApi,
  ollamaApi: mockIpc.ollamaApi,
  store: mockIpc.store,
  logApi: mockIpc.logApi,
  checkIsTauri: mockIpc.checkIsTauri,
}));

vi.mock('@/store/batch-manager', () => ({ flushAndStop: mockUtils.batchManager.flushAndStop }));

vi.mock('@/store/coordination', () => ({ ...mockUtils.coordination }));

vi.mock('@/store/ui-store', () => ({
  useUIStore: () => mockStores.uiStore,
  useSetUIError: () => mockStores.uiStore.setErrorMessage,
}));

vi.mock('@/store/message-store', () => ({
  useMessageStore: mockStoreHooks.useMessageStore,
}));

vi.mock('@/store/streaming-store', () => ({
  useStreamingStore: mockStoreHooks.useStreamingStore,
  selectIsLiveStreaming:
    (conversationId: string) => (state: { activeStreams: Record<string, string> }) =>
      conversationId in state.activeStreams,
}));

vi.mock('@/store/model-store', () => ({
  useModelStore: mockStoreHooks.useModelStore,
  useSelectedModel: vi.fn(() => mockStores.modelStore.selectedModel),
  getState: () => mockStores.modelStore,
  selectedModel: mockStores.modelStore.selectedModel,
}));

vi.mock('@/store/conversation-store', () => ({
  useConversationStore: mockStoreHooks.useConversationStore,
  useUpdateConversation: mockStoreHooks.useUpdateConversation,
  useBatchUpdate: mockStoreHooks.useBatchUpdate,
  useCurrentConversationId: mockStoreHooks.useCurrentConversationId,
  useConversations: mockStoreHooks.useConversations,
  useMessageStore: mockStoreHooks.useMessageStore,
  ...mockStores.conversationStore,
}));

vi.mock('@/store/settings-store', () => ({
  useSettingsStore: mockStoreHooks.useSettingsStore,
  useLanguage: vi.fn(() => 'en'),
  useOllamaUrl: vi.fn(() => 'http://localhost:11434'),
  useEnterToSend: () => mockStores.settingsStore.globalSettings.enterToSend,
  // Direct store access — a getter so it always reflects the current
  // mockStores.settingsStore.globalSettings instead of a factory-time copy.
  get globalSettings() {
    return mockStores.settingsStore.globalSettings;
  },
}));

vi.mock('@/store/rag-store', () => ({
  useRagStore: mockStoreHooks.useRagStore,
  useActiveRagProject: vi.fn(() => null),
  // Direct store access
  getState: () => mockStores.ragStore,
  activeProjectId: mockStores.ragStore.activeProjectId,
}));

vi.mock('@/store/model-params-store', () => ({
  useModelParamsStore: selectorAware({ profiles: {} }),
  selectResolvedParams: vi.fn(() => DEFAULT_MODEL_PARAMS),
  // Flat resolved shape (params + diagnostics); tests override via
  // `vi.mocked(useResolvedModelParams).mockReturnValue(...)`.
  useResolvedModelParams: vi.fn(() => ({
    ...DEFAULT_MODEL_PARAMS,
    rawNumCtxOverride: null,
    numCtxClamped: false,
  })),
}));

vi.mock('@/lib/message-persistence', () => ({
  persistMessage: mockUtils.persistMessage,
}));

vi.mock('@/lib/logger', () => ({ logger: mockUtils.logger }));

// Re-applies the shared default stubs after the per-test mock reset. Every
// mock here resolves benignly: IPC calls succeed with empty/neutral data,
// the streaming flush returns an empty buffer, and message persistence
// reports success without retries.
export function mockAllDependencies() {
  // IPC surface
  mockIpc.chatApi.chat.mockResolvedValue(true);
  mockIpc.conversationApi.createConversation.mockResolvedValue('conv1');
  mockIpc.conversationApi.deleteConversation.mockResolvedValue(undefined);
  mockIpc.conversationApi.clearAllConversations.mockResolvedValue(undefined);
  mockIpc.conversationApi.updateConversation.mockResolvedValue(undefined);
  mockIpc.ragApi.assembleContext.mockResolvedValue({
    assembled_context: '',
    citations: [],
    token_count: 0,
  });
  mockIpc.ollamaApi.validateModel.mockResolvedValue(null);
  mockIpc.store.load.mockResolvedValue({
    get: vi.fn().mockResolvedValue([]),
    set: vi.fn(),
    save: vi.fn(),
  });

  // Streaming + persistence
  mockStores.streamingStore.flushToConversation.mockReturnValue({ content: '', metrics: {} });
  mockStores.settingsStore.getState.mockImplementation(() => mockStores.settingsStore);
  mockStores.ragStore.getState.mockImplementation(() => ({
    activeProjectId: null,
    projects: {},
  }));
  mockUtils.persistMessage.mockResolvedValue({ success: true, retries: 0 });
}
