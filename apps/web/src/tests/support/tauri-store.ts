import { vi } from 'vitest';
import { checkIsTauri, storeApi } from '@/lib/ipc';

/**
 * In-memory Tauri store backend for persistence round-trip tests.
 *
 * Wires the mocked `storeApi` (installed globally by `vitest.setup.ts`) to a
 * per-call file→key→value map, so tests can seed realistic persisted
 * envelopes and read back exactly what the persist middleware wrote.
 *
 * Call inside each test's `beforeEach` (the global setup resets all mock
 * implementations before every test and re-applies shared defaults).
 */
export function installTauriStoreBackend(): {
  /** Seeds a raw stored value (objects are stored as their JSON string, matching the adapter's write format). */
  seed(filename: string, key: string, value: unknown): void;
  /** Reads back the raw stored string, as the storage adapter would return it. */
  stored(filename: string, key: string): string | null;
} {
  const files = new Map<string, Map<string, string>>();
  const fileFor = (filename: string): Map<string, string> => {
    let file = files.get(filename);
    if (!file) {
      file = new Map<string, string>();
      files.set(filename, file);
    }
    return file;
  };

  vi.mocked(checkIsTauri).mockReturnValue(true);
  vi.mocked(storeApi.load).mockResolvedValue(true);
  vi.mocked(storeApi.get).mockImplementation(async (filename: string, key: string) => {
    return fileFor(filename).get(key) ?? null;
  });
  vi.mocked(storeApi.set).mockImplementation(
    async (filename: string, key: string, value: unknown) => {
      fileFor(filename).set(key, typeof value === 'string' ? value : JSON.stringify(value));
      return true;
    }
  );
  vi.mocked(storeApi.save).mockResolvedValue(true);
  vi.mocked(storeApi.delete).mockImplementation(async (filename: string, key: string) => {
    fileFor(filename).delete(key);
    return true;
  });

  return {
    seed(filename, key, value) {
      fileFor(filename).set(key, typeof value === 'string' ? value : JSON.stringify(value));
    },
    stored(filename, key) {
      return fileFor(filename).get(key) ?? null;
    },
  };
}
