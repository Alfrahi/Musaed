import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import BackendMetricsPanel from './BackendMetricsPanel';

/**
 * Tests for BackendMetricsPanel — the frontend consumer of
 * `cmd_metrics_snapshot` (audit CONFIG-01 / DC-02).
 */

const snapshotMock = vi.fn();

vi.mock('@/lib/ipc', () => ({
  metricsApi: {
    snapshot: (...args: unknown[]) => snapshotMock(...args),
  },
}));

vi.mock('@/store/settings-store', () => ({
  useLanguage: () => 'en',
}));

vi.mock('@/lib/i18n', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, string | number | boolean>) =>
      vars ? `${key} ${JSON.stringify(vars)}` : key,
  }),
}));

const zeroStats = { count: 0, meanMs: 0, p95Ms: 0, p99Ms: 0 };
const emptySnapshot = {
  chatLatency: zeroStats,
  searchLatency: zeroStats,
  ragIndexDuration: zeroStats,
};
// Fractional values on purpose: the panel must round mean/p95/p99 uniformly.
const populatedSnapshot = {
  chatLatency: { count: 3, meanMs: 250.6, p95Ms: 480.2, p99Ms: 512.9 },
  searchLatency: { count: 1, meanMs: 120.4, p95Ms: 120.4, p99Ms: 120.4 },
  ragIndexDuration: zeroStats,
};

describe('BackendMetricsPanel', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    snapshotMock.mockReset();
    snapshotMock.mockResolvedValue(JSON.parse(JSON.stringify(populatedSnapshot)));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders the title and empty state when every sample count is zero', async () => {
    snapshotMock.mockResolvedValue(JSON.parse(JSON.stringify(emptySnapshot)));
    render(<BackendMetricsPanel />);
    await vi.advanceTimersByTimeAsync(0);

    expect(screen.getByText('settings.backendMetrics.title')).toBeInTheDocument();
    expect(screen.getByText('settings.backendMetrics.noSamples')).toBeInTheDocument();
    expect(screen.queryByText('settings.backendMetrics.chatLatency')).not.toBeInTheDocument();
  });

  it('renders metric rows with uniformly rounded latencies', async () => {
    render(<BackendMetricsPanel />);
    await vi.advanceTimersByTimeAsync(0);

    expect(screen.getByText('settings.backendMetrics.chatLatency')).toBeInTheDocument();
    expect(screen.getByText('settings.backendMetrics.searchLatency')).toBeInTheDocument();
    expect(screen.getByText('settings.backendMetrics.ragIndex')).toBeInTheDocument();
    expect(screen.getByText('settings.backendMetrics.samples {"count":3}')).toBeInTheDocument();

    // 250.6 → 251, 480.2 → 480, 512.9 → 513 — one rounding rule for
    // mean/p95/p99 (audit F4).
    expect(screen.getByText('settings.backendMetrics.ms {"ms":251}')).toBeInTheDocument();
    expect(screen.getByText('settings.backendMetrics.ms {"ms":480}')).toBeInTheDocument();
    expect(screen.getByText('settings.backendMetrics.ms {"ms":513}')).toBeInTheDocument();
    // Must not borrow the IPC-latency panel's key (audit finding 5).
    expect(screen.queryByText(/settings\.ipcLatency\.latencyMs/)).not.toBeInTheDocument();
  });

  it('polls the snapshot endpoint on the fixed interval', async () => {
    render(<BackendMetricsPanel />);
    await vi.advanceTimersByTimeAsync(0);
    const callsAfterMount = snapshotMock.mock.calls.length;

    await vi.advanceTimersByTimeAsync(2000);
    expect(snapshotMock.mock.calls.length).toBeGreaterThan(callsAfterMount);

    await vi.advanceTimersByTimeAsync(2000);
    expect(snapshotMock.mock.calls.length).toBeGreaterThan(callsAfterMount + 1);
  });

  it('stops polling after unmount', async () => {
    const { unmount } = render(<BackendMetricsPanel />);
    await vi.advanceTimersByTimeAsync(0);
    unmount();

    const callsAtUnmount = snapshotMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(8000);
    expect(snapshotMock.mock.calls.length).toBe(callsAtUnmount);
  });

  it('survives snapshot rejections and keeps polling (audit L-2)', async () => {
    snapshotMock.mockRejectedValueOnce(new Error('ipc down'));
    render(<BackendMetricsPanel />);

    // Must not throw an unhandled rejection and must poll again next tick.
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2000);

    expect(snapshotMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('settings.backendMetrics.title')).toBeInTheDocument();
  });
});
