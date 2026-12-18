// Re-render scoping of the useChatSend facade.
//
// The hook feeds the compose surface (InputArea via useChatInput, ChatWindow)
// and must re-render ONLY for changes that can alter that surface: the
// current conversation's message array, its streaming flag, and the active
// conversation itself. Subscribing to whole stores re-rendered the surface on
// every message mutation in every conversation and on any model-store churn —
// these tests pin the narrow scoping with the REAL stores, mocking only the
// cross-feature hooks and the IPC edge.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { DEFAULT_SETTINGS, type Message } from '@musaed/contracts';

// ---- Cross-feature hooks and side-effect edges (hoisted mocks) -------------

vi.mock('@/lib/i18n', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  translate: (key: string) => key,
}));

vi.mock('@/lib/ipc', () => ({
  chatApi: { chat: vi.fn(), abort: vi.fn() },
  conversationApi: {},
}));

vi.mock('@/lib/message-persistence', () => ({
  // Constructor-arg implementation: the global per-test mock reset strips
  // chained stubs.
  persistMessage: vi.fn(async () => ({ success: true, retries: 0 })),
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/features/library', () => ({
  useModelContextWindow: () => ({
    contextWindow: 4096,
    defaultParams: null,
    loading: false,
    error: null,
  }),
}));

vi.mock('@/features/rag', () => ({
  useRagAssembleContext: () => ({
    // Constructor-arg implementation: the global per-test mock reset strips
    // chained stubs.
    assembleContext: vi.fn(async () => null),
  }),
}));

// Real stores + coordination under test — imported after the mocks.
import { useChatSend } from './useChatSend';
import { useMessageStore } from '@/store/message-store';
import { useStreamingStore } from '@/store/streaming-store';
import { useConversationStore, type ConversationMetadata } from '@/store/conversation-store';

const CONV_CURRENT = 'conv-current';
const CONV_BACKGROUND = 'conv-background';

const metadata = (id: string, title: string): ConversationMetadata => ({
  id,
  title,
  model: 'llama3',
  settings: { ...DEFAULT_SETTINGS },
  createdAt: 1,
  updatedAt: 1,
});

function userMessage(content: string): Message {
  return { id: `u-${content}`, role: 'user', content, timestamp: 1 };
}

function seedTwoConversations() {
  useConversationStore.setState({
    conversations: {
      [CONV_CURRENT]: metadata(CONV_CURRENT, 'Current'),
      [CONV_BACKGROUND]: metadata(CONV_BACKGROUND, 'Background'),
    },
    conversationIds: [CONV_CURRENT, CONV_BACKGROUND],
    currentConversationId: CONV_CURRENT,
    searchQuery: '',
  });
}

/** Mount the hook and count renders via a probe inside the hook body. */
function mountWithRenderCount() {
  let renders = 0;
  renderHook(() => {
    renders += 1;
    useChatSend();
  });
  return {
    get count() {
      return renders;
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  useStreamingStore.setState({
    activeStreams: {},
    liveContent: {},
    pendingMetrics: {},
    flushedStreams: new Set(),
  });
  useMessageStore.setState({ messages: {} });
  useConversationStore.setState({
    conversations: {},
    conversationIds: [],
    currentConversationId: null,
    searchQuery: '',
  });
});

describe('useChatSend re-render scoping', () => {
  it('re-renders when the current conversation gains a message', () => {
    seedTwoConversations();
    const probe = mountWithRenderCount();
    const before = probe.count;

    act(() => {
      useMessageStore.getState().addMessage(CONV_CURRENT, userMessage('hello'));
    });

    expect(probe.count).toBeGreaterThan(before);
  });

  it('does not re-render when a background conversation gains a message', () => {
    seedTwoConversations();
    const probe = mountWithRenderCount();
    const before = probe.count;

    act(() => {
      useMessageStore.getState().addMessage(CONV_BACKGROUND, userMessage('elsewhere'));
    });

    expect(probe.count).toBe(before);
  });

  it('re-renders when the current conversation starts and stops streaming', () => {
    seedTwoConversations();
    const probe = mountWithRenderCount();
    const before = probe.count;

    act(() => {
      useStreamingStore.getState().startStream(CONV_CURRENT, 'req-1');
    });
    expect(probe.count).toBeGreaterThan(before);

    const afterStart = probe.count;
    act(() => {
      useStreamingStore.getState().stopStream(CONV_CURRENT);
    });
    expect(probe.count).toBeGreaterThan(afterStart);
  });

  it('does not re-render when a background conversation starts streaming', () => {
    seedTwoConversations();
    const probe = mountWithRenderCount();
    const before = probe.count;

    act(() => {
      useStreamingStore.getState().startStream(CONV_BACKGROUND, 'req-2');
    });

    expect(probe.count).toBe(before);
  });

  it('does not re-render when conversation metadata changes without switching the active conversation', () => {
    seedTwoConversations();
    const probe = mountWithRenderCount();
    const before = probe.count;

    act(() => {
      useConversationStore.getState().updateConversation(CONV_BACKGROUND, { title: 'Renamed' });
    });

    expect(probe.count).toBe(before);
  });

  it('re-renders when the active conversation switches', () => {
    seedTwoConversations();
    const probe = mountWithRenderCount();
    const before = probe.count;

    act(() => {
      useConversationStore.getState().setCurrentConversationId(CONV_BACKGROUND);
    });

    expect(probe.count).toBeGreaterThan(before);
  });
});
