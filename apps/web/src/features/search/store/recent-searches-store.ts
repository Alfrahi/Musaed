'use client';

import { createWithEqualityFn } from 'zustand/traditional';
import { shallow } from 'zustand/shallow';
import { persist, createJSONStorage } from 'zustand/middleware';
import { createTauriStorage } from '@/lib/tauri-storage';

const MAX_RECENT_SEARCHES = 8;

interface RecentSearchesState {
  /** Most-recent-first list of committed search queries. */
  recentSearches: string[];
  /** Adds a query to the front, dedupes, and caps the list length. */
  addRecentSearch: (query: string) => void;
  /** Removes a single query from the list. */
  removeRecentSearch: (query: string) => void;
  /** Clears the entire list. */
  clearRecentSearches: () => void;
}

/**
 * Feature-private store for the search modal's "recent searches" list.
 *
 * Persisted via the same `createTauriStorage` engine as the global stores so
 * the list survives restarts in both Tauri and web-dev (localStorage) modes.
 * The store opts out of the boot hydration gate (`skipHydration: true` —
 * that gate coordinates exactly the four global stores, and the
 * `no-store-to-feature` arch rule keeps this feature-private store out of
 * it), so the persisted list is read back by
 * {@link rehydrateRecentSearchesOnce} when the search modal first mounts.
 * No migrations are needed: the shape is a flat string array and any legacy
 * or malformed value is discarded on rehydrate.
 */
export const useRecentSearchesStore = createWithEqualityFn<RecentSearchesState>()(
  persist(
    (set) => ({
      recentSearches: [],
      addRecentSearch: (query) =>
        set((state) => {
          const trimmed = query.trim();
          if (!trimmed) return state;
          const deduped = state.recentSearches.filter((q) => q !== trimmed);
          return { recentSearches: [trimmed, ...deduped].slice(0, MAX_RECENT_SEARCHES) };
        }),
      removeRecentSearch: (query) =>
        set((state) => ({
          recentSearches: state.recentSearches.filter((q) => q !== query),
        })),
      clearRecentSearches: () => set({ recentSearches: [] }),
    }),
    {
      name: 'musaed-recent-searches-storage',
      storage: createJSONStorage(() => createTauriStorage('recent-searches-state.json')),
      version: 1,
      skipHydration: true,
      onRehydrateStorage: () => (state, error) => {
        if (error) return;
        if (state && !Array.isArray(state.recentSearches)) {
          state.recentSearches = [];
        }
      },
    }
  ),
  shallow
);

/**
 * Set once the session's rehydration has been triggered; every later call is
 * a no-op. Module-level so the guard survives modal unmount/remount cycles.
 */
let sessionRehydrateTriggered = false;

/**
 * Reads the persisted list back into the store, at most once per session.
 *
 * The store uses `skipHydration: true`, so without an explicit trigger the
 * persisted envelope is never read and the list starts every session empty
 * even though every write persists. The search modal calls this when it
 * first mounts — its only consumer — instead of joining the boot hydration
 * gate (which owns exactly the four global stores' readiness). Repeat
 * mounts (modal reopen, StrictMode double-effect) are no-ops: storage is
 * read at most once per session, and every later state change persists
 * through the adapter on its own, so a single read is sufficient for the
 * whole session.
 */
export function rehydrateRecentSearchesOnce(): void {
  if (sessionRehydrateTriggered) return;
  sessionRehydrateTriggered = true;
  void useRecentSearchesStore.persist.rehydrate();
}

/** @internal Reset the once-per-session guard — test-only. */
export function resetRecentSearchesRehydrationForTests(): void {
  sessionRehydrateTriggered = false;
}
