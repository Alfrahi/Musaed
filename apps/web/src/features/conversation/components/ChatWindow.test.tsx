import { render, screen } from '@testing-library/react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { clearMocks } from '@tauri-apps/api/mocks';
import ChatWindow from './ChatWindow';
import { useUIStore } from '@/store/ui-store';
import { useConversationStore } from '@/store/conversation-store';
import { useMessageStore } from '@/store/message-store';
import { useStreamingStore } from '@/store/streaming-store';
import { useSettingsStore } from '@/store/settings-store';
import { useModelStore } from '@/store/model-store';
import { conversationApi } from '@/lib/ipc';
import { DEFAULT_SETTINGS } from '@musaed/contracts';

vi.mock('@/lib/i18n', async () => {
  const actual = await vi.importActual('@/lib/i18n');
  return {
    ...(actual as object),
    useTranslation: () => ({
      t: (key: string) => key,
      formatNumber: (num: number) => num.toString(),
      formatDate: (date: number | Date) => String(date),
      isRtl: false,
      formatFileSize: (bytes: number) => `${bytes} B`,
    }),
  };
});

// Mock next/dynamic to return components synchronously
vi.mock('next/dynamic', () => ({
  default: (importFn: () => Promise<any>) => {
    let Component: any = null;
    importFn().then((mod) => {
      Component = mod.default;
    });
    return (props: any) => {
      if (Component) return <Component {...props} />;
      return null;
    };
  },
}));

vi.mock('./MarkdownRenderer', () => ({
  default: ({ content }: { content: string }) => <div>{content}</div>,
}));

// Shared mock for sendMessage to allow assertion
const mockSendMessage = vi.fn();
vi.mock('../hooks/useChatSend', () => ({
  useChatSend: () => ({
    sendMessage: mockSendMessage,
  }),
}));

vi.mock('react-virtuoso', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    Virtuoso: forwardRef(({ data, itemContent }: any, ref) => {
      useImperativeHandle(
        ref,
        () => ({
          scrollToIndex: vi.fn(),
        }),
        []
      );
      if (!data || data.length === 0) {
        return null;
      }
      return (
        <div data-testid="virtuoso-list">
          {data.map((item: any, i: number) => (
            <div key={i} data-testid={`message-${i}`}>
              {itemContent(i, item)}
            </div>
          ))}
        </div>
      );
    }),
  };
});

