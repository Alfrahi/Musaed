'use client';

import { useState } from 'react';
import { FolderOpen, Plus, X } from 'lucide-react';
import { useActiveRagProject, useSetActiveRagProjectId } from '@/store/rag-store';
import { useSetSidebarTab, useSettingsStore, useSetGlobalSettings } from '@/store';
import { useTranslation } from '@/lib/i18n';
import { RagExplorer } from './RagExplorer';
import ModalLayout from '@/components/ui/ModalLayout';
import { Button } from '@/components/ui/button';

/**
 * RAG context indicator that lives in the chat compose surface.
 *
 * Owned by the `rag` feature. The `conversation` feature imports it through
 * the rag barrel (`@/features/rag`) — conversation already declares `rag` as
 * a dependency in its manifest.
 *
 * Two states:
 *
 *  - inactive: a "Add RAG Project" pill button that routes the user to the
 *    sidebar Projects tab via the shared `useSetSidebarTab` action.
 *  - active: a project-name button that opens `RagExplorer` in a
 *    `ModalLayout`, plus a deactivate (X) affordance.
 */
export const RagContextBadge = () => {
  const activeProject = useActiveRagProject();
  const setActiveProjectId = useSetActiveRagProjectId();
  const setSidebarTab = useSetSidebarTab();
  const setGlobalSettings = useSetGlobalSettings();
  const language = useSettingsStore((s) => s.globalSettings.language);
  const { t } = useTranslation(language);
  const [isExplorerOpen, setIsExplorerOpen] = useState(false);

  const handleAddProject = () => {
    setSidebarTab('projects');
    const { globalSettings } = useSettingsStore.getState();
    setGlobalSettings({ ...globalSettings, sidebarCollapsed: false });
  };

  if (!activeProject) {
    return (
      <Button
        variant="ghost"
        size="sm"
        onClick={handleAddProject}
        className="text-muted-foreground hover:text-foreground text-caption h-auto gap-1 rounded-md px-2 py-0.5"
        aria-label={t('rag.addProject')}
      >
        <Plus className="h-3 w-3" />
        <span>{t('rag.addProject')}</span>
      </Button>
    );
  }

  const titleId = 'rag-explorer-title';
  return (
    <>
      <div className="bg-accent/50 text-caption inline-flex items-center gap-1 rounded-md px-2 py-0.5">
        <FolderOpen className="text-muted-foreground h-3 w-3" />
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setIsExplorerOpen(true)}
          className="text-muted-foreground hover:text-foreground h-auto truncate p-0 font-medium"
          title={t('rag.title')}
        >
          {activeProject.name}
        </Button>
        <Button
          variant="ghost"
          size="icon"
          onClick={() => setActiveProjectId(null)}
          className="text-muted-foreground hover:bg-accent hover:text-foreground h-auto min-h-6 w-auto min-w-6 rounded p-1"
          aria-label={t('rag.deactivateRag')}
          title={t('rag.deactivateRag')}
        >
          <X className="h-3 w-3" />
        </Button>
      </div>

      {isExplorerOpen && (
        <ModalLayout
          isOpen={isExplorerOpen}
          onClose={() => setIsExplorerOpen(false)}
          titleId={titleId}
          maxWidth="max-w-4xl"
          className="h-[80vh]"
        >
          <div className="flex h-full flex-col">
            <div className="border-sidebar-border flex shrink-0 items-center justify-between border-be px-4 py-3">
              <h2 id={titleId} className="text-heading font-medium">
                {activeProject.name}
              </h2>
              <Button
                variant="ghost"
                size="icon"
                className="hover:bg-accent rounded-md"
                onClick={() => setIsExplorerOpen(false)}
                aria-label={t('a11y.closeModal')}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
            <div className="flex-1 overflow-hidden">
              <RagExplorer projectId={activeProject.id} />
            </div>
          </div>
        </ModalLayout>
      )}
    </>
  );
};
