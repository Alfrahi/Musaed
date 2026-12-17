'use client';

import React, { useRef } from 'react';
import {
  CheckCircle2,
  Download,
  Loader2,
  Trash2,
  Zap,
  ShieldCheck,
  Eye,
  Code,
  BrainCircuit,
  HardDrive,
  XCircle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useTranslation } from '@/lib/i18n';
import { type Language } from '@musaed/contracts';
import { Button } from '@/components/ui/button';

interface ModelCardProps {
  name: string;
  description?: string;
  size?: number | string | null;
  details?: {
    parameterSize?: string | null;
    quantizationLevel?: string | null;
    family?: string | null;
  };
  isDownloaded: boolean;
  /**
   * Live pull state for this model. `status` carries the raw, untranslated
   * pull status — state detection (e.g. completion) must use it so behavior is
   * locale-independent. `label` is the translated text rendered for display.
   */
  pullStatus?: {
    status: string;
    label: string;
    progress?: number;
    completed?: number;
    total?: number;
  };
  onPull?: (name: string) => void;
  onAbortPull?: (name: string) => void;
  onDelete?: (name: string) => void;
  language: Language;
  variant?: 'featured' | 'installed';
}

/** Detect model capabilities from its name. */
const getModelCapabilities = (name: string) => {
  const lower = name.toLowerCase();
  return {
    isVision: lower.includes('llava') || lower.includes('vision'),
    isCode: lower.includes('code') || lower.includes('coder'),
    isReasoning: lower.includes('r1') || lower.includes('reasoner'),
  };
};

/** Detect hardware requirements from parameter size. */
const getHardwareFit = (paramSize: string | null | undefined) => {
  const lower = paramSize?.toLowerCase() || '';
  return {
    isHeavy: lower.includes('70b') || lower.includes('110b') || lower.includes('405b'),
    isLight: lower.includes('1b') || lower.includes('3b') || lower.includes('8b'),
  };
};

/** Compact row variant for the installed models list. */
const InstalledModelCard = ({
  name,
  details,
  displaySize,
  onDelete,
  language,
}: {
  name: string;
  displaySize: string | null;
  details?: ModelCardProps['details'];
  isReasoning: boolean;
  isCode: boolean;
  onDelete?: (name: string) => void;
  language: Language;
}) => {
  const { t } = useTranslation(language);
  const { isHeavy } = getHardwareFit(details?.parameterSize);

  return (
    <div className="group flex items-center justify-between rounded-md border border-zinc-200 bg-white p-4 transition-all hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-800/50 dark:hover:border-zinc-700">
      <div className="flex items-center gap-4">
        <div className="flex h-10 w-10 items-center justify-center rounded-md bg-zinc-100 text-zinc-500 dark:bg-zinc-800">
          <Zap size={18} />
        </div>
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-body font-bold">{name}</h3>
            {details?.parameterSize && (
              <span
                className={cn(
                  'caption-xs rounded-sm px-1.5 py-0.5 font-semibold tracking-tighter',
                  isHeavy
                    ? 'bg-red-100 text-red-600 dark:bg-red-900/30'
                    : 'bg-zinc-100 text-zinc-500 dark:bg-zinc-800'
                )}
              >
                {details.parameterSize}
              </span>
            )}
          </div>
          <InstalledModelMeta displaySize={displaySize} details={details} />
        </div>
      </div>
      <div className="flex items-center gap-2">
        <div className="caption-xs flex items-center gap-1 rounded-md bg-green-50 px-2 py-1 font-semibold text-green-600 dark:bg-green-900/20 dark:text-green-400">
          <ShieldCheck size={12} />
          {t('common.ready')}
        </div>
        {onDelete && (
          <Button
            variant="ghost"
            size="icon"
            onClick={() => onDelete(name)}
            className="rounded-md text-zinc-400 hover:bg-red-50 hover:text-red-500 dark:hover:bg-red-900/20"
          >
            <Trash2 size={18} />
          </Button>
        )}
      </div>
    </div>
  );
};

/** Size and quantization badges for installed row. */
const InstalledModelMeta = ({
  displaySize,
  details,
}: {
  displaySize: string | null;
  details?: ModelCardProps['details'];
}) => (
  <div className="mbs-1 flex items-center gap-3">
    {displaySize && (
      <span className="caption-xs flex items-center gap-1 font-medium tracking-normal text-zinc-400">
        <HardDrive size={12} />
        {displaySize}
      </span>
    )}
    {details?.quantizationLevel && (
      <span className="caption-xs font-mono text-zinc-400">{details.quantizationLevel}</span>
    )}
  </div>
);

/** Capability badges (Vision, Code, Reasoning). */
const CapabilityBadges = ({
  isVision,
  isCode,
  isReasoning,
  t,
}: ReturnType<typeof getModelCapabilities> & { t: (k: string) => string }) => (
  <div className="flex gap-1">
    {isVision && (
      <span title={t('library.visionCapable')}>
        <Eye size={14} className="text-purple-500" />
      </span>
    )}
    {isCode && (
      <span title={t('library.codingSpecialized')}>
        <Code size={14} className="text-blue-500" />
      </span>
    )}
    {isReasoning && (
      <span title={t('library.reasoningModel')}>
        <BrainCircuit size={14} className="text-amber-500" />
      </span>
    )}
  </div>
);

