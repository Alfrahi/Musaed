'use client';

import { useUIStore } from '@/store/ui-store';
import { useSettingsStore } from '@/store/settings-store';
import { useRagStore } from '@/store/rag-store';
import { useModelStore } from '@/store/model-store';
import { useModelParamsStore } from '@/store/model-params-store';
// import { useConversationStore } from '@/store/conversation-store'; // persistence moved to Rust
import {
  useStreamingStore,
  setStreamTimeoutHandler,
  STREAM_INACTIVITY_TIMEOUT_MS,
} from '@/store/streaming-store';
import { useMessageStore } from '@/store/message-store';
import { persistMessage } from '@/lib/message-persistence';
import { translate } from '@/lib/i18n';
import { logger } from '@/lib/logger';
import toast from 'react-hot-toast';
import type { Message } from '@musaed/contracts';
import { chatApi } from '@/lib/ipc';

import { drainPendingTokenBatch } from '@/lib/token-coalescer';

/**
 * Coordinates streaming start/stop between the streaming store
 * and UI state (isStreaming flag).
 *
 * `stopStream` is the single owner of the stream teardown policy: it flushes
 * buffered tokens into the message store, applies the terminal-state marker,
 * and persists the final assistant message to the backend through the
 * retrying append wrapper for every terminal state that keeps content
 * (complete, abort, error). (Conversation and message rows themselves are
 * persisted by the Rust backend; this module only drives the assistant-reply
 * write at stream resolution.) See the persistence policy documented on
 * {@link stopStream}.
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
 * the second time `flushAndStop` runs (e.g. when the send pipeline's
 * stream-failure handler calls `flushAndStop` and then `stopStream('error')`
 * flushes again, or when any user-stop path races a `done: true` token). The "should flush
 * late-arriving tokens even when already flushed" test in
 * `streaming-store.test.ts` pins this contract at the store level.
 *
 * The append TARGET is this stream's own assistant message — the
 * conversation's last message only while it carries this stream's request id
 * (see the implementation). When that placeholder is missing or superseded,
 * the flushed delta is discarded rather than appended onto an unrelated
 * message.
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
    // Target the flushed delta at THIS stream's own assistant message — the
    // conversation's last message ONLY while it is an assistant carrying this
    // stream's request id. The send pipeline registers the stream before
    // adding the turn's placeholder, and the user can delete the placeholder
    // while the stream is in flight; in both cases the last message is not
    // this stream's reply, and appending the delta there would corrupt an
    // unrelated message (the user's prompt or a newer turn's reply). The
    // buffered tokens belong to the missing or superseded placeholder, so
    // they are discarded instead.
    const targetRequestId = expectedRequestId ?? streamingStore.activeStreams[conversationId];
    const msgs = useMessageStore.getState().messages[conversationId];
    const lastMsg = msgs?.[msgs.length - 1];
    if (lastMsg && lastMsg.role === 'assistant' && lastMsg.requestId === targetRequestId) {
      // Use atomic update to avoid stale closure race condition
      // where messages added during flush would be lost
      useMessageStore.getState().updateLastMessage(conversationId, {
        content: result.content,
        ...result.metrics,
        done: true,
      });

      // Mark as flushed to prevent duplicate flushes (race condition guard)
      streamingStore.markFlushed(conversationId);
    }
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
 *   to the backend through the retrying append wrapper. `complete`, `abort`,
 *   and `error` all persist here, which makes this module the single writer
 *   of assistant content for every terminal stream state — no event handler
 *   or send-pipeline path persists assistant replies. The append command
 *   upserts by message id, so the write is an idempotent overwrite when a
 *   late duplicate resolution re-runs it. `batch-end` discards buffered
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
  complete: { flush: true, stoppedMarker: false, persist: true },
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
 * Resolves the assistant message of the turn owned by `requestId` after the
 * conversation's stream reached a terminal state (natural completion, user
 * stop, or backend error): normalizes the in-memory message to its terminal
 * state and — unless `persist` is false — writes it to the backend.
 *
 * Targets ONLY the assistant message carrying that requestId — never "the
 * last message" — because the stream is registered before the turn's
 * assistant placeholder is added to the message store. A stop during that
 * pre-stream window would otherwise rewrite the previous turn's (already
 * persisted) reply. When no matching placeholder exists yet, there is
 * nothing to resolve.
 *
 * Every terminal state is final: the stream can never deliver more tokens,
 * but `done` is only set by the flush path when it produced content. The
 * in-memory message is therefore normalized to `done: true` so the live UI
 * does not render the turn as permanently streaming. The `stopped` flag
 * travels with the payload but is a session-only UI marker — the backend
 * message schema does not store it, so after a restart the truncated reply
 * shows as a completed message.
 *
 * `persist: false` keeps the normalization (the turn must not look in-flight
 * anywhere it is still rendered) but skips the backend write. It exists for
 * destructive flows: when the caller is deleting the conversation (or
 * clearing all conversations), a terminal write would race the delete, burn
 * its retries, and toast a save failure for content the user has already
 * discarded.
 *
 * A terminal turn with no content and no error metadata is normalized in the
 * store but NOT persisted: there is nothing the user saw worth restoring, and
 * a blank row would come back after a restart as an unexplained empty
 * bubble.
 *
 * The backend write is fire-and-forget: callers cannot await durability.
 * The append command upserts by message id, so re-persisting the same
 * message id (e.g. a duplicate resolution racing this one) is an idempotent
 * overwrite. Failures after the wrapper's retries surface as the same
 * translated toast every persistence call site shows, with the same log
 * fields.
 */
