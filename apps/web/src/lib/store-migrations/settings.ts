/**
 * Settings store migrations.
 *
 * Zustand's persist middleware owns schema evolution for this store: on
 * rehydration it compares the persisted envelope's `version` with the store
 * version and calls `migrate(persistedState, version)` on mismatch, passing
 * the inner persisted state (not the envelope). These helpers implement that
 * migration: version transforms are applied strictly in order from the
 * persisted version up to the current schema, and the entry point never
 * throws — a failed migration degrades to a defaults merge so hydration
 * always proceeds.
 *
 * Transforms operate on the persisted `globalSettings` payload.
 *
 * Version history:
 * - v1: Initial schema — merge persisted fields over DEFAULT_SETTINGS.
 * - v2: Convert snake_case sampling keys (top_k, top_p, num_predict, num_ctx)
 *       to camelCase (topK, topP, numPredict, numCtx) to match Rust
 *       `#[serde(rename_all = "camelCase")]` on ChatSettings.
 * - v3: Backfill `showTokenIndicator`, `closeToTray`, `sidebarWidth` from
 *       DEFAULT_SETTINGS so persisted state at v2 does not trip Rust serde on
 *       `cmd_conversation_create` (STANDARDS §9 schema-change migration rule).
 * - v4: Backfill `sidebarCollapsed` for persisted stores at v3.
 * - v5: The five global sampling fields are a deprecated serde shell — user
 *       intent lives in model-params-store profiles. Fold drifted legacy
 *       values back to DEFAULT_SETTINGS so the persisted file stops carrying
 *       stale writes.
 */

import { DEFAULT_SETTINGS, type ChatSettings } from '@musaed/contracts';
import { logger } from '@/lib/logger';

/** Current settings-store schema version; matches the store's `version`. */
export const SETTINGS_STORE_VERSION = 5;

type SettingsTransform = (settings: Record<string, unknown>) => Partial<ChatSettings>;

/**
 * v0 → v1: initial schema. Merging with defaults guarantees every
 * ChatSettings field exists on the migrated object.
 */
export const migrateSettingsToV1: SettingsTransform = (settings) => {
  return { ...DEFAULT_SETTINGS, ...settings };
};

/**
 * v1 → v2: snake_case → camelCase sampling keys, preserving all other
 * known fields carried by the persisted object.
 */
export const migrateSettingsToV2: SettingsTransform = (settings) => {
  const migrated: Partial<ChatSettings> = {};
  if ('top_k' in settings) migrated.topK = settings['top_k'] as number;
  if ('top_p' in settings) migrated.topP = settings['top_p'] as number;
  if ('num_predict' in settings) migrated.numPredict = settings['num_predict'] as number;
  if ('num_ctx' in settings) migrated.numCtx = settings['num_ctx'] as number;
  // Preserve other fields if present
  const otherKeys: (keyof ChatSettings)[] = [
    'temperature',
    'stop',
    'systemPrompt',
    'ollamaUrl',
    'language',
    'theme',
    'hasDetectedLanguage',
    'enterToSend',
    'chatRetentionDays',
    'enableLatex',
    'enableMermaid',
    'density',
    'closeToTray',
    'showTokenIndicator',
  ];
  otherKeys.forEach((k) => {
    if (k in settings) {
      (migrated as Record<string, unknown>)[k] = settings[k];
    }
  });
  return { ...DEFAULT_SETTINGS, ...migrated };
};

/**
 * v2 → v3: backfill showTokenIndicator/closeToTray/sidebarWidth for persisted
 * stores at v2. Idempotent and type-tolerant: invalid values fall back to the
 * DEFAULT_SETTINGS entry already merged into the result.
 */
export const migrateSettingsToV3: SettingsTransform = (settings) => {
  const merged: ChatSettings = { ...DEFAULT_SETTINGS, ...settings };
  if (typeof merged.showTokenIndicator !== 'boolean') merged.showTokenIndicator = true;
  if (typeof merged.closeToTray !== 'boolean') merged.closeToTray = true;
  if (typeof merged.sidebarWidth !== 'number') merged.sidebarWidth = 260;
  return merged;
};