/** Hardware fit badge (Fast / High Resource). */
const HardwareBadge = ({
  isLight,
  isHeavy,
  t,
}: ReturnType<typeof getHardwareFit> & { t: (k: string) => string }) => {
  if (isLight) {
    return (
      <span className="caption-xs rounded-sm bg-green-100 px-1.5 py-0.5 font-semibold tracking-tighter text-green-600 dark:bg-green-900/20">
        {t('library.fastLowVram')}
      </span>
    );
  }
  if (isHeavy) {
    return (
      <span className="caption-xs rounded-sm bg-orange-100 px-1.5 py-0.5 font-semibold tracking-tighter text-orange-600 dark:bg-orange-900/20">
        {t('library.highResource')}
      </span>
    );
  }
  return null;
};

/** Download progress bar or pull button. */
const PullControl = ({
  name,
  isDownloaded,
  pullStatus,
  onPull,
  onAbortPull,
  language,
}: {
  name: string;
  isDownloaded: boolean;
  pullStatus?: {
    status: string;
    label: string;
    progress?: number;
    completed?: number;
    total?: number;
  };
  onPull?: (name: string) => void;
  onAbortPull?: (name: string) => void;
  language: Language;
}) => {
  const { t, formatNumber } = useTranslation(language);

  if (pullStatus) {
    return (
      <PullProgressBar
        pullStatus={pullStatus}
        formatNumber={formatNumber}
        onAbortPull={onAbortPull ? () => onAbortPull(name) : undefined}
        t={t}
      />
    );
  }

  return (
    <Button
      variant={isDownloaded ? 'ghost' : 'secondary'}
      size="md"
      onClick={() => onPull?.(name)}
      disabled={isDownloaded}
      className={cn('w-full', isDownloaded && 'cursor-default text-zinc-400')}
    >
      {isDownloaded ? (
        t('library.installed', { count: 1 })
      ) : (
        <>
          <Download size={14} className="mirror-rtl" />
          {t('library.pullModel')}
        </>
      )}
    </Button>
  );
};

/** Format bytes as human-readable string. */
const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

/** Format seconds as human-readable duration. */
const formatDuration = (seconds: number): string => {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
};

/** Progress bar during model pull with bytes/sec, ETA, and Cancel. */
const PullProgressBar = ({
  pullStatus,
  formatNumber,
  onAbortPull,
  t,
}: {
  pullStatus: {
    status: string;
    label: string;
    progress?: number;
    completed?: number;
    total?: number;
  };
  formatNumber: (n: number) => string;
  onAbortPull?: () => void;
  t: (key: string, values?: Record<string, string | number | boolean>) => string;
}) => {
  const prevCompletedRef = useRef<number | undefined>(undefined);
  const prevTimeRef = useRef<number>(Date.now());
  const rateRef = useRef<number>(0);

  // Compute download rate (bytes/sec) from consecutive completed-bytes samples.
  if (
    pullStatus.completed != null &&
    prevCompletedRef.current != null &&
    pullStatus.completed > prevCompletedRef.current
  ) {
    const now = Date.now();
    const deltaBytes = pullStatus.completed - prevCompletedRef.current;
    const deltaMs = now - prevTimeRef.current;
    if (deltaMs > 0) {
      // Exponential moving average (α=0.3) to smooth jitter.
      const instantRate = (deltaBytes / deltaMs) * 1000;
      rateRef.current =
        rateRef.current === 0 ? instantRate : rateRef.current * 0.7 + instantRate * 0.3;
    }
  }
  prevCompletedRef.current = pullStatus.completed;
  prevTimeRef.current = Date.now();

  // ETA from remaining bytes / current rate.
  const eta =
    pullStatus.total != null &&
    pullStatus.completed != null &&
    rateRef.current > 0 &&
    pullStatus.total > pullStatus.completed
      ? (pullStatus.total - pullStatus.completed) / rateRef.current
      : undefined;

  // Completion is detected on the raw status string; the display label is
  // already translated and must never be matched against.
  const isSuccess = pullStatus.status.toLowerCase().includes('success');

  return (
    <div className="space-y-2">
      <div className="caption-xs flex items-center justify-between font-medium tracking-normal text-zinc-500">
        <span className="flex items-center gap-2">
          {isSuccess ? (
            <CheckCircle2 size={12} className="text-green-500" />
          ) : (
            <Loader2 size={12} className="animate-spin text-blue-500" />
          )}
          {pullStatus.label}
        </span>
        <span className="flex items-center gap-2">
          {pullStatus.progress !== undefined && (
            <span className="font-mono">{formatNumber(pullStatus.progress)}%</span>
          )}
          {onAbortPull && !isSuccess && (
            <Button
              variant="ghost"
              size="icon"
              onClick={onAbortPull}
              className="focus-ring h-auto w-auto p-0 hover:text-red-500"
              aria-label={t('library.cancelPull')}
              title={t('library.cancelPull')}
            >
              <XCircle size={14} />
            </Button>
          )}
        </span>
      </div>
      {pullStatus.progress !== undefined && (
        <div className="h-1 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
          <div
            className="duration-slow h-full bg-blue-500 transition-all"
            style={{ width: `${pullStatus.progress}%` }}
          />
        </div>
      )}
      {(rateRef.current > 0 || eta != null) && !isSuccess && (
        <div className="caption-xs flex items-center gap-3 font-mono text-zinc-400">
          {rateRef.current > 0 && (
            <span>{t('library.bytesPerSec', { rate: formatBytes(rateRef.current) })}</span>
          )}
          {eta != null && <span>{t('library.eta', { time: formatDuration(eta) })}</span>}
        </div>
      )}
    </div>
  );
};