describe('ChatWindow', () => {
  beforeEach(() => {
    clearMocks();

    useConversationStore.setState({
      currentConversationId: null,
      conversations: {},
      conversationIds: [],
      searchQuery: '',
    });
    useMessageStore.setState({ messages: {} });
    useUIStore.setState({ isHydrated: true, isOllamaConnected: true });
    useModelStore.setState({
      models: [{ name: 'llama3.2', size: 2000000000 }],
      selectedModel: 'llama3.2',
    });
    useSettingsStore.setState({
      globalSettings: {
        temperature: 0.7,
        topK: 40,
        topP: 0.9,
        numPredict: 2048,
        numCtx: 4096,
        stop: [],
        systemPrompt: '',
        ollamaUrl: 'http://localhost:11434',
        language: 'en',
        theme: 'light',
        hasDetectedLanguage: false,
        enterToSend: true,
        chatRetentionDays: 0,
        enableLatex: false,
        enableMermaid: true,
        density: 1.0,
        sidebarWidth: 260,
        sidebarCollapsed: false,
        closeToTray: true,
        showTokenIndicator: true,
      },
    });
  });

  describe('Loading state', () => {
    it('renders skeleton when not hydrated', () => {
      useUIStore.setState({ isHydrated: false });
      useConversationStore.setState({ currentConversationId: 'test-id' });

      render(<ChatWindow />);

      // Check for skeleton loader pattern (animate-pulse class)
      expect(screen.getByTestId('skeleton-loader')).toBeInTheDocument();
    });
  });

  describe('Empty state', () => {
    it('renders empty state when no conversation is selected', () => {
      useUIStore.setState({ isHydrated: true });
      useConversationStore.setState({ currentConversationId: null });

      render(<ChatWindow />);

      expect(screen.getByText('chat.welcome')).toBeInTheDocument();
    });
  });

  describe('Message rendering', () => {
    it('renders messages when conversation is selected', () => {
      useUIStore.setState({ isHydrated: true });
      useConversationStore.setState({
        currentConversationId: 'test-id',
        conversations: {
          'test-id': {
            id: 'test-id',
            title: 'Test Chat',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            model: 'llama3.2',
            settings: DEFAULT_SETTINGS,
          },
        },
      });
      useMessageStore.setState({
        messages: {
          'test-id': [
            {
              id: 'msg-1',
              role: 'user',
              content: 'Hello',
              timestamp: Date.now(),
            },
            {
              id: 'msg-2',
              role: 'assistant',
              content: 'Hi there!',
              timestamp: Date.now(),
            },
          ],
        },
      });

      render(<ChatWindow />);

      // Check for message content using regex (content may be nested in child elements)
      expect(screen.getByText(/Hello/)).toBeInTheDocument();
      expect(screen.getByText(/Hi there!/)).toBeInTheDocument();
    });

    it('renders user and assistant labels correctly', () => {
      useUIStore.setState({ isHydrated: true });
      useConversationStore.setState({
        currentConversationId: 'test-id',
        conversations: {
          'test-id': {
            id: 'test-id',
            title: 'Test Chat',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            model: 'llama3.2',
            settings: DEFAULT_SETTINGS,
          },
        },
      });
      useMessageStore.setState({
        messages: {
          'test-id': [
            {
              id: 'msg-1',
              role: 'user',
              content: 'User message',
              timestamp: Date.now(),
            },
          ],
        },
      });

      render(<ChatWindow />);

      // Check for role label (may be nested with other classes/text)
      expect(screen.getByText((content) => content.includes('user'))).toBeInTheDocument();
    });
  });

  describe('Error handling', () => {
    // Retrying after an error REPLACES the failed turn: the previous
    // user+assistant pair is removed from the conversation and the backend
    // before the question is re-sent, instead of accumulating a duplicate.
    it('renders error fallback when a message has an error and retry replaces the failed turn', async () => {
      useUIStore.setState({ isHydrated: true });
      useConversationStore.setState({
        currentConversationId: 'test-id',
        conversations: {
          'test-id': {
            id: 'test-id',
            title: 'Error Test',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            model: 'llama3.2',
            settings: DEFAULT_SETTINGS,
          },
        },
      });
      useMessageStore.setState({
        messages: {
          'test-id': [
            {
              id: 'msg-1',
              role: 'user',
              content: 'User query',
              timestamp: Date.now(),
            },
            {
              id: 'msg-2',
              role: 'assistant',
              content: 'Failed response',
              timestamp: Date.now(),
              error: { code: 'STREAM_ERR', message: 'Stream failed' },
            },
          ],
        },
      });

      const deleteSpy = vi.spyOn(conversationApi, 'deleteMessage').mockResolvedValue(undefined);
      const { sendMessage } = (await import('../hooks/useChatSend')).useChatSend();
      render(<ChatWindow />);

      // Error description should be displayed
      expect(screen.getByText('Stream failed')).toBeInTheDocument();
      // Retry button should be present and re-send the last user content,
      // handing the failed turn's pair to the send pipeline for replacement.
      const retryBtn = screen.getByText('fallback.retry');
      expect(retryBtn).toBeInTheDocument();
      retryBtn.click();
      expect(sendMessage).toHaveBeenCalledWith('User query', [], undefined, ['msg-1', 'msg-2']);

      // The UI layer mutates nothing itself: the store keeps every message and
      // the backend delete is the pipeline's job (asserted there).
      expect(useMessageStore.getState().messages['test-id']).toHaveLength(2);
      expect(deleteSpy).not.toHaveBeenCalled();
      deleteSpy.mockRestore();
    });

    // Continue on a stopped reply behaves like retry: the stopped turn's
    // pair is replaced, not duplicated.
    it('continuing a stopped reply replaces the stopped turn', async () => {
      useUIStore.setState({ isHydrated: true });
      useConversationStore.setState({
        currentConversationId: 'test-id',
        conversations: {
          'test-id': {
            id: 'test-id',
            title: 'Stopped Test',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            model: 'llama3.2',
            settings: DEFAULT_SETTINGS,
          },
        },
      });
      useMessageStore.setState({
        messages: {
          'test-id': [
            {
              id: 'msg-1',
              role: 'user',
              content: 'Stopped query',
              timestamp: Date.now(),
            },
            {
              id: 'msg-2',
              role: 'assistant',
              content: 'Partial answer',
              timestamp: Date.now(),
              stopped: true,
              done: true,
            },
          ],
        },
      });

      const deleteSpy = vi.spyOn(conversationApi, 'deleteMessage').mockResolvedValue(undefined);
      const { sendMessage } = (await import('../hooks/useChatSend')).useChatSend();
      render(<ChatWindow />);

      const continueBtn = screen.getByText('chat.continue');
      expect(continueBtn).toBeInTheDocument();
      continueBtn.click();
      expect(sendMessage).toHaveBeenCalledWith('Stopped query', [], undefined, ['msg-1', 'msg-2']);

      // The UI layer mutates nothing itself (see the retry test above).
      expect(useMessageStore.getState().messages['test-id']).toHaveLength(2);
      expect(deleteSpy).not.toHaveBeenCalled();
      deleteSpy.mockRestore();
    });

    // The retry affordance replaces the trailing turn, so it must not surface
    // for an error on an earlier turn: old errors stay on their messages after
    // newer turns succeed, and retrying one would replace the newer
    // (successful) turn instead of the failed one.
    it('does not offer retry for an error on an earlier, superseded turn', async () => {
      useUIStore.setState({ isHydrated: true });
      useConversationStore.setState({
        currentConversationId: 'test-id',
        conversations: {
          'test-id': {
            id: 'test-id',
            title: 'Stale Error Test',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            model: 'llama3.2',
            settings: DEFAULT_SETTINGS,
          },
        },
      });
      useMessageStore.setState({
        messages: {
          'test-id': [
            {
              id: 'msg-1',
              role: 'user',
              content: 'First query',
              timestamp: Date.now(),
            },
            {
              id: 'msg-2',
              role: 'assistant',
              content: 'Old failure',
              timestamp: Date.now(),
              error: { code: 'STREAM_ERR', message: 'Old failure' },
            },
            {
              id: 'msg-3',
              role: 'user',
              content: 'Second query',
              timestamp: Date.now(),
            },
            {
              id: 'msg-4',
              role: 'assistant',
              content: 'Fresh answer',
              timestamp: Date.now(),
            },
          ],
        },
      });

      render(<ChatWindow />);

      expect(screen.queryByText('fallback.retry')).not.toBeInTheDocument();
    });

    // Continue/regenerate replace the trailing turn, so both affordances are
    // offered only on the last assistant bubble — an earlier turn can never be
    // targeted, deleted, or reordered by them.
    it('offers continue and regenerate only on the last assistant bubble', async () => {
      useUIStore.setState({ isHydrated: true });
      useConversationStore.setState({
        currentConversationId: 'test-id',
        conversations: {
          'test-id': {
            id: 'test-id',
            title: 'Affordance Test',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            model: 'llama3.2',
            settings: DEFAULT_SETTINGS,
          },
        },
      });
      useMessageStore.setState({
        messages: {
          'test-id': [
            {
              id: 'msg-1',
              role: 'user',
              content: 'First query',
              timestamp: Date.now(),
            },
            {
              id: 'msg-2',
              role: 'assistant',
              content: 'First answer',
              timestamp: Date.now(),
              stopped: true,
              done: true,
            },
            {
              id: 'msg-3',
              role: 'user',
              content: 'Second query',
              timestamp: Date.now(),
            },
            {
              id: 'msg-4',
              role: 'assistant',
              content: 'Second answer',
              timestamp: Date.now(),
            },
          ],
        },
      });

      render(<ChatWindow />);

      // The first reply is stopped, but it is not the trailing turn: no
      // continue affordance may render for it.
      expect(screen.queryByText('chat.continue')).not.toBeInTheDocument();
      // Regenerate renders for the trailing reply only.
      expect(screen.getAllByRole('button', { name: 'chat.regenerate' })).toHaveLength(1);
    });
  });

  describe('Streaming state', () => {
    it('appends live content to last message during streaming', () => {
      useUIStore.setState({ isHydrated: true });
      useConversationStore.setState({
        currentConversationId: 'test-id',
        conversations: {
          'test-id': {
            id: 'test-id',
            title: 'Test Chat',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            model: 'llama3.2',
            settings: DEFAULT_SETTINGS,
          },
        },
      });
      useMessageStore.setState({
        messages: {
          'test-id': [
            {
              id: 'msg-1',
              role: 'assistant',
              content: 'Initial response',
              timestamp: Date.now(),
            },
          ],
        },
      });
      useStreamingStore.setState({
        activeStreams: {
          'test-id': 'req-123',
        },
      });

      render(<ChatWindow />);

      // Check for streaming content (may be nested in child elements)
      expect(screen.getByText(/Initial response/)).toBeInTheDocument();
    });
  });
});
