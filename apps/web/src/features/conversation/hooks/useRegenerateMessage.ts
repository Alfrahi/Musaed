'use client';

import { useCallback } from 'react';
import type { Message } from '@musaed/contracts';
import { resendReplacingTrailingTurn } from '../utils/turn-replacement';

/**
 * Returns a `regenerateMessage` callback that re-invokes `sendMessage` with
 * the trailing turn's question, REPLACING the trailing user+assistant pair
 * instead of appending a duplicate of it. Used by the context menu on
 * assistant bubbles — which renders it only on the last assistant message.
 */
export function useRegenerateMessage(
  currentConversationId: string | null,
  messages: Message[],
  sendMessage: (input: string, images?: string[]) => Promise<boolean>
) {
  const regenerateMessage = useCallback(
    (assistantMsgId: string) => {
      if (!currentConversationId) return;
      const assistantIdx = messages.findIndex((m) => m.id === assistantMsgId);
      // Replacement is trailing-turn-only: a stale call for a message that is
      // no longer the conversation's last (a newer turn landed after this
      // bubble rendered) must be a no-op, so an earlier turn is never deleted
      // or reordered by a regenerate.
      if (assistantIdx === -1 || assistantIdx !== messages.length - 1) return;
      resendReplacingTrailingTurn(messages, sendMessage);
    },
    [currentConversationId, messages, sendMessage]
  );

  return { regenerateMessage };
}
