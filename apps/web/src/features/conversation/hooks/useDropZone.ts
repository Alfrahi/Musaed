'use client';

import { useState, useEffect, useRef } from 'react';
import { checkIsTauri, listenDragDrop } from '@/lib/ipc';
import { logger } from '@/lib/logger';

/**
 * Distinguishes image files from other files by extension.
 * Mirrors the IMAGE_EXTENSIONS set in utils/attachment-utils.ts so the same
 * classification logic applies to both the file-picker button and drag-drop.
 */
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg']);

function isImagePath(path: string): boolean {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  return IMAGE_EXTENSIONS.has(ext);
}

export interface DroppedFiles {
  imagePaths: string[];
  filePaths: string[];
}

interface UseDropZoneOptions {
  onDrop: (files: DroppedFiles) => void;
}

/**
 * Listens for Tauri-native drag-and-drop events on the current webview.
 *
 * STANDARDS §16 — filesystem only via Rust. This hook uses Tauri's
 * `onDragDropEvent` which provides file *paths* (not browser File objects),
 * so the frontend never reads file content directly. The paths are handed
 * off to the existing `handleTauriFileUploadInternal` /
 * `handleTauriImageUploadInternal` pipeline which reads content through
 * the IPC `fs` bridge.
 *
 * Returns `isDragOver` so the consumer can render a drop-zone highlight.
 */
export function useDropZone({ onDrop }: UseDropZoneOptions) {
  const [isDragOver, setIsDragOver] = useState(false);
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;

  useEffect(() => {
    if (!checkIsTauri()) return;

    // Set by cleanup; guards both the late-resolving registration and the
    // handler body (same late-registration teardown pattern as the Tauri
    // event hooks).
    let disposed = false;
    let unlisten: (() => void) | undefined;

    const setup = async () => {
      const late = await listenDragDrop((event) => {
        // Belt-and-braces: a drag event racing the teardown must not touch
        // state or invoke the consumer's onDrop after unmount.
        if (disposed) return;
        switch (event.type) {
          case 'enter':
          case 'over':
            setIsDragOver(true);
            break;
          case 'drop': {
            setIsDragOver(false);
            const paths = event.paths;
            if (paths.length === 0) return;

            const imagePaths: string[] = [];
            const filePaths: string[] = [];
            for (const p of paths) {
              if (isImagePath(p)) {
                imagePaths.push(p);
              } else {
                filePaths.push(p);
              }
            }
            onDropRef.current({ imagePaths, filePaths });
            break;
          }
          case 'leave':
            setIsDragOver(false);
            break;
        }
      });

      // Late-registration teardown: if cleanup already ran while the
      // registration promise was pending, discard the listener immediately.
      // Without this, the optional-chain call in cleanup no-oped on the
      // still-undefined variable and the late assignment left the drag-drop
      // listener registered for the webview's lifetime — with a live handler
      // that keeps uploading dropped files after unmount.
      if (disposed) {
        late();
        return;
      }
      unlisten = late;
    };

    setup().catch((err: unknown) => {
      // A failed registration must not surface as an unhandled promise
      // rejection; the hook simply runs without drag-drop (same convention
      // as the Tauri event hooks' IPC initialization failure path).
      logger.error('Drag-drop listener registration failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  return { isDragOver };
}
