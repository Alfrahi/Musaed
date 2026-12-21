import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { clearMocks } from '@tauri-apps/api/mocks';
import { useGlobalShortcuts } from './useGlobalShortcuts';
import { pushModalLayer, popModalLayer } from '@/components/ui/modalLayers';
import { useUIStore } from '@/store/ui-store';
import { useConversationStore } from '@/store/conversation-store';
import { useStreamingStore } from '@/store/streaming-store';

// Mutable mock container: useConversationActions() returns this object so each
// test can drive createNewConversation independently without re-mocking. The
// container itself is captured by the hoisted vi.mock factory; spy methods are
// read at call-time as properties so the factory never sees an uninitialized
// binding (vitest hoists vi.mock above every top-level statement).
// Mirrors the real useConversationActions return surface exactly.
const mockActions = {
  createNewConversation: vi.fn(),
  deleteConversation: vi.fn(),
  updateConversationTitle: vi.fn(),
  clearAllConversations: vi.fn(),
};

// abortActiveStream is imported from @/store/coordination. Mock it as a spy so
// the Escape-to-stop contract can be asserted on call count, not on the
// streaming store's internal side effects (which would couple the test to the
// teardown internals). Wrapped in a container for the same hoisting reason as
// mockActions.
const coordinationMock = { abortActiveStream: vi.fn(), stopStream: vi.fn() };

vi.mock('@/features/conversation', async () => {
  const actual = await vi.importActual('@/features/conversation');
  return {
    ...(actual as object),
    useConversationActions: () => mockActions,
  };
});

vi.mock('@/store/coordination', () => ({
  abortActiveStream: (...args: unknown[]) => coordinationMock.abortActiveStream(...args),
  stopStream: (...args: unknown[]) => coordinationMock.stopStream(...args),
}));

// Mock settings store for the Cmd+B sidebar toggle handler.
const settingsState = {
  globalSettings: {
    sidebarCollapsed: false,
    language: 'en',
  },
  setGlobalSettings: vi.fn((next: typeof settingsState) => {
    settingsState.globalSettings = next.globalSettings ?? next;
  }),
};
vi.mock('@/store/settings-store', () => ({
  useSettingsStore: Object.assign(
    (selector?: (s: typeof settingsState) => unknown) => {
      if (typeof selector === 'function') return selector(settingsState);
      return settingsState;
    },
    { getState: () => settingsState }
  ),
}));

// Test harness: a tiny component that mounts the hook. The hook subscribes to
// a window keydown listener; rendering it inside a component lets us exercise
// the listener in a realistic React lifecycle.
const Harness = () => {
  useGlobalShortcuts();
  return null;
};

const dispatchEscape = () => {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
};

