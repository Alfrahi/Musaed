import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock Tauri core API before importing the bridge so we can intercept invoke.
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

// Opt out of the global ipc mock so we can test the real implementation.
vi.unmock('@/lib/ipc');

import { invoke } from '@tauri-apps/api/core';
import { migrationApi } from '@/lib/ipc';

describe('migrationApi', () => {
  beforeEach(() => {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke: () => undefined };
    (invoke as unknown as { mockReset: () => void }).mockReset();
  });

  afterEach(() => {
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.clearAllMocks();
  });

  it('status() invokes cmd_get_migration_status with target', async () => {
    const status = {
      target: 'conversations',
      currentVersion: 3,
      latestVersion: 3,
      needsMigration: false,
    };
    vi.mocked(invoke).mockResolvedValue({ success: true, data: status });

    const result = await migrationApi.status('conversations');

    expect(invoke).toHaveBeenCalledWith('cmd_get_migration_status', {
      target: 'conversations',
    });
    expect(result).toEqual(status);
  });

  it('list() invokes cmd_list_migrations with target', async () => {
    const steps = [
      { version: 1, description: 'initial schema', isRollbackable: true },
      { version: 2, description: 'indexes', isRollbackable: true },
    ];
    vi.mocked(invoke).mockResolvedValue({ success: true, data: steps });

    const result = await migrationApi.list('conversations');

    expect(invoke).toHaveBeenCalledWith('cmd_list_migrations', { target: 'conversations' });
    expect(result).toEqual(steps);
  });

  it('returns null when the backend reports a failure envelope', async () => {
    vi.mocked(invoke).mockResolvedValue({
      success: false,
      error: { code: 'MIGRATION_FAILED', message: 'boom' },
    });

    const result = await migrationApi.status('conversations');

    expect(result).toBeNull();
  });
});
