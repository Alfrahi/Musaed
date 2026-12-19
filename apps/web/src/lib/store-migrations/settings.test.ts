import { describe, it, expect, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@musaed/contracts';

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
  SETTINGS_STORE_VERSION,
  migrateSettingsPersisted,
  migrateSettingsToV1,
  migrateSettingsToV2,
  migrateSettingsToV3,
  migrateSettingsToV4,
  migrateSettingsToV5,
} from './settings';

describe('settings store migrations', () => {
  describe('SETTINGS_STORE_VERSION', () => {
    it('should be version 5', () => {
      expect(SETTINGS_STORE_VERSION).toBe(5);
    });
  });

  describe('migrateSettingsToV1', () => {
    it('merges persisted fields over the defaults', () => {
      const result = migrateSettingsToV1({ theme: 'dark' });

      expect(result.theme).toBe('dark');
      expect(result.language).toBe('en');
      expect(result.density).toBe(1.0);
    });

    it('returns the defaults for a non-object payload', () => {
      const result = migrateSettingsToV1(null as unknown as Record<string, unknown>);

      expect(result).toEqual(DEFAULT_SETTINGS);
    });
  });

  describe('migrateSettingsToV2', () => {
    it('converts snake_case sampling keys to camelCase', () => {
      const result = migrateSettingsToV2({
        top_k: 33,
        top_p: 0.5,
        num_predict: 512,
        num_ctx: 8192,
      });

      expect(result.topK).toBe(33);
      expect(result.topP).toBe(0.5);
      expect(result.numPredict).toBe(512);
      expect(result.numCtx).toBe(8192);
    });

    it('preserves other known fields carried by the persisted object', () => {
      const result = migrateSettingsToV2({ theme: 'dark', language: 'ar', top_k: 33 });

      expect(result.theme).toBe('dark');
      expect(result.language).toBe('ar');
      expect(result.topK).toBe(33);
    });

    it('backfills the defaults when no fields are present', () => {
      const result = migrateSettingsToV2({});

      expect(result).toEqual(DEFAULT_SETTINGS);
    });
  });

  describe('migrateSettingsToV3', () => {
    it('backfills showTokenIndicator, closeToTray and sidebarWidth', () => {
      const result = migrateSettingsToV3({ theme: 'dark' });

      expect(result.showTokenIndicator).toBe(true);
      expect(result.closeToTray).toBe(true);
      expect(result.sidebarWidth).toBe(260);
    });

    it('is type-tolerant: wrong-typed values fall back to the defaults', () => {
      const result = migrateSettingsToV3({
        showTokenIndicator: 'yes',
        closeToTray: 0,
        sidebarWidth: 'wide',
      });

      expect(result.showTokenIndicator).toBe(true);
      expect(result.closeToTray).toBe(true);
      expect(result.sidebarWidth).toBe(260);
    });

    it('preserves type-valid persisted values (idempotent)', () => {
      const first = migrateSettingsToV3({ showTokenIndicator: false, sidebarWidth: 320 });
      const second = migrateSettingsToV3(first);

      expect(first).toEqual(second);
    });
  });

  describe('migrateSettingsToV4', () => {
    it('backfills sidebarCollapsed', () => {
      const result = migrateSettingsToV4({});

      expect(result.sidebarCollapsed).toBe(false);
    });

    it('catches a stray non-boolean value in legacy data', () => {
      const result = migrateSettingsToV4({ sidebarCollapsed: 'yes' });

      expect(result.sidebarCollapsed).toBe(false);
    });
  });

  describe('migrateSettingsToV5', () => {
    it('resets the five deprecated global sampling fields to the defaults', () => {
      const result = migrateSettingsToV5({ temperature: 1.9, topK: 99, numCtx: 16384 });

      expect(result.temperature).toBe(DEFAULT_SETTINGS.temperature);
      expect(result.topK).toBe(DEFAULT_SETTINGS.topK);
      expect(result.topP).toBe(DEFAULT_SETTINGS.topP);
      expect(result.numPredict).toBe(DEFAULT_SETTINGS.numPredict);
      expect(result.numCtx).toBe(DEFAULT_SETTINGS.numCtx);
    });

    it('preserves non-sampling fields and is idempotent', () => {
      const first = migrateSettingsToV5({ theme: 'dark', topK: 99 });
      const second = migrateSettingsToV5(first);

      expect(first.theme).toBe('dark');
      expect(first).toEqual(second);
    });
  });

  describe('migrateSettingsPersisted', () => {
    it('applies transforms in strict version order from the persisted version', () => {
      // v2 payload: v3, v4 and v5 run (not v1/v2).
      const result = migrateSettingsPersisted(
        { globalSettings: { theme: 'dark', sidebarWidth: 'wide' } },
        2
      );

      expect(result.globalSettings.theme).toBe('dark');
      expect(result.globalSettings.sidebarWidth).toBe(260);
      expect(result.globalSettings.sidebarCollapsed).toBe(false);
      expect(result.globalSettings.topK).toBe(DEFAULT_SETTINGS.topK);
    });

    it('migrates a pre-versioned payload through the whole chain', () => {
      const result = migrateSettingsPersisted({ globalSettings: { theme: 'dark', top_k: 33 } }, 0);

      expect(result.globalSettings.theme).toBe('dark');
      // v2 converts the snake_case key; v5 then resets the shell to defaults.
      expect(result.globalSettings.topK).toBe(DEFAULT_SETTINGS.topK);
      expect(result.globalSettings.language).toBe('en');
    });

    it('leaves a current-version payload unchanged apart from the defaults merge', () => {
      const persisted = { ...DEFAULT_SETTINGS, theme: 'dark' };
      const result = migrateSettingsPersisted({ globalSettings: persisted }, 5);

      expect(result.globalSettings.theme).toBe('dark');
      expect(result.globalSettings).toEqual(persisted);
    });

    it('keeps every ChatSettings field present even when no transform ran', () => {
      // A payload persisted by a newer schema (version > current): no
      // transform runs, but the defaults merge still guarantees completeness.
      const result = migrateSettingsPersisted(
        { globalSettings: { theme: 'dark', futureField: 1 } },
        99
      );

      expect(result.globalSettings.language).toBe('en');
      expect(result.globalSettings.density).toBe(1.0);
    });

    it('migrates a bare settings-shaped payload in place', () => {
      const result = migrateSettingsPersisted({ theme: 'dark', language: 'ar' }, 0);

      expect(result.globalSettings.theme).toBe('dark');
      expect(result.globalSettings.language).toBe('ar');
    });

    it('returns the defaults for a non-object payload', () => {
      const result = migrateSettingsPersisted(null, 0);

      expect(result.globalSettings).toEqual(DEFAULT_SETTINGS);
    });

    it('a NaN version applies no transforms but still merges the defaults', () => {
      const result = migrateSettingsPersisted({ globalSettings: { theme: 'dark' } }, Number.NaN);

      expect(result.globalSettings.theme).toBe('dark');
      expect(result.globalSettings.language).toBe('en');
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('never throws: a transform failure logs and rehydrates with the defaults', () => {
      const poison = { globalSettings: {} };
      Object.defineProperty(poison.globalSettings, 'theme', {
        get() {
          throw new Error('unreadable field');
        },
        enumerable: true,
      });

      const result = migrateSettingsPersisted(poison, 0);

      expect(result.globalSettings).toEqual(DEFAULT_SETTINGS);
      expect(logger.error).toHaveBeenCalledWith(
        'Settings store migration failed; falling back to defaults',
        expect.objectContaining({ fromVersion: 0 })
      );
    });

    it('is idempotent across repeated applications', () => {
      const persisted = { globalSettings: { theme: 'dark', top_k: 33 } };
      const first = migrateSettingsPersisted(persisted, 0);
      const second = migrateSettingsPersisted({ globalSettings: first.globalSettings }, 5);

      expect(second.globalSettings).toEqual(first.globalSettings);
    });
  });
});
