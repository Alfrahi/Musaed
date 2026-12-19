'use client';

import { redactContext, sanitizeError } from '@musaed/contracts';
import { config } from '@/lib/config';
import { checkIsTauri } from '@/lib/tauri-detection';

type LogLevel = 'info' | 'warn' | 'error' | 'debug';

interface LogEntry {
  level: LogLevel;
  message: string;
  timestamp: string;
  context?: Record<string, unknown>;
}

const MAX_LOG_MESSAGE_LENGTH = 2048;

// Serialized-context bound, mirroring the message cap. Sized so a full
// message + context entry stays inside the backend's per-entry IPC limit;
// an oversized context degrades to a bounded preview instead of a rejected
// append or an unbounded line on disk.
const MAX_LOG_CONTEXT_LENGTH = 4096;

const TRUNCATED_MARKER = '... [TRUNCATED]';

/**
 * Safely serializes an object, handling circular references by omitting them.
 */
function safeSerialize(obj: Record<string, unknown>): Record<string, unknown> | undefined {
  try {
    const seen = new WeakSet();
    const serialized = JSON.stringify(obj, (_key, value) => {
      if (typeof value === 'object' && value !== null) {
        if (seen.has(value)) return undefined;
        seen.add(value);
      }
      return value;
    });
    return JSON.parse(serialized);
  } catch {
    return undefined;
  }
}

/**
 * Bounds the serialized size of a redacted context. Within the cap the
 * redacted object is persisted as-is; beyond it, the context is replaced by
 * a bounded preview of its serialized form, mirroring the message-path
 * truncation marker. The preview stays an object value so the diagnostics
 * viewer — which renders whatever shape arrives — keeps working.
 */
function boundSerializedContext(redacted: Record<string, unknown>): Record<string, unknown> {
  const serialized = JSON.stringify(redacted);
  if (serialized === undefined || serialized.length <= MAX_LOG_CONTEXT_LENGTH) {
    return redacted;
  }
  return {
    preview:
      serialized.slice(0, MAX_LOG_CONTEXT_LENGTH - TRUNCATED_MARKER.length) + TRUNCATED_MARKER,
  };
}

/**
 * Application-wide logging utility that persists to disk and backend log buffer.
 */
export const logger = {
  /**
   * Logs a message with a specific severity level.
   */
  log: async (level: LogLevel, message: string, context?: Record<string, unknown>) => {
    if (config.isProd && level === 'debug') return;

    // Use the contract's sanitization logic to redact paths and URLs
    const sanitized = sanitizeError({ message, context });
    const finalMessage =
      sanitized.message.length > MAX_LOG_MESSAGE_LENGTH
        ? sanitized.message.substring(0, MAX_LOG_MESSAGE_LENGTH) + '... [TRUNCATED]'
        : sanitized.message;

    // The persisted context must satisfy the same privacy guarantee as the
    // message: safeSerialize first removes cycles, then every string leaf of
    // the structured value passes the shared redaction pipeline, so stack
    // traces, nested paths, URLs, and credentials never reach disk verbatim.
    // Over-redaction (e.g. a title that happens to contain an IP literal) is
    // accepted — for a persistent sink it is the safe direction.
    const redacted = context ? redactContext(safeSerialize(context)) : undefined;

    if (!config.isProd) {
      // Dev-only console output intentionally shows the raw context: it
      // stays in memory on the developer's machine and is never persisted,
      // and unredacted values are the useful ones while debugging.
      if (level === 'error') {
        console.error(`[${level.toUpperCase()}] ${finalMessage}`, context || '');
      } else if (level === 'warn') {
        console.warn(`[${level.toUpperCase()}] ${finalMessage}`, context || '');
      }
      // info and debug levels are not printed to console per lint rules
    }

    const entry: LogEntry = {
      level,
      message: finalMessage,
      timestamp: new Date().toISOString(),
      context:
        redacted === undefined
          ? undefined
          : boundSerializedContext(redacted as Record<string, unknown>),
    };

    const logString = JSON.stringify(entry);

    if (checkIsTauri()) {
      try {
        const { logApi } = await import('@/lib/ipc');
        await logApi.append(logString);
      } catch (err) {
        if (!config.isProd) {
          console.error('[logger] Tauri log persistence failed', err);
        } else {
          console.error('[logger] persistence failed');
        }
      }
    }
  },

  info: (message: string, context?: Record<string, unknown>) =>
    logger.log('info', message, context),
  warn: (message: string, context?: Record<string, unknown>) =>
    logger.log('warn', message, context),
  error: (message: string, context?: Record<string, unknown>) =>
    logger.log('error', message, context),
  debug: (message: string, context?: Record<string, unknown>) =>
    logger.log('debug', message, context),
};
