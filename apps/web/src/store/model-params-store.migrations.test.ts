import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DEFAULT_MODEL_PARAMS } from '@musaed/contracts';

// The store exercises the real storage adapter; only the logger side effect
// is mocked here (the IPC mock is installed globally by vitest.setup.ts).
vi.mock('@/lib/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { logger } from '@/lib/logger';
import { MODEL_PARAMS_STORE_VERSION } from '@/lib/store-migrations/model-params';
import { useModelParamsStore } from './model-params-store';
import { installTauriStoreBackend } from '@/tests/support/tauri-store';

const STORE_FILE = 'model-params.json';
const STORE_KEY = 'musaed-model-params-storage';

/** Seeds a persisted zustand envelope `{state, version}` under the store key. */
function seedEnvelope(
  backend: ReturnType<typeof installTauriStoreBackend>,
  state: unknown,
  version: number
): void {
  backend.seed(STORE_FILE, STORE_KEY, { state, version });
}

// Suite-level anchor — the hydration-envelope failure class: every older
// persisted envelope version rehydrates into migrated state through the real
// adapter, malformed values fall back to defaults, and the write-back keeps
// the `{state, version}` envelope shape.
describe('model-params store persisted-state migration (round-trip)', () => {
  let backend: ReturnType<typeof installTauriStoreBackend>;

  beforeEach(() => {
    backend = installTauriStoreBackend();
    useModelParamsStore.setState({ profiles: {} });
  });

  it('the store version and the transform-chain bound agree', () => {
    expect(useModelParamsStore.persist.getOptions().version).toBe(MODEL_PARAMS_STORE_VERSION);
  });

  it('hydrates a pre-versioned envelope: profiles preserved', async () => {
    seedEnvelope(
      backend,
      {
        profiles: {
          llama3: {
            modelName: 'llama3',
            params: { ...DEFAULT_MODEL_PARAMS, topK: 55 },
            overrides: ['topK'],
          },
        },
      },
      0
    );

    await useModelParamsStore.persist.rehydrate();

    const profile = useModelParamsStore.getState().profiles['llama3'];
    expect(profile).toMatchObject({ modelName: 'llama3', overrides: ['topK'] });
    expect(profile?.params.topK).toBe(55);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('backfills an absent profiles map to an empty object', async () => {
    seedEnvelope(backend, {}, 0);

    await useModelParamsStore.persist.rehydrate();

    expect(useModelParamsStore.getState().profiles).toEqual({});
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('uses a current-version envelope as-is (no migrate pass)', async () => {
    seedEnvelope(
      backend,
      {
        profiles: {
          mistral: {
            modelName: 'mistral',
            params: { ...DEFAULT_MODEL_PARAMS },
            overrides: [],
          },
        },
      },
      1
    );

    await useModelParamsStore.persist.rehydrate();

    expect(useModelParamsStore.getState().profiles['mistral']).toMatchObject({
      modelName: 'mistral',
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('a wrong-typed profiles value rehydrates to an empty map', async () => {
    seedEnvelope(backend, { profiles: 'garbage' }, 0);

    await useModelParamsStore.persist.rehydrate();

    expect(useModelParamsStore.getState().profiles).toEqual({});
  });

  it('a corrupt stored value leaves the store empty without throwing', async () => {
    backend.seed(STORE_FILE, STORE_KEY, 'not-json{');

    await useModelParamsStore.persist.rehydrate();

    expect(useModelParamsStore.getState().profiles).toEqual({});
    expect(logger.error).toHaveBeenCalled();
  });

  it('writes back a proper {state, version} envelope after a migrating rehydrate', async () => {
    seedEnvelope(
      backend,
      {
        profiles: {
          llama3: {
            modelName: 'llama3',
            params: { ...DEFAULT_MODEL_PARAMS },
            overrides: [],
          },
        },
      },
      0
    );

    await useModelParamsStore.persist.rehydrate();

    const raw = backend.stored(STORE_FILE, STORE_KEY);
    expect(raw).not.toBeNull();
    const envelope = JSON.parse(raw as string) as {
      state?: { profiles?: Record<string, unknown> };
      version?: unknown;
    };
    expect(envelope.version).toBe(1);
    expect(Object.keys(envelope.state?.profiles ?? {})).toEqual(['llama3']);
  });
});
