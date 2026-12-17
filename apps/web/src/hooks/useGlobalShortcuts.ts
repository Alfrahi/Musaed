'use client';

import { useEffect } from 'react';
import { useConversationActions } from '@/features/conversation';
import { abortActiveStream } from '@/store/coordination';
import { useOpenModal, useCloseModal } from '@/store/hooks';
import { selectIsAnyModalOpen, useUIStore, useSetShowAddProject } from '@/store/ui-store';
import { useConversationStore } from '@/store/conversation-store';
import { useStreamingStore } from '@/store/streaming-store';
import { useSettingsStore } from '@/store/settings-store';

/**
 * Hook to register global keyboard shortcuts for primary application actions.
 *
 * Actions:
 * - Cmd/Ctrl + N: New Chat (when chats tab is active) or New Project (when projects tab is active)
 * - Cmd/Ctrl + B: Toggle sidebar (collapse/expand)
 * - Cmd/Ctrl + ,: Settings
 * - Cmd/Ctrl + L: Model Library
 * - Cmd/Ctrl + /: Keyboard shortcuts cheatsheet
 * - Cmd/Ctrl + K: Command palette
 * - Cmd/Ctrl + F: Search
 * - Escape: if any modal is open, close it; otherwise, if the active
 *   conversation is streaming, stop the stream. The two branches are mutually
 *   exclusive so Escape never double-fires (Escape-to-stop contract).
 */
export function useGlobalShortcuts() {
  const { createNewConversation } = useConversationActions();
  const openModal = useOpenModal();
  const closeModal = useCloseModal();
  const setShowAddProject = useSetShowAddProject();

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'n') {
        e.preventDefault();
        const { sidebarTab } = useUIStore.getState();
        if (sidebarTab === 'projects') {
          setShowAddProject(true);
        } else {
          createNewConversation();
        }
      }

      if ((e.ctrlKey || e.metaKey) && e.key === 'b') {
        e.preventDefault();
        // Toggle the sidebar's collapsed state. Read the latest store
        // snapshot directly (matches the Escape→stopStream fresh-state read
        // pattern used elsewhere in this hook).
        const { globalSettings, setGlobalSettings } = useSettingsStore.getState();
        setGlobalSettings({
          ...globalSettings,
          sidebarCollapsed: !globalSettings.sidebarCollapsed,
        });
      }

      if ((e.ctrlKey || e.metaKey) && e.key === ',') {
        e.preventDefault();
        openModal('settings');
      }

      if ((e.ctrlKey || e.metaKey) && e.key === 'l') {
        e.preventDefault();
        openModal('library');
      }

      if ((e.ctrlKey || e.metaKey) && e.key === '/') {
        e.preventDefault();
        openModal('cheatsheet');
      }

      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        openModal('commandPalette');
      }

      if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
        e.preventDefault();
        openModal('search');
      }

      if (e.key === 'Escape') {
        // Modal-first routing: read state straight from the store so Escape
        // routing stays current without re-running this effect on every toggle.
        const anyModalOpen = selectIsAnyModalOpen(useUIStore.getState());
        if (anyModalOpen) {
          closeModal();
          return;
        }

        // No modal is intercepting Escape — route to the streaming stop
        // contract. Read the active conversation + streaming state directly
        // from the stores to avoid stale closure captures. The registry check
        // is deliberate even though the abort helper re-checks it: it keeps
        // the stop path entered only for a registered stream (the Escape
        // no-op contract is pinned at this call site by tests).
        const conversationId = useConversationStore.getState().currentConversationId;
        if (!conversationId) return;
        if (!(conversationId in useStreamingStore.getState().activeStreams)) return;
        abortActiveStream(conversationId);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [createNewConversation, openModal, closeModal, setShowAddProject]);
}
