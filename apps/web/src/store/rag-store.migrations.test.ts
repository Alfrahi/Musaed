import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RagProject } from '@musaed/contracts';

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
import { RAG_STORE_VERSION } from '@/lib/store-migrations/rag';
import { useRagStore } from './rag-store';
import { installTauriStoreBackend } from '@/tests/support/tauri-store';

const STORE_FILE = 'rag-state.json';
const STORE_KEY = 'rag-state';

/** A fully-populated v3 project (all schema-required fields present). */
function fullProject(overrides: Partial<RagProject> = {}): RagProject {
  return {
    id: 'proj-1',
    name: 'Legacy Project',
    path: '/legacy/project',
    embeddingModel: 'nomic-embed-text',
    ignorePatterns: ['node_modules'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    indexedAt: null,
    fileCount: 3,
    chunkCount: 12,
    totalBytes: 4096,
    status: 'ready',
    retryAttempts: 0,
    lastError: null,
    ...overrides,
  };
}

/** Seeds a persisted zustand envelope `{state, version}` under the store key. */
function seedEnvelope(
  backend: ReturnType<typeof installTauriStoreBackend>,
  state: unknown,
  version: number
): void {
  backend.seed(STORE_FILE, STORE_KEY, { state, version });
}

// Suite-level anchor — the hydration-envelope failure class: every older
// persisted envelope version rehydrates into salvaged state through the real
// adapter, corrupt/foreign values fall back to a safe shape, and the
// write-back keeps the `{state, version}` envelope shape.
describe('rag store persisted-state migration (round-trip)', () => {
  let backend: ReturnType<typeof installTauriStoreBackend>;

  beforeEach(() => {
    backend = installTauriStoreBackend();
    useRagStore.setState({
      projects: {},
      projectIds: [],
      activeProjectId: null,
      indexSummaries: {},
      indexProgress: {},
    });
  });

  it('the store version and the transform-chain bound agree', () => {
    expect(useRagStore.persist.getOptions().version).toBe(RAG_STORE_VERSION);
  });

  it('hydrates a v2 envelope into normalized v3 projects (retry fields backfilled, status preserved)', async () => {
    const v2Project = fullProject({ status: 'ready' });
    const { retryAttempts: _r, lastError: _l, ...v2WithoutRetry } = v2Project;
    seedEnvelope(
      backend,
      {
        projects: { 'proj-1': v2WithoutRetry },
        projectIds: ['proj-1'],
        activeProjectId: 'proj-1',
      },
      2
    );

    await useRagStore.persist.rehydrate();

    const state = useRagStore.getState();
    expect(state.projects['proj-1']).toMatchObject({
      id: 'proj-1',
      name: 'Legacy Project',
      status: 'ready',
      retryAttempts: 0,
      lastError: null,
    });
    expect(state.projectIds).toEqual(['proj-1']);
    expect(state.activeProjectId).toBe('proj-1');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('hydrates a v1 envelope: per-project defaults backfilled and projectIds synced', async () => {
    seedEnvelope(
      backend,
      {
        projects: {
          'proj-1': {
            id: 'proj-1',
            name: 'Partial',
            path: '/partial',
            embeddingModel: 'llama3',
            ignorePatterns: [],
          },
        },
        // Out of sync: missing the project key, carries an orphan id.
        projectIds: ['proj-orphan'],
        activeProjectId: null,
      },
      1
    );

    await useRagStore.persist.rehydrate();

    const state = useRagStore.getState();
    expect(state.projects['proj-1']).toMatchObject({
      name: 'Partial',
      status: 'idle',
      fileCount: 0,
      chunkCount: 0,
      retryAttempts: 0,
      lastError: null,
    });
    expect(state.projects['proj-1'].createdAt).toBeTruthy();
    expect(state.projectIds).toEqual(['proj-1']);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('hydrates a pre-versioned (v0) envelope through the full v1→v2→v3 chain', async () => {
    seedEnvelope(
      backend,
      {
        projects: {
          'proj-1': {
            id: 'proj-1',
            name: 'Oldest Shape',
            path: '/oldest',
            embeddingModel: 'llama3',
            ignorePatterns: [],
          },
        },
        projectIds: [],
        activeProjectId: 'proj-1',
        // Legacy transient fields that no longer belong to the persisted shape.
        searchResults: [{ chunkId: 1 }],
        isSearching: true,
      },
      0
    );

    await useRagStore.persist.rehydrate();

    const state = useRagStore.getState();
    expect(state.projects['proj-1']).toMatchObject({
      id: 'proj-1',
      name: 'Oldest Shape',
      status: 'idle',
      retryAttempts: 0,
      lastError: null,
    });
    // projectIds rebuilt from the project keys; active id preserved.
    expect(state.projectIds).toEqual(['proj-1']);
    expect(state.activeProjectId).toBe('proj-1');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('uses a current-version envelope as-is (no migrate pass)', async () => {
    const project = fullProject({ status: 'error', retryAttempts: 2, lastError: 'boom' });
    seedEnvelope(
      backend,
      { projects: { 'proj-1': project }, projectIds: ['proj-1'], activeProjectId: 'proj-1' },
      3
    );

    await useRagStore.persist.rehydrate();

    const state = useRagStore.getState();
    expect(state.projects['proj-1']).toEqual(project);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('keeps shape-valid raw project data when a transform fails on a corrupt payload', async () => {
    seedEnvelope(backend, { projects: 'not-a-map', projectIds: ['proj-1'] }, 1);

    await useRagStore.persist.rehydrate();

    const state = useRagStore.getState();
    expect(state.projects).toEqual({});
    expect(state.projectIds).toEqual([]);
    expect(state.activeProjectId).toBeNull();
    expect(logger.error).toHaveBeenCalled();
  });

  it('writes back a proper {state, version} envelope after a migrating rehydrate', async () => {
    const { retryAttempts: _r, lastError: _l, ...v2Project } = fullProject();
    seedEnvelope(
      backend,
      { projects: { 'proj-1': v2Project }, projectIds: ['proj-1'], activeProjectId: 'proj-1' },
      2
    );

    await useRagStore.persist.rehydrate();

    const raw = backend.stored(STORE_FILE, STORE_KEY);
    expect(raw).not.toBeNull();
    const envelope = JSON.parse(raw as string) as {
      state?: { projects?: Record<string, { retryAttempts?: number }> };
      version?: unknown;
    };
    expect(envelope.version).toBe(3);
    expect(envelope.state?.projects?.['proj-1']?.retryAttempts).toBe(0);
  });
});
