'use client';

import { createWithEqualityFn } from 'zustand/traditional';
import { shallow } from 'zustand/shallow';
import { persist, createJSONStorage } from 'zustand/middleware';
import {
  ChatSettingsSchema,
  type ChatSettings,
  DEFAULT_SETTINGS,
  VALIDATION_LIMITS,
} from '@musaed/contracts';
import { createTauriStorage } from '@/lib/tauri-storage';
import { migrateSettingsPersisted } from '@/lib/store-migrations/settings';
import { useUIStore } from '@/store/ui-store';
import { logger } from '@/lib/logger';

/**
 * Snaps an out-of-bounds persisted sampling parameter to the nearest valid
 * value. Called during rehydration so legacy persisted state that predates
 * the schema bounds is corrected in-place rather than triggering a wholesale
 * reset to `DEFAULT_SETTINGS`.
 */
const clampSettingsFields = (settings: ChatSettings): ChatSettings => ({
  ...settings,
  temperature: Math.max(
    VALIDATION_LIMITS.TEMPERATURE_RANGE[0],
    Math.min(VALIDATION_LIMITS.TEMPERATURE_RANGE[1], settings.temperature)
  ),
  topK: Math.max(
    VALIDATION_LIMITS.TOP_K_RANGE[0],
    Math.min(VALIDATION_LIMITS.TOP_K_RANGE[1], settings.topK)
  ),
  topP: Math.max(
    VALIDATION_LIMITS.TOP_P_RANGE[0],
    Math.min(VALIDATION_LIMITS.TOP_P_RANGE[1], settings.topP)
  ),
  numPredict: Math.max(
    VALIDATION_LIMITS.NUM_PREDICT_RANGE[0],
    Math.min(VALIDATION_LIMITS.NUM_PREDICT_RANGE[1], settings.numPredict)
  ),
  numCtx: Math.max(
    VALIDATION_LIMITS.NUM_CTX_RANGE[0],
    Math.min(VALIDATION_LIMITS.NUM_CTX_RANGE[1], settings.numCtx)
  ),
});

export interface SettingsState {
  globalSettings: ChatSettings;
  setGlobalSettings: (globalSettings: ChatSettings) => void;
}

// Selectors for the settings store
export const selectTheme = (state: SettingsState) => state.globalSettings.theme;

export const selectIsSettingEnabled = (key: keyof ChatSettings) => (state: SettingsState) =>
  !!state.globalSettings[key];

export const useSettingsStore = createWithEqualityFn<SettingsState>()(
  persist(
    (set) => ({
      globalSettings: DEFAULT_SETTINGS,
      setGlobalSettings: (globalSettings) => set({ globalSettings }),
    }),
    {
      name: 'musaed-settings-storage',
      storage: createJSONStorage(() => createTauriStorage('settings-state.json')),
      // Must stay in sync with SETTINGS_STORE_VERSION (the transform chain's
      // bound in @/lib/store-migrations/settings); agreement is pinned by
      // settings-store.migrations.test.ts.
      version: 5,
      migrate: migrateSettingsPersisted,
      skipHydration: true,
      onRehydrateStorage: () => {
        return (state, error) => {
          if (error) {
            logger.error('Settings store rehydration failed:', { error: String(error) });
          } else if (state) {
            // Clamp out-of-bounds persisted values before validation so
            // legacy state is corrected in-place rather than wholesale reset.
            state.globalSettings = clampSettingsFields(state.globalSettings);
            const result = ChatSettingsSchema.safeParse(state.globalSettings);
            if (!result.success) {
              logger.warn('Rehydrated settings failed validation, resetting to defaults:', {
                error: result.error,
              });
              state.globalSettings = DEFAULT_SETTINGS;
            }
          }
          useUIStore.getState().onStoreRehydrated();
        };
      },
    }
  ),
  shallow
);

// Selector hooks for settings
export const useOllamaUrl = () => useSettingsStore((state) => state.globalSettings.ollamaUrl);
export const useGlobalSettings = () => useSettingsStore((state) => state.globalSettings);
export const useLanguage = () => useSettingsStore((state) => state.globalSettings.language);
export const useEnterToSend = () => useSettingsStore((state) => state.globalSettings.enterToSend);
export const useChatRetentionDays = () =>
  useSettingsStore((state) => state.globalSettings.chatRetentionDays);
export const useSidebarCollapsed = () =>
  useSettingsStore((state) => state.globalSettings.sidebarCollapsed);
export const useSetGlobalSettings = () => useSettingsStore((state) => state.setGlobalSettings);