function resolveTerminalAssistantMessage(
  conversationId: string,
  requestId: string,
  persist = true
): void {
  const lastMsg = findStreamAssistantMessage(conversationId, requestId);
  if (!lastMsg) return;

  // Terminal normalization: keep the store and the payload identical so the
  // message is not left looking in-flight anywhere it is rendered.
  const finalMsg: Message = lastMsg.done ? lastMsg : { ...lastMsg, done: true };
  if (!lastMsg.done) {
    useMessageStore.getState().updateMessage(conversationId, lastMsg.id, { done: true });
  }

  if (!persist) return;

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
 * | `'complete'` |   ✓    |       `false`           |         ✓            |      ✓         |
 * | `'abort'`    |   ✓    |       `true`            |         ✓            |      ✓         |
 * | `'error'`    |   ✓    |       (untouched)       |         ✓            |      ✓         |
 * | `'batch-end'`|   ✗    |       (untouched)       |         ✓            |      ✗         |
 *
 * **Persistence policy**: every terminal stream state must leave the
 * assistant content persisted to the backend, not just in the in-memory
 * message store.
 *
 * - `'complete'` / `'abort'` / `'error'`: `stopStream` itself persists this
 *   stream's assistant message (see {@link resolveTerminalAssistantMessage})
 *   after the flush and `stopped`-marker updates, normalizing it to
 *   `done: true`. This makes the coordinator the single writer of assistant
 *   content — no event handler or send-pipeline path persists assistant
 *   replies, so no terminal state can leave content unpersisted. The append
 *   command upserts by message id, so the write is idempotent across
 *   duplicate resolutions. Destructive callers (delete / clear-all) pass
 *   `options.skipPersist` to keep the in-memory terminal normalization
 *   without writing rows for a conversation they are removing.
 * - `'batch-end'`: no flush and no persist — buffered content is deliberately
 *   discarded (orphan cleanup).
 *
 * **Destructive callers** (any flow that removes the conversation or wipes the
 * conversation list) MUST suppress the terminal write or it will race the
 * delete, exhaust its retries, and toast a save failure for content the user
 * has already discarded. Prefer {@link abortActiveStream} with
 * `{ skipPersist: true }`, or pass the same options object to `stopStream`
 * directly.
 *
 * All persistence is fire-and-forget: `stopStream` returns without waiting
 * for the backend write (retrying internally), so callers have no durability
 * acknowledgment. If the backend write exhausts its retries on any of the
 * persisting terminal states, the user sees the same translated "message
 * save failed" toast the persistence call sites show, and the failure is
 * logged with the same fields.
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
  expectedRequestId?: string,
  options?: { skipPersist?: boolean }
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

  // Terminal-state persistence: the turn's assistant message is now final
  // (flushed content + marker applied), so write it to the backend for every
  // terminal state that persists (complete/abort/error). Runs after the
  // marker update so the payload reflects the final in-memory state; what
  // survives a restart is the content and the terminal `done` flag (the
  // `stopped` marker is a session-only UI flag the backend schema does not
  // store). `skipPersist` overrides the write for destructive flows (delete /
  // clear-all) where the conversation itself is being removed.
  if (transition.persist) {
    resolveTerminalAssistantMessage(conversationId, activeRequestId, !options?.skipPersist);
  }

  // Only clear the global streaming flag when no streams remain active.
  const { activeStreams } = useStreamingStore.getState();
  if (Object.keys(activeStreams).length === 0) {
    useUIStore.getState().setStreaming(false);
  }
}

