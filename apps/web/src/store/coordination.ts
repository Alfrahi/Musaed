'use client';

import { useUIStore } from '@/store/ui-store';
import { useSettingsStore } from '@/store/settings-store';
import { useRagStore } from '@/store/rag-store';
import { useModelStore } from '@/store/model-store';
import { useModelParamsStore } from '@/store/model-params-store';
// import { useConversationStore } from '@/store/conversation-store'; // persistence moved to Rust
import { useStreamingStore } from '@/store/streaming-store';
import { useMessageStore } from '@/store/message-store';
import { traceStoreMutation } from '@/lib/store-tracing';
import { persistMessage } from '@/lib/message-persistence';
import { translate } from '@/lib/i18n';
import { logger } from '@/lib/logger';
import toast from 'react-hot-toast';
import type { Message } from '@musaed/contracts';
// `ConversationMetadata` is defined in conversation-store.ts and re-exported from
// the store barrel; coordination.ts historically also exported it. We re-export
// (not redefine) to keep a single canonical declaration and avoid TS2308
// "already exported a member named 'ConversationMetadata'" collisions.
export type { ConversationMetadata } from './conversation-store';

import { drainPendingTokenBatch } from '@/lib/token-coalescer';

/**
 * Coordinates streaming start/stop between the streaming store
 * and UI state (isStreaming flag).
 *
 * `stopStream` is the single owner of the stream teardown policy: it flushes
 * buffered tokens into the message store, applies the terminal-state marker,
 * and — for the abort/error terminal states — persists the final assistant
 * message to the backend through the retrying append wrapper. (Conversation
 * and message rows themselves are persisted by the Rust backend; this module
 * only drives the assistant-reply write at stream resolution.) See the
 * persistence policy documented on {@link stopStream}.
 */

/** Reason a stream is being stopped. Determines flush/marker behavior. */
export type StopReason = 'complete' | 'abort' | 'error' | 'batch-end';

/**
 * Starts streaming for a conversation — marks the UI as streaming
 * and registers the stream in the streaming store.
 */
export function coordinateStartStream(conversationId: string, requestId: string): void {
  useUIStore.getState().setStreaming(true);
  useStreamingStore.getState().startStream(conversationId, requestId);
}

/**
 * Flushes any pending content from the streaming buffer to the message store,
 * then removes the conversation from active streams.
 *
 * This ensures buffered tokens are persisted before abort/stop so no content
 * is silently discarded.
 *
 * **Append-mode contract**: `updateLastMessage` is called WITHOUT
 * `replace: true`, so `result.content` is APPENDED to the last message,
 * not replacing it. This is load-bearing, not an oversight:
 * `flushToConversation` (streaming-store.ts) clears `liveContent` on every
 * call and returns only the DELTA accumulated since the prior flush —
 * late tokens that arrived via `appendToken` after a prior flush but
 * before `clearStream` ran. The message store's last assistant message
 * is the accumulator; each `flushAndStop` call appends the next delta.
 * Switching to `replace: true` here would drop the first batch of tokens
 * the second time `flushAndStop` runs (e.g. when `handleStreamError` calls
 * `flushAndStop` and then `stopStream('error')` flushes again, or when any
 * user-stop path races a `done: true` token). The "should flush
 * late-arriving tokens even when already flushed" test in
 * `streaming-store.test.ts` pins this contract at the store level.
 *
 * **Abort race guard**: When `expectedRequestId` is provided,
 * the function first checks whether the stream currently registered for
 * `conversationId` still matches that requestId. If a new stream has already
 * replaced the old one (e.g. the user sent a new message between the caller
 * reading `activeStreams[conversationId]` and calling this function), the flush
 * is skipped entirely — the new stream is left untouched and its buffered
 * tokens are not stolen. Without this guard, a user-initiated stop on an old
 * stream would destroy the content of a newer stream that happened to reuse
 * the same conversation.
 *
 * Idempotent: calling multiple times for the same conversationId is safe.
 */
