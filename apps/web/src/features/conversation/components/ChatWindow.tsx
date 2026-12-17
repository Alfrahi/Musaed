'use client';

import { useRef, useEffect, useState, useCallback, useMemo } from 'react';
import { ArrowDown } from 'lucide-react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import { useUIStore } from '@/store/ui-store';
import { useConversationStore, selectCurrentConversation } from '@/store/conversation-store';
import { useStreamingStore, selectLiveContent } from '@/store/streaming-store';
import { useMessageStore } from '@/store/message-store';
import type { StreamingState } from '@/store/streaming-store';
import { useSettingsStore } from '@/store';
import { useModelStore } from '@/store/model-store';
import { ErrorFallback, ScrollShadow } from '@/components/ui';
import { Button } from '@/components/ui/button';
import MessageBubble from './MessageBubble';
import ChatWindowSkeleton from './ChatWindowSkeleton';
import EmptyState, { type OnboardingState } from './EmptyState';
import { useChatSend } from '../hooks/useChatSend';
import { useRegenerateMessage } from '../hooks/useRegenerateMessage';
import { resendReplacingTrailingTurn } from '../utils/turn-replacement';
import { useTranslation, type TranslationKey } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { conversationApi } from '@/lib/ipc';
import { logger } from '@/lib/logger';
import { type Message } from '@musaed/contracts';

interface MessageLabels {
  user: string;
  assistant: string;
  copy: string;
  tokens: string;
  outputTokens: string;
}

/** Pre-resolved translated labels shared across all message bubbles. */
const useMessageLabels = (
  t: (key: TranslationKey | string, values?: Record<string, string | number | boolean>) => string
): MessageLabels =>
  useMemo(
    () => ({
      user: t('chat.user'),
      assistant: t('chat.assistant'),
      copy: t('common.copy'),
      tokens: t('chat.tokens'),
      outputTokens: t('chat.outputTokens'),
    }),
    [t]
  );

/** Floating scroll-to-bottom button with optional unread count badge. */
const ScrollButton = ({
  onClick,
  label,
  unreadCount = 0,
}: {
  onClick: () => void;
  label: string;
  unreadCount?: number;
}) => (
  <div className="pointer-events-none absolute start-1/2 inset-be-6 z-20 flex -translate-x-1/2 justify-center">
    <Button
      variant="outline"
      size="icon"
      onClick={onClick}
      className="shadow-pro focus-ring pointer-events-auto relative rounded-md border-zinc-200 bg-white text-zinc-500 hover:text-blue-500 active:scale-95 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
      aria-label={label}
    >
      <ArrowDown size={20} />
      {unreadCount > 0 && (
        <span className="caption-xs absolute -end-2 -top-2 flex min-w-4 items-center justify-center rounded-full bg-red-500 px-1 leading-none font-bold text-white">
          {unreadCount > 99 ? '99+' : unreadCount}
        </span>
      )}
    </Button>
  </div>
);

/**
 * Hook: message bubble action callbacks (Continue, Edit message).
 * Extracted to keep ChatWindow under the max-lines-per-function lint gate.
 */
function useMessageBubbleActions(
  currentConversationId: string | null,
  messages: Message[],
  sendMessage: (input: string, images?: string[]) => Promise<boolean>,
  editAndResend: (editedMessageId: string, newContent: string, images?: string[]) => Promise<void>
) {
  // Retry/continue fire and forget: a send rejected by the pipeline (e.g.
  // while the conversation is already streaming) is surfaced to the user by
  // the pipeline's shared deduped toast, so the boolean result needs no
  // handling here.
  //
  // Both actions replace the TRAILING turn: the acted-on pair's ids are
  // handed to the send pipeline, which commits the removal only after its
  // admission checks pass (see ChatSendService) — and the affordances render
  // only on the last assistant bubble (see useMessageItemRenderer), so a
  // retry can never delete a newer, successful turn.
  //
  // For a stopped reply, "continue" deliberately re-generates the turn from
  // its question, replacing the partial answer: the result is one clean turn
  // for the question instead of the previous duplicate-question-plus-second-
  // answer behavior. The partial's text is not carried into the regenerated
  // turn.
  const resendLastTurn = useCallback(() => {
    if (!currentConversationId) return;
    resendReplacingTrailingTurn(messages, sendMessage);
  }, [currentConversationId, messages, sendMessage]);

  const handleRetry = resendLastTurn;

  // The continue affordance renders only on the trailing turn; `_msgId` is
  // the clicked bubble's id (the last assistant message by contract).
  const handleContinue = useCallback((_msgId: string) => resendLastTurn(), [resendLastTurn]);

  const handleEditMessage = useCallback(
    (msgId: string, newContent: string) => {
      if (!currentConversationId) return;
      useUIStore.getState().setErrorMessage(null);
      void editAndResend(msgId, newContent);
    },
    [currentConversationId, editAndResend]
  );

  const handleDeleteMessage = useCallback(
    (msgId: string) => {
      if (!currentConversationId) return;
      useMessageStore.getState().removeMessage(currentConversationId, msgId);
      conversationApi.deleteMessage(currentConversationId, msgId).catch((err) => {
        logger.error('Failed to delete message from backend', { msgId, err });
      });
      useUIStore.getState().setErrorMessage(null);
    },
    [currentConversationId]
  );

  return { handleRetry, handleContinue, handleEditMessage, handleDeleteMessage };
}

