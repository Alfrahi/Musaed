// Direct tests for the shared streaming guard: the one-generation-per-
// conversation check and its deduped rejection feedback. The service and
// hook suites cover these transitively; these pin the module's own contract.
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockToastError = vi.hoisted(() => vi.fn());
vi.mock('react-hot-toast', () => ({ default: { error: mockToastError } }));

// Real streaming store: the guard must read the production state shape.
import { useStreamingStore } from '@/store/streaming-store';
import {
  isConversationStreaming,
  isStreamRegistered,
  notifyAlreadyStreaming,
  ALREADY_STREAMING_TOAST_ID,
} from './streaming-guard';

beforeEach(() => {
  vi.clearAllMocks();
  useStreamingStore.setState({
    activeStreams: {},
    liveContent: {},
    pendingMetrics: {},
    flushedStreams: new Set(),
  });
});

describe('isConversationStreaming', () => {
  it('reports a conversation as not streaming when it has no registration', () => {
    expect(isConversationStreaming('conv1')).toBe(false);
  });

  it('reports a conversation as streaming while its registration exists', () => {
    useStreamingStore.setState({ activeStreams: { conv1: 'req-1' } });
    expect(isConversationStreaming('conv1')).toBe(true);
    expect(isConversationStreaming('conv2')).toBe(false);
  });

  it('stops reporting as streaming once the registration is removed', () => {
    useStreamingStore.setState({ activeStreams: { conv1: 'req-1' } });
    useStreamingStore.setState({ activeStreams: {} });
    expect(isConversationStreaming('conv1')).toBe(false);
  });
});

describe('notifyAlreadyStreaming', () => {
  it('shows the toast under the shared deduped id', () => {
    notifyAlreadyStreaming('Already streaming');
    expect(mockToastError).toHaveBeenCalledWith('Already streaming', {
      id: ALREADY_STREAMING_TOAST_ID,
    });
  });
});

describe('isStreamRegistered', () => {
  it('reports a request as registered while it owns the stream slot', () => {
    useStreamingStore.setState({ activeStreams: { conv1: 'req-1' } });
    expect(isStreamRegistered('conv1', 'req-1')).toBe(true);
    // A different conversation's slot does not count.
    expect(isStreamRegistered('conv2', 'req-1')).toBe(false);
  });

  it('reports a request as unregistered once the slot is removed or replaced', () => {
    useStreamingStore.setState({ activeStreams: { conv1: 'req-1' } });
    useStreamingStore.setState({ activeStreams: {} });
    expect(isStreamRegistered('conv1', 'req-1')).toBe(false);

    useStreamingStore.setState({ activeStreams: { conv1: 'req-2' } });
    expect(isStreamRegistered('conv1', 'req-1')).toBe(false);
    expect(isStreamRegistered('conv1', 'req-2')).toBe(true);
  });
});
