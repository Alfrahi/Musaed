// Integration test: switching conversations while a stream is active.
//
// Drives the real `useTauriEvents` token handler with a scripted token
// sequence through the REAL streaming store, message store, conversation
// store, and coordination module — mocking only the IPC edge (event listener
// registration, backend message persistence) and pure side effects (logger,
// auto-title, toasts).
//
// The contract being proven: streaming state is keyed per conversation, so
// switching the current conversation mid-stream and starting a second stream
// must not interleave or destroy either side's buffered content. Each
// conversation's buffer resolves only through its own teardown path
// (complete or abort), and one conversation's teardown never mutates the
// other conversation's messages or stream state.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import React from 'react';

// ---- IPC boundary mocks (hoisted) ------------------------------------------

const { handlerBoxes, mockUnlisten } = vi.hoisted(() => {
  const boxes: Record<string, ((payload: unknown) => void) | null> = {};
  return { handlerBoxes: boxes, mockUnlisten: vi.fn() };
});

vi.mock('@/lib/ipc', () => ({
  listen: vi.fn((event: string, handler: (payload: unknown) => void) => {
    handlerBoxes[event] = handler;
    return Promise.resolve(mockUnlisten);
  }),
}));

const mockPersistMessage = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ success: true, retries: 0 })
);

vi.mock('@/features/conversation/utils/message-persistence', () => ({
  persistMessage: (...args: unknown[]) => mockPersistMessage(...args),
}));

vi.mock('@/features/conversation/hooks/useAutoTitle', () => ({
  triggerAutoTitle: vi.fn(),
}));

vi.mock('react-hot-toast', () => ({ default: { error: vi.fn() } }));

vi.mock('@/lib/i18n', () => ({
  translate: vi.fn((key: string) => key),
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/store-tracing', () => ({
  traceStoreMutation: vi.fn(),
  traceAppendToken: vi.fn(),
  resetTokenCounter: vi.fn(),
}));

// ---- Real modules under test ------------------------------------------------
// Imported AFTER the mocks so the event wiring, coordination, and all stores
// are the production implementations.

import { DEFAULT_SETTINGS, type Message } from '@musaed/contracts';
import { useTauriEvents } from '@/features/conversation/hooks/useTauriEvents';
import { useStreamingStore } from '@/store/streaming-store';
import { useMessageStore } from '@/store/message-store';
import { useConversationStore, type ConversationMetadata } from '@/store/conversation-store';
import { useUIStore } from '@/store/ui-store';
import { coordinateStartStream, stopStream } from '@/store/coordination';
import { drainPendingTokenBatch } from '@/lib/token-coalescer';

const CONV_A = 'conv-a';
const CONV_B = 'conv-b';
const REQUEST_A = 'req-a';
const REQUEST_B = 'req-b';

/** Render the hook once (mounts the real event listeners). */
function mountListeners() {
  return render(
    React.createElement(function Harness() {
      useTauriEvents();
      return null;
    })
  );
}

/** Wait until the ollama-token handler has been registered. */
async function waitForTokenHandler() {
  await waitFor(() => {
    expect(handlerBoxes['ollama-token']).not.toBeNull();
  });
}

/** Script a token through the real event handler, then drain the coalescer. */
function emitToken(content: string, done: boolean, requestId: string) {
  handlerBoxes['ollama-token']!({
    requestId,
    message: { role: 'assistant', content },
    done,
  });
}

function conversationMetadata(id: string, title: string): ConversationMetadata {
  return {
    id,
    title,
    model: 'llama3',
    settings: { ...DEFAULT_SETTINGS },
    createdAt: 1,
    updatedAt: 1,
  };
}

function userMessage(content: string, requestId: string): Message {
  return { id: `user-${requestId}`, role: 'user', content, timestamp: 1, requestId };
}

function assistantPlaceholder(requestId: string): Message {
  return {
    id: `asst-${requestId}`,
    role: 'assistant',
    content: '',
    timestamp: 2,
    model: 'llama3',
    requestId,
  };
}

/** Seed conversations A and B with A current, and start a stream on A. */
function seedTwoConversationsWithStreamOnA() {
  useConversationStore.setState({
    conversations: {
      [CONV_A]: conversationMetadata(CONV_A, 'Conversation A'),
      [CONV_B]: conversationMetadata(CONV_B, 'Conversation B'),
    },
    conversationIds: [CONV_A, CONV_B],
    currentConversationId: CONV_A,
  });
  useMessageStore
    .getState()
    .setMessages(CONV_A, [
      userMessage('question for a', REQUEST_A),
      assistantPlaceholder(REQUEST_A),
    ]);
  useMessageStore
    .getState()
    .setMessages(CONV_B, [
      userMessage('question for b', REQUEST_B),
      assistantPlaceholder(REQUEST_B),
    ]);
  // Register stream A exactly the way the send pipeline does.
  coordinateStartStream(CONV_A, REQUEST_A);
}

function lastMessage(conversationId: string): Message {
  const msgs = useMessageStore.getState().messages[conversationId] ?? [];
  return msgs[msgs.length - 1];
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(handlerBoxes)) handlerBoxes[key] = null;
  drainPendingTokenBatch();

  // Reset real stores to a pristine per-test baseline.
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
  useUIStore.getState().setStreaming(false);
});

afterEach(() => {
  drainPendingTokenBatch();
});

