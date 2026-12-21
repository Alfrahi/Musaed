import { render, screen, fireEvent } from '@testing-library/react';
import type React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import ErrorBoundary from './ErrorBoundary';

const { mockT, mockOpenUrl, mockLoggerError } = vi.hoisted(() => ({
  mockT: vi.fn((key: string) => key),
  mockOpenUrl: vi.fn(),
  mockLoggerError: vi.fn(),
}));

vi.mock('@/lib/i18n', () => ({
  useTranslation: () => ({ t: mockT }),
}));

vi.mock('@/store/settings-store', () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) =>
    selector({ globalSettings: { language: 'en' } }),
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: mockLoggerError, info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/ipc', () => ({
  openerApi: { openUrl: mockOpenUrl },
}));

function Thrower({ error }: { error: Error }): React.ReactNode {
  throw error;
}

describe('ErrorBoundary', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    // React logs caught errors to console — keep test output clean.
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('renders children when no error occurs', () => {
    render(
      <ErrorBoundary>
        <div>healthy content</div>
      </ErrorBoundary>
    );
    expect(screen.getByText('healthy content')).toBeTruthy();
  });

  it('logs the error with component stack via componentDidCatch', () => {
    render(
      <ErrorBoundary>
        <Thrower error={new Error('boom')} />
      </ErrorBoundary>
    );
    expect(mockLoggerError).toHaveBeenCalledWith(
      'Uncaught application error',
      expect.objectContaining({ error: 'boom' })
    );
  });

  it('classifies Ollama errors and offers a working download action', () => {
    render(
      <ErrorBoundary>
        <Thrower error={new Error('Ollama is not running')} />
      </ErrorBoundary>
    );
    expect(screen.getByText('error.ollamaError')).toBeTruthy();
    fireEvent.click(screen.getByText('error.downloadOllama'));
    expect(mockOpenUrl).toHaveBeenCalledWith('https://ollama.ai');
  });

  it('classifies network errors and shows the connection copy', () => {
    render(
      <ErrorBoundary>
        <Thrower error={new Error('Failed to connect to server')} />
      </ErrorBoundary>
    );
    expect(screen.getByText('error.networkError')).toBeTruthy();
    expect(screen.getByText('error.checkConnection')).toBeTruthy();
  });

  it('collapses to general error with reload + report actions', () => {
    render(
      <ErrorBoundary>
        <Thrower error={new Error('some random defect')} />
      </ErrorBoundary>
    );
    expect(screen.getByText('error.somethingWentWrong')).toBeTruthy();
    expect(screen.getByText('some random defect')).toBeTruthy();
    fireEvent.click(screen.getByText('error.report'));
    expect(mockOpenUrl).toHaveBeenCalledWith('https://github.com/Alfrahi/Musaed/issues');
  });

  it('classifies "connect" messages as network even when mentioning Ollama', () => {
    // getDerivedStateFromError applies the network/connect keyword check last,
    // so it wins over the Ollama check when both markers are present.
    render(
      <ErrorBoundary>
        <Thrower error={new Error('Cannot connect to Ollama')} />
      </ErrorBoundary>
    );
    expect(screen.getByText('error.networkError')).toBeTruthy();
  });

  describe('in-place reset', () => {
    let reloadSpy: ReturnType<typeof vi.fn>;
    let originalLocation: Location;
    let shouldThrow: boolean;
    let trappedError: Error;

    // Child that throws only while the test's flag is set, so a reset can
    // re-render it into a healthy state without remounting the boundary.
    const MaybeThrower = (): React.ReactNode =>
      shouldThrow ? <Thrower error={trappedError} /> : <div>recovered content</div>;

    const renderTripped = (resetKeys: unknown[]) =>
      render(
        <ErrorBoundary resetKeys={resetKeys}>
          <MaybeThrower />
        </ErrorBoundary>
      );

    beforeEach(() => {
      // jsdom's location.reload is non-configurable — swap the whole location
      // for a stub whose reload is observable, and restore it afterwards.
      reloadSpy = vi.fn();
      originalLocation = window.location;
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { href: originalLocation.href, reload: reloadSpy },
      });
      shouldThrow = true;
      trappedError = new Error('boom from the guarded subtree');
    });

    afterEach(() => {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    });

    it('clears a trapped error in place when a resetKeys value changes, without reloading', () => {
      const { rerender } = renderTripped(['conversation-1', 2]);
      expect(screen.getByText('error.somethingWentWrong')).toBeTruthy();

      shouldThrow = false;
      rerender(
        <ErrorBoundary resetKeys={['conversation-1', 3]}>
          <MaybeThrower />
        </ErrorBoundary>
      );

      expect(screen.getByText('recovered content')).toBeTruthy();
      expect(screen.queryByText('error.somethingWentWrong')).toBeNull();
      expect(reloadSpy).not.toHaveBeenCalled();
    });

    it('keeps the trapped error when resetKeys are re-created with equal values', () => {
      const { rerender } = renderTripped(['conversation-1', 2]);
      expect(screen.getByText('error.somethingWentWrong')).toBeTruthy();

      shouldThrow = false;
      // New array identity, same values: parent re-renders must never clear a
      // live error, or a deterministically-failing subtree would reset-loop.
      rerender(
        <ErrorBoundary resetKeys={['conversation-1', 2]}>
          <MaybeThrower />
        </ErrorBoundary>
      );

      expect(screen.getByText('error.somethingWentWrong')).toBeTruthy();
      expect(screen.queryByText('recovered content')).toBeNull();
      expect(reloadSpy).not.toHaveBeenCalled();
    });

    it('recovers in place via the custom fallback reset action without reloading', () => {
      const trappedForFallback: Error[] = [];
      render(
        <ErrorBoundary
          fallback={({ error, reset }) => {
            trappedForFallback.push(error as Error);
            return (
              <button
                onClick={() => {
                  shouldThrow = false;
                  reset();
                }}
              >
                reset-in-place
              </button>
            );
          }}
        >
          <MaybeThrower />
        </ErrorBoundary>
      );

      expect(trappedForFallback[0]?.message).toBe('boom from the guarded subtree');
      fireEvent.click(screen.getByText('reset-in-place'));

      expect(screen.getByText('recovered content')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'reset-in-place' })).toBeNull();
      expect(reloadSpy).not.toHaveBeenCalled();
    });

    it('stays tripped when the custom fallback reset re-renders a still-failing subtree', () => {
      render(
        <ErrorBoundary fallback={({ reset }) => <button onClick={reset}>retry</button>}>
          <Thrower error={trappedError} />
        </ErrorBoundary>
      );

      fireEvent.click(screen.getByText('retry'));

      expect(screen.getByText('retry')).toBeTruthy();
      expect(reloadSpy).not.toHaveBeenCalled();
    });
  });
});
