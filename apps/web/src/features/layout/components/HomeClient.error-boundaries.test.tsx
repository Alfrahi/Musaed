import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import HomeClient from './HomeClient';

// Per-region failure switches so each test can trip exactly one guarded
// feature surface while every other region stays healthy.
const flags = vi.hoisted(() => ({
  throwChat: false,
  throwSidebar: false,
  throwSettings: false,
  activeModal: null as string | null,
  currentConversationId: 'conversation-1',
}));

vi.mock('@/store/settings-store', () => {
  const state = {
    globalSettings: {
      language: 'en',
      theme: 'light' as const,
      sidebarCollapsed: false,
    },
  };
  const useSettingsStore = Object.assign(
    vi.fn((selector: (s: typeof state) => unknown) => selector(state)),
    {
      getState: () => state,
    }
  );
  return {
    useSettingsStore,
    useGlobalSettings: () => state.globalSettings,
    useLanguage: () => state.globalSettings.language,
    useSidebarCollapsed: () => state.globalSettings.sidebarCollapsed,
    useSetGlobalSettings: () => vi.fn(),
  };
});

vi.mock('@/store/hooks', () => ({
  useIsHydrated: () => true,
  useActiveModal: () => flags.activeModal,
  useOpenModal: () => vi.fn(),
  useCloseModal: () => vi.fn(),
}));

vi.mock('@/store/conversation-store', () => ({
  useCurrentConversationId: () => flags.currentConversationId,
}));

vi.mock('@/store/message-store', () => ({
  useMessageStore: (selector: (s: unknown) => unknown) =>
    selector({ messages: { [flags.currentConversationId]: [{ id: 'm1' }, { id: 'm2' }] } }),
}));

vi.mock('@/store/ui-store', () => ({
  useUIStore: vi.fn((selector: (s: { activeModal: string | null }) => unknown) =>
    selector({ activeModal: flags.activeModal })
  ),
}));

vi.mock('@/lib/i18n', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    isRtl: false,
    formatDate: (d: number | Date) => String(d),
    formatNumber: (n: number) => String(n),
    formatFileSize: (b: number) => `${b} B`,
  }),
}));

// Run the real IPC module: no test here drives a Tauri-only edge (the
// fallback buttons that open external links are never clicked, and the
// containment fallbacks recover in place), and the browser-preview rendering
// path comes from the real environment detection reporting false — the
// beforeEach below removes the bridge the shared setup installs. Outside
// Tauri the transport resolves every call benignly (null results, no-op
// listeners), so nothing needs to be fabricated.
vi.unmock('@/lib/ipc');

vi.mock('@/lib/platform', () => ({
  isMac: () => false,
  isWindows: () => false,
}));

vi.mock('@/hooks/useGlobalShortcuts', () => ({
  useGlobalShortcuts: vi.fn(),
}));

vi.mock('@/hooks/useAutoCollapseSidebar', () => ({
  useAutoCollapseSidebar: vi.fn(),
}));

vi.mock('@/hooks/useAppInitialization', () => ({
  useAppInitialization: () => ({ initializeApp: vi.fn() }),
}));

vi.mock('@/hooks/useOllamaConnection', () => ({
  useOllamaConnection: () => ({ reconnect: vi.fn() }),
}));

vi.mock('@/features/conversation', () => ({
  useTauriEvents: vi.fn(),
  useAbortStreamsOnUnmount: vi.fn(),
  useConversationMessages: vi.fn(),
}));

vi.mock('@/features/conversation/components/ChatWindow', () => ({
  default: () => {
    if (flags.throwChat) throw new Error('simulated chat window render failure');
    return <div data-testid="chat-window-ok" />;
  },
}));

vi.mock('@/features/conversation/components/InputArea', () => ({
  default: () => <div data-testid="input-area-ok" />,
}));

vi.mock('@/features/sidebar', () => ({
  Sidebar: () => {
    if (flags.throwSidebar) throw new Error('simulated sidebar render failure');
    return <div data-testid="sidebar-ok" />;
  },
}));

vi.mock('@/features/settings/components/SettingsModal', () => ({
  default: () => {
    if (flags.throwSettings) throw new Error('simulated settings modal render failure');
    return <div data-testid="settings-modal-ok" />;
  },
}));

