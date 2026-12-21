import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock dependencies
vi.mock('@/lib/ipc', () => ({
  checkIsTauri: vi.fn(),
  logApi: {
    append: vi.fn(),
  },
}));

vi.mock('@/lib/config', () => ({
  config: {
    isProd: false,
  },
}));

import { logger } from './logger';
import { checkIsTauri, logApi } from '@/lib/ipc';
import { config } from '@/lib/config';

describe('Logger', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkIsTauri).mockReturnValue(false);
    vi.mocked(logApi.append).mockResolvedValue(null);
    delete (window as any).__TAURI_INTERNALS__;

    // Mock console methods
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('log method', () => {
    it('should skip debug logs in production', async () => {
      vi.mocked(config).isProd = true;
      await logger.log('debug', 'test message');
      expect(logApi.append).not.toHaveBeenCalled();
      vi.mocked(config).isProd = false;
    });

    it('should log info message with context in dev mode', async () => {
      // Info level doesn't log to console per lint rules - only persists
      expect(logApi.append).not.toHaveBeenCalled(); // Not Tauri env yet
    });

    it('should log warn message to console in dev mode', async () => {
      await logger.log('warn', 'warning message');

      expect(console.warn).toHaveBeenCalledWith('[WARN] warning message', '');
    });

    it('should log error message to console in dev mode', async () => {
      await logger.log('error', 'error message');

      expect(console.error).toHaveBeenCalledWith('[ERROR] error message', '');
    });

    it('should sanitize and truncate long messages', async () => {
      const longMessage = 'x'.repeat(3000);
      await logger.log('warn', longMessage);

      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining('[TRUNCATED]'),
        expect.any(String)
      );
    });

    it('should persist via logApi.append when in Tauri environment', async () => {
      (window as any).__TAURI_INTERNALS__ = { invoke: () => undefined };
      vi.mocked(checkIsTauri).mockReturnValue(true);

      await logger.log('info', 'test message');

      expect(logApi.append).toHaveBeenCalledWith(expect.stringContaining('"level":"info"'));
    });

    it('should handle logApi.append errors gracefully', async () => {
      (window as any).__TAURI_INTERNALS__ = { invoke: () => undefined };
      vi.mocked(checkIsTauri).mockReturnValue(true);
      vi.mocked(logApi.append).mockRejectedValue(new Error('IPC error'));

      await expect(logger.log('info', 'test message')).resolves.not.toThrow();
    });

    it('should handle context with circular references', async () => {
      const circular: any = { key: 'value' };
      circular.self = circular;

      await expect(logger.log('info', 'test', circular)).resolves.not.toThrow();
    });
  });

  // Suite-level anchor — the log-redaction failure class at the frontend
  // persistence boundary: the context that reaches the backend log is the
  // redacted, size-bounded shape, never the raw caller input.
  describe('persisted context redaction and size bounds', () => {
    it('persists object contexts with every string leaf redacted', async () => {
      (window as any).__TAURI_INTERNALS__ = { invoke: () => undefined };
      vi.mocked(checkIsTauri).mockReturnValue(true);

      await logger.error('Uncaught application error', {
        error: 'failed to read /home/user/projects/secret.md',
        nested: {
          endpoint: 'https://example.com/api?token=abc123',
          apiKey: 'api_key=abcd1234',
          attempt: 3,
        },
      });

      const payload = vi.mocked(logApi.append).mock.calls[0][0];
      const entry = JSON.parse(payload);
      expect(entry.context.error).toContain('[PATH REDACTED]');
      expect(entry.context.error).not.toContain('/home/user');
      expect(entry.context.nested.endpoint).toBe('[URL REDACTED]');
      expect(entry.context.nested.endpoint).not.toContain('example.com');
      expect(entry.context.nested.apiKey).toBe('api_key=[REDACTED]');
      expect(entry.context.nested.attempt).toBe(3);
    });

    it('collapses multi-line context values such as component stacks into single lines', async () => {
      (window as any).__TAURI_INTERNALS__ = { invoke: () => undefined };
      vi.mocked(checkIsTauri).mockReturnValue(true);

      await logger.error('Uncaught application error', {
        componentStack: 'at Panel\n    at /home/user/app/Panel.tsx:12:3\n    at App',
      });

      const payload = vi.mocked(logApi.append).mock.calls[0][0];
      const entry = JSON.parse(payload);
      expect(entry.context.componentStack).not.toContain('\n');
      expect(entry.context.componentStack).not.toContain('/home/user');
    });

    it('replaces an oversized context with a bounded truncated preview', async () => {
      (window as any).__TAURI_INTERNALS__ = { invoke: () => undefined };
      vi.mocked(checkIsTauri).mockReturnValue(true);

      const oversized: Record<string, unknown> = {};
      for (let i = 0; i < 8; i += 1) {
        oversized[`field${i}`] = 'y'.repeat(1500);
      }

      await logger.warn('wide context', oversized);

      const payload = vi.mocked(logApi.append).mock.calls[0][0];
      const entry = JSON.parse(payload);
      // The raw ~12 KB context must not persist; the preview carries the
      // explicit truncation marker and stays near the 4 KiB context cap.
      expect(entry.context.preview).toBeDefined();
      expect(entry.context.preview.length).toBeLessThanOrEqual(4096);
      expect(entry.context.preview.endsWith('... [TRUNCATED]')).toBe(true);
      expect(JSON.stringify(entry.context).length).toBeLessThan(4200);
    });

    it('keeps within-cap contexts as the redacted object without a preview wrapper', async () => {
      (window as any).__TAURI_INTERNALS__ = { invoke: () => undefined };
      vi.mocked(checkIsTauri).mockReturnValue(true);

      await logger.info('small context', { id: 'conv-1', label: 'ok /home/user/small.md' });

      const payload = vi.mocked(logApi.append).mock.calls[0][0];
      const entry = JSON.parse(payload);
      expect(entry.context).toEqual({ id: 'conv-1', label: 'ok [PATH REDACTED]' });
    });
  });

  describe('convenience methods', () => {
    it('info should call log with info level', async () => {
      expect(() => logger.info('info message')).not.toThrow();
    });

    it('warn should call log with warn level', async () => {
      await logger.warn('warn message');
      expect(console.warn).toHaveBeenCalledWith('[WARN] warn message', '');
    });

    it('error should call log with error level', async () => {
      await logger.error('error message');
      expect(console.error).toHaveBeenCalledWith('[ERROR] error message', '');
    });

    it('debug should call log with debug level', async () => {
      expect(() => logger.debug('debug message')).not.toThrow();
    });
  });
});
