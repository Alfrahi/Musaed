import {
  type Message,
  type ChatMessage,
  type ModelParams,
  type ModelDefaultParams,
  decodedMbFromB64Len,
  VALIDATION_LIMITS,
} from '@musaed/contracts';
import { chatApi, conversationApi } from '@/lib/ipc';
import { logger } from '@/lib/logger';
import {
  estimateTextTokens,
  estimateHistoryTokens,
  estimateImageTokens,
  buildHistorySlice,
  computeRagCharBudget,
  calculateTokenBudget,
} from '@/lib/token-budget';
import toast from 'react-hot-toast';
import { useMessageStore } from '@/store/message-store';
import { useSettingsStore } from '@/store/settings-store';
import { useUIStore } from '@/store/ui-store';
import { selectResolvedParams } from '@/store/model-params-store';
import { flushAndStop, stopStream } from '@/store/coordination';
import { translate } from '@/lib/i18n';
import { utf8ByteLength } from '@/lib/utils';
import {
  isConversationStreaming,
  isStreamRegistered,
  notifyAlreadyStreaming,
} from './streaming-guard';
import { readSendState } from './send-state';
import { toOllamaPayloadImages } from '../image-attachment';

import { persistMessage as persistMessageWithRetry } from '@/lib/message-persistence';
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

/** Callback signature for stream initiation (wired to the coordination layer). */
type InitiateStreaming = (conversationId: string, requestId: string) => void;

/** Dependencies injected into ChatSendService. All store access is via
 *  `.getState()` so the service reads fresh values at call time — no stale
 *  closures. The useChatRag hook contributes its capability as a plain
 *  function injection. */
