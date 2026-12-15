'use client';

import { useState, useCallback, useEffect, useRef } from 'react';
import { useConversationStore, useCurrentConversationId } from '@/store/conversation-store';
import { useSettingsStore, useEnterToSend } from '@/store/settings-store';
import { useSelectedModel } from '@/store/model-store';
import { useStreamingStore, selectIsLiveStreaming } from '@/store/streaming-store';
import { useChatSend } from './useChatSend';
import { useAttachmentManager } from './useAttachmentManager';
import { useTranslation } from '@/lib/i18n';
import { isConversationStreaming, notifyAlreadyStreaming } from '../services/streaming-guard';

export const useChatInput = () => {
  const [input, setInput] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const language = useSettingsStore((s) => s.globalSettings.language);
  const { t } = useTranslation(language);
  const { sendMessage } = useChatSend();
  const {
    images,
    files,
    handleTauriImageUpload,
    handleTauriFileUpload,
    handleDroppedFiles,
    removeImage,
    removeFile,
    clearAttachments,
  } = useAttachmentManager();

  useEffect(() => {
    clearAttachments();
    setInput('');
  }, [clearAttachments]);

  // Resolved per render so a language switch updates the toast text; string
  // equality keeps the onSend callback identity stable between renders.
  const alreadyStreamingMessage = t('chat.alreadyStreaming');

  const onSend = useCallback(async () => {
    if (!input.trim() && images.length === 0 && files.length === 0) return false;
    const currentConversationId = useConversationStore.getState().currentConversationId;
    if (!currentConversationId) return false;
    // Fast path for the Enter/Cmd+Enter keyboard routes (the send button is
    // replaced by a stop control while streaming): while this conversation is
    // already generating, skip the send pipeline and keep the typed input,
    // surfacing the same deduped toast the send service shows its direct
    // callers (retry, continue, edit-resend) — one feedback policy for every
    // entry point. The check and toast live in the shared streaming guard.
    if (isConversationStreaming(currentConversationId)) {
      notifyAlreadyStreaming(alreadyStreamingMessage);
      return false;
    }

    // Only consume the typed input and attachments when the send attempt
    // actually started; sends rejected before the attempt begins (no model,
    // over-long message, re-entry) keep everything so the user can retry
    // without retyping. Once the attempt starts the turn exists, so the
    // input is consumed even if the chat call itself later fails.
    const started = await sendMessage(input, images, files);
    if (started) {
      setInput('');
      clearAttachments();
      textareaRef.current?.focus();
    }
    return started;
  }, [input, images, files, sendMessage, clearAttachments, alreadyStreamingMessage]);

  // Escape is intentionally NOT handled here. The Escape-to-stop contract is
  // owned exclusively by useGlobalShortcuts so the global handler
  // and a textarea-local handler never both fire stopStream. Enter/Cmd-Enter
  // remain the only keys this handler owns.
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const isModEnter = (e.metaKey || e.ctrlKey) && e.key === 'Enter';
      const isPlainEnter = e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey;
      const enterToSend = useSettingsStore.getState().globalSettings.enterToSend;

      if (enterToSend) {
        if (isPlainEnter) {
          e.preventDefault();
          onSend();
        }
      } else if (isModEnter) {
        e.preventDefault();
        onSend();
      }
    },
    [onSend]
  );

  const currentConversationId = useCurrentConversationId();
  const isStreaming = useStreamingStore(
    currentConversationId ? selectIsLiveStreaming(currentConversationId) : () => false
  );
  const selectedModel = useSelectedModel();
  const enterToSend = useEnterToSend();

  return {
    input,
    setInput,
    textareaRef,
    isStreaming,
    selectedModel,
    images,
    files,
    onSend,
    handleKeyDown,
    handleTauriImageUpload,
    handleTauriFileUpload,
    handleDroppedFiles,
    removeImage,
    removeFile,
    t,
    currentConversationId,
    enterToSend,
  };
};
