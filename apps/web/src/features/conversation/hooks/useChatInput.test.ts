// Regression test for the reactivity bug where useChatInput read
// `isStreaming`, `selectedModel`, `currentConversationId`, and `enterToSend`
// via non-reactive `getState()` snapshots, so InputArea's Stop/Send button
// and shortcut label stayed stale across streaming-state transitions.
//
// This test exercises the REAL useChatInput hook (not an auto-mock) so the
// reactive store subscriptions are genuinely verified.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { KeyboardEvent } from 'react';
import { renderHook, act } from '@/tests/support/setup';
import { mockAllDependencies } from '@/tests/support/mocks';
import { mockStores } from '@/tests/support/mocks';

// Stable send-pipeline double so tests can assert whether a send was
// attempted through the hook's keyboard/button routes. Resolves true by
// default (send started → the hook consumes the typed input), matching the
// ChatSendService boolean contract. The default is a constructor-arg
// implementation so it survives the global per-test mock reset.
const chatSendMock = vi.hoisted(() => ({
  sendMessage: vi.fn(async () => true),
  editAndResend: vi.fn(),
}));

const mockToastError = vi.hoisted(() => vi.fn());

// Stable attachment-manager double: useChatInput's reset effect depends on
// `clearAttachments`, so per-render fn identities would clear the input on
// every rerender — unlike the production hook, whose callbacks are stable.
const attachmentManagerMock = vi.hoisted(() => ({
  images: [] as string[],
  files: [] as unknown[],
  handleTauriImageUpload: vi.fn(),
  handleTauriFileUpload: vi.fn(),
  handleDroppedFiles: vi.fn(),
  removeImage: vi.fn(),
  removeFile: vi.fn(),
  clearAttachments: vi.fn(),
}));

// useAttachmentManager and useChatSend are sibling hooks. Mock them so the
// hook under test is isolated to its OWN reactive-store wiring.
vi.mock('./useAttachmentManager', () => ({
  useAttachmentManager: () => attachmentManagerMock,
}));

vi.mock('./useChatSend', () => ({
  useChatSend: () => chatSendMock,
}));

vi.mock('@/lib/i18n', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    formatNumber: (n: number) => String(n),
    formatDate: (d: number | Date) => String(d),
    isRtl: false,
    formatFileSize: (b: number) => `${b} B`,
  }),
}));

vi.mock('react-hot-toast', () => ({ default: { error: mockToastError } }));

import { useChatInput } from './useChatInput';
import { ALREADY_STREAMING_TOAST_ID } from '../services/streaming-guard';

beforeEach(() => {
  mockAllDependencies();
  vi.clearAllMocks();
  // Reset the shared streaming-store mock state to a clean baseline
  // (no active streams) before every test. The hook under test subscribes
  // to this slice; mutating it must trigger re-render.
  mockStores.streamingStore.activeStreams = {};
  // Reset settings + model + conversation defaults.
  mockStores.modelStore.selectedModel = 'llama3';
  mockStores.conversationStore.currentConversationId = 'conv1';
  mockStores.settingsStore.globalSettings.enterToSend = true;
});

describe('useChatInput (reactivity)', () => {
  it('reflects isStreaming changes when the streaming store starts/stops', () => {
    const { result, rerender } = renderHook(() => useChatInput());

    expect(result.current.isStreaming).toBe(false);

    // Start streaming on the current conversation.
    act(() => {
      mockStores.streamingStore.activeStreams['conv1'] = 'req-1';
    });
    rerender();
    expect(result.current.isStreaming).toBe(true);

    // Stop streaming.
    act(() => {
      delete mockStores.streamingStore.activeStreams['conv1'];
    });
    rerender();
    expect(result.current.isStreaming).toBe(false);
  });

  it('reflects selectedModel changes from the model store', () => {
    const { result, rerender } = renderHook(() => useChatInput());

    expect(result.current.selectedModel).toBe('llama3');

    act(() => {
      mockStores.modelStore.selectedModel = 'mistral';
    });
    rerender();
    expect(result.current.selectedModel).toBe('mistral');
  });

  it('reflects currentConversationId changes from the conversation store', () => {
    const { result, rerender } = renderHook(() => useChatInput());

    expect(result.current.currentConversationId).toBe('conv1');

    act(() => {
      mockStores.conversationStore.currentConversationId = 'conv-other';
    });
    rerender();
    expect(result.current.currentConversationId).toBe('conv-other');
  });

  it('reflects enterToSend changes from the settings store', () => {
    const { result, rerender } = renderHook(() => useChatInput());

    expect(result.current.enterToSend).toBe(true);

    act(() => {
      mockStores.settingsStore.globalSettings.enterToSend = false;
    });
    rerender();
    expect(result.current.enterToSend).toBe(false);
  });

  it('reports isStreaming=false when currentConversationId is null', () => {
    mockStores.conversationStore.currentConversationId = null as unknown as string;
    const { result } = renderHook(() => useChatInput());

    expect(result.current.currentConversationId).toBeNull();
    expect(result.current.isStreaming).toBe(false);
  });

  it('reports isStreaming per-conversation (only the active conv shows streaming)', () => {
    mockStores.conversationStore.currentConversationId = 'convA';
    const { result, rerender } = renderHook(() => useChatInput());

    // A different conversation is streaming — must NOT flip our isStreaming.
    act(() => {
      mockStores.streamingStore.activeStreams['convB'] = 'req-other';
    });
    rerender();
    expect(result.current.isStreaming).toBe(false);

    // Our conversation starts streaming — must flip.
    act(() => {
      mockStores.streamingStore.activeStreams['convA'] = 'req-a';
    });
    rerender();
    expect(result.current.isStreaming).toBe(true);
  });
});

