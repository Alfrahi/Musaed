// Tests for ChatSendService — the framework-agnostic send pipeline.
// No React rendering required; store access is mocked via getState().
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DEFAULT_MODEL_PARAMS, VALIDATION_LIMITS } from '@musaed/contracts';
import type { Message, ModelParams } from '@musaed/contracts';

// --- Hoisted mocks ---------------------------------------------------------
// vi.mock factories are hoisted above all other code, so any variable they
// reference must itself be hoisted via vi.hoisted(). The store state objects
// are mutable — tests and beforeEach reassign their properties directly.

const messageStoreState = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
  messages: {} as Record<string, Message[]>,
}));

// The mutating message-store actions mirror the real Zustand store's
// behavior (immutable state replacement), so a snapshot captured before a
// mutation stays stale — a stale read in the send pipeline becomes
// observable here instead of silently passing.
const messageStoreActions = vi.hoisted(() => ({
  addMessages: vi.fn((conversationId: string, messages: Message[]) => {
    messageStoreState.messages = {
      ...messageStoreState.messages,
      [conversationId]: [...(messageStoreState.messages[conversationId] ?? []), ...messages],
    };
  }),
  addMessage: vi.fn((conversationId: string, message: Message) => {
    messageStoreState.messages = {
      ...messageStoreState.messages,
      [conversationId]: [...(messageStoreState.messages[conversationId] ?? []), message],
    };
  }),
  updateMessage: vi.fn((conversationId: string, messageId: string, patch: Partial<Message>) => {
    const msgs = messageStoreState.messages[conversationId];
    if (!msgs) return;
    const idx = msgs.findIndex((m) => m.id === messageId);
    if (idx === -1) return;
    const next = [...msgs];
    next[idx] = { ...next[idx], ...patch };
    messageStoreState.messages = { ...messageStoreState.messages, [conversationId]: next };
  }),
  removeMessage: vi.fn((conversationId: string, messageId: string) => {
    const msgs = messageStoreState.messages[conversationId];
    if (!msgs) return;
    messageStoreState.messages = {
      ...messageStoreState.messages,
      [conversationId]: msgs.filter((m) => m.id !== messageId),
    };
  }),
  // Mirrors the real batch removal (used by the turn-replacement resend).
  removeMessages: vi.fn((conversationId: string, messageIds: string[]) => {
    const msgs = messageStoreState.messages[conversationId];
    if (!msgs || messageIds.length === 0) return;
    const ids = new Set(messageIds);
    messageStoreState.messages = {
      ...messageStoreState.messages,
      [conversationId]: msgs.filter((m) => !ids.has(m.id)),
    };
  }),
  // Mirrors the real append/replace semantics: content is appended unless
  // `replace` is set.
  updateLastMessage: vi.fn((conversationId: string, update: Partial<Message>, replace = false) => {
    const msgs = messageStoreState.messages[conversationId];
    if (!msgs || msgs.length === 0) return;
    const next = [...msgs];
    const lastIdx = next.length - 1;
    next[lastIdx] = {
      ...next[lastIdx],
      ...update,
      content: replace
        ? (update.content ?? next[lastIdx].content)
        : next[lastIdx].content + (update.content ?? ''),
    };
    messageStoreState.messages = { ...messageStoreState.messages, [conversationId]: next };
  }),
}));

const conversationStoreState = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
  currentConversationId: 'conv1' as string | null,
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
  conversations: {
    conv1: {
      id: 'conv1',
      title: 'Test',
      model: 'llama3',
      settings: {},
      createdAt: 0,
      updatedAt: 0,
    },
  } as Record<string, unknown>,
}));

const settingsStoreState = vi.hoisted(() => ({
  globalSettings: {
    language: 'en',
    ollamaUrl: 'http://localhost:11434',
    stop: [] as string[],
    systemPrompt: '',
  },
}));

const modelStoreState = vi.hoisted(() => ({
  selectedModel: 'llama3',
}));

const mockChatApi = vi.hoisted(() => ({
  // chat resolves true via the explicit beforeEach stub below — the global
  // per-test mock reset strips any implementation configured here.
  chat: vi.fn(),
  // Constructor-arg default: resolves like the real callInternal promise. The
  // cancellation path chains `.catch` on the abort result, so the default
  // must survive the global per-test mock reset.
  abort: vi.fn(async () => undefined),
}));

const mockConversationApi = vi.hoisted(() => ({
  // Resolved via the explicit beforeEach stub below — the global per-test
  // mock reset strips any implementation configured here.
  deleteMessage: vi.fn(),
}));

const mockPersistMessage = vi.hoisted(() => vi.fn());
const mockStopStream = vi.hoisted(() => vi.fn());
const mockFlushAndStop = vi.hoisted(() => vi.fn());
const mockToastError = vi.hoisted(() => vi.fn());
const mockToastNotify = vi.hoisted(() => vi.fn());
const mockLogger = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn() }));
const mockSelectResolvedParams = vi.hoisted(() =>
  vi.fn((_model: string, _ctx: number | null, _dp: unknown): ModelParams => DEFAULT_MODEL_PARAMS)
);

// --- vi.mock calls (hoisted) -----------------------------------------------

vi.mock('@/store/message-store', () => ({
  useMessageStore: {
    getState: () => ({ ...messageStoreState, ...messageStoreActions }),
  },
}));

vi.mock('@/store/conversation-store', () => ({
  useConversationStore: {
    getState: () => conversationStoreState,
  },
}));

vi.mock('@/store/settings-store', () => ({
  useSettingsStore: {
    getState: () => settingsStoreState,
  },
}));

vi.mock('@/store/model-store', () => ({
  useModelStore: {
    getState: () => modelStoreState,
  },
}));

vi.mock('@/store/model-params-store', () => ({
  selectResolvedParams: (modelName: string, ctx: number | null, dp: unknown) =>
    mockSelectResolvedParams(modelName, ctx, dp),
}));

vi.mock('@/store/coordination', () => ({
  stopStream: (...args: unknown[]) => mockStopStream(...(args as [string, string, string?])),
  flushAndStop: (...args: unknown[]) => mockFlushAndStop(...(args as [string])),
}));

// The ui-store error setter emits a store-mutation trace via traceApi; the
// real ui-store is used for the stream-failure assertions below, so the
// trace edge must be inert.
vi.mock('@/lib/ipc', () => ({
  chatApi: mockChatApi,
  conversationApi: mockConversationApi,
  // Constructor-arg implementation: the global per-test mock reset strips
  // chained stubs, and this trace edge must stay inert in every test.
  traceApi: { append: vi.fn(async () => undefined) },
}));

vi.mock('@/lib/message-persistence', () => ({
  persistMessage: (...args: unknown[]) => mockPersistMessage(...args),
}));

vi.mock('@/lib/logger', () => ({
  logger: mockLogger,
}));

vi.mock('react-hot-toast', () => ({
  // The default export is callable (neutral notices) and carries .error.
  default: Object.assign(mockToastNotify, { error: mockToastError }),
}));

const mockTranslate = vi.hoisted(() => vi.fn((key: string) => key));

vi.mock('@/lib/i18n', () => ({
  translate: mockTranslate,
}));

// Import after mocks are in place.
import { ChatSendService } from './ChatSendService';
import { ALREADY_STREAMING_TOAST_ID } from './streaming-guard';
// Real streaming store (not mocked): the send-during-stream guard test seeds
// an active stream through the production store implementation.
import { useStreamingStore } from '@/store/streaming-store';
// Real ui-store (not mocked): the stream-failure handler surfaces errors
// through it; assertions read the resulting state.
import { useUIStore } from '@/store/ui-store';

// The teardown double applies the same store effect the real coordination
// teardown produces (registration removal), so initiation and teardown
// operate on the same streaming-store state while calls stay assertable.
mockStopStream.mockImplementation((conversationId: string) => {
  useStreamingStore.getState().stopStream(conversationId);
});

// --- Injected hook deps (not module-level vi.mock, just plain consts) ------

const mockT = vi.fn((key: string, values?: Record<string, string | number | boolean>) => {
  if (key === 'chat.fileLabel' && values?.name) return `File: ${values.name}`;
  if (key === 'chat.contentLabel') return 'Content:';
  if (key === 'chat.fileContextLabel') return 'File Context:';
  if (key === 'chat.noModelSelected') return 'No model selected';
  if (key === 'chat.connectionFailed') return 'Connection failed';
  if (key === 'chat.messageTooLong') return `Message too long (max ${values?.limit}KB)`;
  return key;
});

// Resolved via the explicit beforeEach stub below — the global per-test mock
// reset strips any implementation configured here.
const mockAssembleChatRag = vi.fn();
// Production wires this to coordinateStartStream, which registers the stream
// in the real streaming store; the send pipeline's cancellation checks read
// that registration after each await, so the double must do the same.
const mockInitiateStreaming = vi.fn((conversationId: string, requestId: string) => {
  useStreamingStore.getState().startStream(conversationId, requestId);
});

// --- Test helper ------------------------------------------------------------