export interface ChatSendServiceDeps {
  /** Translation function for user-visible toasts and error messages. */
  t: TranslationFn;
  /** Resolve RAG context for a query; best-effort (failures are swallowed). */
  assembleChatRag: AssembleChatRag;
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
  /**
   * Replace a prior turn with this send (retry/continue/regenerate): the
   * listed messages — the acted-on turn's user message and the assistant
   * reply that followed it — are removed from the message store and the
   * backend. The removal is committed inside the pipeline, AFTER every
   * admission check has passed and the cancellation window has closed,
   * immediately before the replacement turn is created — so a rejected,
   * cancelled, or failed pre-stream attempt never destroys the turn it was
   * going to replace.
   */
  replacesMessageIds?: string[];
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

/** Persist a message to the Rust backend. The retrying wrapper resolves
 *  retryable failures into its result; when the write is ultimately lost,
 *  surface the same translated toast the stream-coordination persistence
 *  path uses and log with the same fields. Never throws into the send
 *  pipeline — a persistence problem must not abort the turn. */
async function persistMessage(conversationId: string, message: Message) {
  try {
    const result = await persistMessageWithRetry(conversationId, message);
    if (!result.success) {
      const lang = useSettingsStore.getState().globalSettings.language;
      toast.error(translate('error.messageSaveFailed', lang));
      logger.error('Message persistence failed after retries', {
        conversationId,
        messageId: message.id,
        role: message.role,
        retries: result.retries,
        error: result.error,
      });
    }
  } catch (err) {
    // A rejection here means an unexpected crash (e.g. a transport bug),
    // not a classified persistence failure — log and keep the turn alive.
    logger.error('Failed to persist message', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Resolve the Ollama base URL from global settings, with a safe default. */
function resolveOllamaUrl(globalSettings: { ollamaUrl?: string } | undefined): string {
  return globalSettings?.ollamaUrl || 'http://localhost:11434';
}

/** Raw-file equivalent of the encoded per-image cap, for user-facing copy:
 *  the limits bound the base64 form, but the user's file weighs its decoded
 *  size (encoded ≈ decoded × 4/3). */
const IMAGE_SIZE_LIMIT_MB = decodedMbFromB64Len(VALIDATION_LIMITS.MAX_IMAGE_B64_LEN);

/** Raw-file equivalent of the aggregate all-images cap, for user-facing copy. */
const TOTAL_IMAGE_SIZE_LIMIT_MB = decodedMbFromB64Len(VALIDATION_LIMITS.MAX_TOTAL_IMAGE_B64_LEN);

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
 * Send pipeline for the chat feature. Owns the send lifecycle:
 * validation → stream registration → RAG context assembly (cancel-safe) →
 * message creation → user-message persistence → chatApi.chat →
 * error handling.
 *
 * Assistant replies are NOT persisted here: the stream coordination layer
 * (`store/coordination.ts`) persists the assistant message for every
 * terminal stream state (complete, abort, error), so this pipeline never
 * writes assistant content to the backend.
 *
 * Stream-failure handling also lives here (flush, error marker, teardown via
 * `stopStream('error')`, user feedback) — see {@link handleStreamFailure}.
 *
 * This service is framework-agnostic — it holds no React references and
 * reads all store state through the {@link readSendState} accessor, which
 * resolves every value from `getState()` at the point of use, so no read can
 * consume a snapshot captured before an intervening mutation or await. The
 * `useChatSend` hook constructs it per-render and delegates to it.
 */
export class ChatSendService {
  constructor(private readonly deps: ChatSendServiceDeps) {}

  /**
   * Read the conversation's messages from the message store at the point
   * of use. Message-store actions replace the state object, so a snapshot
   * captured before a mutation (adding the turn's messages, applying an
   * edit, deleting a reply) must never be reused for reads that are
   * supposed to observe that mutation.
   */
  private currentMessages(conversationId: string): Message[] {
    return readSendState().messages[conversationId] ?? [];
  }

  /**
   * Whether this send attempt was cancelled while an await was in flight:
   * the stream registration for its request id is gone because a stop path
   * tore the stream down (flush, terminal marker, registration removal are
   * all handled there). The attempt must proceed no further — continuing
   * would add messages nobody asked for or issue a chat request whose
   * tokens the request-id gate would silently drop.
   */
  private sendCancelled(conversationId: string, requestId: string): boolean {
    return !isStreamRegistered(conversationId, requestId);
  }

  /**
   * Cancel handling for the window after the chat request has been issued.
   * Local teardown and user feedback are owned by the stop path (see the
   * invariant on {@link isStreamRegistered}); this only covers the backend
   * side: the stop path's abort call can race ahead of the backend's
   * request registration (the request may still be waiting for a
   * concurrency slot), so the abort is re-issued here — aborting an unknown
   * or already finished request is a safe backend no-op.
   */
  private cancelIssuedChatRequest(requestId: string): void {
    chatApi.abort(requestId).catch((err: unknown) => {
      logger.warn('Failed to abort the backend request after cancellation', {
        requestId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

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
   * Stream-failure handling for a chat request that failed while its stream
   * registration was still intact (the caller's cancellation checks already
   * filtered attempts whose registration was torn down by a stop path).
   *
   * Flushes buffered tokens — append mode, so the error prefix lands after
   * whatever partial content is already on the assistant message — marks the
   * message with the translated error, then routes the shutdown through
   * `stopStream('error')` so the streaming store and the global `isStreaming`
   * flag are cleaned up by the single coordination entry point. The
   * `stopped` marker is never set: this is a failure, not a user-initiated
   * stop.
   *
   * Ollama's "runner process has terminated" means the model crashed at
   * load/eval time — most commonly the requested context size does not fit
   * in memory. A hint is appended so the user knows to lower numCtx instead
   * of retrying the same doomed request.
   *
   * Cancellation-flavored errors (the backend reports "aborted",
   * "cancelled", "Stream cancelled", …) are dropped silently: the generation
   * was stopped deliberately, and a "stream failed" toast for it would be
   * wrong.
   */
  private handleStreamFailure(err: unknown, conversationId: string, requestId: string): void {
    const t = this.deps.t;
    const msg = err instanceof Error ? err.message : String(err);
    const displayMsg = msg.includes('runner process has terminated')
      ? `${msg}. ${t('chat.modelLoadHint')}`
      : msg;
    const lower = msg.toLowerCase();
    if (['aborted', 'cancelled', 'canceled', 'cancel'].some((term) => lower.includes(term))) {
      return;
    }
    logger.error('Chat error', { error: msg, requestId });
    // Flush any buffered tokens before appending the error message — this
    // mutates the assistant message in-place so the error prefix can be
    // appended to whatever partial tokens are already showing.
    flushAndStop(conversationId);
    // Target the error marker at THIS stream's assistant message, resolved by
    // requestId exactly like the coordination layer's terminal writes — never
    // blindly at the conversation's last message. A per-message delete during
    // the in-flight chat removes the placeholder while the registration is
    // still intact; a blind last-message append would then stamp the error
    // onto an unrelated message (e.g. the user's prompt). The flush above is
    // requestId-targeted for the same reason and discards its buffer when the
    // placeholder is gone. When there is nothing to mark, the teardown and
    // user feedback below still run.
    const msgs = useMessageStore.getState().messages[conversationId];
    const placeholder = msgs?.[msgs.length - 1];
    if (placeholder && placeholder.role === 'assistant' && placeholder.requestId === requestId) {
      useMessageStore.getState().updateMessage(conversationId, placeholder.id, {
        content: `${placeholder.content}\n\n[${t('chat.errorPrefix')}: ${displayMsg}]`,
        done: true,
        error: { code: 'STREAM_FAILED', message: displayMsg },
      });
    }
    stopStream(conversationId, 'error');
    useUIStore.getState().setErrorMessage(displayMsg);
    toast.error(displayMsg);
  }

  /**
   * Validate the current turn's image attachments against the same limits
   * the chat transport and the backend enforce, and convert the sendable
   * ones to the bare base64 the vision runner decodes. Must run BEFORE
   * stream registration: a chat call that gets rejected after registration
   * leaves an errored assistant placeholder behind in the conversation and
   * the backend.
   *
   * Checks, in order: per-message image count, per-image encoded size, and
   * the aggregate encoded size of all images in the request (the backend's
   * decoded-bytes cap expressed in its base64 form). Size is measured on
   * the converted payload, exactly what the request will carry.
   *
   * Attachments the vision runner cannot use (unsupported formats such as
   * SVG or webp, malformed values) do not fail the send: they are skipped
   * with a notice and stay visible in the transcript, and the model simply
   * receives the rest.
   *
   * Returns null when the attachments are rejected (caller must not
   * proceed), otherwise the converted payload images.
   */
  private convertAndValidateImages(images: string[]): string[] | null {
    if (images.length > VALIDATION_LIMITS.MAX_IMAGES_PER_MESSAGE) {
      toast.error(
        this.deps.t('chat.tooManyImages', { limit: VALIDATION_LIMITS.MAX_IMAGES_PER_MESSAGE })
      );
      return null;
    }

    const payloadImages = toOllamaPayloadImages(images);

    if (payloadImages.some((base64) => base64.length > VALIDATION_LIMITS.MAX_IMAGE_B64_LEN)) {
      toast.error(this.deps.t('chat.imageTooLarge', { limit: IMAGE_SIZE_LIMIT_MB }));
      return null;
    }
    const totalLen = payloadImages.reduce((sum, base64) => sum + base64.length, 0);
    if (totalLen > VALIDATION_LIMITS.MAX_TOTAL_IMAGE_B64_LEN) {
      toast.error(this.deps.t('chat.imagesTooLarge', { limit: TOTAL_IMAGE_SIZE_LIMIT_MB }));
      return null;
    }

    const skipped = images.length - payloadImages.length;
    if (skipped > 0) {
      // Advisory: the turn proceeds without these images. Shown as a
      // neutral toast and logged so the degradation is observable.
      toast(this.deps.t('chat.imagesUnsupported', { count: skipped }));
      logger.warn('Some image attachments were not sent to the model', {
        skipped,
        total: images.length,
      });
    }
    return payloadImages;
  }

  /**
   * Delete the assistant reply that followed the edited message, from the
   * message store and the backend. Reads the message store's CURRENT state
   * — the caller has already applied the edit by the time this runs, so a
   * pre-edit snapshot could target the wrong message. Backend errors are
   * logged but non-fatal: the reply is immediately replaced by the fresh
   * streaming placeholder. Known residual risk of the fire-and-forget
   * delete: if the backend write fails, the reply reappears from the
   * backend the next time the conversation is hydrated, diverging from the
   * UI — reconciling that failure would need retry/restore semantics that
   * live with the persistence layer, not in the send pipeline.
   */
  private deleteFollowingAssistantMessage(conversationId: string, editedMessageId: string) {
    const msgs = this.currentMessages(conversationId);
    const editedIdx = msgs.findIndex((m) => m.id === editedMessageId);
    if (editedIdx === -1) return;
    const nextAssistant = msgs.slice(editedIdx + 1).find((m) => m.role === 'assistant');
    if (!nextAssistant) return;
    useMessageStore.getState().removeMessage(conversationId, nextAssistant.id);
    conversationApi.deleteMessage(conversationId, nextAssistant.id).catch((err) => {
      logger.error('Failed to delete old assistant message from backend', {
        error: err instanceof Error ? err.message : String(err),
        conversationId,
        messageId: nextAssistant.id,
      });
    });
  }

  /**
   * Remove the messages a retry/continue/regenerate send replaces (the acted-
   * on turn's user message and the reply that followed it) from the message
   * store and the backend. Runs only after the send is admitted and past the
   * cancellation window — see {@link SendMessageParams.replacesMessageIds}.
   * Unknown ids are ignored (the store action filters by id), so a caller
   * working from a stale message list can never remove anything else.
   *
   * Backend deletions are fire-and-forget — the same policy as
   * {@link deleteFollowingAssistantMessage}: failures are logged and never
   * block the send; the fresh turn is on its way regardless, and the stale
   * rows are reconciled by the next hydration.
   */
  private removeReplacedMessages(conversationId: string, messageIds: string[]): void {
    // One store mutation for the whole turn: the conversation never renders
    // in a half-deleted state between the user and reply removals.
    useMessageStore.getState().removeMessages(conversationId, messageIds);
    for (const messageId of messageIds) {
      conversationApi.deleteMessage(conversationId, messageId).catch((err) => {
        logger.error('Failed to delete replaced message from backend', {
          error: err instanceof Error ? err.message : String(err),
          conversationId,
          messageId,
        });
      });
    }
  }

  /**
   * Send a new chat message.
   *
   * Validates preconditions (rejecting re-entry while the conversation is
   * already streaming), assembles RAG context, creates user + assistant
   * message objects, persists the user message, then calls `chatApi.chat`
   * to start the stream. On pre-stream failure, cleans up the orphaned
   * stream entry via `stopStream('batch-end')`. The pipeline is cancel-safe
   * at every await: a stop while an await was in flight removes the stream
   * registration, which the pipeline re-checks and treats as cancellation.
   *
   * Resolves to true when the send attempt started (messages were created
   * and the chat call was initiated) and false otherwise, so callers can
   * decide whether their local input was consumed.
   */
  async sendMessage(params: SendMessageParams): Promise<boolean> {
    const { t, assembleChatRag, initiateStreaming } = this.deps;
    const { input, images = [], files = [], replacesMessageIds } = params;

    const trimmedInput = input.trim();
    const hasAttachments = images.length > 0 || files.length > 0;

    // Pre-flight validation. Every read below resolves through the
    // point-of-use accessor inside one synchronous block, so the values are
    // coherent and cannot predate a mutation.
    const preflight = readSendState();
    const currentConversationId = preflight.currentConversationId;
    const selectedModel = preflight.selectedModel;

    if (!currentConversationId || !selectedModel) {
      if (!selectedModel) toast.error(t('chat.noModelSelected'));
      return false;
    }
    if (!trimmedInput && !hasAttachments) return false;
    if (!preflight.conversations[currentConversationId]) return false;
    if (this.rejectIfAlreadyStreaming(currentConversationId)) return false;

    const fullPrompt = buildPromptWithContext(trimmedInput, files, t);

    // Byte-measured like the backend's content limit (UTF-16 `.length`
    // under-counts multi-byte scripts such as Arabic), so the specific
    // too-long toast fires exactly where the transport/backend would
    // reject.
    if (utf8ByteLength(fullPrompt) > VALIDATION_LIMITS.MAX_MESSAGE_CONTENT_LEN) {
      toast.error(
        t('chat.messageTooLong', {
          limit: Math.round(VALIDATION_LIMITS.MAX_MESSAGE_CONTENT_LEN / 1024),
        })
      );
      return false;
    }
    const payloadImages = this.convertAndValidateImages(images);
    if (!payloadImages) return false;

    const requestId = crypto.randomUUID();
    initiateStreaming(currentConversationId, requestId);

    try {
      // Budget inputs, read fresh after registration rather than carried
      // over from the validation block.
      const registered = readSendState();
      const budgetModel = registered.selectedModel || selectedModel;
      const resolved = selectResolvedParams(
        budgetModel,
        this.deps.contextWindow,
        this.deps.defaultParams
      );

      const systemPrompt = registered.globalSettings.systemPrompt;
      const systemPromptChars = systemPrompt ? systemPrompt.length : 0;
      const currentPromptChars = fullPrompt.length;

      const convMessages = this.currentMessages(currentConversationId);
      const historyTokens = estimateHistoryTokens(convMessages, requestId);
      const ragMaxChars = computeRagCharBudget(
        resolved.numCtx,
        systemPromptChars,
        historyTokens,
        currentPromptChars,
        estimateImageTokens(payloadImages.length)
      );

      const { ragSources, assembledContext, ragTokenCount } = await assembleChatRag(
        trimmedInput,
        ragMaxChars
      );

      // A stop while RAG context was being assembled removed the stream
      // registration and performed the full teardown. No turn has been
      // created yet, so there is nothing to clean up: proceed no further,
      // and report the attempt as not started so the caller keeps the
      // typed input for a retry.
      if (this.sendCancelled(currentConversationId, requestId)) return false;

      // Turn replacement (retry/continue/regenerate) is committed here: after
      // admission, past the cancellation window, and immediately before the
      // replacement turn is created (see
      // {@link SendMessageParams.replacesMessageIds}).
      if (replacesMessageIds?.length) {
        // Commit only while the acted-on turn is still the conversation's
        // trailing one. The affordances render from a render-time snapshot;
        // if a newer turn landed between the click and this point, the
        // replacement premise is stale — removing the acted-on pair would
        // reorder the conversation — so the attempt is abandoned instead.
        // The affordances have re-rendered for the current state by now.
        const currentMessages = this.currentMessages(currentConversationId);
        const lastCapturedId = replacesMessageIds[replacesMessageIds.length - 1];
        if (currentMessages[currentMessages.length - 1]?.id !== lastCapturedId) {
          stopStream(currentConversationId, 'batch-end', requestId);
          return false;
        }
        this.removeReplacedMessages(currentConversationId, replacesMessageIds);
      }

      // The await above gave the user time to change model or settings, so
      // the turn is built from state read NOW: the model stamped on the
      // assistant placeholder, the prompt shipped to the backend, and the
      // base URL all reflect the current selection. The target conversation
      // stays pinned to the one the attempt was started from — a switch
      // mid-attempt must not redirect the turn. An emptied model falls back
      // to the registration-time selection so the request always carries a
      // model.
      const turnState = readSendState();
      const turnModel = turnState.selectedModel || budgetModel;

      const [userMsg, assistantMsg] = createChatMessages(
        trimmedInput,
        images,
        turnModel,
        requestId,
        ragSources
      );

      useMessageStore.getState().addMessages(currentConversationId, [userMsg, assistantMsg]);
      persistMessage(currentConversationId, userMsg);

      await this.executeChatSendAttempt({
        conversationId: currentConversationId,
        requestId,
        ollamaUrl: resolveOllamaUrl(turnState.globalSettings),
        fullPrompt,
        images: payloadImages,
        selectedModel: turnModel,
        systemPrompt: turnState.globalSettings.systemPrompt,
        assembledContext,
        ragTokenCount,
        t,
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
    const { t, assembleChatRag, initiateStreaming } = this.deps;
    const { editedMessageId, newContent, images = [] } = params;

    // Pre-flight validation via the point-of-use accessor (one synchronous
    // block, so the reads are coherent).
    const preflight = readSendState();
    const currentConversationId = preflight.currentConversationId;
    const selectedModel = preflight.selectedModel;

    if (!currentConversationId || !selectedModel) return;

    const trimmedInput = newContent.trim();
    if (!trimmedInput && images.length === 0) return;
    if (this.rejectIfAlreadyStreaming(currentConversationId)) return;

    // Locate the edited message BEFORE registering the stream: an invalid
    // edit id must bail out here, never leave an orphaned registration
    // behind that the re-entry guard would then hold in place.
    const editedMsg = this.currentMessages(currentConversationId).find(
      (m) => m.id === editedMessageId
    );
    if (!editedMsg || editedMsg.role !== 'user') return;

    // Effective attachments for the edited turn: an edit that passes no
    // images keeps the message's existing ones (the edit UI supplies text
    // only). Derived BEFORE stream registration so pre-flight validation
    // and the context budgets see the images that will actually be sent.
    const effectiveImages = images.length > 0 ? images : (editedMsg.images ?? []);
    const payloadImages = this.convertAndValidateImages(effectiveImages);
    if (!payloadImages) return;

    const fullPrompt = buildPromptWithContext(trimmedInput, [], t);

    const requestId = crypto.randomUUID();
    initiateStreaming(currentConversationId, requestId);

    try {
      // Budget inputs, read fresh after registration rather than carried
      // over from the validation block.
      const registered = readSendState();
      const budgetModel = registered.selectedModel || selectedModel;
      const resolved = selectResolvedParams(
        budgetModel,
        this.deps.contextWindow,
        this.deps.defaultParams
      );

      const systemPrompt = registered.globalSettings.systemPrompt;
      const systemPromptChars = systemPrompt ? systemPrompt.length : 0;
      const currentPromptChars = fullPrompt.length;

      const convMessages = this.currentMessages(currentConversationId);
      const historyTokens = estimateHistoryTokens(convMessages, requestId);
      const ragMaxChars = computeRagCharBudget(
        resolved.numCtx,
        systemPromptChars,
        historyTokens,
        currentPromptChars,
        estimateImageTokens(payloadImages.length)
      );

      const { ragSources, assembledContext, ragTokenCount } = await assembleChatRag(
        trimmedInput,
        ragMaxChars
      );

      // A stop while RAG context was being assembled removed the stream
      // registration and performed the full teardown. The edit has not been
      // applied yet, so there is nothing to clean up: apply no mutation and
      // issue no chat request.
      if (this.sendCancelled(currentConversationId, requestId)) return;

      // The edit target may have been deleted while RAG context was being
      // assembled. Bail out and tear down the registration rather than
      // updating or re-persisting a message that no longer exists.
      const editedNow = this.currentMessages(currentConversationId).find(
        (m) => m.id === editedMessageId
      );
      if (!editedNow) {
        stopStream(currentConversationId, 'batch-end', requestId);
        return;
      }

      // The await above gave the user time to change model or settings, so
      // the re-tagged message, the new assistant placeholder, and the
      // request all use state read NOW. The target conversation stays pinned
      // to the one the attempt was started from; an emptied model falls back
      // to the registration-time selection so the request always carries a
      // model.
      const turnState = readSendState();
      const turnModel = turnState.selectedModel || budgetModel;
      const turnImages = effectiveImages.length > 0 ? effectiveImages : undefined;

      // Re-tag the edited message with the new turn's request id: it IS the
      // current turn now, so the history builder excludes it and the edited
      // text reaches the model exactly once (as the final prompt), instead
      // of once as history and once as the prompt.
      useMessageStore.getState().updateMessage(currentConversationId, editedMessageId, {
        content: trimmedInput,
        images: turnImages,
        requestId,
      });
      persistMessage(currentConversationId, {
        ...editedNow,
        content: trimmedInput,
        images: turnImages,
        requestId,
      });

      this.deleteFollowingAssistantMessage(currentConversationId, editedMessageId);

      const assistantMsg: Message = {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        model: turnModel,
        requestId,
        ragSources,
      };
      useMessageStore.getState().addMessage(currentConversationId, assistantMsg);

      await this.executeChatSendAttempt({
        conversationId: currentConversationId,
        requestId,
        ollamaUrl: resolveOllamaUrl(turnState.globalSettings),
        fullPrompt,
        images: payloadImages,
        selectedModel: turnModel,
        systemPrompt: turnState.globalSettings.systemPrompt,
        assembledContext,
        ragTokenCount,
        t,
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

  /**
   * Execute the chat API call for a send attempt whose messages are
   * already in the store.
   *
   * History is built from the message store's CURRENT state: the caller
   * mutates the store (adding the turn, applying an edit, deleting a
   * reply) between assembling context and calling the API, so a snapshot
   * taken earlier would send the model stale turns.
   *
   * `images` carries the current turn's payload images, already converted
   * to bare base64 with unsendable values removed (see
   * {@link toOllamaPayloadImages}); their token cost is reserved against
   * the context window here so history and RAG context cannot crowd them
   * out.
   *
   * When the stream was stopped while the call was in flight — whether the
   * call resolves or rejects — the attempt cancels silently: the stop path
   * already performed the teardown and owns the user feedback, and the
   * backend request is aborted (see {@link cancelIssuedChatRequest}).
   */
  private async executeChatSendAttempt(params: {
    conversationId: string;
    requestId: string;
    ollamaUrl: string;
    fullPrompt: string;
    images: string[];
    selectedModel: string;
    systemPrompt: string;
    assembledContext?: string;
    ragTokenCount?: number;
    t: TranslationFn;
  }): Promise<void> {
    const {
      conversationId,
      requestId,
      ollamaUrl,
      fullPrompt,
      images,
      selectedModel,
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
      const imageTokens = estimateImageTokens(images.length);
      const budget = calculateTokenBudget({
        contextWindow: numCtx,
        estimatedPromptTokens: systemPromptTokens + ragTokens + currentPromptTokens + imageTokens,
        requestedOutputTokens: resolved.numPredict,
      });

      const convMessages = this.currentMessages(conversationId);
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
      // The current turn's images — already converted to bare base64 by the
      // caller, with values the vision runner cannot use skipped — ride on
      // the final user message. The field is omitted entirely when the turn
      // has no images.
      const currentUserMessage: ChatMessage = { role: 'user', content: fullPrompt };
      if (images.length > 0) {
        currentUserMessage.images = images;
      }
      chatMessages.push(currentUserMessage);

      const payload = buildChatPayload(
        ollamaUrl,
        chatMessages,
        selectedModel,
        requestId,
        resolved,
        this.deps.paramsStop
      );
      const success = await chatApi.chat(payload);

      // The stream may have been stopped while the chat request was in
      // flight (e.g. during the backend's queueing/connection window).
      // Stay silent: the stop path owns the user feedback.
      if (this.sendCancelled(conversationId, requestId)) {
        this.cancelIssuedChatRequest(requestId);
        return;
      }

      // `null` means the transport blocked the call locally (URL security
      // check or payload validation) and already showed the specific reason
      // in a toast. Backend-reported errors reach us as thrown IpcError via
      // `throwOnError`, carrying Ollama's real message instead of this
      // generic one.
      if (success !== true) throw new Error(t('error.genericError'));
    } catch (err) {
      // A stop while the call was in flight can also surface as a
      // rejection (backend cancellation report, IPC timeout). The stop
      // path owns the user feedback in that case — stay silent instead of
      // running the stream-failure handler.
      if (this.sendCancelled(conversationId, requestId)) {
        this.cancelIssuedChatRequest(requestId);
        return;
      }
      this.handleStreamFailure(err, conversationId, requestId);
    }
  }
}
