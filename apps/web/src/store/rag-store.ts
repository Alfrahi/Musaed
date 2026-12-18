'use client';

import { createWithEqualityFn } from 'zustand/traditional';
import { shallow } from 'zustand/shallow';
import { persist, createJSONStorage } from 'zustand/middleware';
import type { RagProject, IndexProgress, IndexSummary } from '@musaed/contracts';
import { createTauriStorage } from '@/lib/tauri-storage';
import { useUIStore } from '@/store/ui-store';
import { ragMigrations, validateRag } from '@/lib/migrations';
import { logger } from '@/lib/logger';
import { deriveProjectStatus } from '@/lib/rag-status';

const RAG_STORE_VERSION = 3;

export interface RagState {
  projects: Record<string, RagProject>;
  projectIds: string[];
  activeProjectId: string | null;

  /**
   * Per-project summary of the most recent indexing run (diff counts and
   * skipped-file breakdown from the `rag-index-complete` payload).
   * Transient — excluded from `partialize` because it describes a specific
   * run, not durable project state.
   */
  indexSummaries: Record<string, IndexSummary>;

  /**
   * Latest indexing-progress payload per project, fed by the one global
   * `rag-index-progress` listener. Transient — excluded from `partialize`
   * because it describes the current/last run, not durable project state.
   */
  indexProgress: Record<string, IndexProgress>;

  // Actions
  setProjects: (projects: RagProject[]) => void;
  addProject: (project: RagProject) => void;
  removeProject: (projectId: string) => void;
  updateProject: (projectId: string, updates: Partial<RagProject>) => void;
  setActiveProjectId: (id: string | null) => void;
  setIndexProgress: (projectId: string, progress: IndexProgress | null) => void;
  setIndexSummary: (projectId: string, summary: IndexSummary) => void;
  /** Resync projectIds from project keys — guards against partialize desync. */
  normalize: () => void;
  reset: () => void;
}

const initialState = {
  projects: {} as Record<string, RagProject>,
  projectIds: [] as string[],
  activeProjectId: null as string | null,
  indexSummaries: {} as Record<string, IndexSummary>,
  indexProgress: {} as Record<string, IndexProgress>,
};

export const useRagStore = createWithEqualityFn<RagState>()(
  persist(
    (set) => ({
      ...initialState,

      setProjects: (projects: RagProject[]) =>
        set((_state: RagState) => {
          const projectsMap: Record<string, RagProject> = {};
          const ids: string[] = [];
          for (const p of projects) {
            projectsMap[p.id] = p;
            ids.push(p.id);
          }
          return { projects: projectsMap, projectIds: ids };
        }),

      addProject: (project: RagProject) =>
        set((state: RagState) => ({
          projects: { ...state.projects, [project.id]: project },
          projectIds: [...state.projectIds, project.id],
        })),

      removeProject: (projectId: string) =>
        set((state: RagState) => {
          const { [projectId]: _, ...rest } = state.projects;
          const { [projectId]: _summary, ...restSummaries } = state.indexSummaries;
          const { [projectId]: _progress, ...restProgress } = state.indexProgress;
          return {
            projects: rest,
            projectIds: state.projectIds.filter((id: string) => id !== projectId),
            activeProjectId: state.activeProjectId === projectId ? null : state.activeProjectId,
            indexSummaries: restSummaries,
            indexProgress: restProgress,
          };
        }),

      updateProject: (projectId: string, updates: Partial<RagProject>) =>
        set((state: RagState) => {
          const existing = state.projects[projectId];
          if (!existing) return state;
          return {
            projects: {
              ...state.projects,
              [projectId]: {
                ...existing,
                ...updates,
                // Preserve retry state unless explicitly updated
                retryAttempts: updates.retryAttempts ?? existing.retryAttempts,
                lastError: updates.lastError ?? existing.lastError,
              },
            },
          };
        }),

      setActiveProjectId: (id: string | null) => set({ activeProjectId: id }),

      setIndexProgress: (projectId: string, progress: IndexProgress | null) =>
        set((state: RagState) => {
          const existing = state.projects[projectId];
          if (!existing) return state;

          const { status, retryAttempts, lastError } = deriveProjectStatus(progress, existing);
          const { [projectId]: _progress, ...remainingProgress } = state.indexProgress;

          return {
            projects: {
              ...state.projects,
              [projectId]: {
                ...existing,
                status,
                retryAttempts,
                lastError,
              },
            },
            indexProgress:
              progress === null
                ? remainingProgress
                : { ...state.indexProgress, [projectId]: progress },
          };
        }),

      setIndexSummary: (projectId: string, summary: IndexSummary) =>
        set((state: RagState) => ({
          indexSummaries: { ...state.indexSummaries, [projectId]: summary },
        })),

      normalize: () =>
        set((state: RagState) => {
          const validIds = state.projectIds.filter((id) => id in state.projects);
          if (validIds.length !== state.projectIds.length) {
            return { projectIds: validIds };
          }
          return state;
        }),

      reset: () => set(initialState),
    }),
    {
      name: 'rag-state',
      storage: createJSONStorage(() =>
        createTauriStorage('rag-state.json', RAG_STORE_VERSION, ragMigrations)
      ),
      version: RAG_STORE_VERSION,
      migrate: (_persistedState: unknown, _version: number) => {
        // Migrations are handled by createTauriStorage (canonical path).
        // This is a safety-net validation pass only.
        try {
          const validated = validateRag(_persistedState);
          return validated;
        } catch (err) {
          logger.error('RAG persist-migrate validation failed', { error: String(err) });
          return _persistedState;
        }
      },
      skipHydration: true,
      // Only persist these fields — indexing progress and per-run summaries are ephemeral
      partialize: (state: RagState) => ({
        projects: state.projects,
        projectIds: state.projectIds,
        activeProjectId: state.activeProjectId,
      }),
      onRehydrateStorage: () => {
        return (_state, error) => {
          if (error) {
            logger.error('RAG store rehydration failed:', { error: String(error) });
          }
          useUIStore.getState().onStoreRehydrated();
        };
      },
    }
  ),
  shallow
);

// Export selector hooks for RAG store
export const useRagProjects = () => useRagStore((state) => state.projects);
export const useRagProjectIds = () => useRagStore((state) => state.projectIds);
export const useSetRagProjects = () => useRagStore((state) => state.setProjects);
export const useAddRagProject = () => useRagStore((state) => state.addProject);
export const useRemoveRagProject = () => useRagStore((state) => state.removeProject);
export const useUpdateRagProject = () => useRagStore((state) => state.updateProject);
export const useActiveRagProjectId = () => useRagStore((state) => state.activeProjectId);
export const useSetActiveRagProjectId = () => useRagStore((state) => state.setActiveProjectId);
export const useActiveRagProject = () => {
  const activeProjectId = useRagStore((state) => state.activeProjectId);
  const projects = useRagStore((state) => state.projects);
  return activeProjectId ? projects[activeProjectId] : null;
};
export const useSetRagIndexProgress = () => useRagStore((state) => state.setIndexProgress);
export const useRagIndexProgress = (projectId: string) =>
  useRagStore((state) => state.indexProgress[projectId] ?? null);
export const useRagIndexSummaries = () => useRagStore((state) => state.indexSummaries);
export const useSetRagIndexSummary = () => useRagStore((state) => state.setIndexSummary);
