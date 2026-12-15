// Integration test: terminal stream states must persist the partial reply.
//
// Drives the real `useTauriEvents` token/error handlers with a scripted event
// sequence through the REAL streaming store, message store, conversation
// store, and coordination module — mocking only the IPC edge (event listener
// registration, backend message persistence) and pure side effects (logger,
// auto-title, toasts).
//
// The contract being pinned: when a stream ends in a non-completion terminal
// state — the user stops it, or the backend emits an error event — the
// assistant content accumulated so far is persisted to the backend through
// the same retrying append path the completion path uses. The append command
// upserts by message id, so persisting the partial first and then having a
// later completion overwrite it is safe. The tests assert the persistence
// wrapper receives the flushed partial content and the stop marker, i.e. the
// exact message the user saw when the stream ended.
//
// The mocked listener mirrors the IPC transport's listener contract
// (validate the payload against the registered schema, hand the PARSED data
// to the handler, drop invalid payloads), so scripted payloads are delivered
// through the real event schemas and a schema drift fails loudly instead of
// silently bypassing the handler under test.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import React from 'react';

// ---- IPC boundary mocks (hoisted) ------------------------------------------

const { handlerBoxes, schemaBoxes, mockUnlisten } = vi.hoisted(() => {
  const boxes: Record<string, ((payload: unknown) => void) | null> = {};
  // Structural stand-in for a zod schema: safeParse in, discriminated result
  // out. The real schemas registered by useTauriEvents satisfy this shape.
  type IpcSchema = {
    safeParse: (
      data: unknown
    ) => { success: true; data: unknown } | { success: false; error: unknown };
  };
  const schemas: Record<string, IpcSchema | undefined> = {};
  return { handlerBoxes: boxes, schemaBoxes: schemas, mockUnlisten: vi.fn() };
});

