import { describe, it, expect, vi, beforeEach } from 'vitest';

// Persisted-envelope suite for the recent-searches store — the hydration
// envelope failure class, which the four global-store round-trip suites under
// src/store/*.migrations.test.ts cover for their stores: whatever the store
// persists must read back as the same state through the real `{state,
// version}` envelope, and a malformed or corrupt stored value must never
// surface as UI state.
//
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

import {
  rehydrateRecentSearchesOnce,
  resetRecentSearchesRehydrationForTests,
  useRecentSearchesStore,
} from './recent-searches-store';
import { installTauriStoreBackend } from '@/tests/support/tauri-store';

const STORE_FILE = 'recent-searches-state.json';
const STORE_KEY = 'musaed-recent-searches-storage';

describe('recent-searches store persisted envelope (round-trip)', () => {
  let backend: ReturnType<typeof installTauriStoreBackend>;

  beforeEach(() => {
    backend = installTauriStoreBackend();
    useRecentSearchesStore.setState({ recentSearches: [] });
    resetRecentSearchesRehydrationForTests();
  });

  it('persists committed searches as a versioned envelope through the storage adapter', async () => {
    useRecentSearchesStore.getState().addRecentSearch('first query');
    useRecentSearchesStore.getState().addRecentSearch('second query');

    await vi.waitFor(() => {
      expect(backend.stored(STORE_FILE, STORE_KEY)).not.toBeNull();
    });

    const raw = backend.stored(STORE_FILE, STORE_KEY) as string;
    const envelope = JSON.parse(raw) as {
      state?: { recentSearches?: unknown };
      version?: unknown;
    };
    expect(envelope.version).toBe(1);
    expect(envelope.state?.recentSearches).toEqual(['second query', 'first query']);
  });

  it('rehydrates a stored envelope back into the list verbatim', async () => {
    backend.seed(STORE_FILE, STORE_KEY, {
      state: { recentSearches: ['kept second', 'kept first'] },
      version: 1,
    });

    await useRecentSearchesStore.persist.rehydrate();

    expect(useRecentSearchesStore.getState().recentSearches).toEqual(['kept second', 'kept first']);
  });

  it('discards a malformed non-array payload on rehydrate instead of loading it', async () => {
    backend.seed(STORE_FILE, STORE_KEY, {
      state: { recentSearches: 'not-an-array' },
      version: 1,
    });

    await useRecentSearchesStore.persist.rehydrate();

    expect(useRecentSearchesStore.getState().recentSearches).toEqual([]);
  });

  it('a corrupt stored value leaves the list empty without throwing', async () => {
    backend.seed(STORE_FILE, STORE_KEY, '{not-json');

    await useRecentSearchesStore.persist.rehydrate();

    expect(useRecentSearchesStore.getState().recentSearches).toEqual([]);
  });

  it('the store version stays at 1 (flat string array, no migration chain)', () => {
    expect(useRecentSearchesStore.persist.getOptions().version).toBe(1);
  });
});

describe('recent-searches one-shot session rehydration', () => {
  let backend: ReturnType<typeof installTauriStoreBackend>;

  beforeEach(() => {
    backend = installTauriStoreBackend();
    useRecentSearchesStore.setState({ recentSearches: [] });
    resetRecentSearchesRehydrationForTests();
  });

  it('populates the list from the persisted envelope when triggered', async () => {
    backend.seed(STORE_FILE, STORE_KEY, {
      state: { recentSearches: ['restored one', 'restored two'] },
      version: 1,
    });

    rehydrateRecentSearchesOnce();

    await vi.waitFor(() => {
      expect(useRecentSearchesStore.getState().recentSearches).toEqual([
        'restored one',
        'restored two',
      ]);
    });
  });

  it('reads storage at most once per session no matter how often it is called', async () => {
    const rehydrateSpy = vi.spyOn(useRecentSearchesStore.persist, 'rehydrate');

    rehydrateRecentSearchesOnce();
    rehydrateRecentSearchesOnce();
    rehydrateRecentSearchesOnce();

    await vi.waitFor(() => expect(rehydrateSpy).toHaveBeenCalledTimes(1));
  });

  it('a second call after the first does not clobber in-memory writes made meanwhile', async () => {
    backend.seed(STORE_FILE, STORE_KEY, {
      state: { recentSearches: ['from storage'] },
      version: 1,
    });

    rehydrateRecentSearchesOnce();
    await vi.waitFor(() => {
      expect(useRecentSearchesStore.getState().recentSearches).toEqual(['from storage']);
    });

    // The user searches while the session continues; the write persists.
    useRecentSearchesStore.getState().addRecentSearch('typed during session');

    rehydrateRecentSearchesOnce();

    expect(useRecentSearchesStore.getState().recentSearches).toEqual([
      'typed during session',
      'from storage',
    ]);
  });
});
