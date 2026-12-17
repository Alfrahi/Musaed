import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { appendMessageMock } = vi.hoisted(() => ({ appendMessageMock: vi.fn() }));

vi.mock('@/lib/ipc', () => ({
  conversationApi: {
    appendMessage: appendMessageMock,
  },
}));

vi.mock('@/lib/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { persistMessage } from './message-persistence';
import { logger } from '@/lib/logger';
import { BackendErrorCode, IpcError, type Message } from '@musaed/contracts';

const message: Message = {
  id: '0b8f2c60-6bd1-4e60-a1e2-3f4a5b6c7d8e',
  role: 'user',
  content: 'hello',
  timestamp: 1,
};

describe('persistMessage retry wrapper', () => {
  beforeEach(() => {
    appendMessageMock.mockReset();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports success when the backend accepts the append', async () => {
    appendMessageMock.mockResolvedValue(true);

    const pending = persistMessage('conv1', message);
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toEqual({ success: true, retries: 0 });
    expect(appendMessageMock).toHaveBeenCalledTimes(1);
  });

  it('reports a locally blocked save as a failure without retrying', async () => {
    // A resolved null means the transport blocked the call before the
    // backend (structural gate, URL guard, missing bridge). Retrying the
    // identical payload cannot succeed, so the block must surface as a
    // failed save instead of counting as persisted.
    appendMessageMock.mockResolvedValue(null);

    const pending = persistMessage('conv1', message);
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toMatchObject({ success: false, retries: 0 });
    expect(appendMessageMock).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      'Message persistence blocked before the backend call',
      expect.objectContaining({ conversationId: 'conv1', messageId: message.id })
    );
  });

  it('retries backend write failures and reports exhaustion', async () => {
    appendMessageMock.mockRejectedValue(new Error('db locked'));

    const pending = persistMessage('conv1', message);
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toMatchObject({ success: false, retries: 3 });
    // One attempt plus the maximum of three retries.
    expect(appendMessageMock).toHaveBeenCalledTimes(4);
  });

  it('does not retry deterministic INVALID_INPUT rejections', async () => {
    // Validation rejections are as deterministic as local transport blocks:
    // retrying the identical payload cannot succeed.
    appendMessageMock.mockRejectedValue(
      new IpcError({
        code: BackendErrorCode.InvalidInput,
        message: 'message content exceeds 65536 bytes',
        requestId: undefined,
        context: undefined,
        isRetryable: false,
      })
    );

    const pending = persistMessage('conv1', message);
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toMatchObject({ success: false, retries: 0 });
    expect(appendMessageMock).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      'Message persistence rejected as invalid input',
      expect.objectContaining({ conversationId: 'conv1', messageId: message.id })
    );
  });
});
