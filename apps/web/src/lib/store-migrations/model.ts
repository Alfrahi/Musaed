/**
 * Model store migrations.
 *
 * Zustand's persist middleware owns schema evolution for this store: on
 * rehydration it compares the persisted envelope's `version` with the store
 * version and calls `migrate(persistedState, version)` on mismatch, passing
 * the inner persisted state (not the envelope). These helpers implement that
 * migration and never throw — a failed migration degrades to a defaults merge
 * so hydration always proceeds.
 *
 * Version history:
 * - v1: Initial schema — merge persisted fields over DEFAULT_MODEL_STATE.
 */

import { DEFAULT_MODEL_STATE } from '@musaed/contracts';
import { logger } from '@/lib/logger';

/** Current model-store schema version; matches the store's `version`. */
export const MODEL_STORE_VERSION = 1;

type ModelTransform = (state: Record<string, unknown>) => Record<string, unknown>;

/**
 * v0 → v1: initial schema. Ensures the persisted state carries every
 * required field by merging over DEFAULT_MODEL_STATE.
 */
export const migrateModelStateToV1: ModelTransform = (state) => {
  return { ...DEFAULT_MODEL_STATE, ...state };
};

const MODEL_TRANSFORMS: Record<number, ModelTransform> = {
  1: migrateModelStateToV1,
};

/**
 * Migrates persisted model state to the current schema version.
 *
 * Called by the model store's persist config; `version` is the version stored
 * in the persisted envelope (0 for pre-versioned payloads) and
 * `persistedState` is the inner persisted state (`{ selectedModel }`).
 * Never throws: on a failure the store rehydrates with the default selection
 * and the failure is logged.
 */
export function migrateModelPersisted(
  persistedState: unknown,
  version: number
): { selectedModel: string } {
  try {
    let state: Record<string, unknown> =
      typeof persistedState === 'object' && persistedState !== null
        ? { ...(persistedState as Record<string, unknown>) }
        : {};
    for (let target = version + 1; target <= MODEL_STORE_VERSION; target++) {
      const transform = MODEL_TRANSFORMS[target];
      if (transform) {
        state = transform(state);
      }
    }
    // The persisted shape carries only the selected model; a wrong-typed
    // value falls back to the default (the store's rehydration validation
    // would reject it anyway).
    return {
      selectedModel:
        typeof state.selectedModel === 'string'
          ? state.selectedModel
          : DEFAULT_MODEL_STATE.selectedModel,
    };
  } catch (error) {
    logger.error('Model store migration failed; falling back to defaults', {
      fromVersion: version,
      error: String(error),
    });
    return { selectedModel: DEFAULT_MODEL_STATE.selectedModel };
  }
}
