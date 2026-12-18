import { renderHook, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { logApi, checkIsTauri } from '@/lib/ipc';
import { useLogActions } from './useLogActions';

// The app-wide `@/lib/ipc` mock (lib/__mocks__/ipc.ts) is installed by
// vitest.setup.ts; these tests drive its `logApi` fakes directly.

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('react-hot-toast', () => ({
  default: { error: vi.fn() },
}));

vi.mock('@/lib/i18n', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/store/settings-store', () => ({
  useLanguage: () => 'en',
}));

describe('useLogActions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkIsTauri).mockReturnValue(true);
    vi.mocked(logApi.read).mockResolvedValue([]);
  });

  it('fetches the log tail through the read command', async () => {
    vi.mocked(logApi.read).mockResolvedValue([
      '[2026-01-01 00:00:00.000] INFO - File logger initialized',
      '{"level":"WARN","message":"budget violation","timestamp":"2026-01-01T00:00:01Z"}',
    ]);

    const { result } = renderHook(() => useLogActions());

    expect(result.current.logs).toEqual([]);

    await act(async () => {
      await result.current.fetchLogs();
    });

    expect(logApi.read).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(result.current.logs).toEqual([
        '[2026-01-01 00:00:00.000] INFO - File logger initialized',
        '{"level":"WARN","message":"budget violation","timestamp":"2026-01-01T00:00:01Z"}',
      ]);
    });
    expect(result.current.isLoading).toBe(false);
  });

  it('stores an empty list when the read command succeeds with no lines', async () => {
    vi.mocked(logApi.read).mockResolvedValue([]);

    const { result } = renderHook(() => useLogActions());

    await act(async () => {
      await result.current.fetchLogs();
    });

    expect(result.current.logs).toEqual([]);
  });

  it('keeps previously loaded lines when the read command fails', async () => {
    vi.mocked(logApi.read).mockResolvedValueOnce(['existing line']);
    const { result } = renderHook(() => useLogActions());

    await act(async () => {
      await result.current.fetchLogs();
    });
    expect(result.current.logs).toEqual(['existing line']);

    // A failed read resolves to null (the bridge toasts) — the viewer must
    // keep what it is showing rather than wiping to empty.
    vi.mocked(logApi.read).mockResolvedValue(null);
    await act(async () => {
      await result.current.fetchLogs();
    });

    expect(result.current.logs).toEqual(['existing line']);
  });

  it('ignores a stale fetch that resolves after a newer one', async () => {
    let resolveFirst: (lines: string[]) => void = () => {};
    vi.mocked(logApi.read)
      .mockImplementationOnce(
        () =>
          new Promise<string[]>((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValueOnce(['fresh']);

    const { result } = renderHook(() => useLogActions());

    let firstFetch: Promise<void> = Promise.resolve();
    act(() => {
      firstFetch = result.current.fetchLogs();
    });
    await act(async () => {
      await result.current.fetchLogs();
    });
    expect(result.current.logs).toEqual(['fresh']);

    await act(async () => {
      resolveFirst(['stale pre-clear lines']);
      await firstFetch;
    });

    // The stale resolution must not overwrite the newer fetch's result.
    expect(result.current.logs).toEqual(['fresh']);
  });

  it('does not call the read command outside the Tauri environment', async () => {
    vi.mocked(checkIsTauri).mockReturnValue(false);

    const { result } = renderHook(() => useLogActions());

    await act(async () => {
      await result.current.fetchLogs();
    });

    expect(logApi.read).not.toHaveBeenCalled();
    expect(result.current.isLoading).toBe(false);
  });

  it('clears the backend log file and refreshes the viewer from it', async () => {
    vi.mocked(logApi.read)
      .mockResolvedValueOnce(['[2026-01-01 00:00:00.000] INFO - old line'])
      .mockResolvedValueOnce([]);
    const { result } = renderHook(() => useLogActions());

    await act(async () => {
      await result.current.fetchLogs();
    });
    expect(result.current.logs).toEqual(['[2026-01-01 00:00:00.000] INFO - old line']);

    await act(async () => {
      await result.current.clearLogs();
    });

    expect(logApi.clear).toHaveBeenCalledTimes(1);
    // The viewer reflects the post-clear file (fresh read), not just a
    // local reset — and the refresh supersedes any fetch started before
    // the clear, so pre-clear lines cannot repopulate.
    expect(logApi.read).toHaveBeenCalledTimes(2);
    expect(result.current.logs).toEqual([]);
  });

  it('keeps the local list when the clear command fails', async () => {
    vi.mocked(logApi.read).mockResolvedValue(['[2026-01-01 00:00:00.000] INFO - old line']);
    vi.mocked(logApi.clear).mockRejectedValue(new Error('clear failed'));

    const { result } = renderHook(() => useLogActions());
    await act(async () => {
      await result.current.fetchLogs();
    });

    await act(async () => {
      await result.current.clearLogs();
    });

    expect(result.current.logs).toEqual(['[2026-01-01 00:00:00.000] INFO - old line']);
  });
});
