'use client';

import { createWithEqualityFn } from 'zustand/traditional';
import { shallow } from 'zustand/shallow';
import { type Message } from '@musaed/contracts';

/** Internal buffer for efficient stream accumulation. */
interface StreamingBuffer {
  content: string;
}

/**
 * How long a registered stream may go without any token-derived activity
 * before the coordinator treats it as dead. The value sits just above the
 * backend's stream idle timeout so a slow model normally produces a real
 * backend error first; this timeout is the local safety net for a missing or
 * failed event listener.
 */
export const STREAM_INACTIVITY_TIMEOUT_MS = 330_000;

/** Interval between inactivity sweeps while at least one stream is active. */
const STREAM_WATCHDOG_INTERVAL_MS = 5_000;

/**
 * Invoked when a stream exceeds {@link STREAM_INACTIVITY_TIMEOUT_MS}. The
 * coordinator installs the production handler; tests can install their own.
 */
type StreamTimeoutHandler = (conversationId: string, requestId: string) => void;

let streamTimeoutHandler: StreamTimeoutHandler | null = null;
let watchdogIntervalId: ReturnType<typeof setInterval> | null = null;

/**
 * Installs (or clears with `null`) the handler used to resolve stalled
 * streams. The store itself has no user-facing error policy, so resolution is
 * delegated to the stream coordinator.
 */
export function setStreamTimeoutHandler(handler: StreamTimeoutHandler | null): void {
  streamTimeoutHandler = handler;
}

function sweepStalledStreams(): void {
  const { activeStreams, streamActivity } = _useStreamingStore.getState();
  const now = Date.now();

  for (const [conversationId, requestId] of Object.entries(activeStreams)) {
    const lastActivity = streamActivity[conversationId];
    if (typeof lastActivity === 'number' && now - lastActivity < STREAM_INACTIVITY_TIMEOUT_MS) {
      continue;
    }
    streamTimeoutHandler?.(conversationId, requestId);
  }
}

/**
 * Runs the inactivity sweep only while streams are registered. A single
 * interval is cheaper than one timer per stream, and stream teardown removes
 * the last entry, which stops it.
 */
function syncStreamWatchdog(): void {
  const hasActiveStreams = Object.keys(_useStreamingStore.getState().activeStreams).length > 0;

  if (hasActiveStreams && watchdogIntervalId === null) {
    watchdogIntervalId = setInterval(sweepStalledStreams, STREAM_WATCHDOG_INTERVAL_MS);
  } else if (!hasActiveStreams && watchdogIntervalId !== null) {
    clearInterval(watchdogIntervalId);
    watchdogIntervalId = null;
  }
}

/**
 * Body of `flushToConversation`, lifted out of the store-creator arrow so
 * the creator stays under the project's per-function line limit. Reads the
 * buffer and clears the flushed entries.
 */
function runFlushToConversation(
  conversationId: string,
  get: () => StreamingState,
  set: (
    partial: Partial<StreamingState> | ((state: StreamingState) => Partial<StreamingState>)
  ) => void
): { content: string; metrics: Partial<Message> } | null {
  const { liveContent, pendingMetrics } = get();
  const buffer = liveContent[conversationId];
  // If no buffer, but may have pending metrics, return metrics as before
  if (!buffer) {
    if (!pendingMetrics[conversationId]) return null;
    const metrics = pendingMetrics[conversationId] ?? {};
    set((state) => {
      const { [conversationId]: _metrics, ...remainingMetrics } = state.pendingMetrics;
      return {
        pendingMetrics: remainingMetrics,
        flushedStreams: new Set([...state.flushedStreams, conversationId]),
      };
    });
    return { content: '', metrics };
  }

  const content = buffer.content;
  const metrics = pendingMetrics[conversationId] ?? {};

  // Clear flushed content and metrics, and mark as flushed atomically.
  // We intentionally do NOT early-return when the conversation is already
  // in `flushedStreams`. A prior flush may have happened (e.g. user clicked
  // stop), then more tokens arrived via `appendToken` before `clearStream`
  // ran. Those late tokens are still in `liveContent` and must be flushed,
  // otherwise they are permanently lost. Returning `{ content, metrics }`
  // here lets the caller (flushAndStop → updateLastMessage) append them.
  set((state) => {
    const { [conversationId]: _flushed, ...remaining } = state.liveContent;
    const { [conversationId]: _metrics, ...remainingMetrics } = state.pendingMetrics;
    return {
      liveContent: remaining,
      pendingMetrics: remainingMetrics,
      flushedStreams: new Set([...state.flushedStreams, conversationId]),
    };
  });

  return { content, metrics };
}

