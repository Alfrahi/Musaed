'use client';

import { useEffect, useRef } from 'react';
import { useCurrentConversationId } from '@/store/conversation-store';
import { useMessageStore } from '@/store/message-store';
import { conversationApi } from '@/lib/ipc';
import { logger } from '@/lib/logger';

/**
 * Hook that loads messages from the Rust backend when the user switches
 * to a different conversation. Only fetches if messages are not already
 * cached in the message store, and never commits a fetched snapshot that
 * was overtaken by in-session store updates (see the freshness guard in
 * the effect).
 */
export function useConversationMessages() {
  const currentConversationId = useCurrentConversationId();
  const loadedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!currentConversationId) return;

    // Skip if already loaded in this session
    if (loadedRef.current.has(currentConversationId)) return;

    // Skip if messages are already cached (e.g. from current session activity)
    // getState() is correct here: we want a fresh read at effect-run time, not a reactive subscription
    const existingMessages = useMessageStore.getState().messages[currentConversationId];
    if (existingMessages && existingMessages.length > 0) return;

    let cancelled = false;

    (async () => {
      try {
        const fullConv = await conversationApi.getConversation(currentConversationId);
        if (!cancelled && fullConv && fullConv.messages.length > 0) {
          // Freshness guard: this fetch started from an empty cache, so if
          // the store's array for this conversation is no longer the same
          // reference, in-session activity (typically a send adding the user
          // turn and its assistant placeholder) populated it while the fetch
          // was in flight. That cached state is newer than the pre-send
          // backend snapshot the fetch captured — committing it would clobber
          // the placeholder, and the stream's request-id-targeted writes
          // would then find no matching assistant message and discard the
          // reply. Reference equality is a reliable mutation signal because
          // every message-store mutator replaces the conversation's array.
          // Treating any mid-flight mutation as newer is safe in this
          // single-window local app: the only backend writers are this UI's
          // own persisted sends, so a snapshot is at worst stale, never
          // foreign. History it holds that the cache has not loaded yet is
          // only deferred (a later empty-cache load or restart picks it up),
          // while the live turn it would clobber is lost outright.
          const cacheAtCommit = useMessageStore.getState().messages[currentConversationId];
          if (cacheAtCommit === existingMessages) {
            useMessageStore.getState().setMessages(currentConversationId, fullConv.messages);
          } else {
            logger.debug(
              'Skipped applying fetched messages; the conversation was updated while loading and the cached state is newer than the backend snapshot',
              { conversationId: currentConversationId }
            );
            // Leave loadedRef untouched on this path: the cache now holds
            // newer in-session state, and the populated-cache check above
            // makes the next visit skip the fetch naturally. Not marking the
            // conversation as loaded also lets a later visit recover
            // backend-only messages if the cache empties again.
            return;
          }
        }
        if (!cancelled) {
          loadedRef.current.add(currentConversationId);
        }
      } catch (err) {
        logger.warn('Failed to load messages for conversation', {
          conversationId: currentConversationId,
          error: err,
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [currentConversationId]);
}