function createService(
  overrides?: Partial<{
    contextWindow: number | null;
    defaultParams: typeof DEFAULT_MODEL_PARAMS | null;
    paramsStop: string[];
    t: typeof mockT;
    assembleChatRag: typeof mockAssembleChatRag;
    initiateStreaming: typeof mockInitiateStreaming;
  }>
) {
  return new ChatSendService({
    t: overrides?.t ?? mockT,
    assembleChatRag: overrides?.assembleChatRag ?? mockAssembleChatRag,
    initiateStreaming: overrides?.initiateStreaming ?? mockInitiateStreaming,
    contextWindow: overrides?.contextWindow ?? 4096,
    defaultParams: overrides?.defaultParams ?? DEFAULT_MODEL_PARAMS,
    paramsStop: overrides?.paramsStop ?? [],
  });
}

// --- Tests ------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();

  // Reset the real streaming store and state snapshots
  useStreamingStore.setState({
    activeStreams: {},
    liveContent: {},
    pendingMetrics: {},
    flushedStreams: new Set(),
  });
  useUIStore.setState({ errorMessage: null });
  messageStoreState.messages = { conv1: [] };
  conversationStoreState.currentConversationId = 'conv1';
  conversationStoreState.conversations = {
    conv1: {
      id: 'conv1',
      title: 'Test',
      model: 'llama3',
      settings: {},
      createdAt: 0,
      updatedAt: 0,
    },
  };
  settingsStoreState.globalSettings.ollamaUrl = 'http://localhost:11434';
  settingsStoreState.globalSettings.stop = [];
  settingsStoreState.globalSettings.systemPrompt = '';
  modelStoreState.selectedModel = 'llama3';

  mockChatApi.chat.mockResolvedValue(true);
  mockAssembleChatRag.mockResolvedValue({ ragSources: undefined });
  mockPersistMessage.mockResolvedValue({ success: true, retries: 0 });
  mockSelectResolvedParams.mockReturnValue(DEFAULT_MODEL_PARAMS);
  mockConversationApi.deleteMessage.mockResolvedValue(undefined);
});

