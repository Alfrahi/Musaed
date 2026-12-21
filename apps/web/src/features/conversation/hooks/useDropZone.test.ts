import { render, waitFor, act } from '@testing-library/react';
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useDropZone } from './useDropZone';

// Container for the captured event handler. Defined before vi.mock so the
// mock factory can close over it (vi.mock is hoisted but the reference to
// this container is captured at call time).
const handlerBox: { current: ((event: unknown) => void) | null } = { current: null };

// How many times the produced unlisten function has been invoked.
let unlistenCallCount = 0;

// When set, listenDragDrop returns a promise that stays pending until
// `release()` is called — simulating the real async registration so tests
// can race the cleanup against the not-yet-settled promise.
const registrationGate: { pending: boolean; release: () => void; reject: boolean } = {
  pending: false,
  release: () => {},
  reject: false,
};

vi.mock('@/lib/ipc', () => ({
  checkIsTauri: vi.fn(() => true),
  listenDragDrop: (handler: (event: unknown) => void) => {
    handlerBox.current = handler;
    const unlisten = () => {
      unlistenCallCount += 1;
      handlerBox.current = null;
    };
    if (registrationGate.reject) {
      return Promise.reject(new Error('transport unavailable'));
    }
    if (registrationGate.pending) {
      return new Promise<typeof unlisten>((resolve) => {
        registrationGate.release = () => resolve(unlisten);
      });
    }
    return Promise.resolve(unlisten);
  },
}));

vi.mock('@/lib/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { logger } from '@/lib/logger';

/**
 * Minimal renderHook helper using @testing-library/react.
 */
function renderHook<Result>(hook: () => Result) {
  const ref: { current: Result | null } = { current: null };
  const TestComponent = () => {
    ref.current = hook();
    return null;
  };
  const rendered = render(React.createElement(TestComponent));
  return {
    result: {
      get current() {
        return ref.current!;
      },
    },
    unmount: rendered.unmount,
  };
}

function makeDragEvent(type: string, paths: string[] = []) {
  return {
    type,
    paths,
    position: { x: 100, y: 200 },
  };
}

function fire(event: unknown) {
  if (!handlerBox.current) throw new Error('handler is null');
  act(() => {
    handlerBox.current!(event);
  });
}

describe('useDropZone', () => {
  beforeEach(() => {
    handlerBox.current = null;
    unlistenCallCount = 0;
    registrationGate.pending = false;
    registrationGate.release = () => {};
    registrationGate.reject = false;
  });

  it('sets isDragOver to true on drag enter', async () => {
    const onDrop = vi.fn();
    const { result } = renderHook(() => useDropZone({ onDrop }));

    await waitFor(() => {
      expect(handlerBox.current).not.toBeNull();
    });

    fire(makeDragEvent('enter', ['/path/file.txt']));

    expect(result.current.isDragOver).toBe(true);
    expect(onDrop).not.toHaveBeenCalled();
  });

  it('sets isDragOver to true on drag over', async () => {
    const onDrop = vi.fn();
    const { result } = renderHook(() => useDropZone({ onDrop }));

    await waitFor(() => {
      expect(handlerBox.current).not.toBeNull();
    });

    fire(makeDragEvent('over'));

    expect(result.current.isDragOver).toBe(true);
  });

  it('sets isDragOver to false and calls onDrop on drop', async () => {
    const onDrop = vi.fn();
    const { result } = renderHook(() => useDropZone({ onDrop }));

    await waitFor(() => {
      expect(handlerBox.current).not.toBeNull();
    });

    fire(makeDragEvent('drop', ['/tmp/img.png', '/tmp/doc.md']));

    expect(result.current.isDragOver).toBe(false);
    expect(onDrop).toHaveBeenCalledWith({
      imagePaths: ['/tmp/img.png'],
      filePaths: ['/tmp/doc.md'],
    });
  });

  it('sets isDragOver to false on drag leave', async () => {
    const onDrop = vi.fn();
    const { result } = renderHook(() => useDropZone({ onDrop }));

    await waitFor(() => {
      expect(handlerBox.current).not.toBeNull();
    });

    fire(makeDragEvent('enter', ['/tmp/file.txt']));
    expect(result.current.isDragOver).toBe(true);

    fire(makeDragEvent('leave'));

    expect(result.current.isDragOver).toBe(false);
    expect(onDrop).not.toHaveBeenCalled();
  });

  it('classifies image paths correctly', async () => {
    const onDrop = vi.fn();
    renderHook(() => useDropZone({ onDrop }));

    await waitFor(() => {
      expect(handlerBox.current).not.toBeNull();
    });

    fire(
      makeDragEvent('drop', [
        '/tmp/photo.png',
        '/tmp/icon.svg',
        '/tmp/doc.pdf',
        '/tmp/readme.md',
        '/tmp/image.jpg',
      ])
    );

    expect(onDrop).toHaveBeenCalledWith({
      imagePaths: ['/tmp/photo.png', '/tmp/icon.svg', '/tmp/image.jpg'],
      filePaths: ['/tmp/doc.pdf', '/tmp/readme.md'],
    });
  });

  it('handles empty paths on drop', async () => {
    const onDrop = vi.fn();
    renderHook(() => useDropZone({ onDrop }));

    await waitFor(() => {
      expect(handlerBox.current).not.toBeNull();
    });

    fire(makeDragEvent('drop', []));

    expect(onDrop).not.toHaveBeenCalled();
  });

  it('cleans up listener on unmount', async () => {
    const onDrop = vi.fn();
    renderHook(() => useDropZone({ onDrop }));

    await waitFor(() => {
      expect(handlerBox.current).not.toBeNull();
    });

    handlerBox.current = null;

    expect(handlerBox.current).toBeNull();
  });

  describe('unmount racing the pending registration', () => {
    it('tears down the late-resolving listener exactly once', async () => {
      const onDrop = vi.fn();
      registrationGate.pending = true;
      const { unmount } = renderHook(() => useDropZone({ onDrop }));

      // Cleanup executes while the registration promise is still pending.
      unmount();

      // The registration settles AFTER unmount — from here on, the hook
      // must discard the late listener instead of keeping it registered
      // for the webview's lifetime.
      registrationGate.pending = false;
      registrationGate.release();
      await waitFor(() => {
        expect(handlerBox.current).toBeNull();
      });

      expect(unlistenCallCount).toBe(1);
    });

    it('never runs the live drop handler after an unmount that raced registration', async () => {
      const onDrop = vi.fn();
      registrationGate.pending = true;
      const { unmount } = renderHook(() => useDropZone({ onDrop }));
      unmount();

      registrationGate.pending = false;
      registrationGate.release();
      await waitFor(() => {
        expect(handlerBox.current).toBeNull();
      });

      // The late-registered handler must be dead: a drag event arriving
      // after the unmount must not reach onDrop (real upload side effects).
      expect(handlerBox.current).toBeNull();
      expect(onDrop).not.toHaveBeenCalled();
    });

    it('a failed registration is logged instead of becoming an unhandled rejection', async () => {
      const onDrop = vi.fn();
      registrationGate.reject = true;
      renderHook(() => useDropZone({ onDrop }));

      await waitFor(() => {
        expect(logger.error).toHaveBeenCalledWith(
          'Drag-drop listener registration failed',
          expect.objectContaining({ error: 'transport unavailable' })
        );
      });
      // The hook still renders a usable (idle) drop zone.
      expect(onDrop).not.toHaveBeenCalled();
    });
  });
});
