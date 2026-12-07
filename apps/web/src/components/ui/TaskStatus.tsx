'use client';

import { useEffect, useMemo, useState } from 'react';
import { useModelStore } from '@/store/model-store';
import { useSettingsStore } from '@/store/settings-store';
import { useTranslation } from '@/lib/i18n';
import { Loader2 } from 'lucide-react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { checkIsTauri, trayApi } from '@/lib/ipc';
import { config } from '@/lib/config';
import type { BackgroundTaskStatus } from '@musaed/contracts';

/** Poll cadence for the Rust background-task registry (cheap in-memory read). */
const POLL_INTERVAL_MS = 2000;

/** i18n keys for the tray-reported task kinds rendered as chips here. */
const KIND_LABEL_KEYS = {
  chat: 'tray.taskKind.chat',
  ragIndex: 'tray.taskKind.ragIndex',
} as const;

type ChipTask = BackgroundTaskStatus & { kind: keyof typeof KIND_LABEL_KEYS };

/**
 * Type guard for chip-renderable task kinds. Model pulls are rendered
 * event-driven with live progress; any *future* Rust task kind without a
 * chip label is skipped rather than hitting an undefined i18n key
 * (audit F3) — the wire schema would also reject it, this is defense in depth.
 */
const isChipTask = (task: BackgroundTaskStatus): task is ChipTask =>
  task.kind === 'chat' || task.kind === 'ragIndex';

type PullEntry = [string, { progress?: number } | null];

type Translator = ReturnType<typeof useTranslation>['t'];

/**
 * Clamps pull progress to 0–100 for rendering. The wire schema bounds the
 * value only as `.finite()`, so a misbehaving backend could send 150 or -10;
 * the clamp is defense in depth, and the out-of-range case is surfaced in
 * dev rather than silently swallowed (review round 3, #9).
 */
const clampProgress = (value: number): number => {
  if (value < 0 || value > 100) {
    if (!config.isProd) {
      console.warn(`[TaskStatus] pull progress out of range: ${value}`);
    }
    return Math.min(100, Math.max(0, value));
  }
  return value;
};

/** Inner content of the model-pull chip (shared by both motion variants). */
const PullChipContent = ({
  name,
  status,
  t,
}: {
  name: string;
  status: PullEntry[1];
  t: Translator;
}) => (
  <>
    <div className="relative flex items-center justify-center">
      <Loader2 size={14} className="animate-spin text-blue-500" aria-hidden="true" />
      {status?.progress !== undefined && (
        <div className="absolute inset-0 flex items-center justify-center" />
      )}
    </div>

    <div className="flex min-w-0 flex-col">
      <div className="flex items-center gap-2">
        <span className="caption-md max-w-[100px] truncate font-bold text-zinc-900 dark:text-zinc-100">
          {name === 'current' ? t('library.pulling') : name}
        </span>
        {status?.progress !== undefined && (
          <span className="caption-xs font-mono font-black text-blue-600 dark:text-blue-400">
            {clampProgress(status.progress)}%
          </span>
        )}
      </div>
      <span className="caption-xs leading-none font-bold tracking-[0.1em] uppercase">
        {t('library.pulling')}
      </span>
    </div>
  </>
);

const PullChipClass =
  'shadow-native flex items-center gap-3 rounded-md border border-zinc-200 bg-zinc-100 py-1.5 ps-3 pe-4 dark:border-zinc-700 dark:bg-zinc-800/80';

/** Live background-task chips reported by the Rust tray registry. */
const TrayTaskChips = ({ tasks, t }: { tasks: ChipTask[]; t: Translator }) => (
  <>
    {tasks.map((task) => (
      <span
        // Stable identity: the Rust registry pushes at most ONE entry per
        // kind (tray.rs `get_background_status`), so `kind` is unique and
        // stable — index-based keys would force remounts if ordering ever
        // changed (review round 3, #10).
        key={task.kind}
        data-testid={`tray-task-${task.kind}`}
        className="caption-xs flex items-center gap-1.5 rounded-md border border-zinc-200 bg-zinc-100 px-2 py-1 font-bold text-zinc-600 dark:border-zinc-700 dark:bg-zinc-800/80 dark:text-zinc-300"
        role="status"
      >
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-blue-500" aria-hidden="true" />
        {t(KIND_LABEL_KEYS[task.kind], { count: task.count })}
      </span>
    ))}
  </>
);

const TaskStatus = () => {
  const pullStatus = useModelStore((s) => s.pullStatus);
  const language = useSettingsStore((s) => s.globalSettings.language);
  const { t } = useTranslation(language);
  const shouldReduceMotion = useReducedMotion() ?? false;

  // Background-task truth from the Rust abort-handle registries
  // (`cmd_tray_get_background_status`). Polled so chat streams and RAG
  // indexing — which have no dedicated progress events on this surface —
  // still indicate that closing the window would minimize to tray.
  const [backgroundTasks, setBackgroundTasks] = useState<BackgroundTaskStatus[]>([]);

  useEffect(() => {
    if (!checkIsTauri()) return undefined;
    let cancelled = false;
    const poll = async () => {
      try {
        const response = await trayApi.getBackgroundStatus();
        if (!cancelled) setBackgroundTasks(response?.tasks ?? []);
      } catch {
        // IPC failures are non-fatal — keep the previous state and retry on
        // the next tick instead of raising unhandled rejections (audit L-2).
      }
    };
    void poll();
    const id = setInterval(() => void poll(), POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  const activeTasks = useMemo(() => {
    return Object.entries(pullStatus).filter(([_, status]) => status !== null);
  }, [pullStatus]);

  // Model pulls are rendered below event-driven with live progress; the tray
  // query contributes the other two kinds (chat streams, RAG indexing).
  const trayTasks = useMemo(() => backgroundTasks.filter(isChipTask), [backgroundTasks]);

  if (activeTasks.length === 0 && trayTasks.length === 0) return null;

  // We show the first active pull. Ollama usually processes pulls sequentially.
  const [name, status] = activeTasks[0] ?? ['', null];

  if (shouldReduceMotion) {
    return (
      <div className="flex items-center gap-2">
        {activeTasks.length > 0 && (
          <div className={PullChipClass}>
            <PullChipContent name={name} status={status} t={t} />
          </div>
        )}
        <TrayTaskChips tasks={trayTasks} t={t} />
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2">
      {activeTasks.length > 0 && (
        <AnimatePresence mode="wait">
          <motion.div
            key={name}
            initial={{ opacity: 0, y: -10, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 10, scale: 0.95 }}
            className={PullChipClass}
          >
            <PullChipContent name={name} status={status} t={t} />
          </motion.div>
        </AnimatePresence>
      )}
      <TrayTaskChips tasks={trayTasks} t={t} />
    </div>
  );
};

export default TaskStatus;
