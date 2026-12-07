'use client';

import { useEffect } from 'react';

/**
 * Prevents standard web behaviors that break the desktop native illusion.
 */
function isInsideDragChromeTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest('[data-tauri-drag-region]'));
}

export function useNativeUX() {
  useEffect(() => {
    const handleDragOver = (e: DragEvent) => {
      // Prevent browser-style navigation on dropped files if not explicitly handled
      if (isInsideDragChromeTarget(e.target)) {
        e.preventDefault();
      }
    };

    const handleDrop = (e: DragEvent) => {
      if (isInsideDragChromeTarget(e.target)) {
        e.preventDefault();
      }
    };

    // Right-click surfaces own their `onContextMenu` handlers and route through
    // the native Tauri context-menu IPC (`cmd_context_menu_show`), so no global
    // `contextmenu` `preventDefault` here. Drag-region prevention targets
    // `[data-tauri-drag-region]` via `isInsideDragChromeTarget`.
    window.addEventListener('dragover', handleDragOver);
    window.addEventListener('drop', handleDrop);

    return () => {
      window.removeEventListener('dragover', handleDragOver);
      window.removeEventListener('drop', handleDrop);
    };
  }, []);
}