export function flushAndStop(conversationId: string, expectedRequestId?: string): void {
  const streamingStore = useStreamingStore.getState();

  // Abort race guard: if the caller read a requestId from
  // `activeStreams[conversationId]` before calling this function, bail out
  // when the active stream has already been replaced by a newer one. This
  // prevents flush-to-completion from stealing the new stream's buffered
  // tokens when the old stream was aborted.
  if (expectedRequestId !== undefined) {
    const activeRequestId = streamingStore.activeStreams[conversationId];
    if (activeRequestId !== expectedRequestId) return;
  }

  // Drain any tokens still buffered in the rAF coalescer so they make it
  // into the streaming store before `flushToConversation` reads the buffer.
  // Without this, tokens that arrived since the last rAF tick would be
  // stranded when the stream is torn down. Must run after the abort race
  // guard so stale-stream tokens are not drained onto a newer stream.
  drainPendingTokenBatch();

  const result = streamingStore.flushToConversation(conversationId);

  if (result) {
    // Use atomic update to avoid stale closure race condition
    // where messages added during flush would be lost
    useMessageStore.getState().updateLastMessage(conversationId, {
      content: result.content,
      ...result.metrics,
      done: true,
    });

    // Mark as flushed to prevent duplicate flushes (race condition guard)
    streamingStore.markFlushed(conversationId);

    traceStoreMutation({
      feature: 'streaming',
      action: 'flushAndStop',
      level: 'INFO',
      message: `flushAndStop for ${conversationId}`,
      context: {
        conversationId,
        contentLen: result.content.length,
        metricKeys: Object.keys(result.metrics),
      },
      throttleMs: 0,
    });
  }
}

/**
 * Owned transition table for stream teardown. Each {@link StopReason} maps to
 * the structural decisions `stopStream` must make:
 *
 * - `flush`: whether buffered tokens are persisted to the message store
 *   before teardown (`batch-end` deliberately discards them — orphan cleanup).
 * - `stoppedMarker`: the value to write to the assistant message's `stopped`
 *   flag, or `null` to leave it untouched. `abort` (user-initiated) sets
 *   `true`; `complete` explicitly resets to `false` so a previously-stopped
 *   message doesn't carry the flag forward; `error`/`batch-end` leave it
 *   as the caller set it.
 * - `persist`: whether `stopStream` itself writes the final assistant message
 *   to the backend through the retrying append wrapper. `abort` and `error`
 *   persist here because no other code path runs for those terminal states —
 *   skipping it would lose the partial reply on restart. `complete` does NOT
 *   persist here: the done-event handler persists the same message right
 *   after `stopStream` returns, and the append command upserts by message id,
 *   so keeping a single writer per terminal state avoids a redundant IPC
 *   round-trip without risking divergence. `batch-end` discards buffered
 *   content (orphan cleanup) and has no meaningful content to persist.
 *
 * Centralizing these as data (instead of scattered `if reason === ...` blocks)
 * makes the invariant machine-readable: adding a new stop reason forces the
 * author to declare the three levers up front, and the behavior is auditable
 * in one place.
 */
export const STOP_TRANSITIONS: Record<
  StopReason,
  { flush: boolean; stoppedMarker: boolean | null; persist: boolean }
> = {
  complete: { flush: true, stoppedMarker: false, persist: false },
  abort: { flush: true, stoppedMarker: true, persist: true },
  error: { flush: true, stoppedMarker: null, persist: true },
  'batch-end': { flush: false, stoppedMarker: null, persist: false },
};

/**
 * Returns the assistant message belonging to this stream's turn — the last
 * message, matching the stream's requestId — or null when it does not exist
 * yet or was removed.
 *
 * The match must be exact because the send pipeline registers the stream
 * BEFORE adding the turn's assistant placeholder: during that pre-stream
 * window the last message is the previous turn's reply (or nothing), and
 * neither the `stopped` marker nor persistence may touch it.
 */
