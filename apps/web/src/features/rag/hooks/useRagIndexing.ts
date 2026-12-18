'use client';

import { useCallback } from 'react';
import type { ZodType } from 'zod';
import { ragApi, listen } from '@/lib/ipc';
import {
  useSetRagIndexProgress,
  useUpdateRagProject,
  useSetRagIndexSummary,
} from '@/store/rag-store';
import { useOllamaUrl } from '@/store/settings-store';
import { IndexProgressSchema, IndexCompleteSchema, IndexErrorSchema } from '@musaed/contracts';
import type { IndexProgress, IndexComplete, IndexError } from '@musaed/contracts';

export function useRagIndexing() {
  const setIndexProgress = useSetRagIndexProgress();
  const updateProject = useUpdateRagProject();
  const setIndexSummary = useSetRagIndexSummary();
  const ollamaUrl = useOllamaUrl();

  const startIndexing = useCallback(
    async (projectId: string, force?: boolean) => {
      return ragApi.indexProject(projectId, force, ollamaUrl);
    },
    [ollamaUrl]
  );

  const abortIndexing = useCallback(async (projectId: string) => {
    return ragApi.abortIndex(projectId);
  }, []);

  const reindexProject = useCallback(
    async (projectId: string) => {
      return ragApi.reindexProject(projectId, ollamaUrl);
    },
    [ollamaUrl]
  );

  const retryIndexing = useCallback(
    async (projectId: string) => {
      return ragApi.retryIndexProject(projectId, ollamaUrl);
    },
    [ollamaUrl]
  );

  // Listen for indexing events
  const startIndexEventListeners = useCallback(() => {
    const unlisteners: (() => void)[] = [];
    // Set synchronously so a cleanup that runs while an awaited registration
    // is still in flight can be observed before the unlisten is stored.
    let disposed = false;

    const register = async <T>(
      event: string,
      schema: ZodType<T>,
      handler: (payload: T) => void
    ) => {
      const unlisten = await listen<T>(event, handler, schema);
      if (disposed) {
        // Cleanup already ran: tear down this registration immediately
        // instead of leaking it in the pending array.
        unlisten();
        return;
      }
      unlisteners.push(unlisten);
    };

    const setup = async () => {
      // Progress events
      await register<IndexProgress>('rag-index-progress', IndexProgressSchema, (payload) => {
        setIndexProgress(payload.projectId, payload);
      });

      // Complete events
      await register<IndexComplete>('rag-index-complete', IndexCompleteSchema, (payload) => {
        updateProject(payload.projectId, {
          status: 'ready',
          indexedAt: payload.indexedAt,
          fileCount: payload.fileCount,
          chunkCount: payload.chunkCount,
          totalBytes: payload.totalBytes,
        });
        setIndexSummary(payload.projectId, payload.summary);
      });

      // Error events
      await register<IndexError>('rag-index-error', IndexErrorSchema, (payload) => {
        updateProject(payload.projectId, { status: 'error' });
      });
    };

    setup();

    return () => {
      disposed = true;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [setIndexProgress, updateProject, setIndexSummary]);

  return {
    startIndexing,
    abortIndexing,
    reindexProject,
    retryIndexing,
    startIndexEventListeners,
  };
}