vi.mock('@/lib/ipc', () => ({
  // Outside Tauri (jsdom) the store persistence adapter falls back to
  // localStorage; mirror that so persist writes triggered by the store
  // resets below stay inert instead of touching the partially-mocked edge.
  checkIsTauri: () => false,
  listen: vi.fn(
    (event: string, handler: (payload: unknown) => void, schema?: (typeof schemaBoxes)[string]) => {
      handlerBoxes[event] = handler;
      schemaBoxes[event] = schema;
      return Promise.resolve(mockUnlisten);
    }
  ),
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
import { useSettingsStore } from '@/store/settings-store';
import { useConversationStore, type ConversationMetadata } from '@/store/conversation-store';
import { useUIStore } from '@/store/ui-store';
import { coordinateStartStream, stopStream } from '@/store/coordination';
import { drainPendingTokenBatch } from '@/lib/token-coalescer';

const CONV_A = 'conv-a';
const REQUEST_A = 'req-a';
const PARTIAL_TOKEN_1 = 'The reply starts here ';
const PARTIAL_TOKEN_2 = 'but the stream';
const PARTIAL_CONTENT = PARTIAL_TOKEN_1 + PARTIAL_TOKEN_2;

/** Render the hook once (mounts the real event listeners). */
function mountListeners() {
  return render(
    React.createElement(function Harness() {
      useTauriEvents();
      return null;
    })
  );
}

/** Wait until both event handlers have been registered. */
async function waitForEventHandlers() {
  await waitFor(() => {
    expect(handlerBoxes['ollama-token']).not.toBeNull();
    expect(handlerBoxes['ollama-error']).not.toBeNull();
  });
}

/**
 * Deliver a scripted event payload the way the IPC transport does: validate
 * against the registered schema and hand the PARSED data to the handler.
 * Throws on a scripted payload that fails its schema — the real transport
 * would silently drop it, so the test must fail loudly instead.
 */
function deliver(event: string, payload: unknown): void {
  const handler = handlerBoxes[event];
  const schema = schemaBoxes[event];
  if (!handler) {
    throw new Error(`event "${event}" handler is not registered`);
  }
  if (schema) {
    const result = schema.safeParse(payload);
    if (!result.success) {
      throw new Error(
        `scripted "${event}" payload fails its IPC schema (the real transport would drop it): ${JSON.stringify(result.error)}`
      );
    }
    handler(result.data);
    return;
  }
  handler(payload);
}

/** Script a token through the real event handler, then drain the coalescer. */
function emitToken(content: string, done: boolean, requestId: string) {
  deliver('ollama-token', {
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

/** Seed one conversation with a user message, an assistant placeholder, and an active stream. */
function seedConversationWithActiveStream() {
  useConversationStore.setState({
    conversations: {
      [CONV_A]: conversationMetadata(CONV_A, 'Conversation A'),
    },
    conversationIds: [CONV_A],
    currentConversationId: CONV_A,
  });
  useMessageStore
    .getState()
    .setMessages(CONV_A, [
      userMessage('tell me something long', REQUEST_A),
      assistantPlaceholder(REQUEST_A),
    ]);
  // Register the stream exactly the way the send pipeline does.
  coordinateStartStream(CONV_A, REQUEST_A);
}

/** Emit a partial token sequence and drain the coalescer so the buffer holds content. */
function streamPartialContent() {
  emitToken(PARTIAL_TOKEN_1, false, REQUEST_A);
  emitToken(PARTIAL_TOKEN_2, false, REQUEST_A);
  drainPendingTokenBatch();
}

function lastMessage(conversationId: string): Message {
  const msgs = useMessageStore.getState().messages[conversationId] ?? [];
  return msgs[msgs.length - 1];
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(handlerBoxes)) handlerBoxes[key] = null;
  for (const key of Object.keys(schemaBoxes)) schemaBoxes[key] = undefined;
  drainPendingTokenBatch();

  // Reset real stores to a pristine per-test baseline.
  useStreamingStore.setState({
    activeStreams: {},
    liveContent: {},
    pendingMetrics: {},
    flushedStreams: new Set(),
  });
  useMessageStore.setState({ messages: {} });
  // Both event handlers read the language from the settings store; reset it
  // so the suite stays hermetic against jsdom localStorage leakage if a
  // future test in this file mutates settings.
  useSettingsStore.setState({ globalSettings: { ...DEFAULT_SETTINGS } });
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

describe('stream stop persists the partial assistant reply (real stores)', () => {
  // Non-inverted companions to the expected-fail tests below: the scripted
  // stop must flush the buffered partial content into the message store with
  // the terminal-state markers, both before and after persistence is wired
  // for non-completion terminal states. Keeps crashes and mock drift loud —
  // `.fails` would otherwise swallow them.
  it('flushes the buffered partial content and the stop marker into the message store when the user stops the stream', async () => {
    seedConversationWithActiveStream();
    mountListeners();
    await waitForEventHandlers();

    streamPartialContent();
    stopStream(CONV_A, 'abort', REQUEST_A);

    const stopped = lastMessage(CONV_A);
    expect(stopped.id).toBe(`asst-${REQUEST_A}`);
    expect(stopped.content).toBe(PARTIAL_CONTENT);
    expect(stopped.done).toBe(true);
    expect(stopped.stopped).toBe(true);
    expect(useStreamingStore.getState().activeStreams[CONV_A]).toBeUndefined();
    expect(useUIStore.getState().isStreaming).toBe(false);
  });

  it('flushes the buffered partial content into the message store when the stream ends with an error event', async () => {
    seedConversationWithActiveStream();
    mountListeners();
    await waitForEventHandlers();

    streamPartialContent();
    deliver('ollama-error', {
      code: 'OLLAMA_ERROR',
      message: 'generation failed mid-stream',
      requestId: REQUEST_A,
    });

    const errored = lastMessage(CONV_A);
    expect(errored.id).toBe(`asst-${REQUEST_A}`);
    expect(errored.content).toBe(PARTIAL_CONTENT);
    expect(errored.done).toBe(true);
    // The `stopped` marker is reserved for user-initiated aborts: an error
    // teardown must leave it untouched.
    expect(errored.stopped).toBeUndefined();
    expect(useStreamingStore.getState().activeStreams[CONV_A]).toBeUndefined();
    expect(useUIStore.getState().isStreaming).toBe(false);
  });

  // Expected fail until terminal stream states persist assistant content:
  // when the user stops a stream, the flushed partial reply must be written
  // to the backend through the same retrying append wrapper the completion
  // path uses (append upserts by message id, so a later completion safely
  // overwrites the partial). Remove the `.fails` marker when the persistence
  // wiring lands.
  it.fails(
    'persists the partial reply with the stop marker when the user stops the stream',
    async () => {
      seedConversationWithActiveStream();
      mountListeners();
      await waitForEventHandlers();

      streamPartialContent();
      stopStream(CONV_A, 'abort', REQUEST_A);

      expect(mockPersistMessage).toHaveBeenCalledTimes(1);
      expect(mockPersistMessage).toHaveBeenCalledWith(
        CONV_A,
        expect.objectContaining({
          id: `asst-${REQUEST_A}`,
          role: 'assistant',
          content: PARTIAL_CONTENT,
          done: true,
          stopped: true,
        })
      );
    }
  );

  // Expected fail for the same reason as the abort test above: an error event
  // is also a terminal stream state, and the partial content the user saw
  // must reach the backend through the same retrying append wrapper. Remove
  // the `.fails` marker when the persistence wiring lands.
  it.fails('persists the partial reply when the stream ends with an error event', async () => {
    seedConversationWithActiveStream();
    mountListeners();
    await waitForEventHandlers();

    streamPartialContent();
    deliver('ollama-error', {
      code: 'OLLAMA_ERROR',
      message: 'generation failed mid-stream',
      requestId: REQUEST_A,
    });

    expect(mockPersistMessage).toHaveBeenCalledTimes(1);
    expect(mockPersistMessage).toHaveBeenCalledWith(
      CONV_A,
      expect.objectContaining({
        id: `asst-${REQUEST_A}`,
        role: 'assistant',
        content: PARTIAL_CONTENT,
        done: true,
      })
    );
  });
});