/**
 * v3 → v4: backfill sidebarCollapsed for persisted stores at v3. Merging with
 * DEFAULT_SETTINGS already sets the default; the explicit guard catches any
 * stray non-boolean value in legacy data.
 */
export const migrateSettingsToV4: SettingsTransform = (settings) => {
  const merged: ChatSettings = { ...DEFAULT_SETTINGS, ...settings };
  if (typeof merged.sidebarCollapsed !== 'boolean') merged.sidebarCollapsed = false;
  return merged;
};

/**
 * v4 → v5: the five global sampling fields are a dead serde shell — effective
 * values resolve per-model from model-params-store. Fold any drifted legacy
 * values back to DEFAULT_SETTINGS so the persisted file stops carrying stale
 * user writes. Idempotent.
 */
export const migrateSettingsToV5: SettingsTransform = (settings) => {
  const merged: ChatSettings = { ...DEFAULT_SETTINGS, ...settings };
  return {
    ...merged,
    temperature: DEFAULT_SETTINGS.temperature,
    topK: DEFAULT_SETTINGS.topK,
    topP: DEFAULT_SETTINGS.topP,
    numPredict: DEFAULT_SETTINGS.numPredict,
    numCtx: DEFAULT_SETTINGS.numCtx,
  };
};

const SETTINGS_TRANSFORMS: Record<number, SettingsTransform> = {
  1: migrateSettingsToV1,
  2: migrateSettingsToV2,
  3: migrateSettingsToV3,
  4: migrateSettingsToV4,
  5: migrateSettingsToV5,
};

/**
 * Extracts the persisted `globalSettings` payload from the persisted store
 * state. Handles the standard `{ globalSettings }` shape plus bare settings-
 * shaped payloads (recognized by well-known ChatSettings keys at the root) so
 * mangled legacy values are migrated in place rather than discarded.
 */
function extractPersistedSettings(persistedState: unknown): Record<string, unknown> {
  if (typeof persistedState !== 'object' || persistedState === null) {
    return {};
  }
  if ('globalSettings' in persistedState) {
    const root = persistedState as { globalSettings?: unknown };
    return typeof root.globalSettings === 'object' && root.globalSettings !== null
      ? (root.globalSettings as Record<string, unknown>)
      : {};
  }
  const candidate = persistedState as Record<string, unknown>;
  const settingsKeys = ['theme', 'language', 'ollamaUrl', 'systemPrompt', 'enterToSend'];
  if (settingsKeys.some((key) => key in candidate)) {
    return candidate;
  }
  return {};
}

/**
 * Migrates persisted settings state to the current schema version.
 *
 * Called by the settings store's persist config; `version` is the version
 * stored in the persisted envelope (0 for pre-versioned payloads) and
 * `persistedState` is the inner persisted state (`{ globalSettings }`).
 * Transforms run in strictly ascending version order; unknown/unset fields
 * are backfilled from DEFAULT_SETTINGS. Never throws: on a transform failure
 * the store rehydrates with DEFAULT_SETTINGS and the failure is logged.
 */
export function migrateSettingsPersisted(
  persistedState: unknown,
  version: number
): { globalSettings: ChatSettings } {
  try {
    let settings = extractPersistedSettings(persistedState);
    for (let target = version + 1; target <= SETTINGS_STORE_VERSION; target++) {
      const transform = SETTINGS_TRANSFORMS[target];
      if (transform) {
        settings = transform(settings);
      }
    }
    // Final defaults merge guarantees every ChatSettings field exists even
    // when no transform ran (e.g. a payload persisted by a newer schema).
    return { globalSettings: { ...DEFAULT_SETTINGS, ...settings } };
  } catch (error) {
    logger.error('Settings store migration failed; falling back to defaults', {
      fromVersion: version,
      error: String(error),
    });
    return { globalSettings: DEFAULT_SETTINGS };
  }
}
