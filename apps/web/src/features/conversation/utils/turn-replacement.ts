import { useUIStore } from '@/store/ui-store';
import type { FileAttachment } from '../hooks/useAttachmentUtils';
import type { Message } from '@musaed/contracts';

/** Send-function shape the conversation hooks receive from useChatSend. */
type ResendFn = (
  input: string,
  images?: string[],
  files?: FileAttachment[],
  replacesMessageIds?: string[]
) => Promise<boolean>;

/**
 * Re-sends the conversation's trailing user message so the new turn REPLACES
 * the trailing one — retry, continue, and regenerate all share this single
 * replacement semantics. The trailing user+assistant pair's message ids are
 * handed to the send pipeline, which removes exactly those messages from the
 * message store and the backend after every admission check has passed,
 * immediately before the replacement turn is created (see ChatSendService).
 * A rejected, cancelled, or failed pre-stream attempt therefore never
 * destroys the turn it was going to replace.
 *
 * The ids are captured from the messages the user acted on (the render-time
 * list). The pipeline commits the replacement only while the acted-on turn is
 * still the conversation's trailing one: if a newer turn lands between the
 * click and the pipeline's admission window, the replacement premise is stale
 * and the attempt is abandoned — newer content is neither deleted, reordered,
 * nor duplicated.
 *
 * Replacement is trailing-turn-only by construction: the retry banner and the
 * continue/regenerate affordances render only on the last assistant bubble
 * (see ChatWindow), so the replaced pair can never be an earlier, superseded
 * turn — an older turn is neither duplicated nor reordered by a resend.
 */
export function resendReplacingTrailingTurn(messages: Message[], sendMessage: ResendFn): void {
  const lastUserIdx = messages.findLastIndex((m) => m.role === 'user');
  if (lastUserIdx === -1) return;
  const lastUser = messages[lastUserIdx];
  useUIStore.getState().setErrorMessage(null);
  void sendMessage(
    lastUser.content,
    lastUser.images ?? [],
    undefined,
    messages.slice(lastUserIdx).map((m) => m.id)
  );
}
