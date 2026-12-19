// Integration test: Escape-key arbitration across modal layers and the
// global stream-stop handler.
//
// Drives the REAL ModalLayout, InlineEditor, useGlobalShortcuts hook,
// streaming store, ui-store, and coordination module — mocking the IPC edge
// (backend abort), the animation primitive, the conversation-actions barrel
// (unused by Escape routing; keeps the feature's component tree out of this
// suite's module graph), and pure side effects (persistence, toast, logger,
// i18n).
//
// The contract being pinned: exactly one layer consumes each Escape
// keypress. The topmost open modal layer (ui-store-tracked or local-state)
// closes only itself; the active generation is stopped only once no modal
// layer is open anywhere. Closing a modal must never simultaneously abort a
// stream, and stacked layers must drain one per press before Escape reaches
// the stream-stop path.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { useState } from 'react';

vi.mock('@/lib/ipc', () => ({
  // Outside Tauri (jsdom) the persisted stores fall back to localStorage;
  // mirror that so store resets below stay inert.
  checkIsTauri: () => false,
  listen: vi.fn(() => Promise.resolve(() => {})),
  chatApi: { abort: vi.fn(() => Promise.resolve()) },
}));

vi.mock('@/lib/message-persistence', () => ({
  persistMessage: vi.fn().mockResolvedValue({ success: true, retries: 0 }),
}));

vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

