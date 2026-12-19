/**
 * Model-params store migrations.
 *
 * Zustand's persist middleware owns schema evolution for this store: on
 * rehydration it compares the persisted envelope's `version` with the store
 * version and calls `migrate(persistedState, version)` on mismatch, passing
 * the inner persisted state (not the envelope). These helpers implement that
 * migration and never throw — a failed migration degrades to a defaults merge
 * so hydration always proceeds (per-profile schema validation happens in the
 * store's rehydration callback).
 *
 * Version history:
 * - v1: Initial schema — profiles map keyed by model name, per-model
 *       overrides.
 */

import type { ModelParamProfile } from '@musaed/contracts';
import { logger } from '@/lib/logger';

/** Current model-params store schema version; matches the store's `version`. */
export const MODEL_PARAMS_STORE_VERSION = 1;

type ModelParamsTransform = (state: Record<string, unknown>) => Record<string, unknown>;

/**
 * v0 → v1: initial schema. Backfills the profiles map so downstream
 * consumers always see an object.
 */
export const migrateModelParamsStateToV1: ModelParamsTransform = (state) => {
  return { profiles: state.profiles ?? {} };
};

const MODEL_PARAMS_TRANSFORMS: Record<number, ModelParamsTransform> = {
  1: migrateModelParamsStateToV1,
};

/**
 * Migrates persisted model-params state to the current schema version.
 *
 * Called by the model-params store's persist config; `version` is the version
 * stored in the persisted envelope (0 for pre-versioned payloads) and
 * `persistedState` is the inner persisted state (`{ profiles }`).
 * Never throws: on a failure the store rehydrates with empty profiles and the
 * failure is logged.
 */
export function migrateModelParamsPersisted(
  persistedState: unknown,
  version: number
): { profiles: Record<string, ModelParamProfile> } {
  try {
    let state: Record<string, unknown> =
      typeof persistedState === 'object' && persistedState !== null
        ? { ...(persistedState as Record<string, unknown>) }
        : {};
    for (let target = version + 1; target <= MODEL_PARAMS_STORE_VERSION; target++) {
      const transform = MODEL_PARAMS_TRANSFORMS[target];
      if (transform) {
        state = transform(state);
      }
    }
    const profiles =
      typeof state.profiles === 'object' && state.profiles !== null
        ? (state.profiles as Record<string, ModelParamProfile>)
        : {};
    return { profiles };
  } catch (error) {
    logger.error('Model params store migration failed; falling back to empty profiles', {
      fromVersion: version,
      error: String(error),
    });
    return { profiles: {} };
  }
}
