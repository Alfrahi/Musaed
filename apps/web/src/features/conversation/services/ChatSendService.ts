import {
  type Message,
  type ChatMessage,
  type ModelParams,
  type ModelDefaultParams,
  VALIDATION_LIMITS,
} from '@musaed/contracts';
import { chatApi, conversationApi } from '@/lib/ipc';
import { logger } from '@/lib/logger';
import {
  estimateTextTokens,
  estimateHistoryTokens,
  buildHistorySlice,
  computeRagCharBudget,
  calculateTokenBudget,
} from '@/lib/token-budget';
import toast from 'react-hot-toast';
import { useMessageStore, type MessageState } from '@/store/message-store';
import { useSettingsStore } from '@/store/settings-store';
import { useModelStore } from '@/store/model-store';
import { useConversationStore } from '@/store/conversation-store';
import { selectResolvedParams } from '@/store/model-params-store';
import { stopStream } from '@/store/coordination';
import { isConversationStreaming, notifyAlreadyStreaming } from './streaming-guard';

import { persistUserMessage } from '@/lib/message-persistence';
import type { FileAttachment } from '@/features/conversation/hooks/useAttachmentUtils';
import type { ChatRagSource } from '@/features/conversation/hooks/useChatRag';

/** Translation function shape from the i18n layer. */
type TranslationFn = (key: string, values?: Record<string, string | number | boolean>) => string;

/** Callback signature for RAG context assembly (injected from useChatRag hook). */
type AssembleChatRag = (
  query: string,
  maxChars?: number
) => Promise<{
  ragSources?: ChatRagSource[];
  assembledContext?: string;
  ragTokenCount?: number;
}>;

/** Callback signature for stream error handling (injected from useChatStream hook). */
type HandleStreamError = (
  err: unknown,
  conversationId: string,
  requestId: string,
  updateLastMessage: (id: string, update: Partial<Message>, replace: boolean) => void,
  t: TranslationFn
) => void;

/** Callback signature for stream initiation (injected from useConversationActions). */
type InitiateStreaming = (conversationId: string, requestId: string) => void;

/** Dependencies injected into ChatSendService. All store access is via
 *  `.getState()` so the service reads fresh values at call time — no stale
 *  closures. React hooks (useChatRag, useChatStream) contribute their
 *  capabilities as plain function injections. */
export interface ChatSendServiceDeps {
  /** Translation function for user-visible toasts and error messages. */
  t: TranslationFn;
  /** Resolve RAG context for a query; best-effort (failures are swallowed). */
  assembleChatRag: AssembleChatRag;
  /** Handle a stream error: flush buffer, mark message, show toast. */
  handleStreamError: HandleStreamError;
  /** Register a new stream in the coordination layer. */
  initiateStreaming: InitiateStreaming;
  /** Per-model context window size (from Ollama `/api/show`). */
  contextWindow: number | null;
  /** Per-model sampling defaults from the Modelfile's PARAMETER directives. */
  defaultParams: ModelDefaultParams | null;
  /** Stop tokens from global settings. */
  paramsStop: string[];
}

/** Parameters for `ChatSendService.sendMessage`. */
export interface SendMessageParams {
  /** Raw user input text (will be trimmed). */
  input: string;
  /** Base64-encoded images attached to the message. */
  images?: string[];
  /** Text files attached to the message (content injected into the prompt). */
  files?: FileAttachment[];
}

/** Parameters for `ChatSendService.editAndResend`. */
export interface EditAndResendParams {
  /** ID of the user message being edited. */
  editedMessageId: string;
  /** New content for the edited message. */
  newContent: string;
  /** Images to attach to the edited message. */
  images?: string[];
}

/** Build prompt with file context injected. */
function buildPromptWithContext(input: string, files: FileAttachment[], t: TranslationFn): string {
  if (files.length === 0) return input;
  const fileContext = files
    .map((f) => `${t('chat.fileLabel', { name: f.name })}\n${t('chat.contentLabel')}\n${f.content}`)
    .join('\n\n---\n\n');
  return `${input}\n\n${t('chat.fileContextLabel')}\n${fileContext}`;
}

/** Create user and assistant message objects for a new chat turn. */
function createChatMessages(
  input: string,
  images: string[],
  model: string,
  requestId: string,
  ragSources?: ChatRagSource[]
): [Message, Message] {
  const userMsg: Message = {
    id: crypto.randomUUID(),
    role: 'user',
    content: input,
    images: images.length > 0 ? images : undefined,
    timestamp: Date.now(),
    requestId,
  };
  const assistantMsg: Message = {
    id: crypto.randomUUID(),
    role: 'assistant',
    content: '',
    timestamp: Date.now(),
    model,
    requestId,
    ragSources,
  };
  return [userMsg, assistantMsg];
}

