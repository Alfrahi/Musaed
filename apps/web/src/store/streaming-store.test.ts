import { describe, it, expect, beforeEach } from 'vitest';
import {
  useStreamingStore,
  selectLiveContent,
  selectIsLiveStreaming,
  selectActiveRequestId,
} from './streaming-store';

describe('useStreamingStore', () => {
  beforeEach(() => {
    // Reset store state before each test
    useStreamingStore.getState().clearAll();
  });

  describe('clearAll', () => {
    it('should reset all state to initial values', () => {
      // Setup: add some data
      useStreamingStore.getState().startStream('conv1', 'req1');
      useStreamingStore.getState().appendToken('conv1', 'hello', 'req1');
      useStreamingStore.getState().setPendingMetrics('conv1', 'req1', { role: 'assistant' });
      useStreamingStore.getState().markFlushed('conv1');

      // Act
      useStreamingStore.getState().clearAll();

      // Assert
      const state = useStreamingStore.getState();
      expect(state.liveContent).toEqual({});
      expect(state.pendingMetrics).toEqual({});
      expect(state.activeStreams).toEqual({});
      expect(state.flushedStreams).toEqual(new Set());
    });
  });

  describe('startStream', () => {
    it('should mark a conversation as actively streaming', () => {
      useStreamingStore.getState().startStream('conv1', 'req1');

      const state = useStreamingStore.getState();
      expect(state.activeStreams.conv1).toBe('req1');
    });

    it('should allow multiple concurrent streams', () => {
      useStreamingStore.getState().startStream('conv1', 'req1');
      useStreamingStore.getState().startStream('conv2', 'req2');

      const state = useStreamingStore.getState();
      expect(state.activeStreams).toEqual({
        conv1: 'req1',
        conv2: 'req2',
      });
    });

    it('should overwrite requestId if starting stream twice for same conversation', () => {
      useStreamingStore.getState().startStream('conv1', 'req1');
      useStreamingStore.getState().startStream('conv1', 'req2');

      const state = useStreamingStore.getState();
      expect(state.activeStreams.conv1).toBe('req2');
    });
  });

  describe('stopStream', () => {
    it('should remove conversation from activeStreams', () => {
      useStreamingStore.getState().startStream('conv1', 'req1');
      useStreamingStore.getState().stopStream('conv1');

      const state = useStreamingStore.getState();
      expect(state.activeStreams.conv1).toBeUndefined();
    });

    it('should not affect other active streams', () => {
      useStreamingStore.getState().startStream('conv1', 'req1');
      useStreamingStore.getState().startStream('conv2', 'req2');
      useStreamingStore.getState().stopStream('conv1');

      const state = useStreamingStore.getState();
      expect(state.activeStreams).toEqual({ conv2: 'req2' });
    });

    it('should be idempotent - stopping non-existent stream does not error', () => {
      expect(() => {
        useStreamingStore.getState().stopStream('nonexistent');
      }).not.toThrow();
    });
  });

  describe('appendToken', () => {
    it('should append token to liveContent for active stream', () => {
      useStreamingStore.getState().startStream('conv1', 'req1');
      useStreamingStore.getState().appendToken('conv1', 'hello', 'req1');
      useStreamingStore.getState().appendToken('conv1', ' world', 'req1');

      const state = useStreamingStore.getState();
      expect(state.liveContent.conv1?.content).toBe('hello world');
    });

    it('should initialize buffer if not exists', () => {
      useStreamingStore.getState().startStream('conv1', 'req1');
      useStreamingStore.getState().appendToken('conv1', 'first', 'req1');

      const state = useStreamingStore.getState();
      expect(state.liveContent.conv1).toEqual({ content: 'first' });
    });

    it('should silently ignore tokens for non-active streams', () => {
      // Don't start stream
      useStreamingStore.getState().appendToken('conv1', 'ignored', 'req1');

      const state = useStreamingStore.getState();
      expect(state.liveContent.conv1).toBeUndefined();
    });

    it('should ignore tokens after stream is stopped', () => {
      useStreamingStore.getState().startStream('conv1', 'req1');
      useStreamingStore.getState().appendToken('conv1', 'before', 'req1');
      useStreamingStore.getState().stopStream('conv1');
      useStreamingStore.getState().appendToken('conv1', 'after', 'req1');

      const state = useStreamingStore.getState();
      expect(state.liveContent.conv1?.content).toBe('before');
    });

    it('should ignore tokens from a stale requestId', () => {
      useStreamingStore.getState().startStream('conv1', 'req1');
      useStreamingStore.getState().appendToken('conv1', 'old', 'req1');
      // New stream replaces the old one
      useStreamingStore.getState().startStream('conv1', 'req2');
      // Token from the old requestId should be dropped
      useStreamingStore.getState().appendToken('conv1', 'stale', 'req1');
      // Token from the new requestId should be appended
      useStreamingStore.getState().appendToken('conv1', 'new', 'req2');

      const state = useStreamingStore.getState();
      expect(state.liveContent.conv1?.content).toBe('oldnew');
    });
  });

  describe('setPendingMetrics', () => {
    it('should set metrics for a conversation', () => {
      useStreamingStore.getState().startStream('conv1', 'req-metrics');
      useStreamingStore.getState().setPendingMetrics('conv1', 'req-metrics', {
        role: 'assistant',
        model: 'llama3',
      });

      const state = useStreamingStore.getState();
      expect(state.pendingMetrics.conv1).toEqual({
        role: 'assistant',
        model: 'llama3',
      });
    });

    it('should merge metrics for same conversation', () => {
      useStreamingStore.getState().startStream('conv1', 'req-merge');
      useStreamingStore.getState().setPendingMetrics('conv1', 'req-merge', { role: 'assistant' });
      useStreamingStore.getState().setPendingMetrics('conv1', 'req-merge', { model: 'llama3' });

      const state = useStreamingStore.getState();
      expect(state.pendingMetrics.conv1).toEqual({
        role: 'assistant',
        model: 'llama3',
      });
    });

    it('should allow multiple conversations to have metrics', () => {
      useStreamingStore.getState().startStream('conv1', 'req-a');
      useStreamingStore.getState().startStream('conv2', 'req-b');
      useStreamingStore.getState().setPendingMetrics('conv1', 'req-a', { role: 'assistant' });
      useStreamingStore.getState().setPendingMetrics('conv2', 'req-b', { role: 'user' });

      const state = useStreamingStore.getState();
      expect(state.pendingMetrics).toEqual({
        conv1: { role: 'assistant' },
        conv2: { role: 'user' },
      });
    });

    it('should ignore metrics from a stale requestId (F-10)', () => {
      // A retry replaced req1 with req2; late metrics tagged req1 belong to
      // the dead stream and must not land on the new one.
      useStreamingStore.getState().startStream('conv1', 'req1');
      useStreamingStore.getState().startStream('conv1', 'req2');
      useStreamingStore.getState().setPendingMetrics('conv1', 'req1', { evalCount: 5 });

      const state = useStreamingStore.getState();
      expect(state.pendingMetrics.conv1).toBeUndefined();
    });

    it('should ignore metrics when no stream is active for the conversation (F-10)', () => {
      useStreamingStore.getState().setPendingMetrics('conv1', 'req-ghost', { evalCount: 9 });

      const state = useStreamingStore.getState();
      expect(state.pendingMetrics.conv1).toBeUndefined();
    });
  });

  describe('flushToConversation', () => {
    it('should return content and metrics and clear them', () => {
      useStreamingStore.getState().startStream('conv1', 'req1');
      useStreamingStore.getState().appendToken('conv1', 'hello', 'req1');
      useStreamingStore.getState().appendToken('conv1', ' world', 'req1');
      useStreamingStore.getState().setPendingMetrics('conv1', 'req1', { role: 'assistant' });

      const result = useStreamingStore.getState().flushToConversation('conv1');

      expect(result).toEqual({
        content: 'hello world',
        metrics: { role: 'assistant' },
      });

      const state = useStreamingStore.getState();
      expect(state.liveContent.conv1).toBeUndefined();
      expect(state.pendingMetrics.conv1).toBeUndefined();
    });

    it('should return null if no buffer exists', () => {
      const result = useStreamingStore.getState().flushToConversation('conv1');
      expect(result).toBeNull();
    });

    it('should return null if already flushed (idempotency guard)', () => {
      useStreamingStore.getState().startStream('conv1', 'req1');
      useStreamingStore.getState().appendToken('conv1', 'test', 'req1');
      useStreamingStore.getState().flushToConversation('conv1');
      useStreamingStore.getState().markFlushed('conv1');

      const result = useStreamingStore.getState().flushToConversation('conv1');
      expect(result).toBeNull();
    });

    it('should flush late-arriving tokens even when already flushed (no token loss)', () => {
      // Reproduces: tokens arriving after the first flush
      // but before clearStream must be flushed, not silently dropped.
      useStreamingStore.getState().startStream('conv1', 'req1');
      useStreamingStore.getState().appendToken('conv1', 'part1', 'req1');
      useStreamingStore.getState().flushToConversation('conv1');
      useStreamingStore.getState().markFlushed('conv1');

      // Late tokens arrive (stream still in activeStreams, not yet cleared)
      useStreamingStore.getState().appendToken('conv1', 'part2', 'req1');
      useStreamingStore.getState().setPendingMetrics('conv1', 'req1', { evalCount: 5 });

      const result = useStreamingStore.getState().flushToConversation('conv1');
      expect(result).toEqual({
        content: 'part2',
        metrics: { evalCount: 5 },
      });

      // Buffer is now cleared
      const state = useStreamingStore.getState();
      expect(state.liveContent.conv1).toBeUndefined();
      expect(state.pendingMetrics.conv1).toBeUndefined();
    });

    it('should return empty string content when buffer is empty', () => {
      useStreamingStore.getState().startStream('conv1', 'req1');
      useStreamingStore.getState().setPendingMetrics('conv1', 'req1', { role: 'assistant' });

      const result = useStreamingStore.getState().flushToConversation('conv1');
      expect(result).toEqual({
        content: '',
        metrics: { role: 'assistant' },
      });
    });
  });

  describe('markFlushed', () => {
    it('should add conversation to flushedStreams set', () => {
      useStreamingStore.getState().markFlushed('conv1');

      const state = useStreamingStore.getState();
      expect(state.flushedStreams.has('conv1')).toBe(true);
    });

    it('should not remove other flushed conversations', () => {
      useStreamingStore.getState().markFlushed('conv1');
      useStreamingStore.getState().markFlushed('conv2');

      const state = useStreamingStore.getState();
      expect(state.flushedStreams.has('conv1')).toBe(true);
      expect(state.flushedStreams.has('conv2')).toBe(true);
    });

    it('should be idempotent - marking same conversation twice does not error', () => {
      useStreamingStore.getState().markFlushed('conv1');
      expect(() => {
        useStreamingStore.getState().markFlushed('conv1');
      }).not.toThrow();
    });
  });

  describe('clearStream', () => {
    it('should remove all stream-related data for a conversation', () => {
      useStreamingStore.getState().startStream('conv1', 'req1');
      useStreamingStore.getState().appendToken('conv1', 'test', 'req1');
      useStreamingStore.getState().setPendingMetrics('conv1', 'req1', { role: 'assistant' });
      useStreamingStore.getState().markFlushed('conv1');

      useStreamingStore.getState().clearStream('conv1');

      const state = useStreamingStore.getState();
      expect(state.liveContent.conv1).toBeUndefined();
      expect(state.pendingMetrics.conv1).toBeUndefined();
      expect(state.activeStreams.conv1).toBeUndefined();
      expect(state.flushedStreams.has('conv1')).toBe(false);
    });

    it('should not affect other conversations', () => {
      useStreamingStore.getState().startStream('conv1', 'req1');
      useStreamingStore.getState().startStream('conv2', 'req2');
      useStreamingStore.getState().appendToken('conv1', 'test1', 'req1');
      useStreamingStore.getState().appendToken('conv2', 'test2', 'req2');

      useStreamingStore.getState().clearStream('conv1');

      const state = useStreamingStore.getState();
      expect(state.liveContent.conv2?.content).toBe('test2');
      expect(state.activeStreams.conv2).toBe('req2');
    });

    it('should be idempotent - clearing non-existent stream does not error', () => {
      expect(() => {
        useStreamingStore.getState().clearStream('nonexistent');
      }).not.toThrow();
    });
  });

  describe('selectors', () => {
    describe('selectLiveContent', () => {
      it('should return content for conversation', () => {
        useStreamingStore.getState().startStream('conv1', 'req1');
        useStreamingStore.getState().appendToken('conv1', 'hello', 'req1');
        useStreamingStore.getState().appendToken('conv1', ' ', 'req1');
        useStreamingStore.getState().appendToken('conv1', 'world', 'req1');

        const result = selectLiveContent('conv1')(useStreamingStore.getState());
        expect(result).toBe('hello world');
      });

      it('should return null for conversation without content', () => {
        const result = selectLiveContent('conv1')(useStreamingStore.getState());
        expect(result).toBeNull();
      });
    });

    describe('selectIsLiveStreaming', () => {
      it('should return true for active stream', () => {
        useStreamingStore.getState().startStream('conv1', 'req1');

        const result = selectIsLiveStreaming('conv1')(useStreamingStore.getState());
        expect(result).toBe(true);
      });

      it('should return false for inactive stream', () => {
        const result = selectIsLiveStreaming('conv1')(useStreamingStore.getState());
        expect(result).toBe(false);
      });

      it('should return false after stream is stopped', () => {
        useStreamingStore.getState().startStream('conv1', 'req1');
        useStreamingStore.getState().stopStream('conv1');

        const result = selectIsLiveStreaming('conv1')(useStreamingStore.getState());
        expect(result).toBe(false);
      });
    });

    describe('selectActiveRequestId', () => {
      it('should return requestId for active stream', () => {
        useStreamingStore.getState().startStream('conv1', 'req123');

        const result = selectActiveRequestId('conv1')(useStreamingStore.getState());
        expect(result).toBe('req123');
      });

      it('should return null for non-existent stream', () => {
        const result = selectActiveRequestId('conv1')(useStreamingStore.getState());
        expect(result).toBeNull();
      });
    });
  });

  describe('integration scenarios', () => {
    it('should handle complete streaming lifecycle', () => {
      // Start stream
      useStreamingStore.getState().startStream('conv1', 'req1');
      expect(selectIsLiveStreaming('conv1')(useStreamingStore.getState())).toBe(true);

      // Append tokens
      useStreamingStore.getState().appendToken('conv1', 'chunk1', 'req1');
      useStreamingStore.getState().appendToken('conv1', 'chunk2', 'req1');
      useStreamingStore.getState().setPendingMetrics('conv1', 'req1', { role: 'assistant' });

      // Flush
      const result = useStreamingStore.getState().flushToConversation('conv1');
      expect(result?.content).toBe('chunk1chunk2');
      expect(result?.metrics).toEqual({ role: 'assistant' });

      // Mark flushed
      useStreamingStore.getState().markFlushed('conv1');

      // Second flush should return null (idempotency)
      const secondFlush = useStreamingStore.getState().flushToConversation('conv1');
      expect(secondFlush).toBeNull();

      // Clear stream
      useStreamingStore.getState().clearStream('conv1');
      expect(selectIsLiveStreaming('conv1')(useStreamingStore.getState())).toBe(false);
    });

    it('should handle appendToken after clearStream (zombie buffer prevention)', () => {
      useStreamingStore.getState().startStream('conv1', 'req1');
      useStreamingStore.getState().appendToken('conv1', 'before', 'req1');
      useStreamingStore.getState().clearStream('conv1');
      useStreamingStore.getState().appendToken('conv1', 'after', 'req1');

      const result = selectLiveContent('conv1')(useStreamingStore.getState());
      expect(result).toBeNull(); // 'after' should be ignored
    });
  });

  describe('flushedStreams Set behaviour', () => {
    it('should expose flushedStreams as Set<string> at runtime', () => {
      useStreamingStore.getState().markFlushed('conv1');
      const state = useStreamingStore.getState();

      expect(state.flushedStreams instanceof Set).toBe(true);
      expect(state.flushedStreams.has('conv1')).toBe(true);
    });

    it('should support Set operations (add, has, delete)', () => {
      useStreamingStore.getState().markFlushed('conv1');
      useStreamingStore.getState().markFlushed('conv2');

      const state = useStreamingStore.getState();
      expect(state.flushedStreams.has('conv1')).toBe(true);
      expect(state.flushedStreams.has('conv2')).toBe(true);
      expect(state.flushedStreams.has('conv3')).toBe(false);
      expect(state.flushedStreams.size).toBe(2);
    });

    it('should clear flushedStreams on clearAll', () => {
      useStreamingStore.getState().markFlushed('conv1');
      useStreamingStore.getState().clearAll();

      const state = useStreamingStore.getState();
      expect(state.flushedStreams.size).toBe(0);
    });
  });
});
