import { describe, it, expect, vi } from 'vitest';
import { DEFAULT_MODEL_STATE } from '@musaed/contracts';

vi.mock('@/lib/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { logger } from '@/lib/logger';
import { MODEL_STORE_VERSION, migrateModelPersisted, migrateModelStateToV1 } from './model';

describe('model store migrations', () => {
  describe('MODEL_STORE_VERSION', () => {
    it('should be version 1', () => {
      expect(MODEL_STORE_VERSION).toBe(1);
    });
  });

  describe('migrateModelStateToV1', () => {
    it('merges partial data with defaults', () => {
      const result = migrateModelStateToV1({ selectedModel: 'mistral' });

      expect(result.selectedModel).toBe('mistral');
    });

    it('returns the defaults for a null payload', () => {
      const result = migrateModelStateToV1(null as unknown as Record<string, unknown>);

      expect(result).toEqual(DEFAULT_MODEL_STATE);
    });
  });

  describe('migrateModelPersisted', () => {
    it('applies the v1 transform to a pre-versioned payload', () => {
      const result = migrateModelPersisted({ selectedModel: 'llama3' }, 0);

      expect(result.selectedModel).toBe('llama3');
    });

    it('returns the persisted selection for a current-version payload', () => {
      const result = migrateModelPersisted({ selectedModel: 'mistral' }, 1);

      expect(result.selectedModel).toBe('mistral');
    });

    it('keeps the persisted selection even when newer-version fields are present', () => {
      // A payload persisted by a newer schema: no transform runs, the
      // selection is still honored.
      const result = migrateModelPersisted({ selectedModel: 'qwen3', futureField: true }, 99);

      expect(result.selectedModel).toBe('qwen3');
    });

    it('falls back to the default for a wrong-typed selection', () => {
      const result = migrateModelPersisted({ selectedModel: 42 }, 0);

      expect(result.selectedModel).toBe(DEFAULT_MODEL_STATE.selectedModel);
    });

    it('falls back to the default for a non-object payload', () => {
      const result = migrateModelPersisted(null, 0);

      expect(result.selectedModel).toBe(DEFAULT_MODEL_STATE.selectedModel);
    });

    it('never throws: a transform failure logs and rehydrates with the default', () => {
      const poison = {};
      Object.defineProperty(poison, 'selectedModel', {
        get() {
          throw new Error('unreadable field');
        },
        enumerable: true,
      });

      const result = migrateModelPersisted(poison, 0);

      expect(result.selectedModel).toBe(DEFAULT_MODEL_STATE.selectedModel);
      expect(logger.error).toHaveBeenCalledWith(
        'Model store migration failed; falling back to defaults',
        expect.objectContaining({ fromVersion: 0 })
      );
    });
  });
});