function findStreamAssistantMessage(conversationId: string, requestId: string): Message | null {
  if (!requestId) return null;
  const msgs = useMessageStore.getState().messages[conversationId];
  const lastMsg = msgs?.[msgs.length - 1];
  if (!lastMsg || lastMsg.role !== 'assistant' || lastMsg.requestId !== requestId) return null;
  return lastMsg;
}

/**
 * Persists the assistant message of the turn owned by `requestId` after the
 * conversation's stream ended in a non-completion terminal state (user stop
 * or backend error).
 *
 * Targets ONLY the assistant message carrying that requestId — never "the
 * last message" — because the stream is registered before the turn's
 * assistant placeholder is added to the message store. A stop during that
 * pre-stream window would otherwise rewrite the previous turn's (already
 * persisted) reply. When no matching placeholder exists yet, there is
 * nothing to persist.
 *
 * Abort/error are terminal: the stream can never deliver more tokens, but
 * `done` is only set by the flush path when it produced content. The
 * in-memory message is therefore normalized to `done: true` so the live UI
 * does not render the turn as permanently streaming. The `stopped` flag
 * travels with the payload but is a session-only UI marker — the backend
 * message schema does not store it, so after a restart the truncated reply
 * shows as a completed message.
 *
 * A terminal turn with no content and no error metadata is normalized in the
 * store but NOT persisted: there is nothing the user saw worth restoring, and
 * a blank row would come back after a restart as an unexplained empty
 * bubble.
 *
 * Fire-and-forget: callers cannot await durability (consistent with the
 * completion path, which persists the same way after `stopStream` returns).
 * The append command upserts by message id, so a later completion
 * overwriting this partial is safe. Failures after the wrapper's retries
 * surface as the same translated toast the completion path shows, with the
 * same log fields.
 */
function persistResolvedAssistantMessage(conversationId: string, requestId: string): void {
  const lastMsg = findStreamAssistantMessage(conversationId, requestId);
  if (!lastMsg) return;

  // Terminal normalization: keep the store and the payload identical so the
  // message is not left looking in-flight anywhere it is rendered.
  const finalMsg: Message = lastMsg.done ? lastMsg : { ...lastMsg, done: true };
  if (!lastMsg.done) {
    useMessageStore.getState().updateMessage(conversationId, lastMsg.id, { done: true });
  }

  // Nothing user-visible to restore from an empty, error-less turn.
  if (finalMsg.content === '' && finalMsg.error == null) return;

  persistMessage(conversationId, finalMsg)
    .then((result) => {
      if (!result.success) {
        const lang = useSettingsStore.getState().globalSettings.language;
        toast.error(translate('error.messageSaveFailed', lang));
        logger.error('Message persistence failed after retries', {
          conversationId,
          messageId: finalMsg.id,
          role: finalMsg.role,
          retries: result.retries,
          error: result.error,
        });
      }
    })
    .catch((err: unknown) => {
      // The wrapper resolves retryable failures into its result; a rejection
      // here means an unexpected crash (e.g. a transport bug). Swallow it so
      // stream teardown never ends in an unhandled promise rejection.
      logger.error('Message persistence failed unexpectedly', {
        conversationId,
        messageId: finalMsg.id,
        error: err instanceof Error ? err.message : String(err),
      });
    });
}

