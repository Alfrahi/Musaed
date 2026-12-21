import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DEFAULT_MODEL_STATE } from '@musaed/contracts';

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
import { MODEL_STORE_VERSION } from '@/lib/store-migrations/model';
import { useModelStore } from './model-store';
import { installTauriStoreBackend } from '@/tests/support/tauri-store';

const STORE_FILE = 'model-state.json';
const STORE_KEY = 'musaed-model-storage';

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
// adapter, malformed values fall back to a safe shape, and the write-back
// keeps the `{state, version}` envelope shape.
describe('model store persisted-state migration (round-trip)', () => {
  let backend: ReturnType<typeof installTauriStoreBackend>;

  beforeEach(() => {
    backend = installTauriStoreBackend();
    useModelStore.setState({
      models: [],
      selectedModel: DEFAULT_MODEL_STATE.selectedModel,
      pullStatus: {},
      fetchError: null,
    });
  });

  it('the store version and the transform-chain bound agree', () => {
    expect(useModelStore.persist.getOptions().version).toBe(MODEL_STORE_VERSION);
  });

  it('hydrates a pre-versioned envelope: selection preserved, defaults merged', async () => {
    seedEnvelope(backend, { selectedModel: 'llama3' }, 0);

    await useModelStore.persist.rehydrate();

    expect(useModelStore.getState().selectedModel).toBe('llama3');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('uses a current-version envelope as-is (no migrate pass)', async () => {
    seedEnvelope(backend, { selectedModel: 'mistral' }, 1);

    await useModelStore.persist.rehydrate();

    expect(useModelStore.getState().selectedModel).toBe('mistral');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('a wrong-typed selection rehydrates to the default', async () => {
    seedEnvelope(backend, { selectedModel: 42 }, 0);

    await useModelStore.persist.rehydrate();

    expect(useModelStore.getState().selectedModel).toBe(DEFAULT_MODEL_STATE.selectedModel);
  });

  it('a corrupt stored value leaves the store at defaults without throwing', async () => {
    backend.seed(STORE_FILE, STORE_KEY, 'not-json{');

    await useModelStore.persist.rehydrate();

    expect(useModelStore.getState().selectedModel).toBe(DEFAULT_MODEL_STATE.selectedModel);
    expect(logger.error).toHaveBeenCalled();
  });

  it('writes back a proper {state, version} envelope after a migrating rehydrate', async () => {
    seedEnvelope(backend, { selectedModel: 'llama3' }, 0);

    await useModelStore.persist.rehydrate();

    const raw = backend.stored(STORE_FILE, STORE_KEY);
    expect(raw).not.toBeNull();
    const envelope = JSON.parse(raw as string) as {
      state?: { selectedModel?: string };
      version?: unknown;
    };
    expect(envelope.version).toBe(1);
    expect(envelope.state?.selectedModel).toBe('llama3');
  });
});
