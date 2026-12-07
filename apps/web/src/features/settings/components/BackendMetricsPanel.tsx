'use client';

import { useEffect, useState } from 'react';
import { Cpu } from 'lucide-react';
import { metricsApi } from '@/lib/ipc';
import type { MetricStats, MetricsSnapshot } from '@musaed/contracts';
import { useLanguage } from '@/store/settings-store';
import { useTranslation } from '@/lib/i18n';

/**
 * Polling cadence. Mirrors `IpcLatencyPanel` (2 s) — each snapshot *drains*
 * the backend's in-process sample vectors (`src-tauri/src/metrics/mod.rs`),
 * so continuous polling both refreshes the view and bounds backend memory.
 */
const SNAPSHOT_INTERVAL_MS = 2000;

type MetricRow = {
  /** i18n key for the metric label */
  labelKey: string;
  stats: MetricStats;
};

const MetricRowView = ({
  label,
  samplesLabel,
  meanLabel,
  p95Label,
  p99Label,
}: {
  label: string;
  samplesLabel: string;
  meanLabel: string;
  p95Label: string;
  p99Label: string;
}) => (
  <li className="caption-xs flex items-center justify-between gap-2 py-2" role="listitem">
    <div className="flex min-w-0 flex-1 flex-col">
      <span className="truncate font-medium text-zinc-700 dark:text-zinc-200">{label}</span>
      <span className="caption-xs font-medium tracking-normal text-zinc-400">{samplesLabel}</span>
    </div>
    <div className="flex shrink-0 items-center gap-3 font-mono text-zinc-500">
      <span>{meanLabel}</span>
      <span>{p95Label}</span>
      <span>{p99Label}</span>
    </div>
  </li>
);

/**
 * Compact diagnostics panel surfacing the *native-side* performance metrics
 * recorded by the Rust backend (`cmd_metrics_snapshot`): chat
 * time-to-first-token, RAG search, and RAG indexing latencies (mean / p95 /
 * p99 over the rolling window).
 *
 * Complements {@link IpcLatencyPanel}, which measures the frontend IPC bridge.
 * Polled on a fixed 2 s cadence; each poll drains the backend samples.
 */
const BackendMetricsPanel = () => {
  const language = useLanguage();
  const { t } = useTranslation(language);
  const [snapshot, setSnapshot] = useState<MetricsSnapshot | null>(null);

  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      try {
        const next = await metricsApi.snapshot();
        if (!cancelled) setSnapshot(next);
      } catch {
        // Snapshot failures (IPC timeout, backend hiccup) are non-fatal —
        // keep the panel alive and retry on the next tick (audit L-2).
      }
    };
    void poll();
    const id = setInterval(() => void poll(), SNAPSHOT_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  const rows: MetricRow[] | null = snapshot
    ? [
        { labelKey: 'settings.backendMetrics.chatLatency', stats: snapshot.chatLatency },
        { labelKey: 'settings.backendMetrics.searchLatency', stats: snapshot.searchLatency },
        { labelKey: 'settings.backendMetrics.ragIndex', stats: snapshot.ragIndexDuration },
      ]
    : null;

  return (
    <div className="flex flex-col gap-3 rounded-md border border-zinc-100 p-4 dark:border-zinc-800">
      <div className="flex items-center justify-between gap-2">
        <div className="text-body flex items-center gap-2 font-medium">
          <Cpu size={14} className="text-zinc-400" />
          <label>{t('settings.backendMetrics.title')}</label>
        </div>
      </div>

      <p className="caption-md font-medium text-zinc-400">
        {t('settings.backendMetrics.description')}
      </p>

      {rows === null || rows.every((row) => row.stats.count === 0) ? (
        <p className="caption-xs py-4 text-center font-medium text-zinc-400 italic">
          {t('settings.backendMetrics.noSamples')}
        </p>
      ) : (
        <ul className="divide-y divide-zinc-100 dark:divide-zinc-800" role="list">
          {rows.map((row) => (
            <MetricRowView
              key={row.labelKey}
              label={t(row.labelKey)}
              samplesLabel={t('settings.backendMetrics.samples', { count: row.stats.count })}
              // All three percentiles share one rounding rule for display
              // consistency (audit F4), and use this panel's own i18n key
              // rather than borrowing from the IPC-latency panel (audit #5).
              meanLabel={t('settings.backendMetrics.ms', { ms: Math.round(row.stats.meanMs) })}
              p95Label={t('settings.backendMetrics.ms', { ms: Math.round(row.stats.p95Ms) })}
              p99Label={t('settings.backendMetrics.ms', { ms: Math.round(row.stats.p99Ms) })}
            />
          ))}
        </ul>
      )}
    </div>
  );
};

export default BackendMetricsPanel;
