// Updated coordination tests after removing persistence from conversation and streaming stores
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useUIStore } from '@/store/ui-store';
import { useSettingsStore } from '@/store/settings-store';
import { useRagStore } from '@/store/rag-store';
import { useModelStore } from '@/store/model-store';
import { useModelParamsStore } from '@/store/model-params-store';
import { useStreamingStore } from '@/store/streaming-store';
import { useMessageStore } from '@/store/message-store';

const { mockPersistMessage, mockToastError, mockLoggerError, mockLoggerWarn, mockTranslate } =
  vi.hoisted(() => ({
    // Constructor-arg default so it survives the global per-test mock reset;
    // coordination reads the persisted result. The rest-parameter signature
    // mirrors the real persistence wrapper so call assertions keep their
    // argument positions.
    mockPersistMessage: vi.fn(
      async (
        ..._args: unknown[]
      ): Promise<{ success: boolean; error?: string; retries: number }> => ({
        success: true,
        retries: 0,
      })
    ),
    mockToastError: vi.fn(),
    mockLoggerError: vi.fn(),
    mockLoggerWarn: vi.fn(),
    mockTranslate: vi.fn((key: string, _lang?: string) => key),
  }));

vi.mock('@/lib/message-persistence', () => ({
  persistMessage: (...args: unknown[]) => mockPersistMessage(...args),
}));

vi.mock('react-hot-toast', () => ({ default: { error: mockToastError } }));

