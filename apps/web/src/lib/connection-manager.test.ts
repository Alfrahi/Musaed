import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireOllamaConnectionManager,
  releaseOllamaConnectionManager,
  type OllamaHealth,
} from './connection-manager';

const health = async (): Promise<OllamaHealth | null> => ({
  is_running: true,
  responseTimeMs: 1,
});

describe('shared Ollama connection manager', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shares one poller between consumers on the same base URL', async () => {
    const healthCheck = vi.fn(health);
    const first = acquireOllamaConnectionManager({
      baseUrl: 'http://localhost:11434',
      healthCheck,
    });
    const second = acquireOllamaConnectionManager({
      baseUrl: 'http://localhost:11434',
      healthCheck,
    });

    expect(second).toBe(first);
    await vi.advanceTimersByTimeAsync(30_000);
    // One immediate check plus one interval check — not one poller per consumer.
    expect(healthCheck).toHaveBeenCalledTimes(2);

    releaseOllamaConnectionManager(first);
    await vi.advanceTimersByTimeAsync(30_000);
    // The second mounted consumer keeps the shared poller alive.
    expect(healthCheck).toHaveBeenCalledTimes(3);

    releaseOllamaConnectionManager(second);
  });

  it('stops polling after the last consumer releases it', async () => {
    const healthCheck = vi.fn(health);
    const manager = acquireOllamaConnectionManager({
      baseUrl: 'http://localhost:11434',
      healthCheck,
    });

    releaseOllamaConnectionManager(manager);
    const callsAfterRelease = healthCheck.mock.calls.length;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(healthCheck.mock.calls.length).toBe(callsAfterRelease);
  });

  it('replaces the shared manager when the base URL changes', () => {
    const first = acquireOllamaConnectionManager({ baseUrl: 'http://localhost:11434' });
    const second = acquireOllamaConnectionManager({ baseUrl: 'http://127.0.0.1:11434' });

    expect(second).not.toBe(first);
    releaseOllamaConnectionManager(second);
  });
});
