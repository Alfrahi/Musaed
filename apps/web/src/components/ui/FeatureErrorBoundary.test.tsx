import { render, screen, fireEvent } from '@testing-library/react';
import type React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FeatureErrorBoundary } from './FeatureErrorBoundary';

vi.mock('@/store', () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) =>
    selector({ globalSettings: { language: 'en' } }),
}));

vi.mock('@/store/settings-store', () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) =>
    selector({ globalSettings: { language: 'en' } }),
}));

vi.mock('@/lib/i18n', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const translations: Record<string, string> = {
        'fallback.general.title': 'Something went wrong',
        'fallback.general.description': 'An unexpected error occurred. Please try again.',
        'fallback.retry': 'Retry',
      };
      return translations[key] ?? key;
    },
  }),
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/ipc', () => ({
  openerApi: { openUrl: vi.fn() },
}));

function Thrower({ error }: { error: Error }): React.ReactNode {
  throw error;
}

describe('FeatureErrorBoundary', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let reloadSpy: ReturnType<typeof vi.fn>;
  let originalLocation: Location;
  let shouldThrow: boolean;
  let trappedError: Error;

  // Child that throws only while the test's flag is set, so a reset can
  // re-render it into a healthy state without remounting the boundary.
  const MaybeThrower = (): React.ReactNode =>
    shouldThrow ? <Thrower error={trappedError} /> : <div>recovered content</div>;

  beforeEach(() => {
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
    shouldThrow = true;
    trappedError = new Error('boom inside the feature subtree');
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    });
    consoleErrorSpy.mockRestore();
  });

  it('contains a render failure to the wrapped subtree while sibling content keeps rendering', () => {
    render(
      <div>
        <div>app shell region</div>
        <FeatureErrorBoundary>
          <Thrower error={trappedError} />
        </FeatureErrorBoundary>
      </div>
    );

    // Localized containment fallback inside the guarded slot…
    expect(screen.getByText('Something went wrong')).toBeTruthy();
    expect(screen.getByText('Retry')).toBeTruthy();
    // …while the sibling region outside the boundary is untouched.
    expect(screen.getByText('app shell region')).toBeTruthy();
    // No overlay chrome for the default fill presentation.
    expect(document.querySelector('.fixed.inset-0')).toBeNull();
    // Containment never reloads the page.
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it('does not surface the trapped error details in the fallback', () => {
    render(
      <FeatureErrorBoundary>
        <Thrower error={trappedError} />
      </FeatureErrorBoundary>
    );

    expect(screen.getByText('Something went wrong')).toBeTruthy();
    expect(screen.queryByText(trappedError.message)).toBeNull();
    expect(document.body.textContent).not.toContain('Error: at');
  });

  it('recovers in place via the fallback retry without reloading', () => {
    render(
      <FeatureErrorBoundary>
        <MaybeThrower />
      </FeatureErrorBoundary>
    );
    expect(screen.getByText('Something went wrong')).toBeTruthy();

    shouldThrow = false;
    fireEvent.click(screen.getByText('Retry'));

    expect(screen.getByText('recovered content')).toBeTruthy();
    expect(screen.queryByText('Something went wrong')).toBeNull();
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it('re-trips when the retried subtree still fails', () => {
    render(
      <FeatureErrorBoundary>
        <Thrower error={trappedError} />
      </FeatureErrorBoundary>
    );

    fireEvent.click(screen.getByText('Retry'));

    expect(screen.getByText('Something went wrong')).toBeTruthy();
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it('clears a trapped error in place when a resetKeys value changes', () => {
    const { rerender } = render(
      <FeatureErrorBoundary resetKeys={['conversation-1', 2]}>
        <MaybeThrower />
      </FeatureErrorBoundary>
    );
    expect(screen.getByText('Something went wrong')).toBeTruthy();

    shouldThrow = false;
    rerender(
      <FeatureErrorBoundary resetKeys={['conversation-1', 3]}>
        <MaybeThrower />
      </FeatureErrorBoundary>
    );

    expect(screen.getByText('recovered content')).toBeTruthy();
    expect(screen.queryByText('Something went wrong')).toBeNull();
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it('keeps the trapped error when resetKeys are re-created with equal values', () => {
    const { rerender } = render(
      <FeatureErrorBoundary resetKeys={['conversation-1', 2]}>
        <MaybeThrower />
      </FeatureErrorBoundary>
    );
    expect(screen.getByText('Something went wrong')).toBeTruthy();

    shouldThrow = false;
    rerender(
      <FeatureErrorBoundary resetKeys={['conversation-1', 2]}>
        <MaybeThrower />
      </FeatureErrorBoundary>
    );

    expect(screen.getByText('Something went wrong')).toBeTruthy();
    expect(screen.queryByText('recovered content')).toBeNull();
  });

  it('presents the fallback as a centered dialog for modal surfaces', () => {
    render(
      <FeatureErrorBoundary presentation="overlay">
        <Thrower error={trappedError} />
      </FeatureErrorBoundary>
    );

    const backdrop = screen.getByText('Something went wrong').closest('.fixed.inset-0');
    expect(backdrop).not.toBeNull();
    expect(backdrop?.className).toContain('z-50');
    // The retry affordance survives the presentation switch.
    expect(screen.getByText('Retry')).toBeTruthy();
  });
});
