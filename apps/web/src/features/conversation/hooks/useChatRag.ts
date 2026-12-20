'use client';

import { useCallback } from 'react';
import { useRagAssembleContext } from '@/features/rag';
import { useRagStore } from '@/store/rag-store';
import { logger } from '@/lib/logger';

/** RAG source citation shape stored on an assistant message. */
export type ChatRagSource = {
  filePath: string;
  startLine: number;
  endLine: number;
  language: string | undefined;
};

/** Result of assembling RAG context for a chat turn. */
export type ChatRagResult = {
  /** Citations flattened to the shape stored on Message.ragSources. */
  ragSources: ChatRagSource[] | undefined;
  /** Assembled RAG context text to inject into the chat messages. */
  assembledContext?: string;
  /** Token count reported by the RAG assembler (0 when no context). */
  ragTokenCount?: number;
};

/**
 * RAG context assembly for the send pipeline. Owned by the conversation
 * feature so `useChatSend` doesn't reach across to the `rag` feature directly
 * beyond the already-declared `rag` dependency's public hook.
 *
 * Failures are swallowed — RAG is best-effort enrichment; a failed lookup MUST
 * NOT block the chat send (see useChatSend ragIntegration test).
 */
export function useChatRag(): {
  assembleChatRag: (query: string, maxChars?: number) => Promise<ChatRagResult>;
} {
  const { assembleContext } = useRagAssembleContext();

  const assembleChatRag = useCallback(
    async (query: string, maxChars?: number): Promise<ChatRagResult> => {
      const assembly = await assembleContext(query, maxChars);
      if (!assembly) {
        return { ragSources: undefined, assembledContext: undefined, ragTokenCount: 0 };
      }
      // Compare the producing project against the active project read from
      // the store NOW, after the await: this closure's captured value is the
      // one from the render that started the request and would miss a switch
      // made while it was in flight. A switch mid-request yields no RAG
      // context for this turn rather than the previous project's citations.
      const activeProjectId = useRagStore.getState().activeProjectId;
      if (activeProjectId !== assembly.projectId) {
        logger.debug('Discarding RAG context assembled for a different project', {
          assembledFor: assembly.projectId,
          activeProjectId,
        });
        return { ragSources: undefined, assembledContext: undefined, ragTokenCount: 0 };
      }
      const ragSources = assembly.result.citations.map((s) => ({
        filePath: s.filePath,
        startLine: s.startLine,
        endLine: s.endLine,
        language: s.language ?? undefined,
      }));
      return {
        ragSources,
        assembledContext: assembly.result.assembledContext || undefined,
        ragTokenCount: assembly.result.tokenCount,
      };
    },
    [assembleContext]
  );

  return { assembleChatRag };
}
