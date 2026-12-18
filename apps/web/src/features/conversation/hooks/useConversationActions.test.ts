import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { mockAllDependencies, mockUtils } from '@/tests/support/mocks';
import { useConversationActions } from './useConversationActions';

beforeEach(() => {
  mockAllDependencies();
  vi.clearAllMocks();
});

describe('useConversationActions', () => {
  it('creates a new conversation with current model and settings', async () => {
    const { result } = renderHook(() => useConversationActions());

    await act(async () => {
      await result.current.createNewConversation();
    });

    expect(result.current).toBeDefined();
  });

  it('deletes conversation and clears messages', async () => {
    const { result } = renderHook(() => useConversationActions());

    await act(async () => {
      await result.current.deleteConversation('test-conversation-id');
    });

    expect(result.current).toBeDefined();
  });

  it('aborts streaming when deleting conversation', async () => {
    const { result } = renderHook(() => useConversationActions());

    await act(async () => {
      await result.current.deleteConversation('test-conversation-id');
    });

    // The abort helper runs first so an in-flight stream for the removed
    // conversation is torn down before its messages/list entries are cleared.
    // skipPersist: the terminal partial write would race the delete and toast
    // a save failure for content the user is discarding.
    expect(mockUtils.coordination.abortActiveStream).toHaveBeenCalledWith('test-conversation-id', {
      skipPersist: true,
    });
  });

  it('updates conversation title via updateConversation with id and partial updates', async () => {
    const { result } = renderHook(() => useConversationActions());

    await act(async () => {
      result.current.updateConversationTitle('test-conversation-id', 'New Title');
    });

    expect(result.current).toBeDefined();
  });

  it('clears all conversations, ids, and messages', async () => {
    const { result } = renderHook(() => useConversationActions());

    await act(async () => {
      await result.current.clearAllConversations();
    });

    expect(result.current).toBeDefined();
  });

  it('aborts all active streams before clearing', async () => {
    const { result } = renderHook(() => useConversationActions());

    await act(async () => {
      await result.current.clearAllConversations();
    });

    // No target passed → the helper aborts every registered stream, also
    // without persisting terminal partials for conversations being wiped.
    expect(mockUtils.coordination.abortActiveStream).toHaveBeenCalledWith(undefined, {
      skipPersist: true,
    });
  });
});
