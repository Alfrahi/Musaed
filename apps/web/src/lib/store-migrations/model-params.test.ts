import { describe, it, expect, vi } from 'vitest';
import { DEFAULT_MODEL_PARAMS } from '@musaed/contracts';

vi.mock('@/lib/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { logger } from '@/lib/logger';
import {
  MODEL_PARAMS_STORE_VERSION,
  migrateModelParamsPersisted,
  migrateModelParamsStateToV1,
} from './model-params';

describe('model-params store migrations', () => {
  describe('MODEL_PARAMS_STORE_VERSION', () => {
    it('should be version 1', () => {
      expect(MODEL_PARAMS_STORE_VERSION).toBe(1);
    });
  });

  describe('migrateModelParamsStateToV1', () => {
    it('preserves the persisted profiles map', () => {
      const profiles = { llama3: { modelName: 'llama3', params: {}, overrides: [] } };

      const result = migrateModelParamsStateToV1({ profiles });

      expect(result.profiles).toEqual(profiles);
    });

    it('backfills an absent profiles map', () => {
      const result = migrateModelParamsStateToV1({});

      expect(result.profiles).toEqual({});
    });
  });

  describe('migrateModelParamsPersisted', () => {
    it('applies the v1 transform to a pre-versioned payload', () => {
      const profiles = {
        llama3: {
          modelName: 'llama3',
          params: { ...DEFAULT_MODEL_PARAMS, topK: 55 },
          overrides: ['topK'],
        },
      };

      const result = migrateModelParamsPersisted({ profiles }, 0);

      expect(result.profiles).toEqual(profiles);
    });

    it('returns the persisted profiles for a current-version payload', () => {
      const profiles = { mistral: { modelName: 'mistral', params: {}, overrides: [] } };

      const result = migrateModelParamsPersisted({ profiles }, 1);

      expect(result.profiles).toEqual(profiles);
    });

    it('backfills a wrong-typed profiles value to an empty map', () => {
      const result = migrateModelParamsPersisted({ profiles: 'garbage' }, 0);

      expect(result.profiles).toEqual({});
    });

    it('returns empty profiles for a non-object payload', () => {
      const result = migrateModelParamsPersisted(null, 0);

      expect(result.profiles).toEqual({});
    });

    it('never throws: a transform failure logs and rehydrates empty', () => {
      const poison = {};
      Object.defineProperty(poison, 'profiles', {
        get() {
          throw new Error('unreadable field');
        },
        enumerable: true,
      });

      const result = migrateModelParamsPersisted(poison, 0);

      expect(result.profiles).toEqual({});
      expect(logger.error).toHaveBeenCalledWith(
        'Model params store migration failed; falling back to empty profiles',
        expect.objectContaining({ fromVersion: 0 })
      );
    });
  });
});
