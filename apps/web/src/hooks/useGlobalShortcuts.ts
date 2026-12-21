'use client';

import { useEffect } from 'react';
import { useConversationActions } from '@/features/conversation';
import { abortActiveStream } from '@/store/coordination';
import { useOpenModal, useCloseModal } from '@/store/hooks';
import { hasOpenModalLayers } from '@/components/ui/modalLayers';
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
 * - Escape: follows the app-wide arbitration contract — the topmost open
 *   modal layer consumes the keypress in its own handler (closing only
 *   itself and stopping propagation). This global handler therefore acts
 *   only on an Escape no modal layer consumed: it closes the ui-store modal
 *   if one is still flagged open, or stops the active conversation's stream
 *   when no modal layer is open anywhere. The branches are mutually
 *   exclusive so Escape never closes a modal and stops a stream at once
 *   (Escape-to-stop contract).
 */
export function useGlobalShortcuts() {
  const { createNewConversation } = useConversationActions();
  const openModal = useOpenModal();
  const closeModal = useCloseModal();
  const setShowAddProject = useSetShowAddProject();

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // OS key-repeat must not retrigger these single-shot actions.
      if (e.repeat) return;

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
        // Arbitration guard (defense in depth): a lower layer that consumed
        // this keypress — a modal, the inline editor, a combobox — marked it
        // with preventDefault; never act on a keypress someone else consumed.
        if (e.defaultPrevented) return;

        // Any open modal layer — including local-state modals the ui-store
        // cannot see — owns Escape. In the normal flow the topmost layer's
        // own handler consumed the keypress and stopped propagation, so
        // reaching this point means the keypress bypassed the modal's
        // document listener (e.g. a dispatch straight to window); either
        // way, an open modal layer must never also stop the stream.
        if (hasOpenModalLayers()) return;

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