/**
 * Derive the onboarding state for the empty/welcome screen. Onboarding CTAs
 * take priority over the standard welcome message when the system isn't ready
 * for chat (no models installed or Ollama unreachable).
 */
function getOnboardingState(
  currentConversation: unknown,
  modelsLength: number,
  isOllamaConnected: boolean,
  onInstallModel?: () => void,
  onStartOllama?: () => void
): OnboardingState | undefined {
  if (currentConversation) return undefined;
  if (modelsLength > 0 && isOllamaConnected) return undefined;
  return {
    noModels: modelsLength === 0,
    ollamaOffline: !isOllamaConnected,
    onInstallModel: onInstallModel ?? (() => {}),
    onStartOllama: onStartOllama ?? (() => {}),
  };
}

/**
 * Hook: builds the virtualized message list (merging live streaming content
 * into the last message) and manages auto-scroll behavior.
 */
function useVirtualizedMessages(
  currentConversationId: string | null,
  storedMessages: Message[] | undefined,
  activeStreams: StreamingState['activeStreams']
) {
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const [showScrollButton, setShowScrollButton] = useState(false);
  const isAtBottomRef = useRef(true);
  const [unreadCount, setUnreadCount] = useState(0);
  const prevMsgCountRef = useRef(0);

  const isStreaming = currentConversationId ? !!activeStreams[currentConversationId] : false;
  const liveContent = useStreamingStore(
    currentConversationId ? selectLiveContent(currentConversationId) : () => null
  );

  // Keep the message array reference stable during streaming. Rebuilding the
  // whole array via `.map` on every token produced a fresh object for every
  // message, defeating `React.memo(MessageBubble)` and re-rendering the entire
  // list per token (React C1). Instead we pass the stored array through
  // unchanged and merge `liveContent` only for the last item at render time,
  // so every bubble except the active one skips re-render.
  const messages: Message[] = storedMessages ?? [];

  // The last message's display content, merged with the live stream buffer.
  // Only the active bubble depends on this; all others render from the stable
  // `messages` array.
  const lastMessage = messages.length > 0 ? messages[messages.length - 1] : undefined;
  const lastMessageContent = useMemo(() => {
    if (!isStreaming || !liveContent || !lastMessage) return lastMessage?.content ?? '';
    return lastMessage.content + liveContent;
  }, [isStreaming, liveContent, lastMessage]);

  const lastMsgCount = messages.length;

  useEffect(() => {
    if (virtuosoRef.current && lastMsgCount) {
      virtuosoRef.current.scrollToIndex({
        index: lastMsgCount - 1,
        align: 'end',
        behavior: 'auto',
      });
    }
  }, [lastMsgCount, liveContent]);

  // Track new messages that arrive while the user is scrolled up.
  useEffect(() => {
    const delta = lastMsgCount - prevMsgCountRef.current;
    if (delta > 0 && !isAtBottomRef.current) {
      setUnreadCount((c) => c + delta);
    }
    prevMsgCountRef.current = lastMsgCount;
  }, [lastMsgCount]);

  // Reset unread count when conversation changes.
  useEffect(() => {
    setUnreadCount(0);
    prevMsgCountRef.current = 0;
  }, [currentConversationId]);

  const scrollToBottom = useCallback(() => {
    if (virtuosoRef.current && messages.length > 0) {
      virtuosoRef.current.scrollToIndex({
        index: messages.length - 1,
        align: 'end',
        behavior: 'smooth',
      });
    }
    setUnreadCount(0);
  }, [messages.length]);

  return {
    virtuosoRef,
    messages,
    lastMessageContent,
    showScrollButton,
    setShowScrollButton,
    scrollToBottom,
    unreadCount,
    isAtBottomRef,
  };
}

/**
 * Builds the Virtuoso `itemContent` renderer. Extracted so `ChatWindow` stays
 * under the `max-lines-per-function` lint gate (STANDARDS §11) while keeping
 * the renderer a stable `useCallback` reference (M9).
 */
const useMessageItemRenderer = (
  messages: Message[],
  lastMessageContent: string,
  messageLabels: MessageLabels,
  formatNumber: (num: number, options?: Intl.NumberFormatOptions) => string,
  regenerateMessage: (msgId: string) => void,
  handleContinue: (msgId: string) => void,
  handleEditMessage: (msgId: string, newContent: string) => void,
  handleDeleteMessage: (msgId: string) => void
) =>
  useCallback(
    (index: number, msg: Message) => {
      // Merge the live stream buffer into the last message only. Every other
      // message renders from the stable stored object, so memoized bubbles
      // skip re-render during streaming.
      const isLast = index === messages.length - 1;
      const displayMsg =
        isLast && lastMessageContent !== msg.content
          ? { ...msg, content: lastMessageContent }
          : msg;
      // Regenerate/continue replace the trailing turn, so they are offered
      // only on the last bubble: the affordance can never target — or delete
      // the pair of — an earlier, superseded turn, and a replacement can
      // never reorder the conversation.
      return (
        <div className={cn(isLast && 'pbe-32')}>
          <MessageBubble
            message={displayMsg}
            labels={messageLabels}
            formatNumber={formatNumber}
            onRegenerate={isLast ? regenerateMessage : undefined}
            onContinue={isLast ? handleContinue : undefined}
            onEditMessage={handleEditMessage}
            onDeleteMessage={handleDeleteMessage}
          />
        </div>
      );
    },
    [
      messages,
      lastMessageContent,
      messageLabels,
      formatNumber,
      regenerateMessage,
      handleContinue,
      handleEditMessage,
      handleDeleteMessage,
    ]
  );