vi.mock('@/lib/logger', () => ({
  logger: {
    error: mockLoggerError,
    warn: mockLoggerWarn,
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('@/lib/i18n', () => ({
  translate: (key: string, lang?: string) => mockTranslate(key, lang),
}));

import {
  registerHydrationCoordination,
  abortActiveStream,
  flushAndStop,
  stopStream,
  STOP_TRANSITIONS,
} from './coordination';
import { chatApi } from '@/lib/ipc';
import { DEFAULT_SETTINGS } from '@musaed/contracts';

beforeEach(() => {
  (window as any).__TAURI_INTERNALS__ = { invoke: () => undefined };
  useUIStore.setState({
    isStreaming: false,
    isInitialized: false,
    isHydrated: false,
    isOllamaConnected: false,
    errorMessage: null,
    activeModal: null,
    _pendingRehydrations: 0,
  });
});

describe('registerHydrationCoordination', () => {
  it('initializes the pending rehydrations counter to 4 (one per persisted store)', () => {
    registerHydrationCoordination();
    expect(useUIStore.getState()._pendingRehydrations).toBe(4);
  });

  it('triggers rehydrate on every persisted store (settings, rag, model, model-params)', () => {
    const settingsSpy = vi.spyOn(useSettingsStore.persist, 'rehydrate');
    const ragSpy = vi.spyOn(useRagStore.persist, 'rehydrate');
    const modelSpy = vi.spyOn(useModelStore.persist, 'rehydrate');
    const modelParamsSpy = vi.spyOn(useModelParamsStore.persist, 'rehydrate');

    registerHydrationCoordination();

    expect(settingsSpy).toHaveBeenCalledTimes(1);
    expect(ragSpy).toHaveBeenCalledTimes(1);
    expect(modelSpy).toHaveBeenCalledTimes(1);
    expect(modelParamsSpy).toHaveBeenCalledTimes(1);
  });

  it('is a no-op when isHydrated is already true', () => {
    useUIStore.getState().setHydrated(true);

    const settingsSpy = vi.spyOn(useSettingsStore.persist, 'rehydrate');
    const modelSpy = vi.spyOn(useModelStore.persist, 'rehydrate');

    registerHydrationCoordination();

    expect(settingsSpy).not.toHaveBeenCalled();
    expect(modelSpy).not.toHaveBeenCalled();
    expect(useUIStore.getState()._pendingRehydrations).toBe(0);
  });

  it('counter ticks down on every onStoreRehydrated callback (4 calls → isHydrated=true)', () => {
    registerHydrationCoordination();

    for (let i = 0; i < 3; i += 1) {
      useUIStore.getState().onStoreRehydrated();
      expect(useUIStore.getState()._pendingRehydrations).toBe(3 - i);
      expect(useUIStore.getState().isHydrated).toBe(false);
    }

    useUIStore.getState().onStoreRehydrated();
    expect(useUIStore.getState()._pendingRehydrations).toBe(0);
    expect(useUIStore.getState().isHydrated).toBe(true);
  });

  it('can be invoked repeatedly (e.g. across remounts) without throwing and re-arms the counter', () => {
    expect(() => {
      registerHydrationCoordination();
      registerHydrationCoordination();
    }).not.toThrow();
    expect(useUIStore.getState()._pendingRehydrations).toBe(4);
  });

  it('re-arming mid-flight (remount before callbacks land) still converges to isHydrated=true', () => {
    // First mount arms the counter and starts rehydration; callbacks are in flight.
    registerHydrationCoordination();
    // Remount before any callback fired: the counter is re-armed to 4 and a
    // second rehydrate cycle starts, so 8 callbacks eventually drain.
    registerHydrationCoordination();

    for (let i = 0; i < 8; i += 1) {
      useUIStore.getState().onStoreRehydrated();
    }
    // The counter may cross zero while straggler cycles are still in flight,
    // but the hydration gate must never end up stuck false.
    expect(useUIStore.getState().isHydrated).toBe(true);

    // Late callbacks from a straggler cycle must not corrupt the converged state.
    useUIStore.getState().onStoreRehydrated();
    expect(useUIStore.getState().isHydrated).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// abortActiveStream
// ---------------------------------------------------------------------------
// The user-stop entry point: cancels the backend request per active request id,
// then tears the stream down through `stopStream('abort')`.
describe('abortActiveStream', () => {
  const abortSpy = () => {
    const spy = vi.spyOn(chatApi, 'abort').mockResolvedValue(undefined);
    return spy;
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    useStreamingStore.setState({
      liveContent: { 'conv-1': { content: 'hello' } },
      pendingMetrics: {},
      activeStreams: { 'conv-1': 'req-1' },
      flushedStreams: new Set<string>(),
    });
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1 },
          {
            id: 'msg-2',
            role: 'assistant',
            content: 'partial',
            timestamp: 2,
            done: false,
            requestId: 'req-1',
          },
        ],
      },
    });
    useUIStore.setState({ isStreaming: true });
  });

  it('cancels the backend request and tears the stream down with the abort reason', () => {
    const spy = abortSpy();

    abortActiveStream('conv-1');

    expect(spy).toHaveBeenCalledWith('req-1');
    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg.content).toBe('partialhello'); // buffered content flushed
    expect(lastMsg.stopped).toBe(true);
    expect(useStreamingStore.getState().activeStreams['conv-1']).toBeUndefined();
    expect(useUIStore.getState().isStreaming).toBe(false);
  });

  it('is a no-op for a conversation without a registered stream', () => {
    const spy = abortSpy();

    abortActiveStream('conv-unknown');

    expect(spy).not.toHaveBeenCalled();
    expect(useMessageStore.getState().messages['conv-1'][1].stopped).toBeUndefined();
    expect(useStreamingStore.getState().activeStreams['conv-1']).toBe('req-1');
  });

  it('aborts every registered stream when no conversation is passed', () => {
    const spy = abortSpy();
    useStreamingStore.setState({
      activeStreams: { 'conv-1': 'req-1', 'conv-2': 'req-2' },
    });

    abortActiveStream();

    expect(spy).toHaveBeenCalledWith('req-1');
    expect(spy).toHaveBeenCalledWith('req-2');
    expect(useStreamingStore.getState().activeStreams).toEqual({});
    expect(useUIStore.getState().isStreaming).toBe(false);
  });

  it('targets the stream registered at call time, not an earlier request id', () => {
    const spy = abortSpy();
    // The newer stream replaced the old registration and added its own
    // assistant message; the old message (req-1) must stay untouched.
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1 },
          {
            id: 'msg-2',
            role: 'assistant',
            content: 'old reply',
            timestamp: 2,
            done: true,
            requestId: 'req-1',
          },
          { id: 'msg-3', role: 'user', content: 'again', timestamp: 3 },
          {
            id: 'msg-4',
            role: 'assistant',
            content: '',
            timestamp: 4,
            done: false,
            requestId: 'req-2',
          },
        ],
      },
    });
    useStreamingStore.setState({ activeStreams: { 'conv-1': 'req-2' } });

    abortActiveStream('conv-1');

    expect(spy).toHaveBeenCalledWith('req-2');
    const messages = useMessageStore.getState().messages['conv-1'];
    expect(messages[1].stopped).toBeUndefined(); // previous turn untouched
    expect(messages[3].stopped).toBe(true); // this turn's reply marked stopped
  });

  it('persists the terminal partial reply by default', () => {
    abortSpy();

    abortActiveStream('conv-1');

    expect(mockPersistMessage).toHaveBeenCalledTimes(1);
    expect(mockPersistMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({
        id: 'msg-2',
        requestId: 'req-1',
        done: true,
        stopped: true,
      })
    );
  });

  it('forwards skipPersist: normalizes the turn in memory but skips the backend write', () => {
    abortSpy();

    abortActiveStream('conv-1', { skipPersist: true });

    // The in-memory turn must not be left looking in-flight…
    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg.done).toBe(true);
    expect(lastMsg.stopped).toBe(true);
    // …but the backend write is skipped entirely (no retries, no toast).
    expect(mockPersistMessage).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();
    expect(useStreamingStore.getState().activeStreams['conv-1']).toBeUndefined();
  });

  it('swallows a failing backend abort and still tears the stream down', async () => {
    const spy = vi.spyOn(chatApi, 'abort').mockRejectedValueOnce(new Error('transport gone'));

    abortActiveStream('conv-1');

    // The rejection is logged, never unhandled…
    await Promise.resolve();
    await Promise.resolve();
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      'Failed to abort the backend request',
      expect.objectContaining({ conversationId: 'conv-1', requestId: 'req-1' })
    );
    // …and teardown proceeds regardless of the abort outcome.
    const messages = useMessageStore.getState().messages['conv-1'];
    expect(messages[messages.length - 1].stopped).toBe(true);
    expect(useStreamingStore.getState().activeStreams['conv-1']).toBeUndefined();
    expect(useUIStore.getState().isStreaming).toBe(false);
    spy.mockRestore();
  });

  it('swallows a synchronously throwing backend abort and still tears the stream down', () => {
    const spy = vi.spyOn(chatApi, 'abort').mockImplementation(() => {
      throw new Error('sync boom');
    });

    expect(() => abortActiveStream('conv-1')).not.toThrow();

    expect(mockLoggerWarn).toHaveBeenCalledWith(
      'Failed to abort the backend request',
      expect.objectContaining({ conversationId: 'conv-1', requestId: 'req-1' })
    );
    expect(useStreamingStore.getState().activeStreams['conv-1']).toBeUndefined();
    spy.mockRestore();
  });

  it('isolates a failing teardown so the remaining streams are still aborted', () => {
    abortSpy();
    useStreamingStore.setState({ activeStreams: { 'conv-1': 'req-1', 'conv-2': 'req-2' } });
    // First teardown throws (store action failure); the helper must log it and
    // continue with conv-2 instead of stranding its backend cancel.
    const teardownSpy = vi
      .spyOn(useStreamingStore.getState(), 'stopStream')
      .mockImplementationOnce(() => {
        throw new Error('teardown boom');
      });

    expect(() => abortActiveStream()).not.toThrow();

    expect(mockLoggerError).toHaveBeenCalledWith(
      'Failed to abort stream',
      expect.objectContaining({ conversationId: 'conv-1', requestId: 'req-1' })
    );
    expect(useStreamingStore.getState().activeStreams['conv-2']).toBeUndefined();
    teardownSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// flushAndStop — placeholder targeting
// ---------------------------------------------------------------------------
// The flushed delta belongs to THIS stream's assistant message. It is
// appended only while the conversation's last message is that placeholder
// (assistant + matching requestId); otherwise the delta is discarded instead
// of being appended onto an unrelated message.
describe('flushAndStop — placeholder targeting', () => {
  beforeEach(() => {
    useUIStore.setState({ isStreaming: true });
  });

  // A per-message delete during an in-flight stream removes the turn's
  // assistant placeholder while the registration stays intact. The buffered
  // tokens belong to the deleted reply — they must be discarded rather than
  // appended onto the conversation's last message (the user's prompt).
  it('discards the flushed buffer when the placeholder was deleted mid-stream', () => {
    useStreamingStore.setState({
      liveContent: { 'conv-1': { content: 'orphaned tokens' } },
      pendingMetrics: {},
      activeStreams: { 'conv-1': 'req-1' },
      flushedStreams: new Set<string>(),
    });
    useMessageStore.setState({
      messages: {
        'conv-1': [{ id: 'msg-1', role: 'user', content: 'hi', timestamp: 1, requestId: 'req-1' }],
      },
    });

    flushAndStop('conv-1');

    const msgs = useMessageStore.getState().messages['conv-1'];
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toBe('hi');
    expect(msgs[0].done).toBeUndefined();
  });

  // A newer stream's reply must never inherit an older stream's flushed
  // tokens: the append target is the stream's own placeholder only.
  it('discards the flushed buffer when the last message belongs to a different stream', () => {
    useStreamingStore.setState({
      liveContent: { 'conv-1': { content: 'stale tokens' } },
      pendingMetrics: {},
      activeStreams: { 'conv-1': 'req-1' },
      flushedStreams: new Set<string>(),
    });
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1 },
          {
            id: 'msg-2',
            role: 'assistant',
            content: 'newer reply',
            timestamp: 2,
            requestId: 'req-2',
            done: false,
          },
        ],
      },
    });

    flushAndStop('conv-1');

    const msgs = useMessageStore.getState().messages['conv-1'];
    expect(msgs[1].content).toBe('newer reply');
    expect(msgs[1].done).toBe(false);
  });

  it('still appends onto the placeholder when it is the last message and carries the stream requestId', () => {
    useStreamingStore.setState({
      liveContent: { 'conv-1': { content: 'hello' } },
      pendingMetrics: {},
      activeStreams: { 'conv-1': 'req-1' },
      flushedStreams: new Set<string>(),
    });
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1 },
          {
            id: 'msg-2',
            role: 'assistant',
            content: 'partial',
            timestamp: 2,
            requestId: 'req-1',
            done: false,
          },
        ],
      },
    });

    flushAndStop('conv-1');

    const msgs = useMessageStore.getState().messages['conv-1'];
    expect(msgs[1].content).toBe('partialhello');
    expect(msgs[1].done).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// stopStream — abort