describe('useGlobalShortcuts', () => {
  beforeEach(() => {
    clearMocks();
    mockActions.createNewConversation.mockClear();
    coordinationMock.abortActiveStream.mockClear();
    coordinationMock.stopStream.mockClear();
    settingsState.setGlobalSettings.mockClear?.();

    // Default: no modal open, an active conversation, not streaming.
    useUIStore.setState({
      isHydrated: true,
      isStreaming: false,
      isInitialized: false,
      isOllamaConnected: false,
      errorMessage: null,
      activeModal: null,
      sidebarTab: 'chats',
      showAddProject: false,
      _pendingRehydrations: 0,
    });
    useConversationStore.setState({
      conversations: {},
      conversationIds: [],
      currentConversationId: 'conv-active',
      searchQuery: '',
    });
    useStreamingStore.setState({
      liveContent: {},
      pendingMetrics: {},
      activeStreams: {},
      flushedStreams: new Set<string>(),
    });
  });

  afterEach(() => {
    cleanup();
  });

  describe('Escape-to-stop contract', () => {
    it('(a) Escape while streaming and no modal open → abort helper called with the conversation', () => {
      useStreamingStore.setState({
        activeStreams: { 'conv-active': 'req-1' },
      });

      render(<Harness />);
      dispatchEscape();

      expect(coordinationMock.abortActiveStream).toHaveBeenCalledTimes(1);
      // The active conversation is passed so the helper aborts exactly that
      // stream (requestId read + backend abort + abort teardown).
      expect(coordinationMock.abortActiveStream).toHaveBeenCalledWith('conv-active');
    });

    it('(b) Escape while streaming and modal open → modal closes, abort helper not called', () => {
      useUIStore.setState({ activeModal: 'settings' });
      useStreamingStore.setState({
        activeStreams: { 'conv-active': 'req-1' },
      });

      render(<Harness />);
      dispatchEscape();

      expect(coordinationMock.abortActiveStream).not.toHaveBeenCalled();
      // Modal was closed
      expect(useUIStore.getState().activeModal).toBe(null);
    });

    it('(c) Escape while not streaming → no-op (abort helper not called, modals untouched)', () => {
      // No active stream, no modal — Escape should be a complete no-op.
      render(<Harness />);
      dispatchEscape();

      expect(coordinationMock.abortActiveStream).not.toHaveBeenCalled();
    });
  });

  describe('Escape routing edge cases', () => {
    it(' Escape with no active conversation → abort helper not called even if activeStreams has stale entries', () => {
      useConversationStore.setState({ currentConversationId: null });
      // Stale entry in activeStreams that does NOT match any current conversation
      useStreamingStore.setState({
        activeStreams: { 'stale-conv': 'req-2' },
      });

      render(<Harness />);
      dispatchEscape();

      expect(coordinationMock.abortActiveStream).not.toHaveBeenCalled();
    });

    it(' Escape with Info modal open → closes Info and does not stop streaming', () => {
      useUIStore.setState({ activeModal: 'info' });
      useStreamingStore.setState({
        activeStreams: { 'conv-active': 'req-1' },
      });

      render(<Harness />);
      dispatchEscape();

      expect(coordinationMock.abortActiveStream).not.toHaveBeenCalled();
      expect(useUIStore.getState().activeModal).toBe(null);
    });
  });

  describe('Escape arbitration with lower layers', () => {
    it('never stops the stream (or closes the modal) when a lower layer already consumed the press', () => {
      useUIStore.setState({ activeModal: 'settings' });
      useStreamingStore.setState({
        activeStreams: { 'conv-active': 'req-1' },
      });

      // A lower-layer handler — modal, inline editor, combobox — consumed the
      // press before the global handler sees it. Real key events are
      // cancelable; the shared dispatchEscape helper's synthetic event is not.
      const dispatchCancelableEscape = () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
      };
      const lowerLayer = (e: Event) => e.preventDefault();
      window.addEventListener('keydown', lowerLayer);
      try {
        render(<Harness />);
        dispatchCancelableEscape();

        expect(coordinationMock.abortActiveStream).not.toHaveBeenCalled();
        // The layer that consumed the press owns the close as well.
        expect(useUIStore.getState().activeModal).toBe('settings');
      } finally {
        window.removeEventListener('keydown', lowerLayer);
      }
    });

    it('never stops the stream while a modal layer is open even when the press bypasses its document listener', () => {
      useStreamingStore.setState({
        activeStreams: { 'conv-active': 'req-1' },
      });

      // Simulates a modal layer whose document-level listener is not in the
      // event path (e.g. a dispatch straight to window): the open layer still
      // owns Escape, so the stream must not be stopped.
      const token = pushModalLayer();
      try {
        render(<Harness />);
        dispatchEscape();

        expect(coordinationMock.abortActiveStream).not.toHaveBeenCalled();
        expect(useUIStore.getState().activeModal).toBe(null);
      } finally {
        popModalLayer(token);
      }
    });
  });

  describe('Cmd/Ctrl+B sidebar toggle', () => {
    const dispatchToggleSidebar = (metaKey = true) => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: metaKey, metaKey }));
    };

    beforeEach(() => {
      settingsState.globalSettings.sidebarCollapsed = false;
      settingsState.setGlobalSettings = vi.fn((next: typeof settingsState) => {
        settingsState.globalSettings = next.globalSettings ?? next;
      });
    });

    it('toggles sidebarCollapsed from false to true on Cmd+B', () => {
      render(<Harness />);
      dispatchToggleSidebar();

      expect(settingsState.setGlobalSettings).toHaveBeenCalledTimes(1);
      expect(settingsState.globalSettings.sidebarCollapsed).toBe(true);
    });

    it('toggles sidebarCollapsed from true to false on Cmd+B', () => {
      settingsState.globalSettings.sidebarCollapsed = true;
      render(<Harness />);
      dispatchToggleSidebar();

      expect(settingsState.globalSettings.sidebarCollapsed).toBe(false);
    });

    it('ignores B without Ctrl/Meta', () => {
      render(<Harness />);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b' }));

      expect(settingsState.setGlobalSettings).not.toHaveBeenCalled();
    });
  });

  describe('Cmd/Ctrl+N context-aware routing', () => {
    const dispatchNew = (metaKey = true) => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: metaKey, metaKey }));
    };

    it('creates a new conversation when sidebar tab is "chats"', () => {
      useUIStore.setState({ sidebarTab: 'chats' });
      render(<Harness />);
      dispatchNew();

      expect(mockActions.createNewConversation).toHaveBeenCalledTimes(1);
    });

    it('opens the Add Project dialog when sidebar tab is "projects"', () => {
      useUIStore.setState({ sidebarTab: 'projects', showAddProject: false });
      render(<Harness />);
      dispatchNew();

      expect(mockActions.createNewConversation).not.toHaveBeenCalled();
      expect(useUIStore.getState().showAddProject).toBe(true);
    });

    it('does not open Add Project dialog when sidebar tab is "chats"', () => {
      useUIStore.setState({ sidebarTab: 'chats', showAddProject: false });
      render(<Harness />);
      dispatchNew();

      expect(useUIStore.getState().showAddProject).toBe(false);
    });
  });

  describe('OS key-repeat guard', () => {
    // Holding a shortcut makes the OS fire a burst of keydown events with
    // repeat: true after the initial press. Every branch in this handler is a
    // single-shot action, so a repeat event must never fire it — only the
    // first (non-repeat) press does.
    const pressChord = (key: string, repeat = false) =>
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key, ctrlKey: true, metaKey: true, repeat })
      );

    type RepeatCase = {
      label: string;
      setup?: () => void;
      press: (repeat: boolean) => void;
      actionFired: () => boolean;
    };

    const repeatCases: RepeatCase[] = [
      {
        label: 'Cmd/Ctrl+N (new conversation)',
        press: (repeat) => pressChord('n', repeat),
        actionFired: () => mockActions.createNewConversation.mock.calls.length > 0,
      },
      {
        label: 'Cmd/Ctrl+N (Add Project dialog)',
        setup: () => useUIStore.setState({ sidebarTab: 'projects' }),
        press: (repeat) => pressChord('n', repeat),
        actionFired: () => useUIStore.getState().showAddProject,
      },
      {
        label: 'Cmd/Ctrl+B (sidebar toggle)',
        press: (repeat) => pressChord('b', repeat),
        actionFired: () => settingsState.setGlobalSettings.mock.calls.length > 0,
      },
      {
        label: 'Cmd/Ctrl+, (settings modal)',
        press: (repeat) => pressChord(',', repeat),
        actionFired: () => useUIStore.getState().activeModal === 'settings',
      },
      {
        label: 'Cmd/Ctrl+L (library modal)',
        press: (repeat) => pressChord('l', repeat),
        actionFired: () => useUIStore.getState().activeModal === 'library',
      },
      {
        label: 'Cmd/Ctrl+/ (shortcuts modal)',
        press: (repeat) => pressChord('/', repeat),
        actionFired: () => useUIStore.getState().activeModal === 'cheatsheet',
      },
      {
        label: 'Cmd/Ctrl+K (command palette)',
        press: (repeat) => pressChord('k', repeat),
        actionFired: () => useUIStore.getState().activeModal === 'commandPalette',
      },
      {
        label: 'Cmd/Ctrl+F (search modal)',
        press: (repeat) => pressChord('f', repeat),
        actionFired: () => useUIStore.getState().activeModal === 'search',
      },
    ];

    it.each(repeatCases)('$label performs nothing when the keydown is an OS key-repeat', (c) => {
      c.setup?.();
      render(<Harness />);
      c.press(true);

      expect(c.actionFired()).toBe(false);
    });

    it.each([
      { label: 'Cmd/Ctrl+,', key: ',', modal: 'settings' },
      { label: 'Cmd/Ctrl+L', key: 'l', modal: 'library' },
      { label: 'Cmd/Ctrl+/', key: '/', modal: 'cheatsheet' },
      { label: 'Cmd/Ctrl+K', key: 'k', modal: 'commandPalette' },
      { label: 'Cmd/Ctrl+F', key: 'f', modal: 'search' },
    ])('$label still opens its modal on the initial (non-repeat) press', ({ key, modal }) => {
      render(<Harness />);
      pressChord(key);

      expect(useUIStore.getState().activeModal).toBe(modal);
    });

    it('never stops the stream for an OS key-repeat of Escape', () => {
      useStreamingStore.setState({
        activeStreams: { 'conv-active': 'req-1' },
      });
      render(<Harness />);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat: true }));

      expect(coordinationMock.abortActiveStream).not.toHaveBeenCalled();
    });
  });
});
