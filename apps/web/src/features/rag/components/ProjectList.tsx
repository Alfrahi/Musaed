'use client';

import { Plus } from 'lucide-react';
import { Virtuoso } from 'react-virtuoso';
import { useRagProjects as useRagProjectsHook } from '@/features/rag/hooks/useRagProjects';
import { useRagIndexing } from '@/features/rag/hooks/useRagIndexing';
import { useActiveRagProjectId, useSetActiveRagProjectId } from '@/store/rag-store';
import { useSettingsStore } from '@/store';
import { dialogApi } from '@/lib/ipc';
import ProjectCard from './ProjectCard';
import { AddProjectDialog } from './AddProjectDialog';
import { useState, useEffect } from 'react';
import { useTranslation } from '@/lib/i18n';
import { logger } from '@/lib/logger';
import { Button } from '@/components/ui/button';

export const ProjectList = ({ hideHeaderAction = false }: { hideHeaderAction?: boolean }) => {
  const { projects, projectIds, removeProjectById } = useRagProjectsHook();
  const { startIndexing, abortIndexing, retryIndexing, startIndexEventListeners } =
    useRagIndexing();
  const activeProjectId = useActiveRagProjectId();
  const setActiveProjectId = useSetActiveRagProjectId();
  const language = useSettingsStore((s) => s.globalSettings.language);
  const { t } = useTranslation(language);
  const [showAddDialog, setShowAddDialog] = useState(false);

  // Start event listeners for indexing progress
  useEffect(() => {
    const cleanup = startIndexEventListeners();
    return cleanup;
  }, [startIndexEventListeners]);

  // These calls return as soon as the backend accepts the run; every
  // terminal outcome arrives through the index events. A rejection here is
  // a local failure (validation, transport) — logged, never unhandled.
  const handleIndex = (projectId: string) => {
    startIndexing(projectId).catch((err: unknown) => {
      logger.error('Failed to start indexing:', { error: String(err) });
    });
  };

  const handleReindex = (projectId: string) => {
    startIndexing(projectId, true).catch((err: unknown) => {
      logger.error('Failed to start reindexing:', { error: String(err) });
    });
  };

  const handleRetry = (projectId: string) => {
    retryIndexing(projectId).catch((err: unknown) => {
      logger.error('Failed to retry indexing:', { error: String(err) });
    });
  };

  const handleRemove = async (projectId: string) => {
    const confirmed = await dialogApi.ask(
      t('rag.removeProject'),
      t('rag.removeConfirm'),
      'warning'
    );
    if (!confirmed) return;
    await removeProjectById(projectId);
    if (activeProjectId === projectId) {
      setActiveProjectId(null);
    }
  };

  return (
    <div className="flex h-full flex-col">
      {!hideHeaderAction && (
        <div className="flex shrink-0 items-center justify-between px-2 py-1">
          <span className="text-muted-foreground text-caption font-medium tracking-wider uppercase">
            {t('rag.title')}
          </span>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setShowAddDialog(true)}
            className="text-muted-foreground hover:text-foreground h-auto w-auto rounded p-1"
            title={t('rag.addProject')}
          >
            <Plus className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}

      {projectIds.length === 0 ? (
        <p className="text-muted-foreground text-caption px-2 italic">{t('rag.noProjects')}</p>
      ) : (
        <div className="min-h-0 flex-1">
          <Virtuoso
            style={{ height: '100%' }}
            data={projectIds}
            itemContent={(index, id) => {
              const project = projects[id];
              if (!project) return null;
              return (
                <ProjectCard
                  key={id}
                  project={project}
                  isActive={activeProjectId === id}
                  onSelect={() => setActiveProjectId(activeProjectId === id ? null : id)}
                  onIndex={() => handleIndex(id)}
                  onReindex={() => handleReindex(id)}
                  onRetry={() => handleRetry(id)}
                  onAbort={() =>
                    abortIndexing(id).catch((err: unknown) => {
                      logger.error('Failed to abort indexing:', { error: String(err) });
                    })
                  }
                  onRemove={() => handleRemove(id)}
                />
              );
            }}
            overscan={20}
          />
        </div>
      )}

      {showAddDialog && (
        <AddProjectDialog
          onClose={() => setShowAddDialog(false)}
          onAdded={() => setShowAddDialog(false)}
        />
      )}
    </div>
  );
};
