import type { ChatSettings, Message } from '@musaed/contracts';
import { useConversationStore, type ConversationMetadata } from '@/store/conversation-store';
import { useMessageStore } from '@/store/message-store';
import { useModelStore } from '@/store/model-store';
import { useSettingsStore } from '@/store/settings-store';

/**
 * Point-of-use snapshot of the stores the send pipeline reads.
 *
 * Every field is resolved from its store's `getState()` at the moment
 * {@link readSendState} is called — never captured once at the top of a
 * pipeline and reused across awaits. Callers read this immediately before
 * the values are consumed, so a mutation that landed while an earlier await
 * was in flight (settings edit, model switch, message change) is observed by
 * the reads that follow it.
 *
 * Deliberately NOT part of this snapshot: the conversation a turn targets.
 * That id is resolved once, before the stream is registered, and stays fixed
 * for the whole attempt — the turn must land in the conversation it was
 * started from, even if the user switches conversations while the pipeline
 * is awaiting.
 */
export interface SendState {
  /** Cached messages keyed by conversation id. */
  messages: Record<string, Message[]>;
  /** Id of the currently open conversation, or null when none is open. */
  currentConversationId: string | null;
  /** Conversation metadata by id (existence checks, per-conversation data). */
  conversations: Record<string, ConversationMetadata>;
  /** Global user settings (system prompt, Ollama URL, language, …). */
  globalSettings: ChatSettings;
  /** Currently selected model id, or '' when none is selected. */
  selectedModel: string;
}

/**
 * Read the send-relevant stores fresh, at the point of use. The reads are
 * synchronous back-to-back `getState()` calls, so the result is a coherent
 * view: no store mutation can interleave between them.
 */
export function readSendState(): SendState {
  return {
    messages: useMessageStore.getState().messages,
    currentConversationId: useConversationStore.getState().currentConversationId,
    conversations: useConversationStore.getState().conversations,
    globalSettings: useSettingsStore.getState().globalSettings,
    selectedModel: useModelStore.getState().selectedModel,
  };
}
