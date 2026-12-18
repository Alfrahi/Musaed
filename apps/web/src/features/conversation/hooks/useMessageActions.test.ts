import { renderHook, act } from '@testing-library/react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useMessageActions } from './useMessageActions';
import type { Message } from '@musaed/contracts';

// Resolves like the real clipboard API — handleCopy gates the copied feedback
// on the write promise settling. Constructor-arg implementation so the
// default survives the global per-test mock reset.
const writeText = vi.fn(async () => undefined);

const baseMessage: Message = {
  id: 'msg-1',
  role: 'assistant',
  content: 'Hello<redacted-thinking>secret</redacted-thinking> World',
  timestamp: Date.now(),
};

describe('useMessageActions', () => {
  beforeEach(() => {
    writeText.mockClear();
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
  });

  it('copies the full message with thinking blocks stripped by default', () => {
    const { result } = renderHook(() => useMessageActions(baseMessage));

    result.current.handleCopy();

    expect(writeText).toHaveBeenCalledWith('Hello World');
  });

  it('copies overrideText instead of the message when provided', () => {
    // Context-menu Copy passes the user's current text selection.
    const { result } = renderHook(() => useMessageActions(baseMessage));

    result.current.handleCopy('just this part');

    expect(writeText).toHaveBeenCalledWith('just this part');
  });

  it('falls back to the stripped message for an empty override', () => {
    const { result } = renderHook(() => useMessageActions(baseMessage));

    result.current.handleCopy('');

    expect(writeText).toHaveBeenCalledWith('Hello World');
  });

  it('flips the copied flag back off after the feedback timeout', async () => {
    vi.useFakeTimers();
    try {
      const { result } = renderHook(() => useMessageActions(baseMessage));

      // The copied feedback is set when the clipboard write resolves.
      await act(async () => {
        result.current.handleCopy();
      });
      expect(result.current.copied).toBe(true);

      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(result.current.copied).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not show copied feedback and logs when the clipboard write fails', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'));
    const { result } = renderHook(() => useMessageActions(baseMessage));

    await act(async () => {
      result.current.handleCopy();
    });

    expect(result.current.copied).toBe(false);
  });
});
