import toast from 'react-hot-toast';
import { useStreamingStore } from '@/store/streaming-store';

/**
 * Shared toast id for "already streaming" rejections. Every rejection of a
 * send while the conversation is generating — from the input fast path or
 * from the send service's direct callers — uses this id so react-hot-toast
 * updates a single toast instead of stacking one per attempt.
 */
export const ALREADY_STREAMING_TOAST_ID = 'chat-already-streaming';

/**
 * Whether the conversation already holds an active generation. A second
 * stream registration would overwrite the live entry, so the in-flight
 * stream's tokens would fail the request-id gate and be dropped, leaving
 * its reply stuck in the typing state. Single source of truth for the
 * one-generation-per-conversation check: both send pipelines and the input
 * fast path must ask here.
 */
export function isConversationStreaming(conversationId: string): boolean {
  return Boolean(useStreamingStore.getState().activeStreams[conversationId]);
}

/**
 * Surface an "already streaming" rejection for the user. Deduped by the
 * shared toast id so repeated attempts (from any entry point) update one
 * toast instead of stacking.
 */
export function notifyAlreadyStreaming(translatedMessage: string): void {
  toast.error(translatedMessage, { id: ALREADY_STREAMING_TOAST_ID });
}
