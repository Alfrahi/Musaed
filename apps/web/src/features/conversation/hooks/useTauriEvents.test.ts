import { render, waitFor, act } from '@testing-library/react';
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// All mutable state referenced inside vi.mock factories must be wrapped in
// vi.hoisted() so the factory (hoisted above all imports) can close over it.
const { handlerBoxes, unlistens, heldListenResolvers } = vi.hoisted(() => {
  const boxes: Record<string, ((payload: unknown) => void) | null> = {};
  // One fresh unlisten per listen() call, in call order, so tests can pin
  // that a specific registration is torn down exactly once.
  const unlistens: Array<ReturnType<typeof vi.fn>> = [];
  // Arming an event name here holds its listen() promise pending until the
  // test releases it — used to race registration against unmount.
  const heldListenResolvers: Record<string, Array<() => void>> = {};
  return { handlerBoxes: boxes, unlistens, heldListenResolvers };
});

vi.mock('@/lib/ipc', () => ({
  listen: vi.fn((event: string, handler: (payload: unknown) => void) => {
    handlerBoxes[event] = handler;
    const unlisten = vi.fn();
    unlistens.push(unlisten);
    const resolvers = heldListenResolvers[event];
    if (resolvers) {
      return new Promise<() => void>((resolve) => resolvers.push(() => resolve(unlisten)));
    }
    return Promise.resolve(unlisten);
  }),
}));

const { mockToastError } = vi.hoisted(() => ({
  mockToastError: vi.fn(),
}));

