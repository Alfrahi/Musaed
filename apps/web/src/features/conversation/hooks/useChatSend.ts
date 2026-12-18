'use client';

import { useMemo } from 'react';
import { useMessageStore } from '@/store/message-store';
import { useSettingsStore } from '@/store/settings-store';
import { useCurrentConversationId } from '@/store/conversation-store';
import { useStreamingStore, selectIsLiveStreaming } from '@/store/streaming-store';
import { coordinateStartStream } from '@/store/coordination';
import { useModelContextWindow } from '@/features/library';
import { useTranslation } from '@/lib/i18n';
import { type FileAttachment } from '../utils/attachment-utils';
import { useChatRag, type ChatRagSource } from './useChatRag';
import { ChatSendService } from '../services/ChatSendService';

export type { ChatRagSource };

/**
 * Thin React facade over {@link ChatSendService}.
 *
 * Responsible only for:
 * - Reading React-reactive state (stores, sibling hooks) so the component
 *   tree re-renders when these values change.
 * - Constructing a fresh `ChatSendService` with the current render's
 *   dependencies so the service always sees up-to-date `t`, `contextWindow`,
 *   etc.
 *
 * The subscriptions below are deliberately narrow: the send pipeline itself
 * reads all state via `getState()` at call time (see
 * `services/send-state.ts`), so nothing here exists to feed it data — the
 * selectors only trigger re-renders for changes that can alter the compose
 * surface. Subscribing to whole stores (or to message changes in background
 * conversations) would re-render the surface on every unrelated mutation.
 *
 * All send-pipeline logic (validation, RAG assembly, message creation,
 * chatApi.chat, persistence, error handling, stream cleanup) lives in the
 * framework-agnostic service class, which is independently testable without
 * React.
 */
export function useChatSend(): {
  /** Resolves to true when the send attempt started (input was consumed). */
  sendMessage: (
    input: string,
    images?: string[],
    files?: FileAttachment[],
    /** Replace a prior turn with this send — see ChatSendService. */
    replacesMessageIds?: string[]
  ) => Promise<boolean>;
  editAndResend: (editedMessageId: string, newContent: string, images?: string[]) => Promise<void>;
} {
  const language = useSettingsStore((s) => s.globalSettings.language);
  const { t } = useTranslation(language);
  const paramsStop = useSettingsStore((s) => s.globalSettings.stop);

  // Re-render triggers for the compose surface, each scoped to the CURRENT
  // conversation:
  // - the conversation's message-array identity (a turn added, edited, or
  //   removed in the open conversation),
  // - the conversation's streaming flag (send ⇄ stop control swap).
  const currentConversationId = useCurrentConversationId();
  useMessageStore((s) => (currentConversationId ? s.messages[currentConversationId] : undefined));
  useStreamingStore(
    currentConversationId ? selectIsLiveStreaming(currentConversationId) : () => false
  );

  const { assembleChatRag } = useChatRag();
  const { contextWindow, defaultParams } = useModelContextWindow();

  const service = useMemo(
    () =>
      new ChatSendService({
        t,
        assembleChatRag,
        // The coordination function is registered directly; a stable
        // module-level import, so it stays out of the dependency list.
        initiateStreaming: coordinateStartStream,
        contextWindow,
        defaultParams,
        paramsStop,
      }),
    [t, assembleChatRag, contextWindow, defaultParams, paramsStop]
  );

  return {
    sendMessage: (input, images, files, replacesMessageIds) =>
      service.sendMessage({ input, images, files, replacesMessageIds }),
    editAndResend: (editedMessageId, newContent, images) =>
      service.editAndResend({ editedMessageId, newContent, images }),
  };
}