/**
 * Body of `setPendingMetrics`, lifted out of the store-creator arrow so the
 * creator stays under the project's per-function line limit.
 */
function runSetPendingMetrics(
  state: StreamingState,
  conversationId: string,
  requestId: string,
  metrics: Partial<Message>
): StreamingState | Partial<StreamingState> {
  // Defense-in-depth gate mirroring appendToken: metrics tagged with a
  // requestId that no longer owns this conversation's stream belong to
  // a dead retry and must not land on the active one.
  if (state.activeStreams[conversationId] !== requestId) {
    return state;
  }

  return {
    pendingMetrics: {
      ...state.pendingMetrics,
      [conversationId]: { ...state.pendingMetrics[conversationId], ...metrics },
    },
  };
}

/**
 * Body of `appendToken`, lifted out of the store-creator arrow so the creator
 * stays under the project's per-function line limit.
 */
function runAppendToken(
  state: StreamingState,
  conversationId: string,
  token: string,
  requestId: string
): Partial<StreamingState> {
  // Gate on the requestId to prevent tokens from a stale stream being
  // appended to a newer stream (or after stop). If the registered requestId
  // for this conversation does not match the one the caller provided, the
  // token belongs to an old stream and must be dropped.
  if (state.activeStreams[conversationId] !== requestId) {
    return state;
  }

  const buffer = state.liveContent[conversationId] ?? { content: '' };
  return {
    liveContent: {
      ...state.liveContent,
      [conversationId]: {
        content: buffer.content + token,
      },
    },
    // Every accepted token proves the stream is alive.
    streamActivity: { ...state.streamActivity, [conversationId]: Date.now() },
  };
}

/**
 * Body of `appendTokenBulk`, lifted out of the store-creator arrow so the
 * creator stays under the project's per-function line limit.
 */
function runAppendTokenBulk(
  state: StreamingState,
  conversationId: string,
  text: string,
  requestId: string
): Partial<StreamingState> {
  if (state.activeStreams[conversationId] !== requestId) {
    return state;
  }

  const buffer = state.liveContent[conversationId] ?? { content: '' };
  return {
    liveContent: {
      ...state.liveContent,
      [conversationId]: {
        content: buffer.content + text,
      },
    },
    streamActivity: { ...state.streamActivity, [conversationId]: Date.now() },
  };
}

export interface StreamingState {
  /** Per-conversation live content buffer (only for actively streaming conversations). */
  liveContent: Record<string, StreamingBuffer>;
  /** Pending metrics that haven't been flushed yet. */
  pendingMetrics: Record<string, Partial<Message>>;
  /** Track which conversations are actively streaming. */
  activeStreams: Record<string, string>;
  /**
   * Last time (epoch ms) a stream received token-derived activity. The
   * inactivity watchdog compares this to the current time; it is internal
   * bookkeeping and never persisted.
   */
  streamActivity: Record<string, number>;
  /** Track which conversations have been flushed to prevent duplicate flushes. */
  flushedStreams: Set<string>;