// Resolve the dynamic loaders for real (through the module mocks above) so
// every placement renders its actual stub instead of a generic placeholder.
vi.mock('next/dynamic', async () => {
  const { lazy, Suspense } = await import('react');
  return {
    default: (loader: () => Promise<unknown>) => {
      const Lazy = lazy(async () => {
        const mod = (await loader()) as { default?: unknown };
        const Component = (mod.default ?? mod) as React.ComponentType<Record<string, unknown>>;
        return { default: Component };
      });
      const Dyn = (props: Record<string, unknown>) => (
        <Suspense fallback={<div data-testid="dynamic-loading" />}>
          <Lazy {...props} />
        </Suspense>
      );
      Dyn.displayName = 'Dynamic';
      return Dyn;
    },
  };
});

vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element -- test mock for next/image
  default: ({ alt }: { alt: string }) => <img alt={alt} />,
}));

vi.mock('framer-motion', async () => {
  return {
    motion: {
      div: 'div',
      button: 'button',
      span: 'span',
    },
    AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    useReducedMotion: () => false,
  };
});

describe('HomeClient feature containment', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let reloadSpy: ReturnType<typeof vi.fn>;
  let originalLocation: Location;

  beforeEach(() => {
    // The shared setup installs a Tauri bridge for every file; these suites
    // exercise the browser-preview path, so remove it before each test.
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    // React logs caught errors to console — keep test output clean.
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // jsdom's location.reload is non-configurable — swap the whole location
    // for a stub whose reload is observable, and restore it afterwards.
    reloadSpy = vi.fn();
    originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { href: originalLocation.href, reload: reloadSpy },
    });
    flags.throwChat = false;
    flags.throwSidebar = false;
    flags.throwSettings = false;
    flags.activeModal = null;
    flags.currentConversationId = 'conversation-1';
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    });
    consoleErrorSpy.mockRestore();
  });

  it('contains a chat window render failure to the chat region', async () => {
    flags.throwChat = true;
    render(<HomeClient />);

    // The containment fallback renders in the chat region — the same container
    // that holds the input area, below the header…
    const inputArea = await screen.findByTestId('input-area-ok');
    const fallbackTitle = await screen.findByText('fallback.general.title');
    expect(inputArea.parentElement?.contains(fallbackTitle)).toBe(true);

    // …while the sidebar and the app shell stay mounted, without a reload.
    expect(screen.getByTestId('sidebar-ok')).toBeTruthy();
    expect(document.getElementById('main')).not.toBeNull();
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it('contains a sidebar render failure to the sidebar region', async () => {
    flags.throwSidebar = true;
    render(<HomeClient />);

    const fallbackTitle = await screen.findByText('fallback.general.title');
    // The chat surface (window + input area) keeps rendering beside the
    // tripped sidebar.
    expect(await screen.findByTestId('chat-window-ok')).toBeTruthy();
    expect(screen.getByTestId('input-area-ok')).toBeTruthy();
    expect(document.getElementById('main')).not.toBeNull();
    expect(fallbackTitle.closest('main')).not.toBeNull();
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it('contains a modal render failure to an overlay fallback above the intact app', async () => {
    flags.activeModal = 'settings';
    flags.throwSettings = true;
    render(<HomeClient />);

    const fallbackTitle = await screen.findByText('fallback.general.title');
    // Modal failures present as a dialog-like overlay…
    expect(fallbackTitle.closest('.fixed.inset-0')).not.toBeNull();
    // …while every app region behind the modal stays mounted, without a reload.
    expect(screen.getByTestId('sidebar-ok')).toBeTruthy();
    expect(screen.getByTestId('chat-window-ok')).toBeTruthy();
    expect(screen.getByTestId('input-area-ok')).toBeTruthy();
    expect(document.getElementById('main')).not.toBeNull();
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it('recovers the tripped chat boundary in place when the active conversation changes', async () => {
    flags.throwChat = true;
    const { rerender } = render(<HomeClient />);
    await screen.findByText('fallback.general.title');

    // The underlying failure clears and the user switches conversation: the
    // chat boundary's resetKeys (conversation id + message count) change, so
    // the chat region recovers in place — no reload, shell untouched.
    flags.throwChat = false;
    flags.currentConversationId = 'conversation-2';
    rerender(<HomeClient />);

    expect(await screen.findByTestId('chat-window-ok')).toBeTruthy();
    expect(screen.queryByText('fallback.general.title')).toBeNull();
    expect(screen.getByTestId('sidebar-ok')).toBeTruthy();
    expect(screen.getByTestId('input-area-ok')).toBeTruthy();
    expect(document.getElementById('main')).not.toBeNull();
    expect(reloadSpy).not.toHaveBeenCalled();
  });
});
