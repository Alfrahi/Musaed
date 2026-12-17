// Tests for the shared trailing-turn resend used by retry/continue/regenerate.
// The helper only computes the replaced pair's ids and delegates to the send
// pipeline — the removal itself is committed by ChatSendService after its
// admission checks (covered there).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Message } from '@musaed/contracts';

import { resendReplacingTrailingTurn } from './turn-replacement';
import { useUIStore } from '@/store/ui-store';

function userMessage(id: string, content: string, images?: string[]): Message {
  return { id, role: 'user', content, timestamp: 1, images };
}

function assistantMessage(id: string, content: string): Message {
  return { id, role: 'assistant', content, timestamp: 2, model: 'llama3', done: true };
}

beforeEach(() => {
  vi.clearAllMocks();
  useUIStore.setState({ errorMessage: 'stale error' });
});

describe('resendReplacingTrailingTurn', () => {
  it('re-sends the trailing user message with its images and the replaced pair ids', () => {
    const messages = [
      userMessage('u-1', 'first question'),
      assistantMessage('a-1', 'first answer'),
      userMessage('u-2', 'second question', ['data:image/png;base64,AAECAw==']),
      assistantMessage('a-2', 'second answer'),
    ];
    const sendMessage = vi.fn().mockResolvedValue(true);

    resendReplacingTrailingTurn(messages, sendMessage);

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(
      'second question',
      ['data:image/png;base64,AAECAw=='],
      undefined,
      // The acted-on (trailing) pair is handed to the pipeline for removal.
      ['u-2', 'a-2']
    );
  });

  it('clears a stale error banner before resending', () => {
    const messages = [userMessage('u-1', 'q'), assistantMessage('a-1', 'a')];
    const sendMessage = vi.fn().mockResolvedValue(true);

    resendReplacingTrailingTurn(messages, sendMessage);

    expect(useUIStore.getState().errorMessage).toBeNull();
    expect(sendMessage).toHaveBeenCalled();
  });

  it('re-sends a trailing turn that is only a user message', () => {
    const sendMessage = vi.fn().mockResolvedValue(true);

    resendReplacingTrailingTurn([userMessage('u-1', 'lone question')], sendMessage);

    expect(sendMessage).toHaveBeenCalledWith('lone question', [], undefined, ['u-1']);
  });

  it('is a no-op when the conversation has no user message', () => {
    const sendMessage = vi.fn().mockResolvedValue(true);

    resendReplacingTrailingTurn([assistantMessage('a-1', 'orphan reply')], sendMessage);

    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('is a no-op for an empty message list', () => {
    const sendMessage = vi.fn().mockResolvedValue(true);

    resendReplacingTrailingTurn([], sendMessage);

    expect(sendMessage).not.toHaveBeenCalled();
  });
});
