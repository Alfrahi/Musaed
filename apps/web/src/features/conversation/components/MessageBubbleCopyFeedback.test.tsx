// Copy-feedback consistency test: a copy triggered from the message context
// menu must flip the SAME `copied` state the footer's check icon renders.
// This file deliberately mounts MessageBubble with the REAL `useMessageActions`
// (clipboard stubbed) — the main MessageBubble suite mocks that hook to spy on
// copy calls, which would hide a second, independently-tracked copied state.
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Message } from '@musaed/contracts';
import MessageBubble from './MessageBubble';

vi.mock('@/features/rag', () => ({
  FileChunkViewer: () => <div data-testid="file-chunk-viewer-stub" />,
}));

vi.mock('framer-motion', () => ({
  motion: { div: 'div' },
  useReducedMotion: () => false,
}));

vi.mock('@/lib/ipc', () => ({
  dialogApi: {
    ask: vi.fn(async () => true),
  },
  contextMenuApi: {
    show: vi.fn(async () => ({ selectedItem: 'copy' })),
  },
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock('./MessageContent', () => ({
  default: ({ message }: { message: Message }) => <div>{message.content}</div>,
}));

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

vi.mock('@/store', () => ({
  useSettingsStore: (selector: (s: { globalSettings: { language: string } }) => unknown) =>
    selector({ globalSettings: { language: 'en' } }),
}));

// Resolves like the real clipboard API — the copied feedback is gated on the
// write promise settling. Constructor-arg implementation so the default
// survives the global per-test mock reset.
const writeText = vi.fn(async () => undefined);
beforeEach(() => {
  writeText.mockClear();
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  });
});

const labels = {
  user: 'User',
  assistant: 'Assistant',
  copy: 'Copy',
  tokens: 'Tokens',
  outputTokens: 'Output',
};
const formatNumber = (n: number) => String(n);

describe('MessageBubble copy feedback', () => {
  it('shows the copied check icon in the footer after a context-menu copy', async () => {
    const message: Message = {
      id: 'msg-copy-feedback',
      role: 'assistant',
      content: 'copy me from the context menu',
      timestamp: Date.now(),
    };
    const { unmount } = render(
      <MessageBubble message={message} labels={labels} formatNumber={formatNumber} />
    );

    const copyButton = screen.getByRole('button', { name: 'Copy' });
    // Before copying: plain copy icon, no check icon anywhere.
    expect(copyButton.querySelector('svg.lucide-check')).toBeNull();

    fireEvent.contextMenu(screen.getByText('copy me from the context menu'));

    // The context menu resolves to the copy action; the footer must then
    // render the check icon from the same copied state the menu toggled.
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('copy me from the context menu');
    });
    await waitFor(() => {
      expect(copyButton.querySelector('svg.lucide-check')).not.toBeNull();
    });
    // (The copied flag reverting after the feedback timeout is pinned at the
    // hook level in useMessageActions.test.ts.)
    unmount();
  });
});
