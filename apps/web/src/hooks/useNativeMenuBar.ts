'use client';

import { useEffect } from 'react';
import { checkIsTauri, listen, menuBarApi } from '@/lib/ipc';
import { useSettingsStore } from '@/store/settings-store';
import { useUIStore } from '@/store/ui-store';
import { translate } from '@/lib/i18n';

/**
 * Zoom state for the native macOS View menu (`menu-zoom-in` /
 * `menu-zoom-out` / `menu-actual-size`). Applied as CSS `zoom` on the root
 * element — a webview-level concern, per the design documented in
 * `src-tauri/src/menu_bar.rs`. Session-scoped: resets to 100% on restart.
 *
 * NOTE: deliberately module-level (not React state). Zoom is a *document*
 * property, exactly like the `documentElement.dir` / theme mutations in
 * `DirectionProvider` — there is one webview per app and the hook mounts once
 * at the composition root, so a single module-scoped level is the honest
 * model. Per-instance React state would desync from the DOM it just mutated
 * (audit F5/L-1); tests reset it via `handleMenuAction('menu-actual-size')`.
 */
const ZOOM_STEP = 0.1;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2.0;

let zoomLevel = 1;

const applyZoom = (level: number): void => {
  zoomLevel = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number(level.toFixed(2))));
  document.documentElement.style.zoom = zoomLevel === 1 ? '' : String(zoomLevel);
};

/**
 * Dispatches a `menu-action` event id emitted by the Rust menu bar
 * (`src-tauri/src/menu_bar.rs` → `EVENT_MENU_ACTION`). Ids mirror the
 * `MenuActionId` contract in `@musaed/contracts`. `menu-quit` is handled
 * natively by the backend and never reaches the frontend.
 */
export const handleMenuAction = (id: string): void => {
  switch (id) {
    case 'menu-about':
      // About is a frontend modal concern.
      useUIStore.getState().openModal('info');
      break;
    case 'menu-zoom-in':
      applyZoom(zoomLevel + ZOOM_STEP);
      break;
    case 'menu-zoom-out':
      applyZoom(zoomLevel - ZOOM_STEP);
      break;
    case 'menu-actual-size':
      applyZoom(1);
      break;
    case 'menu-toggle-fullscreen':
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => {});
      } else {
        void document.documentElement.requestFullscreen().catch(() => {});
      }
      break;
    default:
      // Unrecognized ids are ignored — the Rust side owns the id set.
      break;
  }
};

/**
 * Wires the native macOS menu bar to the frontend (STANDARDS §11):
 *
 * 1. Subscribes to the `menu-action` Tauri event emitted by
 *    `menu_bar.rs::on_menu_event` and dispatches About (opens the info
 *    modal), CSS zoom, and fullscreen actions. Without this subscription the
 *    custom menu items emit into a void (audit finding ZR-01).
 * 2. Rebuilds the native menu with translated labels on mount and whenever
 *    the user's language changes, via `cmd_menu_rebuild`. Without this the
 *    menu bar stays on the backend's hard-coded English defaults.
 *
 * No-op outside Tauri (browser dev / SSR). Mount once near the app root —
 * `DirectionProvider` is the composition point.
 */
export function useNativeMenuBar(): void {
  const language = useSettingsStore((s) => s.globalSettings.language);

  // 1. menu-action event subscription.
  useEffect(() => {
    if (!checkIsTauri()) return undefined;

    let disposed = false;
    let unlisten: (() => void) | null = null;

    void listen<string>('menu-action', (id) => handleMenuAction(id)).then((dispose) => {
      if (disposed) {
        dispose();
      } else {
        unlisten = dispose;
      }
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // 2. Locale-aware menu label rebuild.
  useEffect(() => {
    if (!checkIsTauri()) return;
    void menuBarApi.rebuild({
      about: translate('menuBar.about', language),
      quit: translate('menuBar.quit', language),
      toggleFullScreen: translate('menuBar.toggleFullScreen', language),
      zoomIn: translate('menuBar.zoomIn', language),
      zoomOut: translate('menuBar.zoomOut', language),
      actualSize: translate('menuBar.actualSize', language),
    });
  }, [language]);
}