/**
 * The single entry point for stopping a conversation's stream.
 *
 * Consolidates the previously scattered stop paths (`stopStreamForConversation`,
 * `completeStreamForConversation`, and two inline bypasses in feature hooks)
 * that diverged on whether they flushed buffered tokens, set the `stopped`
 * marker on the assistant message, and cleared the global `isStreaming` flag.
 * Each {@link StopReason reason} pins down those three decisions so the
 * behavior is uniform and discoverable:
 *
 * | reason       | flushes | `stopped` on this turn's reply | clears `isStreaming` | persists reply |
 * | ------------ | :----: | :----------------------------: | :------------------: | :------------: |
 * | `'complete'` |   ✓    |       `false`           |         ✓            |  via caller    |
 * | `'abort'`    |   ✓    |       `true`            |         ✓            |      ✓         |
 * | `'error'`    |   ✓    |       (untouched)       |         ✓            |      ✓         |
 * | `'batch-end'`|   ✗    |       (untouched)       |         ✓            |      ✗         |
 *
 * **Persistence policy**: every terminal stream state must leave the
 * assistant content persisted to the backend, not just in the in-memory
 * message store.
 *
 * - `'abort'` / `'error'`: `stopStream` itself persists this stream's
 *   assistant message (see {@link persistResolvedAssistantMessage}) after the
 *   flush and `stopped`-marker updates, normalizing it to `done: true`. These
 *   terminal states have no other code path that would persist, so without
 *   this the partial reply is lost on restart.
 * - `'complete'`: the done-event handler persists the same message right
 *   after `stopStream` returns. It is kept as the single writer for this
 *   state; the append command upserts by message id, so persistence running
 *   before or after teardown is safe either way.
 * - `'batch-end'`: no flush and no persist — buffered content is deliberately
 *   discarded (orphan cleanup).
 *
 * All persistence is fire-and-forget: `stopStream` returns without waiting
 * for the backend write (retrying internally), so callers have no durability
 * acknowledgment — the same contract as the completion path. If the backend
 * write exhausts its retries on the abort/error paths, the user sees the
 * same translated "message save failed" toast the completion path shows, and
 * the failure is logged with the same fields.
 *
 * **Flush + race guard**: For `'complete'`, `'abort'`, and `'error'`, the
 * function first calls {@link flushAndStop} so buffered tokens are persisted
 * to the message store before the stream is torn down. When
 * `expectedRequestId` is provided, both the flush and the cleanup bail out
 * if the active stream for `conversationId` no longer matches — a newer
 * stream has replaced it in the gap between the caller reading
 * `activeStreams[conversationId]` and this call. The new stream is left
 * untouched. `'batch-end'` skips the flush entirely (buffered content is
 * deliberately discarded — used by the orphan-cleanup path when a stream
 * failed before any tokens were emitted).
 *
 * **Resolution guard (double-stop prevention)**: Bails out entirely when
 * `conversationId` is no longer registered in `activeStreams` at call time.
 * This makes stream resolution **first-writer-wins**: once any `stopStream`
 * call has torn down the stream, a late duplicate event from a different
 * path (e.g. a `done: true` token arriving after the user already clicked
 * Stop, or vice-versa) cannot overwrite the `stopped` marker set by the
 * first call. Without this guard, a `stopStream('abort')` arriving after
 * `stopStream('complete')` would set `stopped: true` on a message that
 * completed naturally (and the reverse would clear `stopped` on a message
 * the user explicitly stopped), producing inconsistent UI state depending
 * on event-loop ordering.
 *
 * **`isStreaming` invariant**: The global `isStreaming` flag is cleared if
 * and only if no active streams remain after this conversation is removed.
 * This keeps the flag truthful when multiple conversations stream concurrently.
 *
 * **Backend abort**: Callers that need to abort the backend stream MUST call
 * `chatApi.abort(requestId)` BEFORE calling this function — teardown itself
 * never cancels the backend request. (The one IPC the coordinator initiates
 * itself is the terminal-state persistence write, via the shared retrying
 * persistence wrapper.)
 *
 * Idempotent: safe to call multiple times for the same conversation —
 * duplicate calls after resolution are silently ignored (see resolution
 * guard above).
 */
