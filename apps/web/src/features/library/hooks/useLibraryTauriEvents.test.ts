import { render, waitFor, act } from '@testing-library/react';
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { handlerBoxes, unlistens, heldListenResolvers } = vi.hoisted(() => {
  const boxes: Record<string, ((payload: unknown) => void) | null> = {};
  // One fresh unlisten per listen() call, in call order, so tests can pin
  // that a specific registration is torn down exactly once.
  const unlistens: Array<ReturnType<typeof vi.fn>> = [];
  // Arming an event name here holds its listen() promise pending until the
  // test releases it — used to race registration against unmount.
  const heldListenResolvers: Record<string, Array<() => void>> = {};
  return { handlerBoxes: boxes, unlistens, heldListenResolvers };
});

vi.mock('@/lib/ipc', () => ({
  listen: vi.fn((event: string, handler: (payload: unknown) => void) => {
    handlerBoxes[event] = handler;
    const unlisten = vi.fn();
    unlistens.push(unlisten);
    const resolvers = heldListenResolvers[event];
    if (resolvers) {
      return new Promise<() => void>((resolve) => resolvers.push(() => resolve(unlisten)));
    }
    return Promise.resolve(unlisten);
  }),
  ollamaApi: {
    // Constructor-arg default so it survives the global per-test mock reset
    // (the success path gates setModels on the resolved model list).
    getModels: vi.fn(async () => []),
  },
}));

const { mockToastSuccess, mockToastError } = vi.hoisted(() => ({
  mockToastSuccess: vi.fn(),
  mockToastError: vi.fn(),
}));

vi.mock('react-hot-toast', () => ({
  default: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

vi.mock('@/lib/i18n', () => ({
  translate: vi.fn((key: string) => key),
}));

const { mockUpdatePullStatus, mockSetModels } = vi.hoisted(() => ({
  mockUpdatePullStatus: vi.fn(),
  mockSetModels: vi.fn(),
}));

vi.mock('@/store/model-store', () => ({
  useModelStore: {
    getState: () => ({
      updatePullStatus: mockUpdatePullStatus,
      setModels: mockSetModels,
    }),
  },
}));

vi.mock('@/store/settings-store', () => ({
  useSettingsStore: {
    getState: () => ({
      globalSettings: { language: 'en', ollamaUrl: 'http://localhost:11434' },
    }),
  },
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn() },
}));

import { useLibraryTauriEvents } from './useLibraryTauriEvents';

function renderHook<Result>(hook: () => Result) {
  const ref: { current: Result | null } = { current: null };
  const TestComponent = () => {
    ref.current = hook();
    return null;
  };
  const { unmount } = render(React.createElement(TestComponent));
  return {
    result: {
      get current() {
        return ref.current!;
      },
    },
    unmount,
  };
}

describe('useLibraryTauriEvents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.keys(handlerBoxes).forEach((k) => {
      handlerBoxes[k] = null;
    });
    unlistens.length = 0;
    Object.keys(heldListenResolvers).forEach((k) => {
      delete heldListenResolvers[k];
    });
  });

  it('registers pull-progress and pull-error listeners on mount', async () => {
    renderHook(() => useLibraryTauriEvents());

    await waitFor(() => {
      expect(handlerBoxes['pull-progress']).not.toBeNull();
    });
    expect(handlerBoxes['pull-error']).not.toBeNull();
  });

  it('unmount removes every registered listener', async () => {
    const { unmount } = renderHook(() => useLibraryTauriEvents());

    await waitFor(() => {
      expect(handlerBoxes['pull-error']).not.toBeNull();
    });
    expect(handlerBoxes['pull-progress']).not.toBeNull();

    unmount();

    expect(unlistens).toHaveLength(2);
    unlistens.forEach((un) => expect(un).toHaveBeenCalledTimes(1));
  });

  it('unmount before registration resolves tears down the late listeners exactly once', async () => {
    // Hold the first registration in flight so cleanup runs before its
    // listen() promise resolves.
    heldListenResolvers['pull-progress'] = [];
    const { unmount } = renderHook(() => useLibraryTauriEvents());
    unmount();

    // Releasing the pending registration after unmount must tear that
    // listener down immediately instead of parking it in the drained
    // array. The error registration then starts (and resolves) after
    // unmount too, and must meet the same fate — all microtask work.
    await act(async () => {
      heldListenResolvers['pull-progress'][0]();
    });

    expect(unlistens).toHaveLength(2);
    expect(unlistens[0]).toHaveBeenCalledTimes(1);
    expect(unlistens[1]).toHaveBeenCalledTimes(1);
  });

  it('fires toast.success on pull-progress success event', async () => {
    renderHook(() => useLibraryTauriEvents());

    await waitFor(() => {
      expect(handlerBoxes['pull-progress']).not.toBeNull();
    });

    await act(async () => {
      await handlerBoxes['pull-progress']!({
        name: 'test-model',
        status: 'success',
        total: 100,
        completed: 100,
      });
    });

    expect(mockToastSuccess).toHaveBeenCalledWith('library.pullSuccess');
    expect(mockSetModels).toHaveBeenCalled();
  });

  it('updates pull status on pull-progress event', async () => {
    renderHook(() => useLibraryTauriEvents());

    await waitFor(() => {
      expect(handlerBoxes['pull-progress']).not.toBeNull();
    });

    act(() => {
      handlerBoxes['pull-progress']!({
        name: 'test-model',
        status: 'downloading',
        total: 200,
        completed: 50,
      });
    });

    expect(mockUpdatePullStatus).toHaveBeenCalledWith('test-model', {
      status: 'downloading',
      progress: 25,
      completed: 50,
      total: 200,
    });
  });

  it('fires toast.error on pull-error event', async () => {
    renderHook(() => useLibraryTauriEvents());

    await waitFor(() => {
      expect(handlerBoxes['pull-error']).not.toBeNull();
    });

    act(() => {
      handlerBoxes['pull-error']!({ name: 'test-model', error: 'Pull failed' });
    });

    expect(mockToastError).toHaveBeenCalled();
    expect(mockUpdatePullStatus).toHaveBeenCalledWith('test-model', { status: 'error' });
  });
});