vi.mock('@/lib/i18n', () => ({
  translate: vi.fn((key: string) => key),
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

// The shortcuts hook reads the conversation actions only for Cmd/Ctrl+N;
// a stub keeps the real feature barrel (and its component tree) out of this
// suite's module graph.
vi.mock('@/features/conversation', () => ({
  useConversationActions: () => ({
    createNewConversation: vi.fn(),
    deleteConversation: vi.fn(),
    updateConversationTitle: vi.fn(),
    clearAllConversations: vi.fn(),
  }),
}));

// ModalLayout animates via framer-motion; pin it to plain elements so the
// suite exercises arbitration, not animation internals.
vi.mock('framer-motion', () => ({
  motion: { div: 'div' },
  useReducedMotion: () => false,
}));

// Real modules under test — imported AFTER the mocks.
import ModalLayout from '@/components/ui/ModalLayout';
import { hasOpenModalLayers } from '@/components/ui/modalLayers';
import { InlineEditor } from '@/features/conversation/components/message/InlineEditor';
import { useGlobalShortcuts } from '@/hooks/useGlobalShortcuts';
import { coordinateStartStream } from '@/store/coordination';
import { chatApi } from '@/lib/ipc';
import { useConversationStore } from '@/store/conversation-store';
import { useSettingsStore } from '@/store/settings-store';
import { useStreamingStore } from '@/store/streaming-store';
import { useUIStore } from '@/store/ui-store';
import { DEFAULT_SETTINGS } from '@musaed/contracts';

const CONV = 'conv-esc';
const REQUEST = 'req-esc';

/** Shortcuts hook + a local-state modal (the lightbox/source-viewer pattern:
 *  open state the ui-store never sees). */
const LocalStateModalHost = () => {
  useGlobalShortcuts();
  const [open, setOpen] = useState(true);
  return (
    <ModalLayout isOpen={open} onClose={() => setOpen(false)}>
      <button>modal-inner</button>
    </ModalLayout>
  );
};

/** Shortcuts hook + a ModalLayout wired to the ui-store's activeModal
 *  (the SettingsModal/SearchModal wiring pattern). */
const StoreModalHost = () => {
  useGlobalShortcuts();
  const activeModal = useUIStore((s) => s.activeModal);
  const closeModal = useUIStore((s) => s.closeModal);
  return (
    <ModalLayout isOpen={activeModal === 'settings'} onClose={closeModal}>
      <button>store-modal-inner</button>
    </ModalLayout>
  );
};

/** Two stacked modal layers mounted bottom-first, each owning its open state. */
const StackedModalHost = () => {
  useGlobalShortcuts();
  const [bottomOpen, setBottomOpen] = useState(true);
  const [topOpen, setTopOpen] = useState(true);
  return (
    <>
      <ModalLayout isOpen={bottomOpen} onClose={() => setBottomOpen(false)}>
        <button>bottom-inner</button>
      </ModalLayout>
      <ModalLayout isOpen={topOpen} onClose={() => setTopOpen(false)}>
        <button>top-inner</button>
      </ModalLayout>
    </>
  );
};

/** Shortcuts hook + the real inline editor over an active stream. */
const InlineEditorHost = ({ onCancel }: { onCancel: () => void }) => {
  useGlobalShortcuts();
  return (
    <InlineEditor
      initialContent="draft text"
      onSave={() => {}}
      onCancel={onCancel}
      t={(key) => key}
    />
  );
};

/** Shortcuts hook only. */
const ShortcutsHost = () => {
  useGlobalShortcuts();
  return null;
};

/** Seed one active conversation and register a live stream for it, exactly
 *  the way the send pipeline does. */
function seedActiveStream() {
  useConversationStore.setState({
    conversations: {},
    conversationIds: [CONV],
    currentConversationId: CONV,
    searchQuery: '',
  });
  coordinateStartStream(CONV, REQUEST);
}

function expectStreamActive() {
  expect(useStreamingStore.getState().activeStreams[CONV]).toBe(REQUEST);
  expect(useUIStore.getState().isStreaming).toBe(true);
}

function expectStreamStopped() {
  expect(useStreamingStore.getState().activeStreams[CONV]).toBeUndefined();
  expect(useUIStore.getState().isStreaming).toBe(false);
  // The stream-stop contract cancels the backend request before teardown.
  expect(vi.mocked(chatApi.abort)).toHaveBeenCalledWith(REQUEST);
}

beforeEach(() => {
  vi.clearAllMocks();

  useStreamingStore.setState({
    activeStreams: {},
    liveContent: {},
    pendingMetrics: {},
    flushedStreams: new Set(),
  });
  useSettingsStore.setState({ globalSettings: { ...DEFAULT_SETTINGS } });
  useConversationStore.setState({
    conversations: {},
    conversationIds: [],
    currentConversationId: null,
    searchQuery: '',
  });
  useUIStore.getState().setStreaming(false);
  useUIStore.getState().closeModal();
});

afterEach(() => {
  cleanup();
  // Every modal layer must deregister on unmount — a leaked registration
  // would silently swallow the next test's Escape presses.
  expect(hasOpenModalLayers()).toBe(false);
});

describe('Escape consumes exactly one layer (modal layers vs stream stop)', () => {
  it('a local-state modal over a live stream closes on the first Escape; the second press stops the stream', () => {
    seedActiveStream();
    render(<LocalStateModalHost />);

    fireEvent.keyDown(screen.getByRole('button', { name: 'modal-inner' }), { key: 'Escape' });
    // One press, one layer: the modal is gone, the generation is untouched.
    expect(screen.queryByRole('dialog')).toBeNull();
    expectStreamActive();

    fireEvent.keyDown(window, { key: 'Escape' });
    expectStreamStopped();
  });

  it('a ui-store modal closes on the first Escape; the second press stops the stream', () => {
    seedActiveStream();
    useUIStore.getState().openModal('settings');
    render(<StoreModalHost />);

    fireEvent.keyDown(screen.getByRole('button', { name: 'store-modal-inner' }), { key: 'Escape' });
    expect(useUIStore.getState().activeModal).toBeNull();
    expectStreamActive();

    fireEvent.keyDown(window, { key: 'Escape' });
    expectStreamStopped();
  });

  it('Escape with no modal layer open still stops the stream (unchanged contract)', () => {
    seedActiveStream();
    render(<ShortcutsHost />);

    fireEvent.keyDown(window, { key: 'Escape' });
    expectStreamStopped();
  });

  it('Escape in the inline editor cancels the edit and leaves the stream running', () => {
    seedActiveStream();
    const onCancel = vi.fn();
    render(<InlineEditorHost onCancel={onCancel} />);

    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });

    expect(onCancel).toHaveBeenCalledTimes(1);
    expectStreamActive();
  });

  it('stacked modal layers drain one per Escape press; the stream stops only after the last layer closes', () => {
    seedActiveStream();
    render(<StackedModalHost />);

    // Press aimed at the top layer: only the topmost modal closes.
    fireEvent.keyDown(screen.getByRole('button', { name: 'top-inner' }), { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'top-inner' })).toBeNull();
    expect(screen.getByRole('button', { name: 'bottom-inner' })).toBeInTheDocument();
    expectStreamActive();

    // Next press drains the layer below — still no stream stop.
    fireEvent.keyDown(screen.getByRole('button', { name: 'bottom-inner' }), { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'bottom-inner' })).toBeNull();
    expectStreamActive();

    // All layers closed — only now does Escape reach the stream-stop path.
    fireEvent.keyDown(window, { key: 'Escape' });
    expectStreamStopped();
  });
});
