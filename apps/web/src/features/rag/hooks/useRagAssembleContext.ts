'use client';

import { useCallback } from 'react';
import { ragApi } from '@/lib/ipc';
import { logger } from '@/lib/logger';
import { useActiveRagProject } from '@/store/rag-store';
import { useOllamaUrl } from '@/store/settings-store';
import type { AssembledContext } from '@musaed/contracts';

/** A successful context assembly, tagged with the project that produced it. */
export type RagAssembly = {
  /** Id of the project whose index produced `result`. */
  projectId: string;
  result: AssembledContext;
};

/**
 * Hook for assembling RAG context for a chat query.
 *
 * This is the public API that other features (e.g. conversation) use to
 * fetch RAG context without calling `ragApi` directly. The rag feature
 * owns `cmd_rag_assemble_context` — external consumers go through this hook.
 *
 * The request is issued for the project that was active when the call
 * started; the returned `projectId` identifies it, so a caller can compare
 * against the *current* active project after the await and discard a result
 * produced for a project the user has switched away from mid-request.
 */
export function useRagAssembleContext() {
  const activeProject = useActiveRagProject();
  const ollamaUrl = useOllamaUrl();

  const assembleContext = useCallback(
    async (query: string, maxChars?: number): Promise<RagAssembly | null> => {
      if (!activeProject) return null;

      try {
        const result = await ragApi.assembleContext({
          projectId: activeProject.id,
          query,
          topK: 10,
          baseUrl: ollamaUrl,
          maxChars,
        });
        // A failed envelope resolves as null (it does not throw): report the
        // lookup as failed instead of wrapping a null result.
        if (!result) return null;
        return { projectId: activeProject.id, result };
      } catch (err) {
        logger.warn('RAG context assembly failed:', { error: String(err) });
        return null;
      }
    },
    [activeProject, ollamaUrl]
  );

  return { assembleContext, activeProject };
}
