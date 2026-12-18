'use client';

import { useRef, useState, useCallback } from 'react';
import { useTranslation } from '@/lib/i18n';
import { useLanguage } from '@/store/settings-store';
import { checkIsTauri, logApi, dialogApi } from '@/lib/ipc';
import { logger } from '@/lib/logger';
import toast from 'react-hot-toast';

/**
 * Hook for managing system log viewing and deletion actions.
 *
 * Logs are the tail of the backend's rotating log file, fetched through
 * the dedicated read command; JSON lines are parsed for display by the
 * viewer and everything else renders as raw text.
 *
 * Failure policy: a failed read (backend error or timeout) keeps the
 * currently displayed lines — only a successful read replaces them. Each
 * fetch is sequence-tagged so a late-resolving stale fetch cannot clobber
 * the result of a newer fetch (e.g. the refresh issued after a clear).
 */
export function useLogActions() {
  const [logs, setLogs] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const fetchSequence = useRef(0);
  const language = useLanguage();
  const { t } = useTranslation(language);
  const isTauri = checkIsTauri();

  /**
   * Fetches the most recent log lines from the rotating backend log file.
   */
  const fetchLogs = useCallback(async () => {
    if (!isTauri) return;
    const sequence = ++fetchSequence.current;
    setIsLoading(true);
    try {
      const result = await logApi.read();
      // A superseded fetch (newer fetch or post-clear refresh in flight)
      // must not overwrite newer results.
      if (sequence !== fetchSequence.current) return;
      // `null` means the backend reported a failure (already toasted by
      // the bridge) — keep the currently displayed lines.
      if (Array.isArray(result)) {
        setLogs(result);
      }
    } catch (err) {
      if (sequence !== fetchSequence.current) return;
      logger.error('Failed to fetch logs', { error: err });
      toast.error(t('error.genericError'));
    } finally {
      if (sequence === fetchSequence.current) {
        setIsLoading(false);
      }
    }
  }, [isTauri, t]);

  /**
   * Clears the backend log file after the user confirms, then refreshes
   * the viewer from the cleared file. The refresh supersedes any fetch
   * started before the clear, so pre-clear lines cannot repopulate.
   */
  const clearLogs = useCallback(async () => {
    if (!isTauri) return;

    const confirmed = await dialogApi.ask(t('logs.clearLogs'), t('logs.confirmClear'), 'warning');

    if (confirmed) {
      try {
        await logApi.clear();
        logger.info('System logs cleared');
        await fetchLogs();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error('Failed to clear logs', { error: message });
        toast.error(t('error.genericError'));
      }
    }
  }, [isTauri, t, fetchLogs]);

  return {
    logs,
    isLoading,
    fetchLogs,
    clearLogs,
  };
}
