import { useState, useCallback } from 'react';
import { stripThinkingBlocks, type Message } from '@musaed/contracts';
import { logger } from '@/lib/logger';

/** How long the copied check-icon feedback stays visible. */
const COPY_FEEDBACK_MS = 2000;

/**
 * Hook for handling message copy operations with feedback.
 *
 * `overrideText` lets callers copy something other than the full message
 * (e.g. the user's current text selection captured by the context menu).
 */
export type UseMessageActionsResult = {
  /** Whether a copy just happened (drives the check-icon feedback). */
  copied: boolean;
  /** Copies the message (or `overrideText`) to the clipboard. */
  handleCopy: (overrideText?: string) => void;
  /** Tokens-per-second derived from the message's eval metrics (0 if absent). */
  tps: number;
};

export function useMessageActions(message: Message): UseMessageActionsResult {
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(
    (overrideText?: string) => {
      const selected = overrideText?.trim() ? overrideText : '';
      const cleanContent = selected || stripThinkingBlocks(message.content);
      // Feedback is gated on the write actually succeeding — a failed write
      // (e.g. clipboard permission denial) must not show the check icon, and
      // its rejection must not surface as an unhandled promise rejection.
      navigator.clipboard
        .writeText(cleanContent || message.content)
        .then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
        })
        .catch((err: unknown) => {
          logger.warn('Failed to copy message to clipboard', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
    },
    [message.content]
  );

  const tps =
    message.evalCount != null && message.evalDuration != null && message.evalDuration > 0
      ? message.evalCount / (message.evalDuration / 1e9)
      : 0;

  return {
    copied,
    handleCopy,
    tps,
  };
}