describe('ChatSendService.sendMessage', () => {
  it('validates, creates messages, calls chatApi, and persists', async () => {
    const service = createService();

    await service.sendMessage({ input: 'hello' });

    expect(mockInitiateStreaming).toHaveBeenCalledWith('conv1', expect.any(String));
    expect(messageStoreActions.addMessages).toHaveBeenCalledWith(
      'conv1',
      expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: 'hello' }),
        expect.objectContaining({ role: 'assistant', content: '' }),
      ])
    );
    expect(mockChatApi.chat).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'http://localhost:11434',
        model: 'llama3',
      })
    );
    const payload = mockChatApi.chat.mock.calls[0][0];
    // With no system prompt and no history, the payload is a single user message.
    expect(payload.messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(mockPersistMessage).toHaveBeenCalled();
    expect(useUIStore.getState().errorMessage).toBeNull();
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('injects file attachments into the prompt', async () => {
    const service = createService();
    const files = [{ name: 'note.txt', content: 'file body', size: 9, type: 'text/plain' }];

    await service.sendMessage({ input: 'see attachment', files });

    const payload = mockChatApi.chat.mock.calls[0][0];
    expect(payload.messages[0].content).toContain('File: note.txt');
    expect(payload.messages[0].content).toContain('file body');
  });

  it('attaches RAG sources to the assistant message when RAG returns citations', async () => {
    mockAssembleChatRag.mockResolvedValue({
      ragSources: [{ filePath: '/a.ts', startLine: 1, endLine: 2, language: 'typescript' }],
    });

    const service = createService();
    await service.sendMessage({ input: 'query' });

    const [, assistantMsg] = messageStoreActions.addMessages.mock.calls[0][1];
    expect(assistantMsg.ragSources).toEqual([
      { filePath: '/a.ts', startLine: 1, endLine: 2, language: 'typescript' },
    ]);
  });

  it('prepends system prompt as a system message when globalSettings.systemPrompt is set', async () => {
    settingsStoreState.globalSettings.systemPrompt = 'You are a helpful assistant.';
    const service = createService();

    await service.sendMessage({ input: 'hello' });

    const payload = mockChatApi.chat.mock.calls[0][0];
    expect(payload.messages[0]).toEqual({
      role: 'system',
      content: 'You are a helpful assistant.',
    });
    // Current user message is still the last element.
    expect(payload.messages[payload.messages.length - 1]).toEqual({
      role: 'user',
      content: 'hello',
    });
  });

  it('injects RAG assembled context as a system message before the user message', async () => {
    mockAssembleChatRag.mockResolvedValue({
      ragSources: [{ filePath: '/a.ts', startLine: 1, endLine: 2, language: 'typescript' }],
      assembledContext: 'RAG context: relevant code snippet',
      ragTokenCount: 10,
    });
    const service = createService();

    await service.sendMessage({ input: 'query' });

    const payload = mockChatApi.chat.mock.calls[0][0];
    // Without system prompt: [ragSystemMessage, userMessage]
    expect(payload.messages).toEqual([
      { role: 'system', content: 'RAG context: relevant code snippet' },
      { role: 'user', content: 'query' },
    ]);
  });

  it('includes conversation history before the current user message', async () => {
    const priorUser: Message = {
      id: 'u1',
      role: 'user',
      content: 'previous question',
      timestamp: 1,
      requestId: 'req-1',
    };
    const priorAssistant: Message = {
      id: 'a1',
      role: 'assistant',
      content: 'previous answer',
      timestamp: 2,
      model: 'llama3',
      requestId: 'req-1',
      done: true,
    };
    messageStoreState.messages = { conv1: [priorUser, priorAssistant] };
    const service = createService();

    await service.sendMessage({ input: 'follow up' });

    const payload = mockChatApi.chat.mock.calls[0][0];
    // [priorUser, priorAssistant, currentUserMessage]
    expect(payload.messages).toEqual([
      { role: 'user', content: 'previous question' },
      { role: 'assistant', content: 'previous answer' },
      { role: 'user', content: 'follow up' },
    ]);
  });

  // The attached images must actually reach the model: they ride on the
  // final payload message as bare base64 (data-URL prefixes and whitespace
  // stripped; values without a prefix are already base64). The stored user
  // message keeps its data URLs so the UI can render previews.
  it('sends the attached images as base64-clean data on the final payload message', async () => {
    const dataUrlPng = 'data:image/png;base64,AAECAw==';
    const rawBase64 = 'QUJDRA==';
    const dataUrlWhitespace = 'data:image/jpeg;base64, BB EC\nDA==';
    const service = createService();

    await service.sendMessage({
      input: 'what is in these images?',
      images: [dataUrlPng, rawBase64, dataUrlWhitespace],
    });

    const payload = mockChatApi.chat.mock.calls[0][0];
    expect(payload.messages[payload.messages.length - 1]).toEqual({
      role: 'user',
      content: 'what is in these images?',
      images: ['AAECAw==', 'QUJDRA==', 'BBECDA=='],
    });

    const [storedUserMsg] = messageStoreActions.addMessages.mock.calls[0][1];
    expect(storedUserMsg.images).toEqual([dataUrlPng, rawBase64, dataUrlWhitespace]);
  });

  // History entries stay text-only: the token budget estimates text content
  // only and does not model image cost, so images must not leak into
  // history — only the current turn's message carries them.
  it('keeps image attachments out of history entries', async () => {
    const priorUser: Message = {
      id: 'u1',
      role: 'user',
      content: 'previous question',
      images: ['data:image/png;base64,QUJDRA=='],
      timestamp: 1,
      requestId: 'req-1',
    };
    const priorAssistant: Message = {
      id: 'a1',
      role: 'assistant',
      content: 'previous answer',
      timestamp: 2,
      model: 'llama3',
      requestId: 'req-1',
      done: true,
    };
    messageStoreState.messages = { conv1: [priorUser, priorAssistant] };
    const service = createService();

    await service.sendMessage({
      input: 'follow up',
      images: ['data:image/png;base64,AAECAw=='],
    });

    const payload = mockChatApi.chat.mock.calls[0][0];
    expect(payload.messages).toEqual([
      { role: 'user', content: 'previous question' },
      { role: 'assistant', content: 'previous answer' },
      { role: 'user', content: 'follow up', images: ['AAECAw=='] },
    ]);
  });

  // The images field is omitted entirely (not an empty array) when the turn
  // has no attachments, keeping the payload shape unchanged.
  it('omits the images field entirely when the turn has no attachments', async () => {
    const service = createService();

    await service.sendMessage({ input: 'plain text' });

    const payload = mockChatApi.chat.mock.calls[0][0];
    expect(payload.messages).toEqual([{ role: 'user', content: 'plain text' }]);
    expect('images' in payload.messages[0]).toBe(false);
  });

  // Attachments the vision runners cannot decode (vector or unhandled
  // formats) must not break the turn: they are skipped in the payload while
  // the stored message keeps them for display.
  it('skips images the vision runner cannot use but still sends the turn', async () => {
    const svgAttachment = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=';
    const pngAttachment = 'data:image/png;base64,AAECAw==';
    const service = createService();

    await service.sendMessage({ input: 'describe this', images: [svgAttachment, pngAttachment] });

    const payload = mockChatApi.chat.mock.calls[0][0];
    expect(payload.messages[payload.messages.length - 1]).toEqual({
      role: 'user',
      content: 'describe this',
      images: ['AAECAw=='],
    });

    const [storedUserMsg] = messageStoreActions.addMessages.mock.calls[0][1];
    expect(storedUserMsg.images).toEqual([svgAttachment, pngAttachment]);
  });

  // Attachment limits are enforced BEFORE the stream is registered: a send
  // the transport would refuse must never create the turn, or an errored
  // assistant placeholder would stay behind in the conversation and the
  // backend.
  it('rejects a send with more images than the per-message limit before creating the turn', async () => {
    const tooMany = Array.from(
      { length: VALIDATION_LIMITS.MAX_IMAGES_PER_MESSAGE + 1 },
      () => 'data:image/png;base64,AAECAw=='
    );
    const service = createService();

    await expect(service.sendMessage({ input: 'hello', images: tooMany })).resolves.toBe(false);

    expect(mockInitiateStreaming).not.toHaveBeenCalled();
    expect(mockChatApi.chat).not.toHaveBeenCalled();
    expect(messageStoreActions.addMessages).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith('chat.tooManyImages');
  });

  it('rejects a send whose image exceeds the encoded per-image size limit before creating the turn', async () => {
    // A length that is a valid multiple of four, so the value passes the
    // base64 shape check and reaches the size limit instead of being
    // dropped as malformed.
    const oversized =
      'data:image/png;base64,' + 'A'.repeat(VALIDATION_LIMITS.MAX_IMAGE_B64_LEN + 4);
    const service = createService();

    await expect(service.sendMessage({ input: 'hello', images: [oversized] })).resolves.toBe(false);

    expect(mockInitiateStreaming).not.toHaveBeenCalled();
    expect(mockChatApi.chat).not.toHaveBeenCalled();
    expect(messageStoreActions.addMessages).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith('chat.imageTooLarge');
  });

  // The backend also caps the COMBINED size of all images in one request;
  // enforcing it pre-registration keeps the aggregate-cap rejection from
  // leaving an errored turn behind.
  it('rejects a send whose images exceed the aggregate size limit before creating the turn', async () => {
    const half = 'A'.repeat(7_000_000); // under the per-image limit…
    const images = [
      `data:image/png;base64,${half}`,
      `data:image/png;base64,${half}`, // …but the pair exceeds the total cap
    ];
    const service = createService();

    await expect(service.sendMessage({ input: 'hello', images })).resolves.toBe(false);

    expect(mockInitiateStreaming).not.toHaveBeenCalled();
    expect(mockChatApi.chat).not.toHaveBeenCalled();
    expect(messageStoreActions.addMessages).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith('chat.imagesTooLarge');
  });

  // Unsendable attachments (unsupported format) degrade instead of failing
  // the turn — and the user is told, so the model ignoring the image is
  // never silent.
  it('notifies the user when unusable attachments are skipped and still sends the turn', async () => {
    const svgAttachment = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=';
    const pngAttachment = 'data:image/png;base64,AAECAw==';
    const service = createService();

    await service.sendMessage({ input: 'describe this', images: [svgAttachment, pngAttachment] });

    expect(mockToastNotify).toHaveBeenCalledWith('chat.imagesUnsupported');
    expect(mockChatApi.chat).toHaveBeenCalledTimes(1);
    const payload = mockChatApi.chat.mock.calls[0][0];
    expect(payload.messages[payload.messages.length - 1].images).toEqual(['AAECAw==']);
  });

  // MIME types are case-insensitive per RFC; an uppercase-MIME data URL is
  // a valid attachment, not an unknown format.
  it('accepts data URLs whose MIME type uses different casing', async () => {
    const service = createService();

    await service.sendMessage({
      input: 'describe this',
      images: ['data:image/PNG;base64,AAECAw=='],
    });

    const payload = mockChatApi.chat.mock.calls[0][0];
    expect(payload.messages[payload.messages.length - 1].images).toEqual(['AAECAw==']);
    expect(mockToastNotify).not.toHaveBeenCalled();
  });

  // Attached images consume context-window room that text estimation cannot
  // see; reserving their token cost must shrink the history slice so the
  // window holds the images instead of silently overflowing. Without the
  // reserve, the same short history would fit alongside the image.
  it('shrinks history to zero when the attached images need the remaining window', async () => {
    mockSelectResolvedParams.mockReturnValue({
      ...DEFAULT_MODEL_PARAMS,
      numCtx: 100,
      numPredict: 50,
    });
    messageStoreState.messages = {
      conv1: [
        { id: 'u1', role: 'user', content: 'previous question', timestamp: 1, requestId: 'req-1' },
        {
          id: 'a1',
          role: 'assistant',
          content: 'previous answer',
          timestamp: 2,
          model: 'llama3',
          requestId: 'req-1',
          done: true,
        },
      ],
    };
    const service = createService();

    await service.sendMessage({
      input: 'what is this?',
      images: ['data:image/png;base64,AAECAw=='],
    });

    const payload = mockChatApi.chat.mock.calls[0][0];
    expect(payload.messages).toEqual([
      { role: 'user', content: 'what is this?', images: ['AAECAw=='] },
    ]);
  });

  it('combines system prompt, history, RAG context, and current message in order', async () => {
    settingsStoreState.globalSettings.systemPrompt = 'System instructions';
    mockAssembleChatRag.mockResolvedValue({
      ragSources: undefined,
      assembledContext: 'RAG snippet',
      ragTokenCount: 5,
    });
    const priorUser: Message = {
      id: 'u1',
      role: 'user',
      content: 'old question',
      timestamp: 1,
      requestId: 'req-1',
    };
    const priorAssistant: Message = {
      id: 'a1',
      role: 'assistant',
      content: 'old answer',
      timestamp: 2,
      model: 'llama3',
      requestId: 'req-1',
      done: true,
    };
    messageStoreState.messages = { conv1: [priorUser, priorAssistant] };
    const service = createService();

    await service.sendMessage({ input: 'new question' });

    const payload = mockChatApi.chat.mock.calls[0][0];
    expect(payload.messages).toEqual([
      { role: 'system', content: 'System instructions' },
      { role: 'user', content: 'old question' },
      { role: 'assistant', content: 'old answer' },
      { role: 'system', content: 'RAG snippet' },
      { role: 'user', content: 'new question' },
    ]);
  });

  it('passes a RAG char budget derived from numCtx to assembleChatRag', async () => {
    // numCtx=4096 → total char capacity = 4096 * 3 = 12288.
    // currentPrompt 'query' = 5 chars, no system prompt, no history.
    // reserve = 200 (MIN_RAG_RESERVE_CHARS).
    // ragMaxChars = min(20000, 12288 - 0 - 5 - 200) = 12083.
    mockSelectResolvedParams.mockReturnValue({
      ...DEFAULT_MODEL_PARAMS,
      numCtx: 4096,
    });

    const service = createService();
    await service.sendMessage({ input: 'query' });

    expect(mockAssembleChatRag).toHaveBeenCalledWith('query', 12083);
  });

  it('caps RAG char budget at MAX_RAG_CONTEXT_CHARS for large numCtx', async () => {
    // numCtx=100000 → total char capacity = 300000.
    // Even with no history/prompt overhead, the budget is capped at 20000.
    mockSelectResolvedParams.mockReturnValue({
      ...DEFAULT_MODEL_PARAMS,
      numCtx: 100000,
    });

    const service = createService();
    await service.sendMessage({ input: 'query' });

    expect(mockAssembleChatRag).toHaveBeenCalledWith('query', 20000);
  });

  it('passes undefined ragMaxChars when numCtx is too small for a budget', async () => {
    // numCtx=100 → total char capacity = 300.
    // currentPrompt 'a very long query that exceeds the tiny context' = 48 chars.
    // 300 - 48 - 200 = 52 → still positive, so test with an even smaller numCtx.
    mockSelectResolvedParams.mockReturnValue({
      ...DEFAULT_MODEL_PARAMS,
      numCtx: 50,
    });

    const service = createService();
    await service.sendMessage({ input: 'a very long query that exceeds the tiny context' });

    // 50 * 3 = 150 total char capacity. 150 - 48 - 200 = -98 → negative → undefined.
    expect(mockAssembleChatRag).toHaveBeenCalledWith(
      'a very long query that exceeds the tiny context',
      undefined
    );
  });

  it('keeps messages whose own content fits even when cumulative promptEvalCount exceeds the budget (F-2)', async () => {
    // With numCtx=8192, ragTokenCount=3800 and the reserved 2048-token
    // output request (F-4), ~2341 tokens remain for history. promptEvalCount
    // on an assistant message is Ollama's cumulative whole-turn count, so
    // weighting by it would wrongly drop the "big" turn whose content is
    // only ~7 tokens.
    mockAssembleChatRag.mockResolvedValue({
      ragSources: undefined,
      assembledContext: 'x',
      ragTokenCount: 3800,
    });
    mockSelectResolvedParams.mockReturnValue({
      ...DEFAULT_MODEL_PARAMS,
      numCtx: 8192,
    });

    const smallUser: Message = {
      id: 'u-small',
      role: 'user',
      content: 'hi',
      timestamp: 1,
      requestId: 'req-small',
    };
    const smallAssistant: Message = {
      id: 'a-small',
      role: 'assistant',
      content: 'hey',
      timestamp: 2,
      model: 'llama3',
      requestId: 'req-small',
      done: true,
      promptEvalCount: 3,
    };
    // promptEvalCount=500 is cumulative for that turn's entire prompt —
    // the message's own content ('large answer') is only ~3 tokens.
    const bigUser: Message = {
      id: 'u-big',
      role: 'user',
      content: 'large question',
      timestamp: 3,
      requestId: 'req-big',
    };
    const bigAssistant: Message = {
      id: 'a-big',
      role: 'assistant',
      content: 'large answer',
      timestamp: 4,
      model: 'llama3',
      requestId: 'req-big',
      done: true,
      promptEvalCount: 500,
    };

    // Oldest first: bigUser, bigAssistant, smallUser, smallAssistant
    messageStoreState.messages = {
      conv1: [bigUser, bigAssistant, smallUser, smallAssistant],
    };
    const service = createService();

    await service.sendMessage({ input: 'follow up' });

    const payload = mockChatApi.chat.mock.calls[0][0];
    // Per-message weighting keeps both turns.
    expect(payload.messages).toEqual([
      { role: 'user', content: 'large question' },
      { role: 'assistant', content: 'large answer' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hey' },
      { role: 'system', content: 'x' },
      { role: 'user', content: 'follow up' },
    ]);
  });

  it('reserves requested num_predict from the history budget (F-4)', async () => {
    // numCtx=100, numPredict=50, prompt 'query'≈2 tokens.
    // remaining = 98 → effectiveOutput = 50 → history budget = 48 tokens.
    // 30 history messages of 11 chars (~3 tokens) each: newest 16 fit.
    // Without reservation the budget would be 98 → all 30 fit.
    mockSelectResolvedParams.mockReturnValue({
      ...DEFAULT_MODEL_PARAMS,
      numCtx: 100,
      numPredict: 50,
    });

    const turns = Array.from({ length: 30 }, (_, i) => ({
      id: `m-${i}`,
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `msg-${String(i).padStart(2, '0')}-abcd`, // 11 chars ≈ 3 tokens
      timestamp: i,
      ...(i % 2 === 1 ? { model: 'llama3', done: true } : {}),
      requestId: `r-${i}`,
    }));
    messageStoreState.messages = { conv1: turns };

    const service = createService();
    await service.sendMessage({ input: 'query' });

    const payload = mockChatApi.chat.mock.calls[0][0];
    // 48-token budget / ~3-token messages → 16 kept + current prompt = 17.
    expect(payload.messages).toHaveLength(17);
    // Newest-first retention drops the OLDEST turns: first kept is index 14.
    expect(payload.messages[0].content).toBe('msg-14-abcd');
    expect(payload.messages[payload.messages.length - 1].content).toBe('query');
  });

  it('gives unlimited (-1) num_predict the whole remaining window, leaving no extra history room (F-4)', async () => {
    mockSelectResolvedParams.mockReturnValue({
      ...DEFAULT_MODEL_PARAMS,
      numCtx: 100,
      numPredict: -1,
    });

    const turns = Array.from({ length: 4 }, (_, i) => ({
      id: `m-${i}`,
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `msg-${i}`,
      timestamp: i,
      ...(i % 2 === 1 ? { model: 'llama3', done: true } : {}),
      requestId: `r-${i}`,
    }));
    messageStoreState.messages = { conv1: turns };

    const service = createService();
    await service.sendMessage({ input: 'query' });

    const payload = mockChatApi.chat.mock.calls[0][0];
    // Unlimited generation may consume all remaining space, so nothing is
    // guaranteed for additional history beyond the counted reserves.
    expect(payload.messages).toEqual([{ role: 'user', content: 'query' }]);
  });

  it('falls back to char/4 heuristic for ragTokenCount when not provided', async () => {
    // When ragTokenCount is undefined but assembledContext is present,
    // the budget uses Math.ceil(assembledContext.length / 4).
    // assembledContext of 400 chars → ~100 tokens reserved for RAG.
    const longCtx = 'y'.repeat(400);
    mockAssembleChatRag.mockResolvedValue({
      ragSources: undefined,
      assembledContext: longCtx,
      ragTokenCount: 0,
    });
    mockSelectResolvedParams.mockReturnValue({
      ...DEFAULT_MODEL_PARAMS,
      numCtx: 4096,
    });

    const smallUser: Message = {
      id: 'u-small',
      role: 'user',
      content: 'hi',
      timestamp: 1,
      requestId: 'req-small',
    };
    const smallAssistant: Message = {
      id: 'a-small',
      role: 'assistant',
      content: 'hey',
      timestamp: 2,
      model: 'llama3',
      requestId: 'req-small',
      done: true,
      promptEvalCount: 3,
    };

    messageStoreState.messages = { conv1: [smallUser, smallAssistant] };
    const service = createService();

    await service.sendMessage({ input: 'follow up' });

    const payload = mockChatApi.chat.mock.calls[0][0];
    // Budget: 4096 - 100 (rag) - 3 (current prompt 'follow up'/4) = 3993.
    // small pair (3 tokens) should fit easily.
    // Order: [history, ragSystem, currentUser]
    expect(payload.messages).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hey' },
      { role: 'system', content: longCtx },
      { role: 'user', content: 'follow up' },
    ]);
  });

  // A chat failure whose stream is still registered is a stream failure:
  // buffered tokens are flushed, the turn's assistant message is marked with
  // the translated error (resolved by requestId), the teardown routes through
  // the single coordination entry point with the 'error' reason, and the user
  // is told.
  it("marks this turn's assistant message with the error and tears the stream down when chatApi fails", async () => {
    mockChatApi.chat.mockRejectedValue(new Error('API failure'));
    const service = createService();

    await service.sendMessage({ input: 'hello' });

    expect(mockFlushAndStop).toHaveBeenCalledWith('conv1');
    const [, assistantMsg] = messageStoreActions.addMessages.mock.calls[0][1];
    expect(messageStoreActions.updateMessage).toHaveBeenCalledWith('conv1', assistantMsg.id, {
      content: '\n\n[chat.errorPrefix: API failure]',
      done: true,
      error: { code: 'STREAM_FAILED', message: 'API failure' },
    });
    expect(mockStopStream).toHaveBeenCalledWith('conv1', 'error');
    expect(useUIStore.getState().errorMessage).toBe('API failure');
    expect(mockToastError).toHaveBeenCalledWith('API failure');
  });

  it('reports the send as started when chatApi.chat returns non-true (connection failure)', async () => {
    mockChatApi.chat.mockResolvedValue(false);
    const service = createService();

    // The turn (user + assistant messages) was already created when the chat
    // call went out, so the attempt counts as started even though the call
    // itself failed and the stream-failure handler takes over.
    await expect(service.sendMessage({ input: 'hello' })).resolves.toBe(true);

    const [, assistantMsg] = messageStoreActions.addMessages.mock.calls[0][1];
    expect(messageStoreActions.updateMessage).toHaveBeenCalledWith(
      'conv1',
      assistantMsg.id,
      expect.objectContaining({
        done: true,
        error: expect.objectContaining({ code: 'STREAM_FAILED' }),
      })
    );
    expect(mockStopStream).toHaveBeenCalledWith('conv1', 'error');
  });

  // The stream-failure handler drops cancellation-flavored errors silently:
  // a deliberately stopped generation must not produce a "stream failed"
  // toast or an error marker on the message.
  it('stays silent for cancellation-flavored chat failures', async () => {
    mockChatApi.chat.mockRejectedValue(new Error('Stream cancelled by request'));
    const service = createService();

    await service.sendMessage({ input: 'hello' });

    expect(mockFlushAndStop).not.toHaveBeenCalled();
    expect(messageStoreActions.updateMessage).not.toHaveBeenCalled();
    expect(mockStopStream).not.toHaveBeenCalled();
    expect(useUIStore.getState().errorMessage).toBeNull();
    expect(mockToastError).not.toHaveBeenCalled();
  });

  // Ollama's "runner process has terminated" failure means the requested
  // context size most likely does not fit in memory; the surfaced error must
  // carry the hint so the user knows to lower numCtx.
  it('appends the context-size hint when the model runner terminated', async () => {
    mockChatApi.chat.mockRejectedValue(new Error('Ollama: runner process has terminated'));
    const service = createService();

    await service.sendMessage({ input: 'hello' });

    const [, assistantMsg] = messageStoreActions.addMessages.mock.calls[0][1];
    expect(messageStoreActions.updateMessage).toHaveBeenCalledWith('conv1', assistantMsg.id, {
      content: '\n\n[chat.errorPrefix: Ollama: runner process has terminated. chat.modelLoadHint]',
      done: true,
      error: {
        code: 'STREAM_FAILED',
        message: 'Ollama: runner process has terminated. chat.modelLoadHint',
      },
    });
    expect(useUIStore.getState().errorMessage).toBe(
      'Ollama: runner process has terminated. chat.modelLoadHint'
    );
  });

  // The error marker targets THIS stream's assistant placeholder (resolved by
  // requestId, like the coordination layer's terminal writes). A per-message
  // delete during the in-flight chat removes the placeholder while the
  // registration is intact — neither the flushed buffer nor the error marker
  // may land on an unrelated message such as the user's prompt (the
  // coordination layer's flush discards an orphaned buffer; see its tests).
  it('does not stamp the error onto an unrelated message when the placeholder was deleted mid-flight', async () => {
    mockChatApi.chat.mockImplementation(async () => {
      // The user deletes the still-empty placeholder while the request is in
      // flight; the stream registration stays intact, so this is not a
      // cancellation.
      const [, assistantMsg] = messageStoreActions.addMessages.mock.calls[0][1];
      messageStoreActions.removeMessage('conv1', assistantMsg.id);
      throw new Error('boom');
    });
    const service = createService();

    await service.sendMessage({ input: 'hello' });

    // No write touches the conversation's messages: no error marker…
    expect(messageStoreActions.updateMessage).not.toHaveBeenCalled();
    // …and no last-message append for the flushed buffer.
    expect(messageStoreActions.updateLastMessage).not.toHaveBeenCalled();
    // Teardown and user feedback still run for the failed stream.
    expect(mockStopStream).toHaveBeenCalledWith('conv1', 'error');
    expect(useUIStore.getState().errorMessage).toBe('boom');
    expect(mockToastError).toHaveBeenCalledWith('boom');
  });

  it('continues the send when RAG assembly returns undefined sources', async () => {
    mockAssembleChatRag.mockResolvedValue({ ragSources: undefined });
    const service = createService();

    await service.sendMessage({ input: 'hello' });

    expect(mockChatApi.chat).toHaveBeenCalled();
    expect(messageStoreActions.addMessages).toHaveBeenCalled();
  });

  it('cleans up orphaned stream via stopStream(batch-end) when RAG assembly throws', async () => {
    mockAssembleChatRag.mockRejectedValue(new Error('RAG failed'));
    const service = createService();

    await service.sendMessage({ input: 'hello' });

    expect(mockStopStream).toHaveBeenCalledWith('conv1', 'batch-end', expect.any(String));
    expect(mockChatApi.chat).not.toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalledWith(
      'Chat send failed before stream start',
      expect.objectContaining({ conversationId: 'conv1' })
    );
  });

  it('skips send when no model is selected', async () => {
    modelStoreState.selectedModel = '';
    const service = createService();

    await service.sendMessage({ input: 'hello' });

    expect(mockChatApi.chat).not.toHaveBeenCalled();
    expect(mockT).toHaveBeenCalledWith('chat.noModelSelected');
  });

  it('skips send when no conversation is selected', async () => {
    conversationStoreState.currentConversationId = null;
    const service = createService();

    await service.sendMessage({ input: 'hello' });

    expect(mockChatApi.chat).not.toHaveBeenCalled();
  });

  it('skips send when input and attachments are empty', async () => {
    const service = createService();

    await service.sendMessage({ input: '   ' });

    expect(mockChatApi.chat).not.toHaveBeenCalled();
  });

  it('skips send when conversation does not exist in store', async () => {
    conversationStoreState.conversations = {};
    const service = createService();

    await service.sendMessage({ input: 'hello' });

    expect(mockChatApi.chat).not.toHaveBeenCalled();
  });

  it('rejects messages exceeding the max content length', async () => {
    const service = createService();

    await service.sendMessage({ input: 'x'.repeat(300000) });

    expect(mockChatApi.chat).not.toHaveBeenCalled();
    expect(mockT).toHaveBeenCalledWith(
      'chat.messageTooLong',
      expect.objectContaining({ limit: expect.any(Number) })
    );
  });

  it('reports the send as started when the pipeline reaches the chat call', async () => {
    const service = createService();

    await expect(service.sendMessage({ input: 'hello' })).resolves.toBe(true);
  });

  // While the target conversation already holds an active stream, sendMessage
  // must show the "already streaming" feedback and return without registering
  // a second stream or issuing a second chat call, leaving the in-flight
  // generation untouched.
  it('rejects a second send while the conversation is already streaming', async () => {
    useStreamingStore.setState({
      activeStreams: { conv1: 'req-active' },
      liveContent: { conv1: { content: 'streaming' } },
      pendingMetrics: {},
      flushedStreams: new Set(),
    });

    const service = createService();
    await expect(service.sendMessage({ input: 'hello' })).resolves.toBe(false);

    // No second stream registration and no second chat call.
    expect(mockInitiateStreaming).not.toHaveBeenCalled();
    expect(mockChatApi.chat).not.toHaveBeenCalled();

    // The user is told why nothing was sent, via the shared deduped toast id
    // so rejections from any entry point update one toast.
    expect(mockToastError).toHaveBeenCalledWith('chat.alreadyStreaming', {
      id: ALREADY_STREAMING_TOAST_ID,
    });

    // The pre-existing stream registration is left intact and no teardown
    // runs against the in-flight generation.
    expect(useStreamingStore.getState().activeStreams).toEqual({ conv1: 'req-active' });
    expect(mockStopStream).not.toHaveBeenCalled();
  });

  // A stop while RAG context is being assembled removes the stream
  // registration (the stop path performs the full teardown). The pipeline
  // must then proceed no further: no turn added, no chat request issued,
  // and no second teardown — and the attempt is reported as not started so
  // the caller keeps the typed input.
  it('does not create the turn or issue the chat call when the stream is stopped during RAG assembly', async () => {
    let resolveRag: (value: { ragSources?: undefined }) => void = () => {};
    mockAssembleChatRag.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRag = resolve;
        })
    );
    const service = createService();
    const pending = service.sendMessage({ input: 'hello' });

    // The user stops mid-assembly: teardown removes the registration.
    useStreamingStore.getState().stopStream('conv1');
    resolveRag({});

    await expect(pending).resolves.toBe(false);

    expect(mockInitiateStreaming).toHaveBeenCalledTimes(1);
    expect(messageStoreActions.addMessages).not.toHaveBeenCalled();
    expect(mockChatApi.chat).not.toHaveBeenCalled();
    expect(mockStopStream).not.toHaveBeenCalled();
    expect(useUIStore.getState().errorMessage).toBeNull();
    expect(mockToastError).not.toHaveBeenCalled();
  });

  // A stop while the chat request itself is in flight leaves no local
  // registration; the pipeline must stay silent (no error path, no toast)
  // and make sure the backend request is cancelled — the stop path's abort
  // can race ahead of the backend's request registration. The attempt still
  // reports "started": the turn (user message + placeholder) exists and was
  // terminalized by the stop path, so the caller must consume the input —
  // returning false would leave the sent text in the composer.
  it('aborts the backend request without surfacing an error when the stream is stopped while the chat call is in flight', async () => {
    mockChatApi.chat.mockImplementation(async () => {
      // The user stops while the chat request is in flight.
      useStreamingStore.getState().stopStream('conv1');
      return true;
    });
    const service = createService();
    const pending = service.sendMessage({ input: 'hello' });

    const issuedRequestId = mockInitiateStreaming.mock.calls[0][1];
    await expect(pending).resolves.toBe(true);

    expect(mockChatApi.abort).toHaveBeenCalledWith(issuedRequestId);
    expect(mockFlushAndStop).not.toHaveBeenCalled();
    expect(messageStoreActions.updateMessage).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();
    expect(mockStopStream).not.toHaveBeenCalled();
  });

  // The abort re-issue must never end in an unhandled rejection when the
  // backend abort call itself fails.
  it('logs and continues when the post-cancellation abort call rejects', async () => {
    mockChatApi.abort.mockRejectedValueOnce(new Error('abort IPC failed'));
    mockChatApi.chat.mockImplementation(async () => {
      useStreamingStore.getState().stopStream('conv1');
      return true;
    });
    const service = createService();
    await expect(service.sendMessage({ input: 'hello' })).resolves.toBe(true);

    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Failed to abort the backend request after cancellation',
      expect.objectContaining({ requestId: expect.any(String) })
    );
    expect(mockFlushAndStop).not.toHaveBeenCalled();
    expect(messageStoreActions.updateMessage).not.toHaveBeenCalled();
  });

  // The common production race: the chat call REJECTS after a mid-flight
  // stop (backend cancellation report, IPC timeout). The silence contract
  // must not depend on the stream-error handler's own guards — the pipeline
  // itself must skip the error path for a cancelled attempt.
  it('stays silent when the chat call rejects after the stream was stopped mid-flight', async () => {
    mockChatApi.chat.mockImplementation(async () => {
      // The user stops; the backend then reports the cancellation and the
      // call rejects.
      useStreamingStore.getState().stopStream('conv1');
      throw new Error('Request cancelled');
    });
    const service = createService();
    const pending = service.sendMessage({ input: 'hello' });

    const issuedRequestId = mockInitiateStreaming.mock.calls[0][1];
    await expect(pending).resolves.toBe(true);

    expect(mockChatApi.abort).toHaveBeenCalledWith(issuedRequestId);
    expect(mockFlushAndStop).not.toHaveBeenCalled();
    expect(messageStoreActions.updateMessage).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();
  });

  // The user-message write is this pipeline's only persistence; when it
  // exhausts its retries the user must hear about it, matching the toast
  // policy the stream-coordination persistence path uses for assistant
  // messages.
  it('surfaces the save-failed toast when the user message exhausts persistence retries', async () => {
    mockPersistMessage.mockResolvedValue({ success: false, retries: 3, error: 'db gone' });
    const service = createService();
    await service.sendMessage({ input: 'hello' });

    // The toast text is resolved through the i18n layer with the store's
    // active language, then shown.
    await vi.waitFor(() =>
      expect(mockTranslate).toHaveBeenCalledWith('error.messageSaveFailed', 'en')
    );
    await vi.waitFor(() => expect(mockToastError).toHaveBeenCalledWith('error.messageSaveFailed'));
    expect(mockLogger.error).toHaveBeenCalledWith(
      'Message persistence failed after retries',
      expect.objectContaining({ conversationId: 'conv1', retries: 3 })
    );
  });

  // Assistant replies are persisted by the stream coordination layer when
  // the stream reaches a terminal state — never by the send attempt itself,
  // which would create a second, divergent persistence path. The attempt
  // only ever writes the user message.
  it('persists only the user message during a send attempt', async () => {
    const service = createService();
    await service.sendMessage({ input: 'hello' });

    expect(mockPersistMessage).toHaveBeenCalledTimes(1);
    expect(mockPersistMessage.mock.calls[0][1].role).toBe('user');
  });

  // The RAG await gives the user time to change the selected model, the
  // system prompt, or the server URL. The turn is built AFTER that await, so
  // the request and the assistant placeholder must carry the values that are
  // current when it is built — not the ones captured before registration.
  it('builds the turn from the model and settings that are current after RAG assembly', async () => {
    mockAssembleChatRag.mockImplementation(async () => {
      modelStoreState.selectedModel = 'llama-new';
      settingsStoreState.globalSettings.systemPrompt = 'Fresh system prompt';
      settingsStoreState.globalSettings.ollamaUrl = 'http://localhost:9999';
      return { ragSources: undefined };
    });
    const service = createService();

    await service.sendMessage({ input: 'hello' });

    const payload = mockChatApi.chat.mock.calls[0][0];
    expect(payload.model).toBe('llama-new');
    expect(payload.baseUrl).toBe('http://localhost:9999');
    expect(payload.messages[0]).toEqual({ role: 'system', content: 'Fresh system prompt' });

    // The assistant placeholder is stamped with the same model the request
    // carries, so the UI and the payload cannot disagree about what ran.
    const [, assistantMsg] = messageStoreActions.addMessages.mock.calls[0][1];
    expect(assistantMsg.model).toBe('llama-new');
  });

  // The conversation a turn targets is pinned at stream registration: if the
  // user switches conversations while RAG context is being assembled, the
  // turn must still land in (and be persisted to) the conversation it was
  // started from, not whichever conversation happens to be open when the
  // await resolves.
  it('keeps the turn in the conversation the attempt started from when the open conversation changes during RAG assembly', async () => {
    mockAssembleChatRag.mockImplementation(async () => {
      conversationStoreState.currentConversationId = 'conv2';
      return { ragSources: undefined };
    });
    const service = createService();

    await service.sendMessage({ input: 'hello' });

    expect(messageStoreActions.addMessages).toHaveBeenCalledWith(
      'conv1',
      expect.arrayContaining([expect.objectContaining({ role: 'user', content: 'hello' })])
    );
    expect(mockPersistMessage).toHaveBeenCalledWith(
      'conv1',
      expect.objectContaining({ role: 'user' })
    );
    const payload = mockChatApi.chat.mock.calls[0][0];
    expect(payload.messages[payload.messages.length - 1].content).toBe('hello');
  });
  // ---------------------------------------------------------------------------
  // Turn replacement (retry/continue/regenerate)
  // ---------------------------------------------------------------------------
  // The replaced messages are handed to the pipeline as ids and removed ONLY
  // after every admission check has passed and the cancellation window has
  // closed — a rejected or cancelled attempt must never destroy the turn it
  // was going to replace.
  describe('turn replacement (replacesMessageIds)', () => {
    /** Seed one completed earlier turn plus the trailing (replaced) turn. */
    function seedWithTrailingTurn(): void {
      messageStoreState.messages = {
        conv1: [
          { id: 'u0', role: 'user', content: 'earlier question', timestamp: 1, requestId: 'req-0' },
          {
            id: 'a0',
            role: 'assistant',
            content: 'earlier answer',
            timestamp: 2,
            model: 'llama3',
            requestId: 'req-0',
            done: true,
          },
          {
            id: 'u-old',
            role: 'user',
            content: 'failed question',
            timestamp: 3,
            requestId: 'req-old',
          },
          {
            id: 'a-old',
            role: 'assistant',
            content: 'failed answer',
            timestamp: 4,
            model: 'llama3',
            requestId: 'req-old',
            done: true,
            error: { code: 'STREAM_FAILED', message: 'boom' },
          },
        ],
      };
    }

    it('removes the replaced messages after admission and excludes them from the model context', async () => {
      seedWithTrailingTurn();
      const service = createService();

      await service.sendMessage({
        input: 'retry please',
        replacesMessageIds: ['u-old', 'a-old'],
      });

      // The replaced pair is gone from the store; the earlier turns remain,
      // followed by the freshly created replacement turn.
      const ids = messageStoreState.messages['conv1'].map((m) => m.id);
      expect(ids.slice(0, 2)).toEqual(['u0', 'a0']);
      expect(ids).toHaveLength(4);
      // One backend delete per replaced row.
      expect(mockConversationApi.deleteMessage).toHaveBeenCalledTimes(2);
      expect(mockConversationApi.deleteMessage).toHaveBeenCalledWith('conv1', 'u-old');
      expect(mockConversationApi.deleteMessage).toHaveBeenCalledWith('conv1', 'a-old');

      // The replacement turn was appended after the remaining history…
      expect(messageStoreActions.addMessages).toHaveBeenCalledWith(
        'conv1',
        expect.arrayContaining([expect.objectContaining({ role: 'assistant', content: '' })])
      );
      // …and the model context holds the earlier turn and the resent prompt
      // exactly once — the replaced pair appears zero times.
      const payload = mockChatApi.chat.mock.calls[0][0];
      expect(payload.messages).toEqual([
        { role: 'user', content: 'earlier question' },
        { role: 'assistant', content: 'earlier answer' },
        { role: 'user', content: 'retry please' },
      ]);
    });

    it('keeps the replaced turn when no model is selected', async () => {
      seedWithTrailingTurn();
      modelStoreState.selectedModel = '';
      const service = createService();

      await service.sendMessage({ input: 'hello', replacesMessageIds: ['u-old', 'a-old'] });

      expect(messageStoreState.messages['conv1']).toHaveLength(4);
      expect(mockConversationApi.deleteMessage).not.toHaveBeenCalled();
      expect(mockChatApi.chat).not.toHaveBeenCalled();
    });

    it('keeps the replaced turn when the message exceeds the max content length', async () => {
      seedWithTrailingTurn();
      const service = createService();

      await service.sendMessage({
        input: 'x'.repeat(300000),
        replacesMessageIds: ['u-old', 'a-old'],
      });

      expect(messageStoreState.messages['conv1']).toHaveLength(4);
      expect(mockConversationApi.deleteMessage).not.toHaveBeenCalled();
      expect(mockChatApi.chat).not.toHaveBeenCalled();
    });

    it('keeps the replaced turn when the images fail the attachment limits', async () => {
      seedWithTrailingTurn();
      const service = createService();
      // A length that is a valid multiple of four, so the value passes the
      // base64 shape check and reaches the size limit instead of being
      // dropped as malformed.
      const oversized =
        'data:image/png;base64,' + 'A'.repeat(VALIDATION_LIMITS.MAX_IMAGE_B64_LEN + 4);

      await service.sendMessage({
        input: 'hello',
        images: [oversized],
        replacesMessageIds: ['u-old', 'a-old'],
      });

      expect(messageStoreState.messages['conv1']).toHaveLength(4);
      expect(mockConversationApi.deleteMessage).not.toHaveBeenCalled();
      expect(mockChatApi.chat).not.toHaveBeenCalled();
    });

    it('keeps the replaced turn when the stream is stopped during RAG assembly', async () => {
      seedWithTrailingTurn();
      let resolveRag: (value: { ragSources?: undefined }) => void = () => {};
      mockAssembleChatRag.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveRag = resolve;
          })
      );
      const service = createService();
      const pending = service.sendMessage({
        input: 'hello',
        replacesMessageIds: ['u-old', 'a-old'],
      });

      // The user stops mid-assembly: the removal must not have been committed.
      useStreamingStore.getState().stopStream('conv1');
      resolveRag({});

      await expect(pending).resolves.toBe(false);
      expect(messageStoreState.messages['conv1']).toHaveLength(4);
      expect(mockConversationApi.deleteMessage).not.toHaveBeenCalled();
      expect(mockChatApi.chat).not.toHaveBeenCalled();
    });

    it('abandons the replacement when the acted-on turn is no longer trailing at commit time', async () => {
      // The affordances render from a render-time snapshot; if a newer turn
      // landed between the click and the pipeline's commit point, replacing
      // the acted-on (now mid-conversation) pair would reorder the
      // conversation. The attempt is abandoned instead: nothing is removed,
      // nothing is sent.
      messageStoreState.messages = {
        conv1: [
          { id: 'u0', role: 'user', content: 'earlier question', timestamp: 1, requestId: 'req-0' },
          {
            id: 'a0',
            role: 'assistant',
            content: 'earlier answer',
            timestamp: 2,
            model: 'llama3',
            requestId: 'req-0',
            done: true,
          },
          {
            id: 'u-old',
            role: 'user',
            content: 'failed question',
            timestamp: 3,
            requestId: 'req-old',
          },
          {
            id: 'a-old',
            role: 'assistant',
            content: 'failed answer',
            timestamp: 4,
            model: 'llama3',
            requestId: 'req-old',
            done: true,
          },
          {
            id: 'u-new',
            role: 'user',
            content: 'newer question',
            timestamp: 5,
            requestId: 'req-new',
          },
          {
            id: 'a-new',
            role: 'assistant',
            content: 'newer answer',
            timestamp: 6,
            model: 'llama3',
            requestId: 'req-new',
            done: true,
          },
        ],
      };

      const service = createService();
      await expect(
        service.sendMessage({
          input: 'retry please',
          replacesMessageIds: ['u-old', 'a-old'],
        })
      ).resolves.toBe(false);

      // Nothing was removed, nothing was sent, and the stale attempt's stream
      // registration was torn down as orphan cleanup.
      expect(messageStoreState.messages['conv1']).toHaveLength(6);
      expect(mockConversationApi.deleteMessage).not.toHaveBeenCalled();
      expect(mockChatApi.chat).not.toHaveBeenCalled();
      expect(messageStoreActions.addMessages).not.toHaveBeenCalled();
      expect(mockStopStream).toHaveBeenCalledWith('conv1', 'batch-end', expect.any(String));
    });

    it('removes only the listed messages when the caller passes a subset', async () => {
      seedWithTrailingTurn();
      const service = createService();

      await service.sendMessage({ input: 'hello', replacesMessageIds: ['a-old'] });

      const ids = messageStoreState.messages['conv1'].map((m) => m.id);
      expect(ids.slice(0, 3)).toEqual(['u0', 'a0', 'u-old']);
      expect(ids).toHaveLength(5); // remaining messages + the replacement turn
      expect(mockConversationApi.deleteMessage).toHaveBeenCalledTimes(1);
    });

    it('logs a failing backend delete and keeps the resend alive', async () => {
      seedWithTrailingTurn();
      mockConversationApi.deleteMessage.mockRejectedValueOnce(new Error('backend gone'));
      const service = createService();

      await service.sendMessage({ input: 'hello', replacesMessageIds: ['u-old', 'a-old'] });

      // The store removal is not rolled back by a backend failure, and the
      // deletion error is logged instead of escaping into the caller.
      const ids = messageStoreState.messages['conv1'].map((m) => m.id);
      expect(ids.slice(0, 2)).toEqual(['u0', 'a0']);
      expect(ids).toHaveLength(4);
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Failed to delete replaced message from backend',
        expect.objectContaining({ conversationId: 'conv1', messageId: 'u-old' })
      );
      expect(mockChatApi.chat).toHaveBeenCalledTimes(1);
    });
  });
});

