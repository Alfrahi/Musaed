import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DEFAULT_SETTINGS } from '@musaed/contracts';

// The stores exercise the real storage adapter; only the IPC edge and the
// logger side effect are mocked (the IPC mock is installed globally).
vi.mock('@/lib/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { logger } from '@/lib/logger';
import { SETTINGS_STORE_VERSION } from '@/lib/store-migrations/settings';
import { useSettingsStore } from './settings-store';
import { installTauriStoreBackend } from '@/tests/support/tauri-store';

const STORE_FILE = 'settings-state.json';
const STORE_KEY = 'musaed-settings-storage';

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
// adapter, corrupt/foreign values fall back to defaults, and the write-back
// keeps the `{state, version}` envelope shape.
describe('settings store persisted-state migration (round-trip)', () => {
  let backend: ReturnType<typeof installTauriStoreBackend>;

  beforeEach(() => {
    backend = installTauriStoreBackend();
    useSettingsStore.setState({ globalSettings: DEFAULT_SETTINGS });
  });

  it('the store version and the transform-chain bound agree', () => {
    expect(useSettingsStore.persist.getOptions().version).toBe(SETTINGS_STORE_VERSION);
  });

  it('hydrates a v0 envelope: defaults backfilled, non-sampling fields preserved, sampling reset', async () => {
    seedEnvelope(backend, { globalSettings: { theme: 'dark', language: 'ar', top_k: 33 } }, 0);

    await useSettingsStore.persist.rehydrate();

    const settings = useSettingsStore.getState().globalSettings;
    expect(settings.theme).toBe('dark');
    expect(settings.language).toBe('ar');
    // v1 backfills every field from DEFAULT_SETTINGS.
    expect(settings.density).toBe(DEFAULT_SETTINGS.density);
    expect(settings.showTokenIndicator).toBe(true);
    expect(settings.sidebarCollapsed).toBe(false);
    // v5 folds the deprecated global sampling shell back to the defaults.
    expect(settings.topK).toBe(DEFAULT_SETTINGS.topK);
    expect(settings.numCtx).toBe(DEFAULT_SETTINGS.numCtx);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('hydrates a v2 envelope: v3–v5 transforms apply on top of the stored values', async () => {
    seedEnvelope(
      backend,
      {
        globalSettings: {
          theme: 'light',
          ollamaUrl: 'http://192.168.1.10:11434',
          showTokenIndicator: false,
          sidebarWidth: 320,
        },
      },
      2
    );

    await useSettingsStore.persist.rehydrate();

    const settings = useSettingsStore.getState().globalSettings;
    expect(settings.theme).toBe('light');
    expect(settings.ollamaUrl).toBe('http://192.168.1.10:11434');
    // Type-valid persisted values survive the backfill guards.
    expect(settings.showTokenIndicator).toBe(false);
    expect(settings.sidebarWidth).toBe(320);
    expect(settings.sidebarCollapsed).toBe(false);
    expect(settings.topK).toBe(DEFAULT_SETTINGS.topK);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('hydrates a v4 envelope with a drifted sampling value back to the serde-shell defaults', async () => {
    seedEnvelope(
      backend,
      { globalSettings: { theme: 'dark', temperature: 1.9, numPredict: 9999 } },
      4
    );

    await useSettingsStore.persist.rehydrate();

    const settings = useSettingsStore.getState().globalSettings;
    expect(settings.temperature).toBe(DEFAULT_SETTINGS.temperature);
    expect(settings.numPredict).toBe(DEFAULT_SETTINGS.numPredict);
    expect(settings.theme).toBe('dark');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('uses a current-version envelope as-is (no migrate pass)', async () => {
    seedEnvelope(backend, { globalSettings: { ...DEFAULT_SETTINGS, theme: 'dark' } }, 5);

    await useSettingsStore.persist.rehydrate();

    expect(useSettingsStore.getState().globalSettings.theme).toBe('dark');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('rehydrates a mangled bare settings payload in place instead of discarding it', async () => {
    // Residue of an older broken write: a bare ChatSettings-shaped object
    // stored without the store-state wrapper.
    seedEnvelope(backend, { theme: 'dark', language: 'ar' }, 1);

    await useSettingsStore.persist.rehydrate();

    const settings = useSettingsStore.getState().globalSettings;
    expect(settings.theme).toBe('dark');
    expect(settings.language).toBe('ar');
    expect(settings.density).toBe(DEFAULT_SETTINGS.density);
  });

  it('rehydrating twice is idempotent: the second pass reads the rewritten current-version envelope', async () => {
    seedEnvelope(backend, { globalSettings: { theme: 'dark', language: 'ar' } }, 0);

    await useSettingsStore.persist.rehydrate();
    await useSettingsStore.persist.rehydrate();

    const settings = useSettingsStore.getState().globalSettings;
    expect(settings.theme).toBe('dark');
    expect(settings.language).toBe('ar');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('writes back a proper {state, version} envelope after a migrating rehydrate', async () => {
    seedEnvelope(backend, { globalSettings: { theme: 'dark' } }, 2);

    await useSettingsStore.persist.rehydrate();

    const raw = backend.stored(STORE_FILE, STORE_KEY);
    expect(raw).not.toBeNull();
    const envelope = JSON.parse(raw as string) as { state?: unknown; version?: unknown };
    expect(envelope.version).toBe(5);
    expect(envelope.state).toEqual(
      expect.objectContaining({ globalSettings: expect.objectContaining({ theme: 'dark' }) })
    );
  });

  it('a corrupt stored value leaves the store at defaults without throwing', async () => {
    backend.seed(STORE_FILE, STORE_KEY, '{not-json');

    await useSettingsStore.persist.rehydrate();

    expect(useSettingsStore.getState().globalSettings).toEqual(DEFAULT_SETTINGS);
    // The rehydration failure is reported through the store's callback.
    expect(logger.error).toHaveBeenCalled();
  });

  it('a valid current-version envelope with a partial payload falls back to defaults via rehydration validation', async () => {
    // version matches → no migrate pass; the partial payload then fails the
    // rehydration schema check (fields missing) and resets to defaults — the
    // pre-existing behavior for malformed same-version payloads.
    seedEnvelope(backend, { globalSettings: { theme: 'dark' } }, 5);

    await useSettingsStore.persist.rehydrate();

    expect(useSettingsStore.getState().globalSettings).toEqual(DEFAULT_SETTINGS);
    expect(logger.warn).toHaveBeenCalled();
  });
});