export function stopStream(
  conversationId: string,
  reason: StopReason,
  expectedRequestId?: string
): void {
  // Abort race guard: bail out before doing any work if the caller thought it
  // was stopping one stream but a newer stream has already replaced it. This
  // prevents the new stream's buffered content from being flushed onto the
  // previous (now-stale) assistant message and the new message from being
  // incorrectly marked `stopped`.
  if (expectedRequestId !== undefined) {
    const activeRequestId = useStreamingStore.getState().activeStreams[conversationId];
    if (activeRequestId !== expectedRequestId) return;
  }

  // Resolution guard: bail out when the conversation is no longer in
  // `activeStreams`. A prior `stopStream` call already tore down the stream
  // (stopStream + clearStream below remove the entry), so this is a late
  // duplicate event. Letting it proceed would overwrite the `stopped` marker
  // set by the first call — e.g. a late `done: true` token after a user
  // abort would set `stopped: false`, or a late abort after natural
  // completion would set `stopped: true`. First-writer-wins is the correct
  // semantic: whichever path resolves the stream first owns the final state.
  // The `expectedRequestId` guard above handles callers that pass a stale
  // requestId; this guard covers callers that omit it (e.g. `handleToken`
  // calling `stopStream('complete')` after the abort path already cleared
  // the stream, or `handleAbort` calling `stopStream('abort', undefined)`
  // after `complete` already ran).
  if (!(conversationId in useStreamingStore.getState().activeStreams)) return;

  // Capture this stream's requestId before teardown removes the registry
  // entry — terminal-state persistence targets the assistant message carrying
  // exactly this id.
  const activeRequestId = useStreamingStore.getState().activeStreams[conversationId];

  const transition = STOP_TRANSITIONS[reason];

  if (transition.flush) {
    flushAndStop(conversationId, expectedRequestId);
  }

  useStreamingStore.getState().stopStream(conversationId);
  useStreamingStore.getState().clearStream(conversationId);

  // `stopped` marker from the transition table: `abort` (and no other reason)
  // marks user-initiated stop; `complete` clears it so a previously-stopped
  // message doesn't carry the flag forward. `null` leaves it untouched.
  // Targeted at this stream's own assistant message (see
  // {@link findStreamAssistantMessage}): a blind last-message write would
  // stamp the previous turn's completed reply when the stop lands in the
  // pre-stream window before this turn's placeholder exists.
  if (transition.stoppedMarker !== null) {
    const markerTarget = findStreamAssistantMessage(conversationId, activeRequestId);
    if (markerTarget) {
      useMessageStore.getState().updateMessage(conversationId, markerTarget.id, {
        stopped: transition.stoppedMarker,
      });
    }
  }

  // Terminal-state persistence: on abort/error the turn's assistant message
  // is now final (flushed content + marker applied), so write it to the
  // backend. Runs after the marker update so the payload reflects the final
  // in-memory state; what survives a restart is the content and the terminal
  // `done` flag (the `stopped` marker is a session-only UI flag the backend
  // schema does not store).
  if (transition.persist) {
    persistResolvedAssistantMessage(conversationId, activeRequestId);
  }

  // Only clear the global streaming flag when no streams remain active.
  const { activeStreams } = useStreamingStore.getState();
  if (Object.keys(activeStreams).length === 0) {
    useUIStore.getState().setStreaming(false);
  }

  traceStoreMutation({
    feature: 'streaming',
    action: 'stopStream',
    level: 'INFO',
    message: `stopStream(${reason}) for ${conversationId}`,
    context: {
      conversationId,
      reason,
      streamsRemaining: Object.keys(activeStreams).length,
    },
    throttleMs: 0,
  });
}

type PersistedStore = {
  persist: { rehydrate: () => Promise<unknown> | unknown };
};

const PERSISTED_STORES: ReadonlyArray<PersistedStore> = [
  useSettingsStore,
  useRagStore,
  useModelStore,
  useModelParamsStore,
];

const STORES_TO_HYDRATE = PERSISTED_STORES.length;

/**
 * Triggers async rehydration for all persisted stores that use skipHydration.
 * Each store's onRehydrateStorage callback will call UIStore.onStoreRehydrated(),
 * which decrements the pending counter. When it reaches 0, isHydrated is set true.
 */
export function registerHydrationCoordination(): () => void {
  let disposed = false;

  const { isHydrated } = useUIStore.getState();

  if (!isHydrated) {
    useUIStore.getState().setPendingRehydrations(STORES_TO_HYDRATE);
    for (const store of PERSISTED_STORES) {
      store.persist.rehydrate();
    }
  }

  return () => {
    if (disposed) return;
    disposed = true;
  };
}