// ---------------------------------------------------------------------------
// `stopStream(convId, 'abort')` flushes buffered content, marks the last
// assistant message `stopped: true`, removes the stream from the streaming
// store, and clears `isStreaming` when no streams remain.
describe('stopStream — abort', () => {
  beforeEach(() => {
    useStreamingStore.setState({
      liveContent: { 'conv-1': { content: 'hello' } },
      pendingMetrics: {},
      activeStreams: { 'conv-1': 'req-1' },
      flushedStreams: new Set<string>(),
    });
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1 },
          {
            id: 'msg-2',
            role: 'assistant',
            content: 'partial',
            timestamp: 2,
            done: false,
            requestId: 'req-1',
          },
        ],
      },
    });
    useUIStore.setState({ isStreaming: true });
  });

  it('flushes buffered content, marks stopped, and clears the stream', () => {
    stopStream('conv-1', 'abort');

    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    // flushAndStop appends buffered content to the existing message
    expect(lastMsg.content).toBe('partialhello');
    expect(lastMsg.done).toBe(true);
    expect(lastMsg.stopped).toBe(true);
    expect(useUIStore.getState().isStreaming).toBe(false);
  });

  it('is idempotent — calling twice does not double-flush', () => {
    stopStream('conv-1', 'abort');
    stopStream('conv-1', 'abort');

    const messages = useMessageStore.getState().messages['conv-1'];
    expect(messages.length).toBe(2); // no duplicate message appended
  });

  it('does not clear the global streaming flag when other streams are active', () => {
    useStreamingStore.setState({
      activeStreams: { 'conv-1': 'req-1', 'conv-2': 'req-2' },
    });

    stopStream('conv-1', 'abort');

    expect(useUIStore.getState().isStreaming).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Abort race guard
// ---------------------------------------------------------------------------
// When a caller reads `activeStreams[convId]` to abort a request and then
// calls `stopStream(convId, 'abort', expectedRequestId)`, a new stream
// may have already replaced the old one. The guard ensures the new stream is
// left untouched — its buffered content is not flushed, its state is not
// cleared, and the last message is not marked `stopped: true`.
describe('stopStream — abort race guard', () => {
  beforeEach(() => {
    useStreamingStore.setState({
      liveContent: { 'conv-1': { content: 'new-stream-content' } },
      pendingMetrics: {},
      activeStreams: { 'conv-1': 'req-2' },
      flushedStreams: new Set<string>(),
    });
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1 },
          {
            id: 'msg-2',
            role: 'assistant',
            content: 'partial',
            timestamp: 2,
            done: false,
            requestId: 'req-2',
          },
        ],
      },
    });
    useUIStore.setState({ isStreaming: true });
  });

  it('bails out when expectedRequestId does not match the active stream', () => {
    // The caller read req-1 (the old stream), but the active stream is now req-2.
    stopStream('conv-1', 'abort', 'req-1');

    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    // The new stream's buffered content must NOT be flushed onto the message
    expect(lastMsg.content).toBe('partial');
    expect(lastMsg.done).toBe(false);
    // `stopped` must not be set to true by the guard bail-out. (It may be
    // undefined, which is falsy — the key is that it's not `true`.)
    expect(lastMsg.stopped).not.toBe(true);
    // The active stream must remain untouched
    expect(useStreamingStore.getState().activeStreams['conv-1']).toBe('req-2');
    expect(useStreamingStore.getState().liveContent['conv-1']).toBeDefined();
    // The global streaming flag must NOT be cleared (new stream is active)
    expect(useUIStore.getState().isStreaming).toBe(true);
  });

  it('proceeds normally when expectedRequestId matches the active stream', () => {
    stopStream('conv-1', 'abort', 'req-2');

    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg.content).toBe('partialnew-stream-content');
    expect(lastMsg.done).toBe(true);
    expect(lastMsg.stopped).toBe(true);
    expect(useStreamingStore.getState().activeStreams['conv-1']).toBeUndefined();
    expect(useUIStore.getState().isStreaming).toBe(false);
  });

  it('proceeds normally when expectedRequestId is omitted (backward compat)', () => {
    stopStream('conv-1', 'abort');

    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg.content).toBe('partialnew-stream-content');
    expect(lastMsg.done).toBe(true);
    expect(lastMsg.stopped).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// stopStream — complete
// ---------------------------------------------------------------------------
// `stopStream(convId, 'complete')` flushes buffered content + metrics,
// clears the `stopped` flag on the last assistant message, removes the
// stream, and clears `isStreaming` when no streams remain.
describe('stopStream — complete', () => {
  beforeEach(() => {
    useStreamingStore.setState({
      liveContent: { 'conv-1': { content: 'hello' } },
      pendingMetrics: { 'conv-1': { promptEvalCount: 42, evalCount: 10 } },
      activeStreams: { 'conv-1': 'req-1' },
      flushedStreams: new Set<string>(),
    });
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1 },
          {
            id: 'msg-2',
            role: 'assistant',
            content: 'partial',
            timestamp: 2,
            done: false,
            requestId: 'req-1',
          },
        ],
      },
    });
    useUIStore.setState({ isStreaming: true });
  });

  it('flushes buffered content + metrics and marks done, and clears stopped', () => {
    stopStream('conv-1', 'complete');

    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg.content).toBe('partialhello');
    expect(lastMsg.done).toBe(true);
    // Natural completion must NOT show "Stopped by user" — explicitly false
    expect(lastMsg.stopped).toBe(false);
    expect(lastMsg.promptEvalCount).toBe(42);
    expect(lastMsg.evalCount).toBe(10);
    expect(useUIStore.getState().isStreaming).toBe(false);
  });

  it('clears a previously-set stopped:true flag on natural completion', () => {
    // Reproduces: a conversation whose previous message was
    // user-stopped should not carry `stopped: true` forward onto the next
    // naturally-completed message.
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1 },
          {
            id: 'msg-2',
            role: 'assistant',
            content: 'partial',
            timestamp: 2,
            done: false,
            stopped: true,
            requestId: 'req-1',
          },
        ],
      },
    });

    stopStream('conv-1', 'complete');

    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg.done).toBe(true);
    expect(lastMsg.stopped).toBe(false);
  });

  it('does not set stopped:true even when there is no buffered content', () => {
    useStreamingStore.setState({
      liveContent: {},
      pendingMetrics: {},
    });

    stopStream('conv-1', 'complete');

    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg.stopped).toBe(false);
  });

  it('is idempotent — calling twice does not double-flush', () => {
    stopStream('conv-1', 'complete');
    stopStream('conv-1', 'complete');

    const messages = useMessageStore.getState().messages['conv-1'];
    expect(messages.length).toBe(2);
  });

  it('does not clear the global streaming flag when other streams are active', () => {
    useStreamingStore.setState({
      activeStreams: { 'conv-1': 'req-1', 'conv-2': 'req-2' },
    });

    stopStream('conv-1', 'complete');

    expect(useUIStore.getState().isStreaming).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// stopStream — double-stop resolution guard (first-writer-wins)
// ---------------------------------------------------------------------------
// When a late duplicate event arrives after the stream was already resolved
// by a prior `stopStream` call (e.g. a `done: true` token arriving after the
// user already clicked Stop, or vice-versa), the second call must NOT
// overwrite the `stopped` marker set by the first. This makes resolution
// first-writer-wins: whichever path resolves the stream first owns the final
// `stopped` state — independent of event-loop ordering.
describe('stopStream — double-stop resolution guard', () => {
  beforeEach(() => {
    useStreamingStore.setState({
      liveContent: { 'conv-1': { content: 'hello' } },
      pendingMetrics: {},
      activeStreams: { 'conv-1': 'req-1' },
      flushedStreams: new Set<string>(),
    });
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1 },
          {
            id: 'msg-2',
            role: 'assistant',
            content: 'partial',
            timestamp: 2,
            done: false,
            requestId: 'req-1',
          },
        ],
      },
    });
    useUIStore.setState({ isStreaming: true });
  });

  it('abort-then-complete: abort wins, stopped:true survives late complete', () => {
    // Simulates: user clicks Stop → stopStream('abort', 'req-1') fires.
    // Then a late `done: true` token arrives → handleToken calls
    // stopStream('complete') (no expectedRequestId). The resolution guard
    // must bail out the complete call so it does not overwrite
    // stopped:true with stopped:false.
    stopStream('conv-1', 'abort', 'req-1');
    // After abort runs, the stream is cleared from activeStreams
    expect(useStreamingStore.getState().activeStreams['conv-1']).toBeUndefined();

    // Late complete — should bail out entirely
    stopStream('conv-1', 'complete');

    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg.stopped).toBe(true);
    expect(lastMsg.done).toBe(true);
    expect(lastMsg.content).toBe('partialhello');
  });

  it('complete-then-abort: complete wins, stopped:false survives late abort', () => {
    // Simulates: backend sends `done: true` → handleToken calls
    // stopStream('complete'). Then the user's click-Stop handler runs
    // handleAbort → reads activeStreams[convId] → undefined (already
    // cleared) → calls stopStream('abort', undefined). The resolution
    // guard must bail out the abort call so it does not overwrite
    // stopped:false with stopped:true.
    stopStream('conv-1', 'complete');
    expect(useStreamingStore.getState().activeStreams['conv-1']).toBeUndefined();

    // Late abort — expectedRequestId is undefined (stream already cleared)
    stopStream('conv-1', 'abort', undefined);

    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg.stopped).toBe(false);
    expect(lastMsg.done).toBe(true);
    expect(lastMsg.content).toBe('partialhello');
  });

  it('complete-then-abort-with-stale-requestId: abort bails via requestId guard', () => {
    // Simulates: handleAbort reads req-1 BEFORE the complete path clears
    // the stream. Then stopStream('complete') runs and clears
    // activeStreams. Then handleAbort calls stopStream('abort', 'req-1').
    // Both guards apply: expectedRequestId check sees activeStreams[convId]
    // is undefined !== 'req-1' → bails out. stopped stays false.
    stopStream('conv-1', 'complete');

    // Late abort with the stale requestId that was read before complete ran
    stopStream('conv-1', 'abort', 'req-1');

    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg.stopped).toBe(false);
  });

  it('error-then-complete: error wins, stopped flag untouched by late complete', () => {
    // Simulates: backend error → stopStream('error'). Then a late
    // done:true token → stopStream('complete'). The resolution guard
    // must bail out the complete call — it must not set stopped:false
    // (which would overwrite a stopped:false anyway, but more importantly
    // must not run any marker mutation on an already-resolved stream).
    stopStream('conv-1', 'error');
    stopStream('conv-1', 'complete');

    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    // 'error' does not set stopped; 'complete' should have bailed entirely
    expect(lastMsg.stopped).not.toBe(true);
    expect(lastMsg.done).toBe(true);
  });

  it('error-then-error: first error wins, second call is a no-op', () => {
    // Reproduces the bug race where both error paths fire for the same
    // failure (e.g. Ollama crashes mid-stream): the backend `ollama-error`
    // event triggers handleError → stopStream('error', reqId), and the
    // chatApi.chat promise rejection triggers the send pipeline's
    // stream-failure handler → stopStream('error'). The resolution guard
    // must make the second call a no-op so buffered tokens flushed by the
    // first call are not double-applied and `stopped` is never set.
    stopStream('conv-1', 'error', 'req-1');
    expect(useStreamingStore.getState().activeStreams['conv-1']).toBeUndefined();

    // Late error from the second path — should bail entirely
    stopStream('conv-1', 'error');

    const messages = useMessageStore.getState().messages['conv-1'];
    expect(messages.length).toBe(2); // no duplicate message
    const lastMsg = messages[messages.length - 1];
    // Content flushed exactly once by the first call
    expect(lastMsg.content).toBe('partialhello');
    expect(lastMsg.done).toBe(true);
    // 'error' never sets stopped:true
    expect(lastMsg.stopped).not.toBe(true);
    expect(useUIStore.getState().isStreaming).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// stopStream — error
// ---------------------------------------------------------------------------
// `stopStream(convId, 'error')` flushes buffered content (so partial tokens
// are not lost), does NOT set `stopped: true` (that flag is reserved for
// user-initiated aborts — a backend error is not a user stop), removes the
// stream, and clears `isStreaming` when no streams remain. The error
// prefix / `error` marker on the message is the caller's responsibility
// (see the send pipeline's stream-failure handler), which is why
// `stopStream` only touches `done` via the flush and leaves `stopped`
// untouched.
describe('stopStream — error', () => {
  beforeEach(() => {
    useStreamingStore.setState({
      liveContent: { 'conv-1': { content: 'hello' } },
      pendingMetrics: { 'conv-1': { promptEvalCount: 42, evalCount: 10 } },
      activeStreams: { 'conv-1': 'req-1' },
      flushedStreams: new Set<string>(),
    });
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1 },
          {
            id: 'msg-2',
            role: 'assistant',
            content: 'partial',
            timestamp: 2,
            done: false,
            requestId: 'req-1',
          },
        ],
      },
    });
    useUIStore.setState({ isStreaming: true });
  });

  it('flushes buffered content + metrics and marks done', () => {
    stopStream('conv-1', 'error');

    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg.content).toBe('partialhello');
    expect(lastMsg.done).toBe(true);
    expect(lastMsg.promptEvalCount).toBe(42);
    expect(lastMsg.evalCount).toBe(10);
  });

  it('does NOT set stopped:true — that flag is reserved for user aborts', () => {
    stopStream('conv-1', 'error');

    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg.stopped).not.toBe(true);
  });

  it('does not clear a previously-set stopped:true flag (unlike complete)', () => {
    // A previously user-stopped message that then hits a backend error
    // should NOT have its `stopped` flag cleared — `stopStream('error')`
    // leaves `stopped` untouched. (Only 'complete' explicitly clears it.)
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1 },
          {
            id: 'msg-2',
            role: 'assistant',
            content: 'partial',
            timestamp: 2,
            done: false,
            stopped: true,
          },
        ],
      },
    });

    stopStream('conv-1', 'error');

    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg.stopped).toBe(true);
  });

  it('clears the stream and isStreaming when no streams remain', () => {
    stopStream('conv-1', 'error');

    expect(useStreamingStore.getState().activeStreams['conv-1']).toBeUndefined();
    expect(useUIStore.getState().isStreaming).toBe(false);
  });

  it('does not clear isStreaming when other streams are active', () => {
    useStreamingStore.setState({
      activeStreams: { 'conv-1': 'req-1', 'conv-2': 'req-2' },
    });

    stopStream('conv-1', 'error');

    expect(useUIStore.getState().isStreaming).toBe(true);
  });

  it('is idempotent — calling twice does not double-flush', () => {
    stopStream('conv-1', 'error');
    stopStream('conv-1', 'error');

    const messages = useMessageStore.getState().messages['conv-1'];
    expect(messages.length).toBe(2);
  });

  it('respects the abort race guard — bails out when expectedRequestId mismatches', () => {
    useStreamingStore.setState({
      activeStreams: { 'conv-1': 'req-2' },
      liveContent: { 'conv-1': { content: 'new-stream-content' } },
    });

    // Caller read req-1 (the old stream), but the active stream is now req-2.
    stopStream('conv-1', 'error', 'req-1');

    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    // The new stream's buffered content must NOT be flushed onto the message
    expect(lastMsg.content).toBe('partial');
    expect(lastMsg.done).toBe(false);
    // `stopped` must not be set to true by the guard bail-out
    expect(lastMsg.stopped).not.toBe(true);
    // The active stream must remain untouched
    expect(useStreamingStore.getState().activeStreams['conv-1']).toBe('req-2');
    expect(useUIStore.getState().isStreaming).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// stopStream — batch-end (no flush, no message marker)
// ---------------------------------------------------------------------------
// `stopStream(convId, 'batch-end')` skips flushing entirely — buffered
// content is discarded. It removes the stream from the store and clears
// `isStreaming` when no streams remain. No `stopped` marker is set.
describe('stopStream — batch-end', () => {
  beforeEach(() => {
    useStreamingStore.setState({
      liveContent: { 'conv-1': { content: 'discard-me' } },
      pendingMetrics: {},
      activeStreams: { 'conv-1': 'req-1' },
      flushedStreams: new Set<string>(),
    });
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1 },
          {
            id: 'msg-2',
            role: 'assistant',
            content: 'partial',
            timestamp: 2,
            done: false,
            requestId: 'req-1',
          },
        ],
      },
    });
    useUIStore.setState({ isStreaming: true });
  });

  it('does not flush buffered content onto the message', () => {
    stopStream('conv-1', 'batch-end');

    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg.content).toBe('partial');
  });

  it('does not set stopped on the message', () => {
    stopStream('conv-1', 'batch-end');

    const messages = useMessageStore.getState().messages['conv-1'];
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg.stopped).not.toBe(true);
  });

  it('clears the stream and isStreaming', () => {
    stopStream('conv-1', 'batch-end');

    expect(useStreamingStore.getState().activeStreams['conv-1']).toBeUndefined();
    expect(useUIStore.getState().isStreaming).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// STOP_TRANSITIONS — the machine-readable transition table
// ---------------------------------------------------------------------------
// Pins the structural contract: each StopReason declares `flush`,
// `stoppedMarker`, and `persist` in one place. Adding a reason without
// declaring all three levers is now a type error; changing a value here is a
// deliberate policy edit.
describe('STOP_TRANSITIONS', () => {
  it('declares flush, stoppedMarker, and persist for every stop reason', () => {
    const reasons: Array<keyof typeof STOP_TRANSITIONS> = [
      'complete',
      'abort',
      'error',
      'batch-end',
    ];
    for (const reason of reasons) {
      expect(STOP_TRANSITIONS[reason]).toHaveProperty('flush');
      expect(STOP_TRANSITIONS[reason]).toHaveProperty('stoppedMarker');
      expect(STOP_TRANSITIONS[reason]).toHaveProperty('persist');
    }
  });

  it('matches the documented teardown table', () => {
    expect(STOP_TRANSITIONS.complete).toEqual({
      flush: true,
      stoppedMarker: false,
      persist: true,
    });
    expect(STOP_TRANSITIONS.abort).toEqual({ flush: true, stoppedMarker: true, persist: true });
    expect(STOP_TRANSITIONS.error).toEqual({ flush: true, stoppedMarker: null, persist: true });
    expect(STOP_TRANSITIONS['batch-end']).toEqual({
      flush: false,
      stoppedMarker: null,
      persist: false,
    });
  });
});

// ---------------------------------------------------------------------------
// stopStream — terminal-state persistence
// ---------------------------------------------------------------------------
// Every terminal stream state must leave the assistant content persisted to
// the backend, not only in the in-memory message store. All three content-
// bearing resolutions (complete/abort/error) write the final assistant
// message through the same retrying append wrapper, making the coordinator
// the single writer of assistant content (the append command upserts by
// message id, so duplicate resolutions are idempotent overwrites).
describe('stopStream — terminal-state persistence', () => {
  beforeEach(() => {
    // Other describes above also drive abort/error teardowns through the same
    // mocked persistence wrapper; start each test with a clean call history.
    vi.clearAllMocks();
    useStreamingStore.setState({
      liveContent: { 'conv-1': { content: 'hello' } },
      pendingMetrics: {},
      activeStreams: { 'conv-1': 'req-1' },
      flushedStreams: new Set<string>(),
    });
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1, requestId: 'req-1' },
          {
            id: 'msg-2',
            role: 'assistant',
            content: 'partial',
            timestamp: 2,
            done: false,
            requestId: 'req-1',
          },
        ],
      },
    });
    useUIStore.setState({ isStreaming: true });
  });

  it('persists the flushed assistant message with the stop marker on abort', () => {
    stopStream('conv-1', 'abort');

    expect(mockPersistMessage).toHaveBeenCalledTimes(1);
    expect(mockPersistMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({
        id: 'msg-2',
        role: 'assistant',
        content: 'partialhello',
        done: true,
        stopped: true,
      })
    );
  });

  it('persists the flushed assistant message on error without the stop marker', () => {
    stopStream('conv-1', 'error');

    expect(mockPersistMessage).toHaveBeenCalledTimes(1);
    expect(mockPersistMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({
        id: 'msg-2',
        role: 'assistant',
        content: 'partialhello',
        done: true,
      })
    );
    const persisted = mockPersistMessage.mock.calls[0]?.[1] as { stopped?: boolean };
    // `stopped` is reserved for user-initiated aborts — an error teardown
    // must not introduce it on the persisted row either.
    expect(persisted.stopped).toBeUndefined();
  });

  it('persists the completed message on complete without the stop marker', () => {
    // Natural completion persists through the same coordinator path as
    // abort/error: one writer for every terminal state. The payload carries
    // the flushed content, the terminal done flag, and `stopped: false`
    // (the marker `complete` explicitly resets).
    stopStream('conv-1', 'complete');

    expect(mockPersistMessage).toHaveBeenCalledTimes(1);
    expect(mockPersistMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({
        id: 'msg-2',
        role: 'assistant',
        content: 'partialhello',
        done: true,
        stopped: false,
      })
    );
  });

  it('does not persist on batch-end — buffered content is deliberately discarded', () => {
    stopStream('conv-1', 'batch-end');

    expect(mockPersistMessage).not.toHaveBeenCalled();
  });

  it('skips persistence for an empty, error-less completed turn but still normalizes it', () => {
    // A done event with no tokens leaves an empty placeholder. There is
    // nothing the user saw worth restoring, so no row is written — a blank
    // row would come back after a restart as an unexplained empty bubble.
    // The turn is still normalized to done:true so the live UI does not
    // render it as in-flight.
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1, requestId: 'req-1' },
          {
            id: 'msg-2',
            role: 'assistant',
            content: '',
            timestamp: 2,
            done: false,
            requestId: 'req-1',
          },
        ],
      },
    });
    useStreamingStore.setState({ liveContent: {}, pendingMetrics: {} });

    stopStream('conv-1', 'complete');

    expect(mockPersistMessage).not.toHaveBeenCalled();
    const msgs = useMessageStore.getState().messages['conv-1'];
    expect(msgs[msgs.length - 1].done).toBe(true);
    expect(msgs[msgs.length - 1].stopped).toBe(false);
  });

  it('does not persist or mark the previous turn reply on complete when this turn has no placeholder yet', () => {
    // Same pre-stream-window guard as abort: the completed write must not
    // land on the previous turn's reply when this stream's placeholder was
    // never added (e.g. the conversation was deleted mid-stream).
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1, requestId: 'req-old' },
          {
            id: 'msg-old',
            role: 'assistant',
            content: 'previous completed reply',
            timestamp: 2,
            done: true,
            requestId: 'req-old',
            stopped: false,
          },
        ],
      },
    });
    useStreamingStore.setState({ liveContent: {} });

    stopStream('conv-1', 'complete', 'req-1');

    expect(mockPersistMessage).not.toHaveBeenCalled();
    const msgs = useMessageStore.getState().messages['conv-1'];
    expect(msgs[msgs.length - 1].stopped).toBe(false);
  });

  it('skips persistence when the conversation was deleted mid-stream', () => {
    useMessageStore.setState({ messages: {} });

    expect(() => stopStream('conv-1', 'abort')).not.toThrow();
    expect(mockPersistMessage).not.toHaveBeenCalled();
  });

  it('skips persistence when the last message is not an assistant message', () => {
    useMessageStore.setState({
      messages: {
        'conv-1': [{ id: 'msg-1', role: 'user', content: 'hi', timestamp: 1 }],
      },
    });

    stopStream('conv-1', 'abort');

    expect(mockPersistMessage).not.toHaveBeenCalled();
  });

  it('does not persist when the abort race guard bails out on a stale requestId', () => {
    // The caller read an older stream's requestId; a newer stream has already
    // replaced it. Persisting here would write the NEW stream's partial
    // content under the OLD resolution.
    stopStream('conv-1', 'abort', 'req-stale');

    expect(mockPersistMessage).not.toHaveBeenCalled();
    expect(useStreamingStore.getState().activeStreams['conv-1']).toBe('req-1');
  });

  it('persists exactly once when a late duplicate resolution arrives (abort wins)', () => {
    stopStream('conv-1', 'abort', 'req-1');
    stopStream('conv-1', 'complete'); // late duplicate — must bail entirely

    expect(mockPersistMessage).toHaveBeenCalledTimes(1);
    expect(mockPersistMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({ id: 'msg-2', stopped: true })
    );
  });

  it('persists exactly once when both error paths fire for the same failure', () => {
    stopStream('conv-1', 'error', 'req-1');
    stopStream('conv-1', 'error'); // duplicate from the second error path

    expect(mockPersistMessage).toHaveBeenCalledTimes(1);
    expect(mockPersistMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({ id: 'msg-2', content: 'partialhello', done: true })
    );
  });

  it('persists the user-stopped message with done:true even when flush found no buffered content', () => {
    // The user can stop before any token was buffered: flushAndStop makes no
    // update and the placeholder carries no `done`. Abort is terminal — the
    // stream can never deliver more tokens — so the message must be
    // normalized to done:true in the store AND in the persisted payload,
    // otherwise a restarted app renders it as a permanently streaming bubble.
    useStreamingStore.setState({ liveContent: {} });

    stopStream('conv-1', 'abort');

    expect(mockPersistMessage).toHaveBeenCalledTimes(1);
    expect(mockPersistMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({
        id: 'msg-2',
        role: 'assistant',
        done: true,
        stopped: true,
      })
    );
    const msgs = useMessageStore.getState().messages['conv-1'];
    expect(msgs[msgs.length - 1].done).toBe(true);
  });

  it('normalizes an errored message to done:true when no tokens were buffered', () => {
    // The backend ollama-error event path tears down the stream without
    // setting `done`; the flush produced nothing. Error is terminal, so the
    // same done normalization applies as for user aborts.
    useStreamingStore.setState({ liveContent: {} });

    stopStream('conv-1', 'error');

    expect(mockPersistMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({ id: 'msg-2', done: true })
    );
    const msgs = useMessageStore.getState().messages['conv-1'];
    expect(msgs[msgs.length - 1].done).toBe(true);
  });

  it('skips persistence for an empty terminal reply but still marks it done in the store', () => {
    // A stop before any token arrived leaves an empty placeholder. There is
    // nothing the user saw worth restoring, so no row is written — a blank
    // row would come back after a restart as an unexplained empty bubble.
    // The store is still normalized to done:true so the live UI shows the
    // turn as terminal instead of typing forever.
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1, requestId: 'req-1' },
          {
            id: 'msg-2',
            role: 'assistant',
            content: '',
            timestamp: 2,
            done: false,
            requestId: 'req-1',
          },
        ],
      },
    });
    useStreamingStore.setState({ liveContent: {} });

    stopStream('conv-1', 'abort');

    expect(mockPersistMessage).not.toHaveBeenCalled();
    const msgs = useMessageStore.getState().messages['conv-1'];
    expect(msgs[msgs.length - 1].done).toBe(true);
    expect(msgs[msgs.length - 1].stopped).toBe(true);
  });

  it('persists an empty terminal reply that carries structured error metadata', () => {
    // Error metadata is user-visible state (rendered as a banner), so an
    // otherwise-empty turn carrying it is still worth persisting.
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1, requestId: 'req-1' },
          {
            id: 'msg-2',
            role: 'assistant',
            content: '',
            timestamp: 2,
            done: false,
            requestId: 'req-1',
            error: { code: 'STREAM_FAILED', message: 'generation failed' },
          },
        ],
      },
    });
    useStreamingStore.setState({ liveContent: {} });

    stopStream('conv-1', 'error');

    expect(mockPersistMessage).toHaveBeenCalledTimes(1);
    expect(mockPersistMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({
        id: 'msg-2',
        content: '',
        done: true,
        error: { code: 'STREAM_FAILED', message: 'generation failed' },
      })
    );
  });

  it('does not persist or mark the previous turn reply when the placeholder does not exist yet', () => {
    // The send pipeline registers the stream BEFORE adding this turn's
    // assistant placeholder. A stop during that pre-stream window must not
    // touch the previous turn's (already persisted) reply — neither the
    // backend write nor the `stopped` marker may land on it; both target
    // only the assistant message carrying this stream's requestId.
    useMessageStore.setState({
      messages: {
        'conv-1': [
          { id: 'msg-1', role: 'user', content: 'hi', timestamp: 1, requestId: 'req-old' },
          {
            id: 'msg-old',
            role: 'assistant',
            content: 'previous completed reply',
            timestamp: 2,
            done: true,
            requestId: 'req-old',
            stopped: false,
          },
        ],
      },
    });
    useStreamingStore.setState({ liveContent: {} });

    stopStream('conv-1', 'abort', 'req-1');

    expect(mockPersistMessage).not.toHaveBeenCalled();
    const msgs = useMessageStore.getState().messages['conv-1'];
    expect(msgs[msgs.length - 1].stopped).toBe(false);
  });

  it('shows the translated save-failed toast and logs with the completion fields when retries are exhausted', async () => {
    useSettingsStore.setState({
      globalSettings: { ...DEFAULT_SETTINGS, language: 'ar' },
    });
    mockPersistMessage.mockResolvedValueOnce({
      success: false,
      retries: 3,
      error: 'backend unavailable',
    });

    stopStream('conv-1', 'abort');

    await vi.waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(1));
    expect(mockTranslate).toHaveBeenCalledWith('error.messageSaveFailed', 'ar');
    expect(mockToastError).toHaveBeenCalledWith('error.messageSaveFailed');
    expect(mockLoggerError).toHaveBeenCalledWith('Message persistence failed after retries', {
      conversationId: 'conv-1',
      messageId: 'msg-2',
      role: 'assistant',
      retries: 3,
      error: 'backend unavailable',
    });
  });

  it('does not toast or log when persistence succeeds', async () => {
    stopStream('conv-1', 'abort');

    await vi.waitFor(() => expect(mockPersistMessage).toHaveBeenCalledTimes(1));
    expect(mockToastError).not.toHaveBeenCalled();
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  it('logs an unexpected persistence rejection instead of leaving it unhandled', async () => {
    // The wrapper resolves retryable failures into its result; a rejection
    // means an unexpected crash. Stream teardown must not end in an unhandled
    // promise rejection, so the rejection is logged and swallowed.
    mockPersistMessage.mockRejectedValueOnce(new Error('transport crashed'));

    stopStream('conv-1', 'abort');

    await vi.waitFor(() =>
      expect(mockLoggerError).toHaveBeenCalledWith('Message persistence failed unexpectedly', {
        conversationId: 'conv-1',
        messageId: 'msg-2',
        error: 'transport crashed',
      })
    );
    expect(mockToastError).not.toHaveBeenCalled();
  });
});