/**
 * Main chat window with virtualized messages.
 *
 * Accepts onboarding callbacks so the parent composition root (HomeClient)
 * can wire first-run CTAs without EmptyState reaching across feature boundaries.
 */
const ChatWindow = ({
  onInstallModel,
  onStartOllama,
}: {
  onInstallModel?: () => void;
  onStartOllama?: () => void;
} = {}) => {
  const currentConversation = useConversationStore(selectCurrentConversation);
  const currentConversationId = useConversationStore((s) => s.currentConversationId);
  const storedMessages = useMessageStore((s) =>
    currentConversationId ? s.messages[currentConversationId] : []
  );
  const activeStreams = useStreamingStore((s: StreamingState) => s.activeStreams);
  const isHydrated = useUIStore((s) => s.isHydrated);
  const isOllamaConnected = useUIStore((s) => s.isOllamaConnected);
  const models = useModelStore((s) => s.models);
  const language = useSettingsStore((s) => s.globalSettings.language);
  const { sendMessage, editAndResend } = useChatSend();
  const { t, formatNumber } = useTranslation(language);
  const messageLabels = useMessageLabels(t);

  const {
    virtuosoRef,
    messages,
    lastMessageContent,
    showScrollButton,
    setShowScrollButton,
    scrollToBottom,
    unreadCount,
    isAtBottomRef,
  } = useVirtualizedMessages(currentConversationId, storedMessages, activeStreams);

  // Detect a structured `error` on the LAST message only. The retry affordance
  // replaces the trailing turn, so it must never surface for an error on an
  // earlier turn: old errors stay on their messages after newer turns
  // succeed, and offering a retry for one would replace the newer (successful)
  // turn instead of the failed one.
  const lastMessage = messages.length > 0 ? messages[messages.length - 1] : undefined;
  const lastError = lastMessage?.error;
  const hasError = Boolean(lastError);

  // Regenerate: find the last user message before the given assistant message
  // and re-invoke `sendMessage` with its content. Used by the context menu on
  // assistant bubbles.
  const { regenerateMessage } = useRegenerateMessage(currentConversationId, messages, sendMessage);

  // Continue / Edit / Retry / Delete callbacks.
  const { handleRetry, handleContinue, handleEditMessage, handleDeleteMessage } =
    useMessageBubbleActions(currentConversationId, messages, sendMessage, editAndResend);

  // Stable Virtuoso callbacks: `atBottomStateChange` fires on scroll, not per
  // token, so a stable reference avoids re-subscribing the virtualizer (M9).
  const handleAtBottomStateChange = useCallback(
    (atBottom: boolean) => {
      isAtBottomRef.current = atBottom;
      setShowScrollButton(!atBottom);
    },
    [isAtBottomRef, setShowScrollButton]
  );

  const renderItem = useMessageItemRenderer(
    messages,
    lastMessageContent,
    messageLabels,
    formatNumber,
    regenerateMessage,
    handleContinue,
    handleEditMessage,
    handleDeleteMessage
  );

  const onboarding = getOnboardingState(
    currentConversation,
    models.length,
    isOllamaConnected,
    onInstallModel,
    onStartOllama
  );

  if (!isHydrated) return <ChatWindowSkeleton />;
  if (!currentConversation) return <EmptyState onboarding={onboarding} />;

  return (
    <div data-testid="chat-window" className="relative flex flex-1 flex-col overflow-hidden">
      <Virtuoso
        ref={virtuosoRef}
        className="h-full"
        data={messages}
        atBottomThreshold={60}
        atBottomStateChange={handleAtBottomStateChange}
        itemContent={renderItem}
        followOutput="smooth"
      />
      <ScrollShadow visible={showScrollButton && messages.length > 0} />
      {showScrollButton && messages.length > 0 && (
        <ScrollButton onClick={scrollToBottom} label={t('common.done')} unreadCount={unreadCount} />
      )}
      {hasError && (
        <div className="absolute inset-x-0 bottom-0 border-bs border-zinc-200 bg-white/95 backdrop-blur-sm dark:border-zinc-800 dark:bg-zinc-950/95">
          <ErrorFallback
            type="ollama"
            compact
            className="flex-row py-3"
            description={lastError?.message}
            onRetry={handleRetry}
          />
        </div>
      )}
    </div>
  );
};

export default ChatWindow;
