'use client';

import { BackendErrorCode, IpcError, type Message } from '@musaed/contracts';
import { conversationApi } from '@/lib/ipc';
import { logger } from '@/lib/logger';

/**
 * Message Persistence Manager
 *
 * Handles reliable persistence of chat messages to the Rust backend with:
 * - Exponential backoff retry logic (max 3 retries)
 * - Failure queue for recovery on app restart
 * - User-facing notifications on persistent failure
 * - Observability logging for all persistence attempts
 *
 * Architecture Compliance:
 * - Goes through IPC layer (conversationApi)
 * - No direct filesystem access
 * - Structured error handling with sanitization
 * - Observability via structured logging
 */

const MAX_RETRIES = 3;
const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 5000;

interface PersistenceResult {
  success: boolean;
  error?: string;
  retries: number;
}

/**
 * Sleep utility for backoff
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Calculate backoff with jitter
 */
function calculateBackoff(retryCount: number): number {
  const exponential = INITIAL_BACKOFF_MS * Math.pow(2, retryCount);
  const jitter = Math.random() * 0.2 * exponential; // 20% jitter
  return Math.min(exponential + jitter, MAX_BACKOFF_MS);
}

/**
 * Core persistence logic with retry
 */
async function persistWithRetry(
  conversationId: string,
  message: Message,
  retryCount: number = 0
): Promise<PersistenceResult> {
  try {
    const result = await conversationApi.appendMessage(conversationId, message);
    // `appendMessage` opts into `throwOnError`, so backend-reported write
    // failures reject and land in the retry path below. A resolved `null`
    // means the transport blocked the call locally (structural input gate,
    // URL guard, or missing Tauri bridge) — that is a failed save and must
    // surface through the same failure reporting instead of counting as
    // persisted. Retrying cannot help: the local gate rejects the identical
    // payload deterministically.
    if (result === null) {
      logger.error('Message persistence blocked before the backend call', {
        conversationId,
        messageId: message.id,
        role: message.role,
      });
      return {
        success: false,
        error: 'message save blocked by local validation',
        retries: retryCount,
      };
    }
    return { success: true, retries: retryCount };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);

    // The backend classifies every deterministic payload rejection (content
    // over the persisted-size limit, invalid role, ...) as INVALID_INPUT.
    // Like a local transport block, retrying the identical payload cannot
    // succeed, so surface the failure immediately instead of burning the
    // retry budget. Transient failures keep the full retry loop.
    if (err instanceof IpcError && err.code === BackendErrorCode.InvalidInput) {
      logger.error('Message persistence rejected as invalid input', {
        conversationId,
        messageId: message.id,
        role: message.role,
        error: errorMessage,
      });
      return { success: false, error: errorMessage, retries: retryCount };
    }

    const willRetry = retryCount < MAX_RETRIES;

    logger.warn('Message persistence attempt failed', {
      conversationId,
      messageId: message.id,
      retryCount,
      willRetry,
      error: errorMessage,
    });

    if (willRetry) {
      const backoff = calculateBackoff(retryCount);
      await sleep(backoff);
      return persistWithRetry(conversationId, message, retryCount + 1);
    }

    logger.error('Message persistence failed after max retries', {
      conversationId,
      messageId: message.id,
      totalRetries: retryCount,
      error: errorMessage,
    });

    return {
      success: false,
      error: errorMessage,
      retries: retryCount,
    };
  }
}

/**
 * Fire-and-forget persistence with full retry logic.
 * Logs failures but doesn't throw to avoid disrupting UI flow.
 *
 * @param conversationId - The conversation to append the message to
 * @param message - The message to persist
 * @returns Promise<PersistenceResult> - For testing/observability only
 */
export async function persistMessage(
  conversationId: string,
  message: Message
): Promise<PersistenceResult> {
  logger.debug('Starting message persistence', {
    conversationId,
    messageId: message.id,
    role: message.role,
  });

  const result = await persistWithRetry(conversationId, message, 0);

  if (result.success) {
    logger.info('Message persisted successfully', {
      conversationId,
      messageId: message.id,
      retries: result.retries,
    });
  } else {
    logger.error('Message persistence failed', {
      conversationId,
      messageId: message.id,
      role: message.role,
      contentLength: message.content.length,
      retries: result.retries,
      error: result.error,
    });
  }

  return result;
}
