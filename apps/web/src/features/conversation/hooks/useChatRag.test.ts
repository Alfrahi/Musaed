// Tests for useChatRag — RAG citation mapping for the send pipeline.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@/tests/support/setup';
import { mockAllDependencies, mockStores } from '@/tests/support/mocks';

// Mock the rag feature hook so we can drive assembleContext without its store deps.
const assembleContextMock = vi.hoisted(() => vi.fn());
vi.mock('@/features/rag', () => ({
  useRagAssembleContext: () => ({ assembleContext: assembleContextMock, activeProject: null }),
}));

import { useChatRag } from './useChatRag';

const assemblyResult = {
  assembledContext: 'ctx',
  citations: [
    { filePath: '/a.ts', startLine: 1, endLine: 10, language: 'typescript' },
    { filePath: '/b.md', startLine: 5, endLine: 8, language: undefined },
  ],
  tokenCount: 2,
};

beforeEach(() => {
  mockAllDependencies();
  vi.clearAllMocks();
  mockStores.ragStore.activeProjectId = null;
});

describe('useChatRag', () => {
  it('maps RAG citations to the chat ragSources shape', async () => {
    mockStores.ragStore.activeProjectId = 'proj-1';
    assembleContextMock.mockResolvedValue({ projectId: 'proj-1', result: assemblyResult });

    const { result } = renderHook(() => useChatRag());
    const { ragSources, assembledContext, ragTokenCount } = await act(() =>
      result.current.assembleChatRag('query')
    );

    expect(ragSources).toEqual([
      { filePath: '/a.ts', startLine: 1, endLine: 10, language: 'typescript' },
      { filePath: '/b.md', startLine: 5, endLine: 8, language: undefined },
    ]);
    expect(assembledContext).toBe('ctx');
    expect(ragTokenCount).toBe(2);
    expect(assembleContextMock).toHaveBeenCalledWith('query', undefined);
  });

  it('forwards maxChars to the underlying assembleContext hook', async () => {
    mockStores.ragStore.activeProjectId = 'proj-1';
    assembleContextMock.mockResolvedValue({
      projectId: 'proj-1',
      result: { assembledContext: 'ctx', citations: [], tokenCount: 0 },
    });

    const { result } = renderHook(() => useChatRag());
    await act(() => result.current.assembleChatRag('query', 5000));

    expect(assembleContextMock).toHaveBeenCalledWith('query', 5000);
  });

  it('returns undefined ragSources and assembledContext when RAG returns null (no active project)', async () => {
    assembleContextMock.mockResolvedValue(null);

    const { result } = renderHook(() => useChatRag());
    const { ragSources, assembledContext, ragTokenCount } = await act(() =>
      result.current.assembleChatRag('query')
    );

    expect(ragSources).toBeUndefined();
    expect(assembledContext).toBeUndefined();
    expect(ragTokenCount).toBe(0);
    expect(assembleContextMock).toHaveBeenCalledWith('query', undefined);
  });

  it('propagates RAG assembly failures (swallowed by rag feature hook)', async () => {
    // useChatRag does not itself swallow — useRagAssembleContext does.
    assembleContextMock.mockResolvedValue(null);

    const { result } = renderHook(() => useChatRag());
    const { ragSources, assembledContext, ragTokenCount } = await act(() =>
      result.current.assembleChatRag('query')
    );

    expect(ragSources).toBeUndefined();
    expect(assembledContext).toBeUndefined();
    expect(ragTokenCount).toBe(0);
  });

  it('discards RAG context produced for a project that is no longer active after the await', async () => {
    // The assembly was produced for project A; the store's active project
    // has since switched to B — the citations must not reach the turn.
    mockStores.ragStore.activeProjectId = 'proj-B';
    assembleContextMock.mockResolvedValue({ projectId: 'proj-A', result: assemblyResult });

    const { result } = renderHook(() => useChatRag());
    const { ragSources, assembledContext, ragTokenCount } = await act(() =>
      result.current.assembleChatRag('query')
    );

    expect(ragSources).toBeUndefined();
    expect(assembledContext).toBeUndefined();
    expect(ragTokenCount).toBe(0);
  });

  it('accepts RAG context whose producing project is active again after a switch away and back', async () => {
    // A→B→A while the request was in flight: the producing project matches
    // the current one, so the (content-correct) result is kept.
    mockStores.ragStore.activeProjectId = 'proj-A';
    assembleContextMock.mockResolvedValue({ projectId: 'proj-A', result: assemblyResult });

    const { result } = renderHook(() => useChatRag());
    const { ragSources, assembledContext } = await act(() =>
      result.current.assembleChatRag('query')
    );

    expect(ragSources).toEqual([
      { filePath: '/a.ts', startLine: 1, endLine: 10, language: 'typescript' },
      { filePath: '/b.md', startLine: 5, endLine: 8, language: undefined },
    ]);
    expect(assembledContext).toBe('ctx');
  });

  it('discards RAG context when the active project was cleared while the request was in flight', async () => {
    mockStores.ragStore.activeProjectId = null;
    assembleContextMock.mockResolvedValue({ projectId: 'proj-A', result: assemblyResult });

    const { result } = renderHook(() => useChatRag());
    const { ragSources, assembledContext, ragTokenCount } = await act(() =>
      result.current.assembleChatRag('query')
    );

    expect(ragSources).toBeUndefined();
    expect(assembledContext).toBeUndefined();
    expect(ragTokenCount).toBe(0);
  });
});
