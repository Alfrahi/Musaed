import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Message } from '@musaed/contracts';

vi.mock('./transport', () => ({
  callInternal: vi.fn(),
}));

import { conversationApi } from './conversation';
import { callInternal } from './transport';

const message: Message = {
  id: '0b8f2c60-6bd1-4e60-a1e2-3f4a5b6c7d8e',
  role: 'user',
  content: 'hello',
  timestamp: 1,
};

describe('conversationApi.appendMessage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // The retrying persistence wrapper treats a null return as success, so a
  // backend-reported write failure (e.g. the conversation was deleted
  // mid-send) must arrive as a thrown error to be retried and surfaced.
  it('opts into throwOnError so backend write failures are not collapsed to null', async () => {
    vi.mocked(callInternal).mockResolvedValue(true);

    await conversationApi.appendMessage('conv1', message);

    expect(callInternal).toHaveBeenCalledWith(
      'cmd_message_append',
      { conversationId: 'conv1', message },
      { throwOnError: true }
    );
  });
});