describe('ChatSendService.editAndResend', () => {
  it('updates the user message, removes old assistant, and re-streams', async () => {
    const userMsg: Message = {
      id: 'msg-user-1',
      role: 'user',
      content: 'old content',
      timestamp: 1,
      requestId: 'req-old',
    };
    const oldAssistant: Message = {
      id: 'msg-asst-1',
      role: 'assistant',
      content: 'old response',
      timestamp: 2,
      model: 'llama3',
      requestId: 'req-old',
    };
    messageStoreState.messages = { conv1: [userMsg, oldAssistant] };

    const service = createService();

    await service.editAndResend({
      editedMessageId: 'msg-user-1',
      newContent: 'edited content',
    });

    expect(mockInitiateStreaming).toHaveBeenCalledWith('conv1', expect.any(String));
    expect(messageStoreActions.updateMessage).toHaveBeenCalledWith(
      'conv1',
      'msg-user-1',
      expect.objectContaining({ content: 'edited content' })
    );
    expect(mockPersistMessage).toHaveBeenCalledWith(
      'conv1',
      expect.objectContaining({ id: 'msg-user-1', content: 'edited content' })
    );
    expect(messageStoreActions.removeMessage).toHaveBeenCalledWith('conv1', 'msg-asst-1');
    expect(mockConversationApi.deleteMessage).toHaveBeenCalledWith('conv1', 'msg-asst-1');
    expect(messageStoreActions.addMessage).toHaveBeenCalledWith(
      'conv1',
      expect.objectContaining({ role: 'assistant', content: '' })
    );
    expect(mockChatApi.chat).toHaveBeenCalled();
  });

  // The edit pipeline registers its own stream and deletes the old assistant
  // reply — re-entry while the conversation is streaming would overwrite the
  // live registration and destroy the reply the in-flight stream is writing
  // to. It must reject before mutating anything.
  it('rejects an edit-and-resend while the conversation is already streaming', async () => {
    useStreamingStore.setState({
      activeStreams: { conv1: 'req-active' },
      liveContent: { conv1: { content: 'streaming' } },
      pendingMetrics: {},
      flushedStreams: new Set(),
    });

    const service = createService();
    await service.editAndResend({ editedMessageId: 'msg-user-1', newContent: 'edited' });

    expect(mockInitiateStreaming).not.toHaveBeenCalled();
    expect(mockChatApi.chat).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith('chat.alreadyStreaming', {
      id: ALREADY_STREAMING_TOAST_ID,
    });

    // No message mutation or backend deletion runs against the in-flight turn.
    expect(messageStoreActions.updateMessage).not.toHaveBeenCalled();
    expect(messageStoreActions.removeMessage).not.toHaveBeenCalled();
    expect(mockConversationApi.deleteMessage).not.toHaveBeenCalled();
    expect(useStreamingStore.getState().activeStreams).toEqual({ conv1: 'req-active' });
  });

  it('skips when no conversation is selected', async () => {
    conversationStoreState.currentConversationId = null;
    const service = createService();

    await service.editAndResend({ editedMessageId: 'msg-1', newContent: 'x' });

    expect(mockChatApi.chat).not.toHaveBeenCalled();
  });

  it('skips when edited message is not found or not a user message', async () => {
    messageStoreState.messages = { conv1: [] };
    const service = createService();

    await service.editAndResend({ editedMessageId: 'nonexistent', newContent: 'x' });

    // Validation runs before the stream is registered: an invalid edit must
    // never leave an orphaned registration behind.
    expect(mockInitiateStreaming).not.toHaveBeenCalled();
    expect(mockChatApi.chat).not.toHaveBeenCalled();
  });

  it('cleans up orphaned stream when RAG assembly throws after initiateStreaming', async () => {
    // A valid edited message so the failure happens after registration.
    messageStoreState.messages = {
      conv1: [
        { id: 'msg-1', role: 'user', content: 'original', timestamp: 1, requestId: 'req-old' },
      ],
    };
    mockAssembleChatRag.mockRejectedValue(new Error('RAG failed'));
    const service = createService();

    await service.editAndResend({ editedMessageId: 'msg-1', newContent: 'x' });

    expect(mockInitiateStreaming).toHaveBeenCalledWith('conv1', expect.any(String));
    expect(mockStopStream).toHaveBeenCalledWith('conv1', 'batch-end', expect.any(String));
    expect(mockChatApi.chat).not.toHaveBeenCalled();
  });

  it('bails out without mutating or persisting when the edit target is deleted during RAG assembly', async () => {
    const userMsg: Message = {
      id: 'msg-user-1',
      role: 'user',
      content: 'original',
      timestamp: 1,
      requestId: 'req-old',
    };
    messageStoreState.messages = { conv1: [userMsg] };
    let resolveRag: (value: { ragSources?: undefined }) => void = () => {};
    mockAssembleChatRag.mockReturnValue(
      new Promise((resolve) => {
        resolveRag = resolve;
      })
    );

    const service = createService();
    const pending = service.editAndResend({
      editedMessageId: 'msg-user-1',
      newContent: 'edited',
    });

    // The message disappears while RAG context is being assembled.
    messageStoreState.messages = { conv1: [] };
    resolveRag({});
    await pending;

    // The registration is torn down and no stale write happens.
    expect(mockStopStream).toHaveBeenCalledWith('conv1', 'batch-end', expect.any(String));
    expect(messageStoreActions.updateMessage).not.toHaveBeenCalled();
    expect(messageStoreActions.removeMessage).not.toHaveBeenCalled();
    expect(messageStoreActions.addMessage).not.toHaveBeenCalled();
    expect(mockPersistMessage).not.toHaveBeenCalled();
    expect(mockChatApi.chat).not.toHaveBeenCalled();
  });

  // The model context must reflect what the user sees after the edit: the
  // edited text exactly once (as the current prompt), the deleted reply
  // out, earlier turns preserved. Building history from a snapshot captured
  // before the store mutations would send the pre-edit text and the deleted
  // reply instead; failing to re-tag the edited message with the new turn's
  // request id would send the edited text twice (history + prompt).
  it('sends the edited content once as the prompt and excludes the reply the edit deleted', async () => {
    messageStoreState.messages = {
      conv1: [
        { id: 'u0', role: 'user', content: 'earlier question', timestamp: 1, requestId: 'req-0' },
        {
          id: 'a0',
          role: 'assistant',
          content: 'earlier answer',
          timestamp: 2,
          model: 'llama3',
          requestId: 'req-0',
          done: true,
        },
        {
          id: 'msg-user-1',
          role: 'user',
          content: 'old content',
          timestamp: 3,
          requestId: 'req-old',
        },
        {
          id: 'msg-asst-1',
          role: 'assistant',
          content: 'old response',
          timestamp: 4,
          model: 'llama3',
          requestId: 'req-old',
          done: true,
        },
      ],
    };

    const service = createService();
    await service.editAndResend({
      editedMessageId: 'msg-user-1',
      newContent: 'edited content',
    });

    const issuedRequestId = mockInitiateStreaming.mock.calls[0][1];
    const payload = mockChatApi.chat.mock.calls[0][0];
    // Exact payload: earlier turns as history, then the edited prompt once.
    // The edited message was re-tagged with the new request id, so it is
    // excluded from the history slice.
    expect(payload.messages).toEqual([
      { role: 'user', content: 'earlier question' },
      { role: 'assistant', content: 'earlier answer' },
      { role: 'user', content: 'edited content' },
    ]);

    // The edit is persisted as the current turn: new request id, no trace
    // of the pre-edit text or the deleted reply.
    expect(mockPersistMessage).toHaveBeenCalledTimes(1);
    expect(mockPersistMessage.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        id: 'msg-user-1',
        role: 'user',
        content: 'edited content',
        requestId: issuedRequestId,
      })
    );
  });

  // A stop while RAG context is being assembled removes the stream
  // registration; the edit pipeline must then apply no mutation (the edit
  // has not been applied yet) and issue no chat request.
  it('applies no edit and issues no chat call when the stream is stopped during RAG assembly', async () => {
    messageStoreState.messages = {
      conv1: [
        { id: 'msg-user-1', role: 'user', content: 'original', timestamp: 1, requestId: 'req-old' },
      ],
    };
    let resolveRag: (value: { ragSources?: undefined }) => void = () => {};
    mockAssembleChatRag.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRag = resolve;
        })
    );

    const service = createService();
    const pending = service.editAndResend({
      editedMessageId: 'msg-user-1',
      newContent: 'edited',
    });

    // The user stops mid-assembly: teardown removes the registration.
    useStreamingStore.getState().stopStream('conv1');
    resolveRag({});
    await pending;

    expect(mockChatApi.chat).not.toHaveBeenCalled();
    expect(messageStoreActions.updateMessage).not.toHaveBeenCalled();
    expect(messageStoreActions.removeMessage).not.toHaveBeenCalled();
    expect(messageStoreActions.addMessage).not.toHaveBeenCalled();
    expect(mockPersistMessage).not.toHaveBeenCalled();
    expect(mockStopStream).not.toHaveBeenCalled();
  });

  // The edit attempt persists only the edited user message; the fresh
  // assistant placeholder it creates is persisted by the stream
  // coordination layer when the stream reaches a terminal state.
  it('persists only the edited user message during an edit-and-resend', async () => {
    messageStoreState.messages = {
      conv1: [
        { id: 'msg-user-1', role: 'user', content: 'original', timestamp: 1, requestId: 'req-old' },
      ],
    };

    const service = createService();
    await service.editAndResend({ editedMessageId: 'msg-user-1', newContent: 'edited' });

    expect(mockPersistMessage).toHaveBeenCalledTimes(1);
    expect(mockPersistMessage.mock.calls[0][1]).toEqual(
      expect.objectContaining({ id: 'msg-user-1', role: 'user', content: 'edited' })
    );
  });

  // Same freshness contract as a fresh send: the replacement assistant
  // placeholder and the request carry the model that is selected when the
  // turn is built (after the RAG await), not the one from before
  // registration.
  it('stamps the replacement assistant placeholder with the model selected during RAG assembly', async () => {
    messageStoreState.messages = {
      conv1: [
        { id: 'msg-user-1', role: 'user', content: 'original', timestamp: 1, requestId: 'req-old' },
      ],
    };
    mockAssembleChatRag.mockImplementation(async () => {
      modelStoreState.selectedModel = 'llama-new';
      return { ragSources: undefined };
    });

    const service = createService();
    await service.editAndResend({ editedMessageId: 'msg-user-1', newContent: 'edited' });

    expect(messageStoreActions.addMessage).toHaveBeenCalledWith(
      'conv1',
      expect.objectContaining({ role: 'assistant', model: 'llama-new' })
    );
    const payload = mockChatApi.chat.mock.calls[0][0];
    expect(payload.model).toBe('llama-new');
  });

  // The edited turn is the current turn: images attached to the edit ride
  // on the final payload message as bare base64, exactly as for a fresh
  // send.
  it('sends the edited turn images as base64-clean data on the final payload message', async () => {
    const userMsg: Message = {
      id: 'msg-user-1',
      role: 'user',
      content: 'original',
      timestamp: 1,
      requestId: 'req-old',
    };
    messageStoreState.messages = { conv1: [userMsg] };

    const service = createService();
    await service.editAndResend({
      editedMessageId: 'msg-user-1',
      newContent: 'edited with image',
      images: ['data:image/png;base64,AAECAw=='],
    });

    const payload = mockChatApi.chat.mock.calls[0][0];
    expect(payload.messages[payload.messages.length - 1]).toEqual({
      role: 'user',
      content: 'edited with image',
      images: ['AAECAw=='],
    });
  });

  // The edit UI supplies text only, so an edit that passes no images must
  // keep the message's existing attachments everywhere — store, backend
  // persistence, and the resent payload — instead of silently deleting
  // them.
  it('keeps the message attachments when an edit supplies none', async () => {
    const storedImages = ['data:image/png;base64,QUJDRA=='];
    messageStoreState.messages = {
      conv1: [
        {
          id: 'msg-user-1',
          role: 'user',
          content: 'original',
          images: storedImages,
          timestamp: 1,
          requestId: 'req-old',
        },
      ],
    };

    const service = createService();
    await service.editAndResend({ editedMessageId: 'msg-user-1', newContent: 'edited text' });

    expect(messageStoreActions.updateMessage).toHaveBeenCalledWith(
      'conv1',
      'msg-user-1',
      expect.objectContaining({ content: 'edited text', images: storedImages })
    );
    expect(mockPersistMessage).toHaveBeenCalledWith(
      'conv1',
      expect.objectContaining({ id: 'msg-user-1', images: storedImages })
    );

    const payload = mockChatApi.chat.mock.calls[0][0];
    expect(payload.messages[payload.messages.length - 1]).toEqual({
      role: 'user',
      content: 'edited text',
      images: ['QUJDRA=='],
    });
  });

  // The edit path enforces the same pre-registration attachment limits as a
  // fresh send: no mutation, no persistence, no stream, no chat call.
  it('rejects an edit whose images exceed the attachment limits before mutating anything', async () => {
    messageStoreState.messages = {
      conv1: [
        { id: 'msg-user-1', role: 'user', content: 'original', timestamp: 1, requestId: 'req-old' },
      ],
    };
    // A length that is a valid multiple of four, so the value passes the
    // base64 shape check and reaches the size limit instead of being
    // dropped as malformed.
    const oversized =
      'data:image/png;base64,' + 'A'.repeat(VALIDATION_LIMITS.MAX_IMAGE_B64_LEN + 4);

    const service = createService();
    await service.editAndResend({
      editedMessageId: 'msg-user-1',
      newContent: 'edited text',
      images: [oversized],
    });

    expect(mockInitiateStreaming).not.toHaveBeenCalled();
    expect(messageStoreActions.updateMessage).not.toHaveBeenCalled();
    expect(mockPersistMessage).not.toHaveBeenCalled();
    expect(mockChatApi.chat).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith('chat.imageTooLarge');
  });

  // Attachments inherited from the edited message (a text-only edit) go
  // through the same pre-registration validation as explicitly supplied
  // ones — legacy rows or tightened limits cannot bypass the checks.
  it('validates attachments inherited by a text-only edit against the current limits', async () => {
    const oversizedStored =
      'data:image/png;base64,' + 'A'.repeat(VALIDATION_LIMITS.MAX_IMAGE_B64_LEN + 4);
    messageStoreState.messages = {
      conv1: [
        {
          id: 'msg-user-1',
          role: 'user',
          content: 'original',
          images: [oversizedStored],
          timestamp: 1,
          requestId: 'req-old',
        },
      ],
    };

    const service = createService();
    await service.editAndResend({ editedMessageId: 'msg-user-1', newContent: 'edited text' });

    expect(mockInitiateStreaming).not.toHaveBeenCalled();
    expect(messageStoreActions.updateMessage).not.toHaveBeenCalled();
    expect(mockPersistMessage).not.toHaveBeenCalled();
    expect(mockChatApi.chat).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith('chat.imageTooLarge');
  });
});
