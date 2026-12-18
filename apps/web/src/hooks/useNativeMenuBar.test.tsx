import { renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Tests for useNativeMenuBar — the frontend consumer of the Rust
 * `menu-action` event (audit ZR-01) and the caller of `cmd_menu_rebuild`.
 */

let menuActionHandler: ((id: string) => void) | null = null;

vi.mock('@/lib/ipc', () => ({
  checkIsTauri: vi.fn(() => true),
  listen: vi.fn(async (_event: string, handler: (id: string) => void) => {
    menuActionHandler = handler;
    return () => {
      menuActionHandler = null;
    };
  }),
  menuBarApi: {
    // Constructor-arg implementation: the global per-test mock reset strips
    // chained stubs.
    rebuild: vi.fn(async () => true),
  },
}));

vi.mock('@/store/settings-store', () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) =>
    selector({ globalSettings: { language: 'en' } }),
}));

import { useUIStore } from '@/store/ui-store';
import { handleMenuAction, useNativeMenuBar } from './useNativeMenuBar';
import { menuBarApi } from '@/lib/ipc';

describe('handleMenuAction / useNativeMenuBar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    menuActionHandler = null;
    // Full global-state isolation: never rely on a test body cleaning up
    // after itself — a failing assertion mid-test must not leak zoom or UI
    // state into the next test (audit finding 7). `menu-actual-size` resets
    // the module-level zoom level (and clears the DOM style); the explicit
    // style clear is belt-and-braces against a failed dispatch.
    document.documentElement.style.zoom = '';
    useUIStore.getState().closeModal();
    handleMenuAction('menu-actual-size');
    document.documentElement.style.zoom = '';
  });

  it('opens the info modal for menu-about', () => {
    handleMenuAction('menu-about');
    expect(useUIStore.getState().activeModal).toBe('info');
  });

  it('applies CSS zoom for menu-zoom-in and resets for menu-actual-size', () => {
    handleMenuAction('menu-zoom-in');
    expect(document.documentElement.style.zoom).toBe('1.1');

    handleMenuAction('menu-zoom-in');
    expect(document.documentElement.style.zoom).toBe('1.2');

    handleMenuAction('menu-actual-size');
    expect(document.documentElement.style.zoom).toBe('');
  });

  it('clamps zoom to the configured bounds', () => {
    for (let i = 0; i < 30; i += 1) handleMenuAction('menu-zoom-out');
    const min = parseFloat(document.documentElement.style.zoom);
    expect(min).toBeGreaterThanOrEqual(0.5);

    handleMenuAction('menu-actual-size');
    for (let i = 0; i < 30; i += 1) handleMenuAction('menu-zoom-in');
    const max = parseFloat(document.documentElement.style.zoom);
    expect(max).toBeLessThanOrEqual(2.0);
  });

  it('ignores unknown menu ids', () => {
    handleMenuAction('menu-some-future-item');
    expect(useUIStore.getState().activeModal).toBeNull();
    expect(document.documentElement.style.zoom).toBe('');
  });

  it('registers a menu-action listener and rebuilds labels on mount', async () => {
    renderHook(() => useNativeMenuBar());

    // Flush the async listen() registration.
    await vi.waitFor(() => {
      expect(menuActionHandler).not.toBeNull();
    });

    expect(menuBarApi.rebuild).toHaveBeenCalledTimes(1);
    expect(menuBarApi.rebuild).toHaveBeenCalledWith(
      expect.objectContaining({
        about: 'About Musaed',
        quit: 'Quit Musaed',
        toggleFullScreen: 'Toggle Full Screen',
        zoomIn: 'Zoom In',
        zoomOut: 'Zoom Out',
        actualSize: 'Actual Size',
      })
    );
  });

  it('dispatches the emitted menu id through the registered handler', async () => {
    renderHook(() => useNativeMenuBar());
    await vi.waitFor(() => {
      expect(menuActionHandler).not.toBeNull();
    });

    menuActionHandler?.('menu-about');
    expect(useUIStore.getState().activeModal).toBe('info');
  });
});