describe('conversation switch during an active stream (real stores)', () => {
  it('keeps both streams isolated: each buffer resolves onto its own conversation and never touches the other', async () => {
    seedTwoConversationsWithStreamOnA();
    mountListeners();
    await waitForTokenHandler();

    // Stream A buffers while A is the current conversation.
    emitToken('Hello ', false, REQUEST_A);
    emitToken('from A', false, REQUEST_A);
    drainPendingTokenBatch();

    expect(useStreamingStore.getState().liveContent[CONV_A]?.content).toBe('Hello from A');
    expect(lastMessage(CONV_A).content).toBe('');

    // Switch to B and start a second stream — the first stream stays
    // registered and keeps buffering in the background.
    useConversationStore.getState().setCurrentConversationId(CONV_B);
    coordinateStartStream(CONV_B, REQUEST_B);

    const afterSwitch = useStreamingStore.getState();
    expect(afterSwitch.activeStreams[CONV_A]).toBe(REQUEST_A);
    expect(afterSwitch.activeStreams[CONV_B]).toBe(REQUEST_B);

    // Tokens route by request id: B's tokens land in B's buffer, and a late
    // token for A still lands in A's buffer after the switch.
    emitToken('B reply', false, REQUEST_B);
    emitToken(' late', false, REQUEST_A);
    drainPendingTokenBatch();

    const mid = useStreamingStore.getState();
    expect(mid.liveContent[CONV_A]?.content).toBe('Hello from A late');
    expect(mid.liveContent[CONV_B]?.content).toBe('B reply');
    // Neither assistant placeholder is touched while streaming.
    expect(lastMessage(CONV_A).content).toBe('');
    expect(lastMessage(CONV_B).content).toBe('');
    expect(useUIStore.getState().isStreaming).toBe(true);

    // B completes first: only B's buffer flushes onto B's message.
    emitToken('!', true, REQUEST_B);

    expect(lastMessage(CONV_B).content).toBe('B reply!');
    expect(lastMessage(CONV_B).done).toBe(true);
    expect(lastMessage(CONV_B).stopped).toBe(false);
    expect(mockPersistMessage).toHaveBeenCalledTimes(1);
    expect(mockPersistMessage).toHaveBeenCalledWith(
      CONV_B,
      expect.objectContaining({ id: `asst-${REQUEST_B}`, content: 'B reply!', done: true })
    );

    // A is untouched by B's teardown: still streaming, buffer intact,
    // placeholder still empty.
    const afterB = useStreamingStore.getState();
    expect(afterB.activeStreams[CONV_A]).toBe(REQUEST_A);
    expect(afterB.liveContent[CONV_A]?.content).toBe('Hello from A late');
    expect(lastMessage(CONV_A).content).toBe('');
    expect(useUIStore.getState().isStreaming).toBe(true);

    // A completes in the background: its own buffer resolves onto its own
    // message with the completion flush policy (done, not stopped).
    emitToken('!', true, REQUEST_A);

    expect(lastMessage(CONV_A).content).toBe('Hello from A late!');
    expect(lastMessage(CONV_A).done).toBe(true);
    expect(lastMessage(CONV_A).stopped).toBe(false);
    expect(mockPersistMessage).toHaveBeenCalledWith(
      CONV_A,
      expect.objectContaining({
        id: `asst-${REQUEST_A}`,
        content: 'Hello from A late!',
        done: true,
      })
    );

    // Both streams torn down; the global flag cleared only after the last one.
    expect(useStreamingStore.getState().activeStreams).toEqual({});
    expect(useStreamingStore.getState().liveContent[CONV_A]).toBeUndefined();
    expect(useStreamingStore.getState().liveContent[CONV_B]).toBeUndefined();
    expect(useUIStore.getState().isStreaming).toBe(false);
  });

  it("flushes only the aborted conversation's partial buffer when it is stopped after the switch, leaving the newer stream untouched", async () => {
    seedTwoConversationsWithStreamOnA();
    mountListeners();
    await waitForTokenHandler();

    emitToken('partial ', false, REQUEST_A);
    drainPendingTokenBatch();

    // Switch to B and start a second stream while A is still streaming.
    useConversationStore.getState().setCurrentConversationId(CONV_B);
    coordinateStartStream(CONV_B, REQUEST_B);
    emitToken('b tokens', false, REQUEST_B);
    drainPendingTokenBatch();

    // Stop A while B keeps streaming (e.g. a teardown path acting on A).
    stopStream(CONV_A, 'abort', REQUEST_A);

    // A's buffered partial content flushed with the abort flush policy.
    const abortedMsg = lastMessage(CONV_A);
    expect(abortedMsg.content).toBe('partial ');
    expect(abortedMsg.stopped).toBe(true);
    expect(abortedMsg.done).toBe(true);
    expect(useStreamingStore.getState().activeStreams[CONV_A]).toBeUndefined();

    // B is untouched: still registered, buffer intact, placeholder empty.
    expect(useStreamingStore.getState().activeStreams[CONV_B]).toBe(REQUEST_B);
    expect(useStreamingStore.getState().liveContent[CONV_B]?.content).toBe('b tokens');
    expect(lastMessage(CONV_B).content).toBe('');
    expect(useUIStore.getState().isStreaming).toBe(true);

    // B then completes normally.
    emitToken(' done', true, REQUEST_B);
    expect(lastMessage(CONV_B).content).toBe('b tokens done');
    expect(lastMessage(CONV_B).stopped).toBe(false);
    expect(useUIStore.getState().isStreaming).toBe(false);
  });
});
