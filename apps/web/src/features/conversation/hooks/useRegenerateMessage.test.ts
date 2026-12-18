// Tests for the regenerate flow on assistant bubbles: regenerating re-sends
// the trailing turn's question and hands the trailing pair to the send
// pipeline for replacement. The helper mutates nothing itself — the removal
// is committed by ChatSendService after its admission checks (covered there).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { Message } from '@musaed/contracts';

// Constructor-arg implementation so the default survives the global per-test
// mock reset; the rest-parameter signature keeps the forwarding wrapper below
// type-safe.
const { mockDeleteMessage } = vi.hoisted(() => ({
  mockDeleteMessage: vi.fn(async (..._args: unknown[]) => undefined),
}));

vi.mock('@/lib/ipc', () => ({
  conversationApi: {
    deleteMessage: (...args: unknown[]) => mockDeleteMessage(...(args as [string, string])),
  },
  // The error-banner clearing emits a store-mutation trace via traceApi; the
  // real ui-store is used below, so the trace edge must be inert.
  // Constructor-arg implementation: the global per-test mock reset strips
  // chained stubs.
  traceApi: { append: vi.fn(async () => undefined) },
  // Outside Tauri the store persistence adapter falls back to localStorage;
  // mirror that so persist writes triggered by the store resets below stay
  // inert instead of touching the partially-mocked edge.
  checkIsTauri: () => false,
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { useRegenerateMessage } from './useRegenerateMessage';
import { useMessageStore } from '@/store/message-store';
import { useUIStore } from '@/store/ui-store';

const CONV_ID = 'conv-regen';

function userMessage(id: string, content: string, images?: string[]): Message {
  return { id, role: 'user', content, timestamp: 1, images };
}

function assistantMessage(id: string, content: string, extra?: Partial<Message>): Message {
  return {
    id,
    role: 'assistant',
    content,
    timestamp: 2,
    model: 'llama3',
    done: true,
    ...extra,
  };
}

function seedMessages(messages: Message[]): void {
  useMessageStore.getState().setMessages(CONV_ID, messages);
}

beforeEach(() => {
  vi.clearAllMocks();
  useMessageStore.setState({ messages: {} });
  useUIStore.setState({ errorMessage: 'stale error' });
});

describe('useRegenerateMessage', () => {
  it('re-sends the trailing user message with its images and the replaced pair ids', () => {
    const messages = [
      userMessage('u-1', 'first question'),
      assistantMessage('a-1', 'first answer'),
      userMessage('u-2', 'second question', ['data:image/png;base64,AAECAw==']),
      assistantMessage('a-2', 'second answer'),
    ];
    seedMessages(messages);

    const sendMessage = vi.fn().mockResolvedValue(true);
    const { result } = renderHook(() => useRegenerateMessage(CONV_ID, messages, sendMessage));

    act(() => {
      result.current.regenerateMessage('a-2');
    });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(
      'second question',
      ['data:image/png;base64,AAECAw=='],
      undefined,
      ['u-2', 'a-2']
    );
    // The helper mutates nothing: the store keeps every message until the
    // pipeline commits the replacement after its admission checks.
    expect(useMessageStore.getState().messages[CONV_ID]).toHaveLength(4);
    expect(mockDeleteMessage).not.toHaveBeenCalled();
  });

  // The regenerate affordance renders only on the last assistant bubble; a
  // call for an older message must be a no-op so an earlier turn is never
  // deleted or reordered.
  it('is a no-op when regenerating a reply that is not the last message', () => {
    const messages = [
      userMessage('u-1', 'first question'),
      assistantMessage('a-1', 'first answer'),
      userMessage('u-2', 'second question'),
      assistantMessage('a-2', 'second answer'),
    ];
    seedMessages(messages);

    const sendMessage = vi.fn().mockResolvedValue(true);
    const { result } = renderHook(() => useRegenerateMessage(CONV_ID, messages, sendMessage));

    act(() => {
      result.current.regenerateMessage('a-1');
    });

    expect(sendMessage).not.toHaveBeenCalled();
    expect(mockDeleteMessage).not.toHaveBeenCalled();
    expect(useMessageStore.getState().messages[CONV_ID]).toHaveLength(4);
  });

  it('clears a stale error banner before resending', () => {
    const messages = [
      userMessage('u-1', 'q'),
      assistantMessage('a-1', 'broken', {
        error: { code: 'STREAM_FAILED', message: 'boom' },
      }),
    ];
    seedMessages(messages);

    const { result } = renderHook(() =>
      useRegenerateMessage(CONV_ID, messages, vi.fn().mockResolvedValue(true))
    );

    act(() => {
      result.current.regenerateMessage('a-1');
    });

    expect(useUIStore.getState().errorMessage).toBeNull();
  });

  it('is a no-op when the assistant message does not exist', () => {
    const messages = [userMessage('u-1', 'q'), assistantMessage('a-1', 'a')];
    seedMessages(messages);

    const sendMessage = vi.fn().mockResolvedValue(true);
    const { result } = renderHook(() => useRegenerateMessage(CONV_ID, messages, sendMessage));

    act(() => {
      result.current.regenerateMessage('a-unknown');
    });

    expect(sendMessage).not.toHaveBeenCalled();
    expect(useMessageStore.getState().messages[CONV_ID]).toHaveLength(2);
  });

  it('is a no-op when no user message precedes the last assistant message', () => {
    const messages = [assistantMessage('a-1', 'orphan reply')];
    seedMessages(messages);

    const sendMessage = vi.fn().mockResolvedValue(true);
    const { result } = renderHook(() => useRegenerateMessage(CONV_ID, messages, sendMessage));

    act(() => {
      result.current.regenerateMessage('a-1');
    });

    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('is a no-op when there is no current conversation', () => {
    const messages = [userMessage('u-1', 'q'), assistantMessage('a-1', 'a')];
    seedMessages(messages);

    const sendMessage = vi.fn().mockResolvedValue(true);
    const { result } = renderHook(() => useRegenerateMessage(null, messages, sendMessage));

    act(() => {
      result.current.regenerateMessage('a-1');
    });

    expect(sendMessage).not.toHaveBeenCalled();
  });
});
