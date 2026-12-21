'use client';

import { Component, type ErrorInfo, type ReactNode } from 'react';
import { RefreshCw, AlertTriangle, WifiOff, HelpCircle } from 'lucide-react';
import { useTranslation } from '@/lib/i18n';
import { useSettingsStore } from '@/store/settings-store';
import { logger } from '@/lib/logger';
import { openerApi } from '@/lib/ipc';
import { sanitizeError } from '@musaed/contracts';
import { config } from '@/lib/config';
import { Button } from '@/components/ui/button';

/** Custom fallback renderer for contained boundaries. `reset` clears the
 * trapped error so the guarded subtree re-renders in place. */
type FallbackRender = (info: { error: Error | null; reset: () => void }) => ReactNode;

interface Props {
  children: ReactNode;
  t: (key: string) => string;
  /**
   * Values whose change clears a trapped error so children render again in
   * place. Compared element-wise between renders: a freshly-created array
   * with equal elements never resets, so unrelated parent re-renders cannot
   * clear a live error (or loop a tripped boundary).
   */
  resetKeys?: unknown[];
  /** Renders the error UI instead of the built-in full-page fallback. */
  fallback?: FallbackRender;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorType: 'network' | 'ollama' | 'general';
}

/**
 * Whether any resetKeys value actually changed between renders. `undefined`
 * counts as an empty list, matching the "no keys" default, so adding or
 * removing the prop while tripped also recovers.
 */
const resetKeysChanged = (prev: Props['resetKeys'], next: Props['resetKeys']): boolean => {
  const prevKeys = prev ?? [];
  const nextKeys = next ?? [];
  if (prevKeys.length !== nextKeys.length) return true;
  return nextKeys.some((key, index) => !Object.is(key, prevKeys[index]));
};

class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null,
    errorType: 'general',
  };

  public static getDerivedStateFromError(error: Error): State {
    let errorType: 'network' | 'ollama' | 'general' = 'general';

    if (error.message.includes('Ollama')) errorType = 'ollama';
    if (error.message.includes('network') || error.message.includes('connect'))
      errorType = 'network';

    return { hasError: true, error, errorType };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    logger.error('Uncaught application error', {
      error: error.message,
      stack: error.stack,
      componentStack: errorInfo.componentStack,
    });
  }

  public componentDidUpdate(prevProps: Props) {
    // In-place recovery: when the caller signals that the guarded region
    // changed (resetKeys, e.g. the active conversation or its message count)
    // while this boundary is tripped, clear the error so the subtree renders
    // again instead of waiting for a reload. Unchanged keys leave the error
    // in place — a deterministically-failing subtree re-trips immediately and
    // stays tripped rather than looping render → catch → reset.
    if (this.state.hasError && resetKeysChanged(prevProps.resetKeys, this.props.resetKeys)) {
      this.setState({ hasError: false, error: null, errorType: 'general' });
    }
  }

  private resetInPlace = () => {
    this.setState({ hasError: false, error: null, errorType: 'general' });
  };

  private getErrorUI = () => {
    const { t } = this.props;
    const { error, errorType } = this.state;

    switch (errorType) {
      case 'network':
        return {
          icon: WifiOff,
          title: t('error.networkError'),
          description: t('error.checkConnection'),
          actions: [
            {
              label: t('error.refresh'),
              onClick: () => window.location.reload(),
              primary: true,
            },
          ],
        };

      case 'ollama':
        return {
          icon: AlertTriangle,
          title: t('error.ollamaError'),
          description: t('error.startOllama'),
          actions: [
            {
              label: t('error.downloadOllama'),
              onClick: () => openerApi.openUrl('https://ollama.ai'),
              primary: true,
            },
            {
              label: t('common.retry'),
              onClick: () => window.location.reload(),
              primary: false,
            },
          ],
        };

      default:
        return {
          icon: AlertTriangle,
          title: t('error.somethingWentWrong'),
          description: error?.message || t('error.unknownError'),
          actions: [
            {
              label: t('error.refresh'),
              onClick: () => window.location.reload(),
              primary: true,
            },
            {
              label: t('error.report'),
              onClick: () => openerApi.openUrl('https://github.com/Alfrahi/Musaed/issues'),
              primary: false,
            },
          ],
        };
    }
  };

  public render() {
    const { t, fallback } = this.props;

    if (this.state.hasError) {
      // Contained (feature-level) boundaries supply their own fallback —
      // typically a localized in-region notice whose retry resets in place.
      // Without one, the built-in full-page UI renders as before.
      if (fallback) {
        return fallback({ error: this.state.error, reset: this.resetInPlace });
      }

      const errorUI = this.getErrorUI();
      const Icon = errorUI.icon;

      return (
        <div className="flex h-screen items-center justify-center bg-white ps-4 pe-4 dark:bg-zinc-950">
          <div className="w-full max-w-md space-y-6 text-center">
            <div className="ms-auto me-auto flex h-16 w-16 items-center justify-center rounded-full bg-red-100 dark:bg-red-900/20">
              <Icon size={24} className="text-red-600 dark:text-red-400" />
            </div>

            <div className="space-y-2">
              <h2 className="text-2xl font-bold text-zinc-900 dark:text-zinc-100">
                {errorUI.title}
              </h2>
              <p className="text-body text-zinc-600 dark:text-zinc-400">{errorUI.description}</p>
            </div>

            {this.state.errorType === 'general' && this.state.error && config.isDev && (
              <details className="text-start">
                <summary className="caption-md duration-fast cursor-pointer font-bold tracking-widest text-zinc-500 uppercase transition-colors hover:text-zinc-700">
                  <HelpCircle size={14} className="me-1 inline" />
                  {t('error.details')}
                </summary>
                <pre className="caption-xs mbs-2 max-h-24 overflow-auto rounded bg-zinc-100 p-2 text-zinc-700 dark:bg-zinc-900 dark:text-zinc-300">
                  {sanitizeError(this.state.error).message}
                </pre>
              </details>
            )}

            <div className="flex flex-col gap-2">
              {errorUI.actions.map((action, idx) => (
                <Button
                  key={idx}
                  variant={action.primary ? 'secondary' : 'outline'}
                  onClick={action.onClick}
                >
                  <RefreshCw size={14} />
                  {action.label}
                </Button>
              ))}
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

const ErrorBoundaryWithTranslation = ({
  children,
  resetKeys,
  fallback,
}: {
  children: ReactNode;
  resetKeys?: unknown[];
  fallback?: FallbackRender;
}) => {
  const globalSettings = useSettingsStore((s) => s.globalSettings);
  const { t } = useTranslation(globalSettings.language);

  return (
    <ErrorBoundary t={t} resetKeys={resetKeys} fallback={fallback}>
      {children}
    </ErrorBoundary>
  );
};

export default ErrorBoundaryWithTranslation;
