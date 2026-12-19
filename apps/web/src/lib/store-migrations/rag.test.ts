import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { logger } from '@/lib/logger';
import {
  RAG_STORE_VERSION,
  migrateRagPersisted,
  migrateRagStateToV1,
  migrateRagStateToV2,
  migrateRagStateToV3,
  type RagStateShape,
} from './rag';

/** A fully-populated project (all schema-required fields present). */
function fullProject(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'proj-1',
    name: 'Project',
    path: '/project',
    embeddingModel: 'nomic-embed-text',
    ignorePatterns: ['node_modules'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    indexedAt: null,
    fileCount: 3,
    chunkCount: 12,
    totalBytes: 4096,
    status: 'ready',
    ...overrides,
  };
}

describe('rag store migrations', () => {
  describe('RAG_STORE_VERSION', () => {
    it('should be version 3', () => {
      expect(RAG_STORE_VERSION).toBe(3);
    });
  });

  describe('migrateRagStateToV1', () => {
    it('normalises legacy v0 state into the v1 shape', () => {
      const v0Data = {
        projects: {
          'proj-1': {
            id: 'proj-1',
            name: 'Test',
            path: '/test',
            embeddingModel: 'llama3',
            ignorePatterns: [],
          },
        },
        projectIds: ['proj-1'],
        activeProjectId: 'proj-1',
        searchResults: [],
        isSearching: false,
      };

      const result = migrateRagStateToV1(v0Data);

      expect(result.projectIds).toEqual(['proj-1']);
      expect(result.activeProjectId).toBe('proj-1');
      expect(result.searchResults).toEqual([]);
      expect(result.isSearching).toBe(false);
    });

    it('filters out projectIds that have no matching project entry', () => {
      const result = migrateRagStateToV1({
        projects: { 'proj-1': { id: 'proj-1' } },
        projectIds: ['proj-1', 'proj-orphan'],
        activeProjectId: null,
      });

      expect(result.projectIds).toEqual(['proj-1']);
    });

    it('backfills projectIds with keys missing from the array', () => {
      const result = migrateRagStateToV1({
        projects: { 'proj-1': { id: 'proj-1' }, 'proj-2': { id: 'proj-2' } },
        projectIds: ['proj-1'],
        activeProjectId: null,
      });

      expect(result.projectIds).toEqual(['proj-1', 'proj-2']);
    });

    it('defaults missing top-level fields', () => {
      const result = migrateRagStateToV1({});

      expect(result.projects).toEqual({});
      expect(result.projectIds).toEqual([]);
      expect(result.activeProjectId).toBeNull();
      expect(result.searchResults).toEqual([]);
      expect(result.isSearching).toBe(false);
    });

    it('is idempotent on already-v1 state', () => {
      const v1Data = {
        projects: { 'proj-1': fullProject() },
        projectIds: ['proj-1'],
        activeProjectId: 'proj-1',
        searchResults: [],
        isSearching: false,
      };

      const result = migrateRagStateToV1(v1Data);

      expect(result.projects).toEqual(v1Data.projects);
      expect(result.projectIds).toEqual(v1Data.projectIds);
    });
  });

  describe('migrateRagStateToV2', () => {
    it('adds the status field to projects', () => {
      const v1Data = {
        projects: {
          'proj-1': {
            id: 'proj-1',
            name: 'Test',
            path: '/test',
            embeddingModel: 'llama3',
            ignorePatterns: [],
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            indexedAt: null,
            fileCount: 0,
            chunkCount: 0,
            totalBytes: 0,
          },
        },
        projectIds: ['proj-1'],
        activeProjectId: 'proj-1',
      };

      const result = migrateRagStateToV2(v1Data);

      expect((result.projects as Record<string, Record<string, unknown>>)['proj-1'].status).toBe(
        'idle'
      );
    });

    it('normalizes projectIds to match the project keys', () => {
      const v1Data = {
        projects: {
          'proj-1': fullProject(),
          'proj-2': fullProject({ id: 'proj-2', name: 'Test 2', path: '/test2' }),
        },
        projectIds: ['proj-1'], // Out of sync
        activeProjectId: 'proj-1',
      };

      const result = migrateRagStateToV2(v1Data);

      expect(result.projectIds).toEqual(['proj-1', 'proj-2']);
    });

    it('preserves an existing status field', () => {
      const v2Data = {
        projects: { 'proj-1': fullProject({ status: 'indexing' }) },
        projectIds: ['proj-1'],
        activeProjectId: 'proj-1',
      };

      const result = migrateRagStateToV2(v2Data);

      expect((result.projects as Record<string, Record<string, unknown>>)['proj-1'].status).toBe(
        'indexing'
      );
    });

    it('handles a null activeProjectId', () => {
      const result = migrateRagStateToV2({
        projects: {},
        projectIds: [],
        activeProjectId: null,
      });

      expect(result.activeProjectId).toBeNull();
    });
  });

  describe('migrateRagStateToV3', () => {
    it('adds retryAttempts and lastError fields to projects', () => {
      const v2Data = {
        projects: { 'proj-1': fullProject() },
        projectIds: ['proj-1'],
        activeProjectId: 'proj-1',
        searchResults: [],
        isSearching: false,
      };

      const result = migrateRagStateToV3(v2Data);

      expect(result.projects?.['proj-1']?.retryAttempts).toBe(0);
      expect(result.projects?.['proj-1']?.lastError).toBeNull();
    });

    it('preserves existing retryAttempts and lastError fields', () => {
      const v3Data = {
        projects: { 'proj-1': fullProject({ retryAttempts: 2, lastError: 'Test error' }) },
        projectIds: ['proj-1'],
        activeProjectId: 'proj-1',
        searchResults: [],
        isSearching: false,
      };

      const result = migrateRagStateToV3(v3Data);

      expect(result.projects?.['proj-1']?.retryAttempts).toBe(2);
      expect(result.projects?.['proj-1']?.lastError).toBe('Test error');
    });

    it('applies v1 → v2 → v3 to a stored v1 shape', () => {
      const v1Stored = {
        projects: {
          'proj-1': {
            id: 'proj-1',
            name: 'Legacy',
            path: '/legacy',
            embeddingModel: 'llama3',
            ignorePatterns: [],
          },
        },
        projectIds: [],
        activeProjectId: null,
        searchResults: [],
        isSearching: false,
      };

      const registry = { 2: migrateRagStateToV2, 3: migrateRagStateToV3 };
      let data: unknown = v1Stored;
      for (let v = 2; v <= 3; v++) {
        data = registry[v as 2 | 3](data);
      }

      const v3 = data as RagStateShape;
      expect(v3.projectIds).toEqual(['proj-1']);
      expect(v3.projects['proj-1'].status).toBe('idle');
      expect(v3.projects['proj-1'].retryAttempts).toBe(0);
      expect(v3.projects['proj-1'].lastError).toBeNull();
    });
  });

  describe('migrateRagPersisted', () => {
    it('applies transforms in strict version order from the persisted version', () => {
      const result = migrateRagPersisted(
        {
          projects: { 'proj-1': fullProject({ status: 'ready' }) },
          projectIds: ['proj-1'],
          activeProjectId: 'proj-1',
        },
        2
      );

      expect(result.projects['proj-1'].retryAttempts).toBe(0);
      expect(result.projects['proj-1'].status).toBe('ready');
      expect(result.projectIds).toEqual(['proj-1']);
      expect(result.activeProjectId).toBe('proj-1');
    });

    it('migrates a pre-versioned payload through the whole chain', () => {
      const result = migrateRagPersisted(
        {
          projects: { 'proj-1': fullProject({ status: undefined }) },
          projectIds: [],
          activeProjectId: 'proj-1',
        },
        0
      );

      expect(result.projects['proj-1'].status).toBe('idle');
      expect(result.projectIds).toEqual(['proj-1']);
      expect(result.activeProjectId).toBe('proj-1');
    });

    it('drops legacy transient fields from the persisted shape', () => {
      const result = migrateRagPersisted(
        {
          projects: {},
          projectIds: [],
          activeProjectId: null,
          searchResults: [{ chunkId: 1 }],
          isSearching: true,
        },
        0
      );

      expect(result).toEqual({ projects: {}, projectIds: [], activeProjectId: null });
    });

    it('returns the empty shape for a non-object payload', () => {
      const result = migrateRagPersisted(null, 0);

      expect(result).toEqual({ projects: {}, projectIds: [], activeProjectId: null });
    });

    it('never throws: a transform failure logs and keeps shape-valid raw data', () => {
      // A project entry missing the v1-required fields makes the v2
      // transform's schema parse fail; the wrapper must salvage instead.
      const result = migrateRagPersisted(
        {
          projects: { 'proj-1': { id: 'proj-1' } },
          projectIds: ['proj-orphan'],
          activeProjectId: 'proj-1',
        },
        1
      );

      expect(result.projects).toEqual({ 'proj-1': { id: 'proj-1' } });
      expect(result.projectIds).toEqual(['proj-1']);
      expect(result.activeProjectId).toBe('proj-1');
      expect(logger.error).toHaveBeenCalledWith(
        'RAG store migration failed; keeping raw persisted project data',
        expect.objectContaining({ fromVersion: 1 })
      );
    });

    it('is idempotent across repeated applications', () => {
      const persisted = {
        projects: { 'proj-1': fullProject() },
        projectIds: ['proj-1'],
        activeProjectId: 'proj-1',
      };

      const first = migrateRagPersisted(persisted, 0);
      const second = migrateRagPersisted(
        {
          projects: first.projects,
          projectIds: first.projectIds,
          activeProjectId: first.activeProjectId,
        },
        3
      );

      expect(second).toEqual(first);
    });
  });
});
