'use client';

import { type StateStorage } from 'zustand/middleware';
import { checkIsTauri, storeApi } from '@/lib/ipc';
import { logger } from '@/lib/logger';

/**
 * Creates a Zustand-compatible storage engine backed by the Tauri store
 * plugin (command-based IPC). Falls back to localStorage in non-Tauri
 * environments (browser-preview/dev mode).
 *
 * The adapter is a thin transport only: it stores and retrieves the JSON
 * `{state, version}` envelope that zustand's persist middleware manages.
 * Schema evolution is owned exclusively by each store's native `migrate`
 * (see docs/adr/0006-frontend-store-migrations-via-zustand.md and
 * docs/migration-framework.md) — this adapter never inspects or rewrites
 * persisted values.
 *
 * All store operations route through `storeApi` (command-based IPC) instead
 * of the direct `@tauri-apps/plugin-store` wrapper. This provides Zod
 * validation, latency tracking, and error sanitization per STANDARDS §5 and
 * §16.
 *
 * @param filename - The target JSON file for the store.
 * @returns A storage implementation for Zustand.
 */
export const createTauriStorage = (filename: string): StateStorage => ({
  getItem: async (name: string): Promise<string | null> => {
    if (!checkIsTauri()) {
      // Dev-only fallback; no sensitive data stored per security review
      return localStorage.getItem(name);
    }
    try {
      await storeApi.load(filename);
      const value = await storeApi.get(filename, name);
      if (value === null || value === undefined) return null;
      return typeof value === 'string' ? value : JSON.stringify(value);
    } catch (_err) {
      return null;
    }
  },
  setItem: async (name: string, value: string): Promise<void> => {
    if (!checkIsTauri()) {
      // Dev-only fallback; no sensitive data stored per security review
      localStorage.setItem(name, value);
      return;
    }
    try {
      await storeApi.load(filename);
      await storeApi.set(filename, name, value);
      await storeApi.save(filename);
    } catch (err) {
      logger.error(`Save error: ${filename}`, { error: err });
    }
  },
  removeItem: async (name: string): Promise<void> => {
    if (!checkIsTauri()) {
      // Dev-only fallback; no sensitive data stored per security review
      localStorage.removeItem(name);
      return;
    }
    try {
      await storeApi.load(filename);
      await storeApi.delete(filename, name);
      await storeApi.save(filename);
    } catch (err) {
      logger.error(`Remove error: ${filename}`, { error: err });
    }
  },
});