  appendToken: (conversationId: string, token: string, requestId: string) => void;
  appendTokenBulk: (conversationId: string, text: string, requestId: string) => void;
  setPendingMetrics: (conversationId: string, requestId: string, metrics: Partial<Message>) => void;
  flushToConversation: (
    conversationId: string
  ) => { content: string; metrics: Partial<Message> } | null;
  startStream: (conversationId: string, requestId: string) => void;
  stopStream: (conversationId: string) => void;
  clearStream: (conversationId: string) => void;
  markFlushed: (conversationId: string) => void;
  clearAll: () => void;
}

const _useStreamingStore = createWithEqualityFn<StreamingState>()(
  (set, get) => ({
    liveContent: {},
    pendingMetrics: {},
    activeStreams: {},
    streamActivity: {},
    flushedStreams: new Set<string>(),

    appendToken: (conversationId, token, requestId) => {
      set((state) => runAppendToken(state, conversationId, token, requestId));
    },

    appendTokenBulk: (conversationId, text, requestId) => {
      set((state) => runAppendTokenBulk(state, conversationId, text, requestId));
    },

    setPendingMetrics: (conversationId, requestId, metrics) => {
      set((state) => {
        const patch = runSetPendingMetrics(state, conversationId, requestId, metrics);
        if (patch === state) return state;
        return {
          ...patch,
          // Metrics are emitted with token events, so they also count as
          // stream activity for the inactivity watchdog.
          streamActivity: { ...state.streamActivity, [conversationId]: Date.now() },
        };
      });
    },

    flushToConversation: (conversationId) => runFlushToConversation(conversationId, get, set),

    markFlushed: (conversationId) => {
      set((state) => {
        if (state.flushedStreams.has(conversationId)) {
          return state;
        }
        return {
          flushedStreams: new Set([...state.flushedStreams, conversationId]),
        };
      });
    },

    startStream: (conversationId, requestId) => {
      set((state) => ({
        activeStreams: { ...state.activeStreams, [conversationId]: String(requestId) },
        streamActivity: { ...state.streamActivity, [conversationId]: Date.now() },
      }));
      syncStreamWatchdog();
    },

    stopStream: (conversationId) => {
      set((state) => {
        const { [conversationId]: _stream, ...remainingStreams } = state.activeStreams;
        const { [conversationId]: _activity, ...remainingActivity } = state.streamActivity;
        return { activeStreams: remainingStreams, streamActivity: remainingActivity };
      });
      syncStreamWatchdog();
    },

    clearStream: (conversationId) => {
      set((state) => {
        const { [conversationId]: _content, ...remainingContent } = state.liveContent;
        const { [conversationId]: _metrics, ...remainingMetrics } = state.pendingMetrics;
        const { [conversationId]: _stream, ...remainingStreams } = state.activeStreams;
        const { [conversationId]: _activity, ...remainingActivity } = state.streamActivity;
        const remainingFlushed = new Set(state.flushedStreams);
        remainingFlushed.delete(conversationId);
        return {
          liveContent: remainingContent,
          pendingMetrics: remainingMetrics,
          activeStreams: remainingStreams,
          streamActivity: remainingActivity,
          flushedStreams: remainingFlushed,
        };
      });
      syncStreamWatchdog();
    },

    clearAll: () => {
      set({
        liveContent: {},
        pendingMetrics: {},
        activeStreams: {},
        streamActivity: {},
        flushedStreams: new Set<string>(),
      });
      syncStreamWatchdog();
    },
  }),
  shallow
);

export const useStreamingStore = _useStreamingStore;

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

// Selectors – accept Zustand state as argument
export const selectLiveContent = (conversationId: string) => (state: StreamingState) =>
  state.liveContent[conversationId]?.content ?? null;

export const selectIsLiveStreaming = (conversationId: string) => (state: StreamingState) =>
  conversationId in state.activeStreams;

export const selectActiveRequestId = (conversationId: string) => (state: StreamingState) =>
  state.activeStreams[conversationId] ?? null;