describe('useChatInput send gating while streaming', () => {
  function enterEvent(
    overrides?: Partial<{ shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }>
  ) {
    return {
      key: 'Enter',
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      preventDefault: vi.fn(),
      ...overrides,
    } as unknown as KeyboardEvent;
  }

  it('does not send via plain Enter while the conversation is already streaming', async () => {
    mockStores.streamingStore.activeStreams = { conv1: 'req-active' };
    const { result } = renderHook(() => useChatInput());

    act(() => {
      result.current.setInput('hello');
    });

    const event = enterEvent();
    await act(async () => {
      result.current.handleKeyDown(event);
    });

    // Enter is still consumed (no newline inserted), but no second send
    // starts and the typed input is preserved for after the stream ends.
    expect(event.preventDefault).toHaveBeenCalled();
    expect(chatSendMock.sendMessage).not.toHaveBeenCalled();
    expect(result.current.input).toBe('hello');

    // The same deduped feedback the send service shows its direct callers.
    expect(mockToastError).toHaveBeenCalledWith('chat.alreadyStreaming', {
      id: ALREADY_STREAMING_TOAST_ID,
    });
  });

  it('does not send via Cmd+Enter while the conversation is already streaming', async () => {
    mockStores.settingsStore.globalSettings.enterToSend = false;
    mockStores.streamingStore.activeStreams = { conv1: 'req-active' };
    const { result } = renderHook(() => useChatInput());

    act(() => {
      result.current.setInput('hello');
    });

    const event = enterEvent({ metaKey: true });
    await act(async () => {
      result.current.handleKeyDown(event);
    });

    expect(event.preventDefault).toHaveBeenCalled();
    expect(chatSendMock.sendMessage).not.toHaveBeenCalled();
    expect(result.current.input).toBe('hello');
    expect(mockToastError).toHaveBeenCalledWith('chat.alreadyStreaming', {
      id: ALREADY_STREAMING_TOAST_ID,
    });
  });

  it('sends via the onSend route while a DIFFERENT conversation is streaming', async () => {
    // The guard is per conversation: a stream on convB must not block conv1.
    mockStores.streamingStore.activeStreams = { convB: 'req-other' };
    const { result } = renderHook(() => useChatInput());

    act(() => {
      result.current.setInput('hello');
    });

    await act(async () => {
      result.current.handleKeyDown(enterEvent());
    });

    expect(chatSendMock.sendMessage).toHaveBeenCalledWith('hello', [], []);
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('does not send via the onSend route while the conversation is already streaming', async () => {
    mockStores.streamingStore.activeStreams = { conv1: 'req-active' };
    const { result } = renderHook(() => useChatInput());

    act(() => {
      result.current.setInput('hello');
    });

    await act(async () => {
      await result.current.onSend();
    });

    // The form-submit route shares the same fast path and feedback.
    expect(chatSendMock.sendMessage).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith('chat.alreadyStreaming', {
      id: ALREADY_STREAMING_TOAST_ID,
    });
    expect(result.current.input).toBe('hello');
  });

  it('still sends via plain Enter when no stream is active for the conversation', async () => {
    mockStores.streamingStore.activeStreams = {};
    const { result } = renderHook(() => useChatInput());

    act(() => {
      result.current.setInput('hello');
    });

    await act(async () => {
      result.current.handleKeyDown(enterEvent());
    });

    expect(chatSendMock.sendMessage).toHaveBeenCalledWith('hello', [], []);
    // The send started, so the typed input is consumed.
    expect(result.current.input).toBe('');
  });

  it('ignores Shift+Enter for sending (multi-line input)', async () => {
    mockStores.streamingStore.activeStreams = {};
    const { result } = renderHook(() => useChatInput());

    act(() => {
      result.current.setInput('hello');
    });

    const event = enterEvent({ shiftKey: true });
    await act(async () => {
      result.current.handleKeyDown(event);
    });

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(chatSendMock.sendMessage).not.toHaveBeenCalled();
  });
});
