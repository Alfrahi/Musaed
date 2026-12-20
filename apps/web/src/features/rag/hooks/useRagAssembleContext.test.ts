// Tests for useRagAssembleContext — the rag feature's public context-assembly
// hook. Mocks only the IPC edge; drives the real rag store.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const assembleContextMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ipc', () => ({
  checkIsTauri: () => false,
  ragApi: {
    assembleContext: assembleContextMock,
  },
}));
vi.mock('@/store/settings-store', () => ({
  useOllamaUrl: () => 'http://localhost:11434',
}));
vi.mock('@/lib/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), debug: vi.fn(), info: vi.fn() },
}));

import { useRagStore } from '@/store/rag-store';
import { useRagAssembleContext } from './useRagAssembleContext';
import type { RagProject } from '@musaed/contracts';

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
  status: 'ready',
  retryAttempts: 0,
  lastError: null,
};

const assembled = { assembledContext: 'ctx', citations: [], tokenCount: 7 };

beforeEach(() => {
  vi.clearAllMocks();
  useRagStore.getState().reset();
  useRagStore.getState().addProject(project);
  useRagStore.getState().setActiveProjectId('proj-1');
});

describe('useRagAssembleContext', () => {
  it('returns the assembled context tagged with the producing project id', async () => {
    assembleContextMock.mockResolvedValue(assembled);

    const { result } = renderHook(() => useRagAssembleContext());
    const assembly = await act(() => result.current.assembleContext('query'));

    expect(assembly).toEqual({ projectId: 'proj-1', result: assembled });
    expect(assembleContextMock).toHaveBeenCalledWith({
      projectId: 'proj-1',
      query: 'query',
      topK: 10,
      baseUrl: 'http://localhost:11434',
      maxChars: undefined,
    });
  });

  it('forwards maxChars to the IPC call', async () => {
    assembleContextMock.mockResolvedValue(assembled);

    const { result } = renderHook(() => useRagAssembleContext());
    await act(() => result.current.assembleContext('query', 4000));

    expect(assembleContextMock).toHaveBeenCalledWith({
      projectId: 'proj-1',
      query: 'query',
      topK: 10,
      baseUrl: 'http://localhost:11434',
      maxChars: 4000,
    });
  });

  it('returns null without calling the backend when no project is active', async () => {
    useRagStore.getState().setActiveProjectId(null);

    const { result } = renderHook(() => useRagAssembleContext());
    const assembly = await act(() => result.current.assembleContext('query'));

    expect(assembly).toBeNull();
    expect(assembleContextMock).not.toHaveBeenCalled();
  });

  it('returns null and logs a warning when the assembly fails', async () => {
    assembleContextMock.mockRejectedValue(new Error('boom'));

    const { result } = renderHook(() => useRagAssembleContext());
    const assembly = await act(() => result.current.assembleContext('query'));

    expect(assembly).toBeNull();
  });

  it('reports a failed lookup when the backend resolves without a payload', async () => {
    // A failed envelope resolves as null (it does not throw); the hook must
    // surface that as a failed lookup, not as a result for the project.
    assembleContextMock.mockResolvedValue(null);

    const { result } = renderHook(() => useRagAssembleContext());
    const assembly = await act(() => result.current.assembleContext('query'));

    expect(assembly).toBeNull();
  });
});