/** Persist a message to the Rust backend. Errors are logged but non-fatal. */
async function persistMessage(conversationId: string, message: Message) {
  try {
    await persistUserMessage(conversationId, message);
  } catch (err) {
    logger.error('Failed to persist assistant message', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Resolve the Ollama base URL from global settings, with a safe default. */
function resolveOllamaUrl(globalSettings: { ollamaUrl?: string } | undefined): string {
  return globalSettings?.ollamaUrl || 'http://localhost:11434';
}

/**
 * Build the chat API payload with full multi-message context:
 * [systemPrompt?, ...history, ragContext?, currentUserMessage]
 */
function buildChatPayload(
  ollamaUrl: string,
  messages: ChatMessage[],
  selectedModel: string,
  requestId: string,
  params: ModelParams,
  stop: string[]
) {
  return {
    baseUrl: ollamaUrl,
    messages,
    options: {
      temperature: params.temperature,
      stop,
      topK: params.topK,
      topP: params.topP,
      numPredict: params.numPredict,
      numCtx: params.numCtx,
    },
    model: selectedModel,
    requestId,
  };
}

/**
 * Send pipeline for the chat feature. Owns the full send lifecycle:
 * validation → message creation → RAG context → persist → chatApi.chat →
 * persist assistant message → error handling.
 *
 * This service is framework-agnostic — it holds no React references and
 * reads all store state via `.getState()` at call time, so it always sees
 * fresh values without re-subscribing. The `useChatSend` hook constructs
 * it per-render and delegates to it.
 */
export class ChatSendService {
  constructor(private readonly deps: ChatSendServiceDeps) {}

  /**
   * Reject an attempt to start a second generation in a conversation that
   * already has one. The check and feedback policy live in the shared
   * streaming guard; this helper only binds them to the service's injected
   * translation.
   *
   * Callers run input validation BEFORE this guard by design: an empty
   * message is a no-op regardless of streaming state, so it must not
   * surface streaming feedback — the guard only rejects real send attempts.
   *
   * Returns true when the conversation is busy (caller must not proceed).
   */
  private rejectIfAlreadyStreaming(conversationId: string): boolean {
    if (!isConversationStreaming(conversationId)) {
      return false;
    }
    notifyAlreadyStreaming(this.deps.t('chat.alreadyStreaming'));
    return true;
  }

  /**
   * Delete the assistant reply that followed the edited message, from the
   * message store and the backend. Backend errors are logged but non-fatal:
   * the reply is immediately replaced by the fresh streaming placeholder.
   */
  private deleteFollowingAssistantMessage(
    conversationId: string,
    editedMessageId: string,
    messageStore: MessageState
  ) {
    const msgs = messageStore.messages[conversationId] ?? [];
    const editedIdx = msgs.findIndex((m) => m.id === editedMessageId);
    if (editedIdx === -1) return;
    const nextAssistant = msgs.slice(editedIdx + 1).find((m) => m.role === 'assistant');
    if (!nextAssistant) return;
    messageStore.removeMessage(conversationId, nextAssistant.id);
    conversationApi.deleteMessage(conversationId, nextAssistant.id).catch((err) => {
      logger.error('Failed to delete old assistant message from backend', {
        error: err instanceof Error ? err.message : String(err),
        conversationId,
        messageId: nextAssistant.id,
      });
    });
  }

  /**
   * Send a new chat message.
   *
   * Validates preconditions (rejecting re-entry while the conversation is
   * already streaming), assembles RAG context, creates user + assistant
   * message objects, persists the user message, then calls `chatApi.chat`
   * to start the stream. On pre-stream failure, cleans up the orphaned
   * stream entry via `stopStream('batch-end')`.
   *
   * Resolves to true when the send attempt started (messages were created
   * and the chat call was initiated) and false otherwise, so callers can
   * decide whether their local input was consumed.
   */
  async sendMessage(params: SendMessageParams): Promise<boolean> {
    const { t, assembleChatRag, handleStreamError, initiateStreaming } = this.deps;
    const { input, images = [], files = [] } = params;

    const messageStore = useMessageStore.getState();
    const conversationState = useConversationStore.getState();
    const settingsState = useSettingsStore.getState();
    const modelState = useModelStore.getState();

    const currentConversationId = conversationState.currentConversationId;
    const conversations = conversationState.conversations;
    const selectedModel = modelState.selectedModel;

    const trimmedInput = input.trim();
    const hasAttachments = images.length > 0 || files.length > 0;

    if (!currentConversationId || !selectedModel) {
      if (!selectedModel) toast.error(t('chat.noModelSelected'));
      return false;
    }
    if (!trimmedInput && !hasAttachments) return false;
    if (!conversations[currentConversationId]) return false;
    if (this.rejectIfAlreadyStreaming(currentConversationId)) return false;

    const ollamaUrl = resolveOllamaUrl(settingsState.globalSettings);
    const fullPrompt = buildPromptWithContext(trimmedInput, files, t);

    if (fullPrompt.length > VALIDATION_LIMITS.MAX_MESSAGE_CONTENT_LEN) {
      toast.error(
        t('chat.messageTooLong', {
          limit: Math.round(VALIDATION_LIMITS.MAX_MESSAGE_CONTENT_LEN / 1024),
        })
      );
      return false;
    }

    const requestId = crypto.randomUUID();
    initiateStreaming(currentConversationId, requestId);

    try {
      const resolved = selectResolvedParams(
        selectedModel,
        this.deps.contextWindow,
        this.deps.defaultParams
      );

      const systemPrompt = settingsState.globalSettings.systemPrompt;
      const systemPromptChars = systemPrompt ? systemPrompt.length : 0;
      const currentPromptChars = fullPrompt.length;

      const convMessages = messageStore.messages[currentConversationId] || [];
      const historyTokens = estimateHistoryTokens(convMessages, requestId);
      const ragMaxChars = computeRagCharBudget(
        resolved.numCtx,
        systemPromptChars,
        historyTokens,
        currentPromptChars
      );

      const { ragSources, assembledContext, ragTokenCount } = await assembleChatRag(
        trimmedInput,
        ragMaxChars
      );

      const [userMsg, assistantMsg] = createChatMessages(
        trimmedInput,
        images,
        selectedModel,
        requestId,
        ragSources
      );

      messageStore.addMessages(currentConversationId, [userMsg, assistantMsg]);
      persistMessage(currentConversationId, userMsg);

      await this.executeChatSendAttempt({
        conversationId: currentConversationId,
        requestId,
        ollamaUrl,
        fullPrompt,
        selectedModel,
        messages: messageStore.messages,
        systemPrompt: settingsState.globalSettings.systemPrompt,
        assembledContext,
        ragTokenCount,
        t,
        handleStreamError,
      });
      return true;
    } catch (err) {
      stopStream(currentConversationId, 'batch-end', requestId);
      logger.error('Chat send failed before stream start', {
        error: err instanceof Error ? err.message : String(err),
        conversationId: currentConversationId,
        requestId,
      });
      return false;
    }
  }

  /**
   * Inline-edit a user message and re-stream: update the user message
   * in-place, delete the old assistant response from UI and backend,
   * append a fresh assistant placeholder, then call `chatApi.chat`.
   *
   * Rejected while the conversation is already streaming — saving an edit
   * mid-stream would overwrite the live registration and delete the reply
   * the in-flight stream is still writing to.
   */
  async editAndResend(params: EditAndResendParams): Promise<void> {
    const { t, assembleChatRag, handleStreamError, initiateStreaming } = this.deps;
    const { editedMessageId, newContent, images = [] } = params;

    const messageStore = useMessageStore.getState();
    const conversationState = useConversationStore.getState();
    const settingsState = useSettingsStore.getState();
    const modelState = useModelStore.getState();

    const currentConversationId = conversationState.currentConversationId;
    const selectedModel = modelState.selectedModel;

    if (!currentConversationId || !selectedModel) return;

    const trimmedInput = newContent.trim();
    if (!trimmedInput && images.length === 0) return;
    if (this.rejectIfAlreadyStreaming(currentConversationId)) return;

    // Locate the edited message BEFORE registering the stream: an invalid
    // edit id must bail out here, never leave an orphaned registration
    // behind that the re-entry guard would then hold in place.
    const editedMsg = (messageStore.messages[currentConversationId] ?? []).find(
      (m) => m.id === editedMessageId
    );
    if (!editedMsg || editedMsg.role !== 'user') return;

    const ollamaUrl = resolveOllamaUrl(settingsState.globalSettings);
    const fullPrompt = buildPromptWithContext(trimmedInput, [], t);

    const requestId = crypto.randomUUID();
    initiateStreaming(currentConversationId, requestId);

    try {
      const resolved = selectResolvedParams(
        selectedModel,
        this.deps.contextWindow,
        this.deps.defaultParams
      );

      const systemPrompt = settingsState.globalSettings.systemPrompt;
      const systemPromptChars = systemPrompt ? systemPrompt.length : 0;
      const currentPromptChars = fullPrompt.length;

      const convMessages = messageStore.messages[currentConversationId] || [];
      const historyTokens = estimateHistoryTokens(convMessages, requestId);
      const ragMaxChars = computeRagCharBudget(
        resolved.numCtx,
        systemPromptChars,
        historyTokens,
        currentPromptChars
      );

      const { ragSources, assembledContext, ragTokenCount } = await assembleChatRag(
        trimmedInput,
        ragMaxChars
      );

      // The edit target may have been deleted while RAG context was being
      // assembled. Bail out and tear down the registration rather than
      // updating or re-persisting a message that no longer exists.
      if (
        !useMessageStore
          .getState()
          .messages[currentConversationId]?.some((m) => m.id === editedMessageId)
      ) {
        stopStream(currentConversationId, 'batch-end', requestId);
        return;
      }

      messageStore.updateMessage(currentConversationId, editedMessageId, {
        content: trimmedInput,
        images: images.length > 0 ? images : undefined,
      });
      persistMessage(currentConversationId, {
        ...editedMsg,
        content: trimmedInput,
        images: images.length > 0 ? images : undefined,
      });

      this.deleteFollowingAssistantMessage(currentConversationId, editedMessageId, messageStore);

      const assistantMsg: Message = {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        model: selectedModel,
        requestId,
        ragSources,
      };
      messageStore.addMessage(currentConversationId, assistantMsg);

      await this.executeChatSendAttempt({
        conversationId: currentConversationId,
        requestId,
        ollamaUrl,
        fullPrompt,
        selectedModel,
        messages: messageStore.messages,
        systemPrompt: settingsState.globalSettings.systemPrompt,
        assembledContext,
        ragTokenCount,
        t,
        handleStreamError,
      });
    } catch (err) {
      stopStream(currentConversationId, 'batch-end', requestId);
      logger.error('Edit and resend failed before stream start', {
        error: err instanceof Error ? err.message : String(err),
        conversationId: currentConversationId,
        requestId,
      });
    }
  }

  /** Execute the chat API call and persist the assistant message on success. */
  private async executeChatSendAttempt(params: {
    conversationId: string;
    requestId: string;
    ollamaUrl: string;
    fullPrompt: string;
    selectedModel: string;
    messages: Record<string, Message[]>;
    systemPrompt: string;
    assembledContext?: string;
    ragTokenCount?: number;
    t: TranslationFn;
    handleStreamError: HandleStreamError;
  }): Promise<void> {
    const {
      conversationId,
      requestId,
      ollamaUrl,
      fullPrompt,
      selectedModel,
      messages,
      systemPrompt,
      assembledContext,
      ragTokenCount,
      t,
    } = params;

    try {
      const resolved = selectResolvedParams(
        selectedModel,
        this.deps.contextWindow,
        this.deps.defaultParams
      );
      const numCtx = resolved.numCtx;

      // Reserve requested output inside the window; history fills what's left.
      const systemPromptTokens = systemPrompt ? estimateTextTokens(systemPrompt) : 0;
      const ragTokens =
        ragTokenCount ?? (assembledContext ? estimateTextTokens(assembledContext) : 0);
      const currentPromptTokens = estimateTextTokens(fullPrompt);
      const budget = calculateTokenBudget({
        contextWindow: numCtx,
        estimatedPromptTokens: systemPromptTokens + ragTokens + currentPromptTokens,
        requestedOutputTokens: resolved.numPredict,
      });

      const convMessages = messages[conversationId] || [];
      const history = buildHistorySlice(convMessages, requestId, budget.inputBudgetTokens);

      // Assemble the full messages array:
      // [systemPrompt?, ...history, ragContext?, currentUserMessage]
      const chatMessages: ChatMessage[] = [];
      if (systemPrompt) {
        chatMessages.push({ role: 'system', content: systemPrompt });
      }
      chatMessages.push(...history);
      if (assembledContext) {
        chatMessages.push({ role: 'system', content: assembledContext });
      }
      chatMessages.push({ role: 'user', content: fullPrompt });

      const payload = buildChatPayload(
        ollamaUrl,
        chatMessages,
        selectedModel,
        requestId,
        resolved,
        this.deps.paramsStop
      );
      const success = await chatApi.chat(payload);
      // `null` means the transport blocked the call locally (URL security
      // check or payload validation) and already showed the specific reason
      // in a toast. Backend-reported errors reach us as thrown IpcError via
      // `throwOnError`, carrying Ollama's real message instead of this
      // generic one.
      if (success !== true) throw new Error(t('error.genericError'));

      const assistantMsg = convMessages.find(
        (msg) => msg.role === 'assistant' && msg.requestId === requestId
      );
      if (assistantMsg) {
        await persistMessage(conversationId, assistantMsg);
      }
    } catch (err) {
      params.handleStreamError(
        err,
        conversationId,
        requestId,
        (id, update, replace) => useMessageStore.getState().updateLastMessage(id, update, replace),
        t
      );
    }
  }
}