/** Featured card variant for the model library grid. */
const FeaturedModelCard = ({
  name,
  description,
  isDownloaded,
  pullStatus,
  onPull,
  onAbortPull,
  language,
  capabilities,
  hardwareFit,
}: {
  name: string;
  description?: string;
  isDownloaded: boolean;
  pullStatus?: {
    status: string;
    label: string;
    progress?: number;
    completed?: number;
    total?: number;
  };
  onPull?: (name: string) => void;
  onAbortPull?: (name: string) => void;
  language: Language;
  capabilities: ReturnType<typeof getModelCapabilities>;
  hardwareFit: ReturnType<typeof getHardwareFit>;
}) => {
  const { t } = useTranslation(language);
  return (
    <div
      className={cn(
        'group duration-slow flex h-full flex-col justify-between rounded-md border p-4 transition-all',
        isDownloaded
          ? 'border-blue-100 bg-blue-50/30 dark:border-blue-900/30 dark:bg-blue-900/10'
          : 'shadow-raised border-zinc-200 bg-white hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-800/50 dark:hover:border-zinc-700'
      )}
    >
      <FeaturedModelHeader
        name={name}
        description={description}
        isDownloaded={isDownloaded}
        capabilities={capabilities}
        t={t}
      />
      <div className="mbs-6">
        <div className="mbe-4 flex items-center gap-2">
          <HardwareBadge {...hardwareFit} t={t} />
        </div>
        <PullControl
          name={name}
          isDownloaded={isDownloaded}
          pullStatus={pullStatus}
          onPull={onPull}
          onAbortPull={onAbortPull}
          language={language}
        />
      </div>
    </div>
  );
};

/** Header section of the featured card: name, badges, description. */
const FeaturedModelHeader = ({
  name,
  description,
  isDownloaded,
  capabilities,
  t,
}: {
  name: string;
  description?: string;
  isDownloaded: boolean;
  capabilities: ReturnType<typeof getModelCapabilities>;
  t: (k: string) => string;
}) => (
  <div className="space-y-3">
    <div className="flex items-start justify-between">
      <div className="min-w-0">
        <div className="mbe-1 flex flex-wrap items-center gap-2">
          <h3 className="truncate text-lg font-bold transition-colors group-hover:text-blue-600 dark:group-hover:text-blue-400">
            {name}
          </h3>
          <CapabilityBadges {...capabilities} t={t} />
        </div>
        {description && (
          <p className="text-caption mbs-1 line-clamp-2 leading-relaxed text-zinc-500 dark:text-zinc-400">
            {description}
          </p>
        )}
      </div>
      {isDownloaded && (
        <div className="shrink-0 rounded-md bg-green-100 p-1.5 text-green-600 dark:bg-green-900/30 dark:text-green-400">
          <CheckCircle2 size={16} />
        </div>
      )}
    </div>
  </div>
);

/** Main ModelCard — delegates to installed or featured variant. */
const ModelCard = ({
  name,
  description,
  size,
  details,
  isDownloaded,
  pullStatus,
  onPull,
  onAbortPull,
  onDelete,
  language,
  variant = 'featured',
}: ModelCardProps) => {
  const { formatFileSize } = useTranslation(language);

  const displaySize = size ? (typeof size === 'string' ? size : formatFileSize(size)) : null;
  const capabilities = getModelCapabilities(name);
  const hardwareFit = getHardwareFit(details?.parameterSize);

  if (variant === 'installed') {
    return (
      <InstalledModelCard
        name={name}
        displaySize={displaySize}
        details={details}
        isReasoning={capabilities.isReasoning}
        isCode={capabilities.isCode}
        onDelete={onDelete}
        language={language}
      />
    );
  }

  return (
    <FeaturedModelCard
      name={name}
      description={description}
      isDownloaded={isDownloaded}
      pullStatus={pullStatus}
      onPull={onPull}
      onAbortPull={onAbortPull}
      language={language}
      capabilities={capabilities}
      hardwareFit={hardwareFit}
    />
  );
};

export default React.memo(ModelCard);
