// Tests for useAbortStreamsOnUnmount — aborts all active streams when the
// host (HomeClient) unmounts, so backend tasks don't stream into a dead
// listener set until completion/timeout.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@/tests/support/setup';
import { mockAllDependencies, mockStores, mockUtils } from '@/tests/support/mocks';

import { useAbortStreamsOnUnmount } from './useAbortStreamsOnUnmount';

beforeEach(() => {
  mockAllDependencies();
  vi.clearAllMocks();
  mockStores.streamingStore.activeStreams = { conv1: 'request1' };
});

describe('useAbortStreamsOnUnmount', () => {
  it('does nothing while mounted', () => {
    renderHook(() => useAbortStreamsOnUnmount());

    expect(mockUtils.coordination.abortActiveStream).not.toHaveBeenCalled();
  });

  it('aborts every active stream on unmount by delegating to the abort helper', () => {
    mockStores.streamingStore.activeStreams = { conv1: 'request1', conv2: 'request2' };
    const { unmount } = renderHook(() => useAbortStreamsOnUnmount());

    unmount();

    // The no-argument call aborts all registered streams; the requestId
    // pass-through and per-conversation teardown are covered by the
    // coordination tests for the helper itself.
    expect(mockUtils.coordination.abortActiveStream).toHaveBeenCalledTimes(1);
    expect(mockUtils.coordination.abortActiveStream).toHaveBeenCalledWith();
  });
});
