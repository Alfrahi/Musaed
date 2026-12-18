import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useStreamingStore,
  setStreamTimeoutHandler,
  STREAM_INACTIVITY_TIMEOUT_MS,
} from './streaming-store';

describe('stream inactivity watchdog', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useStreamingStore.getState().clearAll();
  });

  afterEach(() => {
    setStreamTimeoutHandler(null);
    vi.useRealTimers();
  });

  it('resolves a registered stream after the inactivity timeout', () => {
    const stalled: Array<[string, string]> = [];
    setStreamTimeoutHandler((conversationId, requestId) => {
      stalled.push([conversationId, requestId]);
    });

    useStreamingStore.getState().startStream('conv-1', 'req-1');
    vi.advanceTimersByTime(STREAM_INACTIVITY_TIMEOUT_MS);

    expect(stalled).toEqual([['conv-1', 'req-1']]);
  });

  it('resets the deadline when tokens arrive', () => {
    const stalled: string[] = [];
    setStreamTimeoutHandler((conversationId) => {
      stalled.push(conversationId);
    });

    useStreamingStore.getState().startStream('conv-1', 'req-1');

    // Keep the stream alive with accepted tokens until just before the
    // deadline, then let the next full timeout elapse.
    for (let elapsed = 0; elapsed < STREAM_INACTIVITY_TIMEOUT_MS; elapsed += 10_000) {
      vi.advanceTimersByTime(10_000);
      useStreamingStore.getState().appendToken('conv-1', 'x', 'req-1');
    }
    vi.advanceTimersByTime(STREAM_INACTIVITY_TIMEOUT_MS);

    expect(stalled).toEqual(['conv-1']);
  });

  it('ignores token activity from a stale requestId', () => {
    const stalled: Array<[string, string]> = [];
    setStreamTimeoutHandler((conversationId, requestId) => {
      stalled.push([conversationId, requestId]);
    });

    useStreamingStore.getState().startStream('conv-1', 'req-1');
    useStreamingStore.getState().startStream('conv-1', 'req-2');
    // A late token from the replaced stream must not refresh the deadline.
    useStreamingStore.getState().appendToken('conv-1', 'stale', 'req-1');
    vi.advanceTimersByTime(STREAM_INACTIVITY_TIMEOUT_MS);

    expect(stalled).toEqual([['conv-1', 'req-2']]);
  });

  it('stops sweeping after the last stream is torn down', () => {
    const stalled: string[] = [];
    setStreamTimeoutHandler((conversationId) => {
      stalled.push(conversationId);
    });

    useStreamingStore.getState().startStream('conv-1', 'req-1');
    useStreamingStore.getState().clearStream('conv-1');
    vi.advanceTimersByTime(STREAM_INACTIVITY_TIMEOUT_MS * 2);

    expect(stalled).toEqual([]);
  });
});
