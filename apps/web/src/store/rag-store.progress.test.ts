import { beforeEach, describe, expect, it } from 'vitest';
import { useRagStore } from './rag-store';
import type { IndexProgress, RagProject } from '@musaed/contracts';

const project: RagProject = {
  id: 'proj-1',
  name: 'demo',
  path: '/demo',
  embeddingModel: 'nomic-embed-text',
  ignorePatterns: [],
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-01T00:00:00Z',
  indexedAt: null,
  fileCount: 0,
  chunkCount: 0,
  totalBytes: 0,
  status: 'idle',
  retryAttempts: 0,
  lastError: null,
};

const progress: IndexProgress = {
  projectId: 'proj-1',
  phase: 'embeddingChunks',
  current: 3,
  total: 8,
  message: 'Embedding batch 1/2',
  retryAttempt: 0,
};

describe('rag-store indexing progress', () => {
  beforeEach(() => {
    useRagStore.getState().reset();
    useRagStore.getState().addProject(project);
  });

  it('stores the latest progress payload for a project', () => {
    useRagStore.getState().setIndexProgress('proj-1', progress);

    expect(useRagStore.getState().indexProgress['proj-1']).toEqual(progress);
    expect(useRagStore.getState().projects['proj-1'].status).toBe('indexing');
  });

  it('does not store progress for an unknown project', () => {
    useRagStore.getState().setIndexProgress('missing', progress);

    expect(useRagStore.getState().indexProgress).toEqual({});
  });

  it('clears a project progress entry when the project is removed', () => {
    useRagStore.getState().setIndexProgress('proj-1', progress);
    useRagStore.getState().removeProject('proj-1');

    expect(useRagStore.getState().indexProgress['proj-1']).toBeUndefined();
  });

  it('clears progress entries on reset', () => {
    useRagStore.getState().setIndexProgress('proj-1', progress);
    useRagStore.getState().reset();

    expect(useRagStore.getState().indexProgress).toEqual({});
  });
});