vi.mock('react-hot-toast', () => ({
  default: {
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

vi.mock('@/lib/i18n', () => ({
  translate: vi.fn((key: string) => key),
}));

vi.mock('@/store/settings-store', () => ({
  useSettingsStore: {
    getState: () => ({
      globalSettings: { language: 'en', ollamaUrl: 'http://localhost:11434' },
    }),
  },
}));

// Use hoisted mutable mocks so individual tests can spy on the store actions.
const { mockAppendToken, mockAppendTokenBulk, mockSetPendingMetrics, mockStreamingState } =
  vi.hoisted(() => ({
    mockAppendToken: vi.fn(),
    mockAppendTokenBulk: vi.fn(),
    mockSetPendingMetrics: vi.fn(),
    mockStreamingState: {
      activeStreams: {},
      liveContent: {},
    },
  }));

vi.mock('@/store/streaming-store', () => ({
  useStreamingStore: {
    getState: () => ({
      activeStreams: mockStreamingState.activeStreams,
      liveContent: mockStreamingState.liveContent,
      appendToken: mockAppendToken,
      appendTokenBulk: mockAppendTokenBulk,
      setPendingMetrics: mockSetPendingMetrics,
    }),
  },
}));

// Use the real token-coalescer module so the rAF batching and drain logic
// are exercised. jsdom provides requestAnimationFrame/cancelAnimationFrame.
vi.mock('@/store/coordination', () => ({
  stopStream: vi.fn(),
}));

vi.mock('@/store/message-store', () => ({
  useMessageStore: {
    getState: () => ({
      messages: {},
    }),
  },
}));

vi.mock('./useAutoTitle', () => ({
  triggerAutoTitle: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn() },
}));

import { useTauriEvents } from './useTauriEvents';
import { bufferToken, drainPendingTokenBatch, setBulkFlush } from '@/lib/token-coalescer';

/**
 * Minimal renderHook helper using @testing-library/react.
 */
function renderHook<Result>(hook: () => Result) {
  const ref: { current: Result | null } = { current: null };
  const TestComponent = () => {
    ref.current = hook();
    return null;
  };
  const { unmount } = render(React.createElement(TestComponent));
  return {
    result: {
      get current() {
        return ref.current!;
      },
    },
    unmount,
  };
}

/** Helper: build a token payload shape matching the OllamaTokenSchema. */
function makeToken(opts: {
  requestId: string;
  content: string;
  done?: boolean;
  evalCount?: number;
  promptEvalCount?: number;
  evalDuration?: number;
  totalDuration?: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}) {
  return {
    requestId: opts.requestId,
    message: { content: opts.content, role: 'assistant' as const },
    done: opts.done ?? false,
    evalCount: opts.evalCount,
    promptEvalCount: opts.promptEvalCount,
    evalDuration: opts.evalDuration,
    totalDuration: opts.totalDuration,
    promptTokens: opts.promptTokens,
    completionTokens: opts.completionTokens,
    totalTokens: opts.totalTokens,
  };
}

describe('useTauriEvents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.keys(handlerBoxes).forEach((k) => {
      handlerBoxes[k] = null;
    });
    unlistens.length = 0;
    Object.keys(heldListenResolvers).forEach((k) => {
      delete heldListenResolvers[k];
    });
    mockStreamingState.activeStreams = {};
    mockStreamingState.liveContent = {};
    // Reset the coalescer's internal state between tests.
    drainPendingTokenBatch();
    // Register the bulk flush so the coalescer pushes into the mock store.
    setBulkFlush((convId, text, reqId) => {
      mockAppendTokenBulk(convId, text, reqId);
    });
  });

  it('registers event listeners on mount', async () => {
    renderHook(() => useTauriEvents());

    await waitFor(() => {
      expect(handlerBoxes['ollama-error']).not.toBeNull();
    });
    expect(handlerBoxes['ollama-token']).not.toBeNull();
  });

  it('unmount removes every registered listener', async () => {
    const { unmount } = renderHook(() => useTauriEvents());

    await waitFor(() => {
      expect(handlerBoxes['ollama-error']).not.toBeNull();
    });
    expect(handlerBoxes['ollama-token']).not.toBeNull();

    unmount();

    expect(unlistens).toHaveLength(2);
    unlistens.forEach((un) => expect(un).toHaveBeenCalledTimes(1));
  });

  it('unmount before registration resolves tears down the late listeners exactly once', async () => {
    // Hold the first registration in flight so cleanup runs before its
    // listen() promise resolves.
    heldListenResolvers['ollama-token'] = [];
    const { unmount } = renderHook(() => useTauriEvents());
    unmount();

    // Releasing the pending registration after unmount must tear that
    // listener down immediately instead of parking it in the drained
    // array. The error registration then starts (and resolves) after
    // unmount too, and must meet the same fate — all microtask work.
    await act(async () => {
      heldListenResolvers['ollama-token'][0]();
    });

    expect(unlistens).toHaveLength(2);
    expect(unlistens[0]).toHaveBeenCalledTimes(1);
    expect(unlistens[1]).toHaveBeenCalledTimes(1);
  });

  it('remount tears down the abandoned pending registration and leaves the live mount registered', async () => {
    // StrictMode's dev double-mount: effect → cleanup → effect, while the
    // first effect's registration is still in flight.
    heldListenResolvers['ollama-token'] = [];
    const first = renderHook(() => useTauriEvents());
    first.unmount();
    const second = renderHook(() => useTauriEvents());

    expect(heldListenResolvers['ollama-token']).toHaveLength(2);

    // The abandoned registration resolves after its cleanup: it unlistens
    // itself and must not touch the live mount's pending registration. The
    // abandoned setup then continues into the error registration, which
    // meets the same fate (unlistens[2]).
    await act(async () => {
      heldListenResolvers['ollama-token'][0]();
    });
    expect(unlistens[0]).toHaveBeenCalledTimes(1);
    expect(unlistens[1]).not.toHaveBeenCalled();
    expect(unlistens[2]).toHaveBeenCalledTimes(1);

    // The live mount's registration resolves while mounted: it stays
    // registered and the live mount completes its setup — its error
    // registration is the fourth (and last) listen call.
    await act(async () => {
      heldListenResolvers['ollama-token'][1]();
    });
    expect(unlistens).toHaveLength(4);
    expect(unlistens[1]).not.toHaveBeenCalled();

    // Normal unmount of the live mount removes exactly its two listeners.
    second.unmount();
    expect(unlistens).toHaveLength(4);
    expect(unlistens[1]).toHaveBeenCalledTimes(1);
    expect(unlistens[3]).toHaveBeenCalledTimes(1);
  });

  // Suite-level anchor — the coalescer-partitioning failure class: token
  // batches are keyed per (conversation, request id), so concurrent or
  // back-to-back streams on one conversation flush under their own request
  // ids and a stale stream's batch can never carry a newer stream's tokens.
  describe('rAF token coalescing', () => {
    it('buffers multiple tokens and flushes them in a single appendTokenBulk call on rAF', async () => {
      // Simulate an active stream
      mockStreamingState.activeStreams = { 'conv-1': 'req-1' };
      mockStreamingState.liveContent = { 'conv-1': {} };

      renderHook(() => useTauriEvents());
      await waitFor(() => {
        expect(handlerBoxes['ollama-token']).not.toBeNull();
      });

      vi.mocked(mockAppendTokenBulk).mockClear();

      // Send 5 tokens rapidly — they should all be buffered, not sent
      // individually to the store.
      const handler = handlerBoxes['ollama-token']!;
      handler(makeToken({ requestId: 'req-1', content: 'Hello' }));
      handler(makeToken({ requestId: 'req-1', content: ' ' }));
      handler(makeToken({ requestId: 'req-1', content: 'world' }));
      handler(makeToken({ requestId: 'req-1', content: '!' }));
      handler(makeToken({ requestId: 'req-1', content: '!!' }));

      // The bulk action should NOT have been called yet (rAF hasn't fired).
      // In jsdom, requestAnimationFrame fires asynchronously.
      expect(mockAppendTokenBulk).not.toHaveBeenCalled();

      // Wait for the rAF callback to fire.
      await waitFor(() => {
        expect(mockAppendTokenBulk).toHaveBeenCalledTimes(1);
      });

      // All 5 tokens should arrive in a single concatenated string.
      expect(mockAppendTokenBulk).toHaveBeenCalledWith('conv-1', 'Hello world!!!', 'req-1');
    });

    it('does not call appendToken (single-token) — only appendTokenBulk', async () => {
      mockStreamingState.activeStreams = { 'conv-1': 'req-1' };
      mockStreamingState.liveContent = { 'conv-1': {} };

      renderHook(() => useTauriEvents());
      await waitFor(() => {
        expect(handlerBoxes['ollama-token']).not.toBeNull();
      });

      const handler = handlerBoxes['ollama-token']!;
      handler(makeToken({ requestId: 'req-1', content: 'a' }));
      handler(makeToken({ requestId: 'req-1', content: 'b' }));

      await waitFor(() => {
        expect(mockAppendTokenBulk).toHaveBeenCalled();
      });

      // The old per-token path must not be used.
      expect(mockAppendToken).not.toHaveBeenCalled();
    });

    it('coalesces tokens across multiple conversations into separate batches', async () => {
      mockStreamingState.activeStreams = { 'conv-1': 'req-1', 'conv-2': 'req-2' };
      mockStreamingState.liveContent = { 'conv-1': {}, 'conv-2': {} };

      renderHook(() => useTauriEvents());
      await waitFor(() => {
        expect(handlerBoxes['ollama-token']).not.toBeNull();
      });

      vi.mocked(mockAppendTokenBulk).mockClear();

      const handler = handlerBoxes['ollama-token']!;
      handler(makeToken({ requestId: 'req-1', content: 'A' }));
      handler(makeToken({ requestId: 'req-2', content: 'B' }));
      handler(makeToken({ requestId: 'req-1', content: 'C' }));

      await waitFor(() => {
        expect(mockAppendTokenBulk).toHaveBeenCalledTimes(2);
      });

      expect(mockAppendTokenBulk).toHaveBeenCalledWith('conv-1', 'AC', 'req-1');
      expect(mockAppendTokenBulk).toHaveBeenCalledWith('conv-2', 'B', 'req-2');
    });

    it('buffers tokens per request id — two streams on one conversation flush as separate batches', () => {
      // Teardown → new-stream transition inside one rAF window: the store's
      // gate now registers req-2 for conv-1 while req-1's tokens are still
      // buffered. Each stream's tokens must flush under their own request id
      // so only the stale stream's batch is dropped by the store's gate and
      // the new stream's tokens survive.
      mockStreamingState.activeStreams = { 'conv-1': 'req-2' };

      vi.mocked(mockAppendTokenBulk).mockClear();

      bufferToken('conv-1', 'stale-', 'req-1');
      bufferToken('conv-1', 'fresh', 'req-2');
      bufferToken('conv-1', '-tokens', 'req-1');

      drainPendingTokenBatch();

      expect(mockAppendTokenBulk).toHaveBeenCalledTimes(2);
      expect(mockAppendTokenBulk).toHaveBeenCalledWith('conv-1', 'stale--tokens', 'req-1');
      expect(mockAppendTokenBulk).toHaveBeenCalledWith('conv-1', 'fresh', 'req-2');
    });

    it('still coalesces consecutive tokens of one stream into a single batch', () => {
      // Partitioning by request id must not fragment the coalescing that
      // caps store mutations at ~60/sec: one stream → one batch.
      mockStreamingState.activeStreams = { 'conv-1': 'req-1' };

      vi.mocked(mockAppendTokenBulk).mockClear();

      bufferToken('conv-1', 'Hel', 'req-1');
      bufferToken('conv-1', 'lo ', 'req-1');
      bufferToken('conv-1', 'world', 'req-1');

      drainPendingTokenBatch();

      expect(mockAppendTokenBulk).toHaveBeenCalledTimes(1);
      expect(mockAppendTokenBulk).toHaveBeenCalledWith('conv-1', 'Hello world', 'req-1');
    });

    it('drainPendingTokenBatch flushes every request id partition synchronously', () => {
      mockStreamingState.activeStreams = { 'conv-1': 'req-1', 'conv-2': 'req-2' };

      vi.mocked(mockAppendTokenBulk).mockClear();

      bufferToken('conv-1', 'a1', 'req-1');
      bufferToken('conv-2', 'b1', 'req-2');
      bufferToken('conv-1', 'a2', 'req-1');
      bufferToken('conv-2', 'b2', 'req-3');

      drainPendingTokenBatch();

      // conv-1's two req-1 tokens coalesce into one batch; conv-2 has one
      // batch per request id. Three batches total, each under its own id.
      expect(mockAppendTokenBulk).toHaveBeenCalledTimes(3);
      expect(mockAppendTokenBulk).toHaveBeenCalledWith('conv-1', 'a1a2', 'req-1');
      expect(mockAppendTokenBulk).toHaveBeenCalledWith('conv-2', 'b1', 'req-2');
      expect(mockAppendTokenBulk).toHaveBeenCalledWith('conv-2', 'b2', 'req-3');
    });

    it('drainPendingTokenBatch flushes buffered tokens synchronously without waiting for rAF', () => {
      // Use the coalescer directly (not via the Tauri event handler) to
      // verify the drain function. We need an active stream so the handler
      // lookup works, but we can also just call bufferToken directly.
      mockStreamingState.activeStreams = { 'conv-1': 'req-1' };

      vi.mocked(mockAppendTokenBulk).mockClear();

      // Buffer tokens without waiting for rAF.
      bufferToken('conv-1', 'sync', 'req-1');
      bufferToken('conv-1', '-flush', 'req-1');

      // Nothing flushed yet (rAF not fired).
      expect(mockAppendTokenBulk).not.toHaveBeenCalled();

      // Drain synchronously.
      drainPendingTokenBatch();

      expect(mockAppendTokenBulk).toHaveBeenCalledTimes(1);
      expect(mockAppendTokenBulk).toHaveBeenCalledWith('conv-1', 'sync-flush', 'req-1');
    });

    it('drainPendingTokenBatch is idempotent — calling twice does not double-flush', () => {
      mockStreamingState.activeStreams = { 'conv-1': 'req-1' };

      vi.mocked(mockAppendTokenBulk).mockClear();

      bufferToken('conv-1', 'once', 'req-1');
      drainPendingTokenBatch();

      expect(mockAppendTokenBulk).toHaveBeenCalledTimes(1);

      // Second drain — nothing buffered, no additional call.
      drainPendingTokenBatch();
      expect(mockAppendTokenBulk).toHaveBeenCalledTimes(1);
    });

    it('calls setPendingMetrics synchronously when token carries metrics', async () => {
      mockStreamingState.activeStreams = { 'conv-1': 'req-1' };
      mockStreamingState.liveContent = { 'conv-1': {} };

      renderHook(() => useTauriEvents());
      await waitFor(() => {
        expect(handlerBoxes['ollama-token']).not.toBeNull();
      });

      vi.mocked(mockSetPendingMetrics).mockClear();

      const handler = handlerBoxes['ollama-token']!;
      handler(
        makeToken({
          requestId: 'req-1',
          content: 'X',
          evalCount: 10,
          promptEvalCount: 42,
          evalDuration: 5000,
          totalDuration: 20000,
        })
      );

      // setPendingMetrics is synchronous (not buffered through rAF) and now
      // carries the requestId for the store's stale-stream gate.
      expect(mockSetPendingMetrics).toHaveBeenCalledTimes(1);
      expect(mockSetPendingMetrics).toHaveBeenCalledWith('conv-1', 'req-1', {
        evalCount: 10,
        promptEvalCount: 42,
        evalDuration: 5000,
        totalDuration: 20000,
        promptTokens: 42,
        completionTokens: 10,
        totalTokens: 52,
      });
    });
  });
});