/**
 * Cancels the backend request of an active stream. Fire-and-forget by design:
 * the backend treats unknown or already-finished request ids as a no-op, so a
 * failure here is transport-level (e.g. the WebView is already tearing down on
 * window close). Both promise rejections and synchronous throws from the IPC
 * facade are logged and swallowed — never surfaced as an unhandled rejection
 * or an exception into the caller — and teardown below proceeds regardless.
 */
function cancelBackendRequest(conversationId: string, requestId: string): void {
  const warnAbortFailure = (err: unknown) => {
    logger.warn('Failed to abort the backend request', {
      conversationId,
      requestId,
      error: err instanceof Error ? err.message : String(err),
    });
  };
  try {
    chatApi.abort(requestId).catch(warnAbortFailure);
  } catch (err) {
    warnAbortFailure(err);
  }
}

/**
 * User-initiated abort of a conversation's stream: cancels the backend
 * request, then runs stream teardown with the `'abort'` reason (flush +
 * `stopped` marker + terminal-state persistence — see {@link stopStream}).
 *
 * `stopStream` never initiates IPC, so callers that stop a stream on the
 * user's behalf MUST cancel the backend request first. This helper encodes
 * that required two-step sequence in one place: it reads the request id
 * registered for `conversationId` at call time and passes it to both the
 * backend cancel and the teardown's race guard. The read-to-teardown sequence
 * is fully synchronous (no awaits), so the id used for the backend cancel is
 * exactly the one the race guard validates against.
 *
 * - With `conversationId`: aborts that conversation's registered stream;
 *   a no-op when none is registered.
 * - Without: aborts every registered stream (window close, clear-all).
 *
 * `options.skipPersist` forwards to {@link stopStream} — used by destructive
 * flows (conversation delete / clear-all) where the terminal partial write
 * would target a conversation the caller is removing.
 */
export function abortActiveStream(
  conversationId?: string,
  options?: { skipPersist?: boolean }
): void {
  if (conversationId !== undefined) {
    // Point-of-use read: the current registration is resolved here, at the
    // moment the abort runs, rather than captured earlier by the caller.
    const requestId = useStreamingStore.getState().activeStreams[conversationId];
    if (requestId) {
      cancelBackendRequest(conversationId, requestId);
      stopStream(conversationId, 'abort', requestId, options);
    }
    return;
  }

  // Snapshot the registry once: teardown mutates the store (each processed
  // entry is removed), but the set of streams to abort is exactly the set
  // registered at call time. Each entry is isolated: one failing teardown is
  // logged and must not strand the remaining streams' backend cancels.
  const activeStreams = useStreamingStore.getState().activeStreams;
  for (const [convId, requestId] of Object.entries(activeStreams)) {
    if (!requestId) continue;
    try {
      cancelBackendRequest(convId, requestId);
      stopStream(convId, 'abort', requestId, options);
    } catch (err) {
      logger.error('Failed to abort stream', {
        conversationId: convId,
        requestId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * Resolves a stream that has received no token-derived activity for
 * {@link STREAM_INACTIVITY_TIMEOUT_MS}. The backend's own stream timeout
 * normally emits a real error first; this local watchdog covers the remaining
 * failure modes where no terminal event can arrive — in particular a failed
 * event-listener registration or an orphaned backend stream. Cancelling the
 * backend request stops a generation that is still running, then the normal
 * `'error'` teardown flushes and persists whatever the stream produced.
 */
setStreamTimeoutHandler((conversationId, requestId) => {
  logger.warn('Stream stalled; resolving it as an error', {
    conversationId,
    requestId,
    inactivityMs: STREAM_INACTIVITY_TIMEOUT_MS,
  });
  cancelBackendRequest(conversationId, requestId);
  stopStream(conversationId, 'error', requestId);

  const lang = useSettingsStore.getState().globalSettings.language;
  toast.error(translate('error.streamStalled', lang));
});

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
 *
 * Nothing here registers a subscription, so there is no cleanup to return:
 * rehydration is one-shot per invocation and the pending counter is re-armed
 * each call, so invoking it again (e.g. across remounts) is safe.
 */
export function registerHydrationCoordination(): void {
  const { isHydrated } = useUIStore.getState();

  if (!isHydrated) {
    useUIStore.getState().setPendingRehydrations(STORES_TO_HYDRATE);
    for (const store of PERSISTED_STORES) {
      store.persist.rehydrate();
    }
  }
}
