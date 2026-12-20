import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { clearMocks } from '@tauri-apps/api/mocks';
import ProjectCard from './ProjectCard';
import { useSettingsStore } from '@/store/settings-store';
import { useRagStore } from '@/store/rag-store';
import type { RagProject, IndexProgress } from '@musaed/contracts';
import type * as IpcModule from '@/lib/ipc';

// Import the IPC module unchanged so `checkIsTauri` (used by zustand persist
// during `setState` on rag-store) keeps the dev-fallback path working under
// jsdom. The card itself no longer registers progress listeners: progress
// comes from the rag store's single global listener.
vi.mock('@/lib/ipc', async (importOriginal) => {
  const actual = await importOriginal<typeof IpcModule>();
  return actual;
});

// Keep the heavy `RagExplorer` / `ProjectSettings` mounts out of this test —
// we only need to assert that opening the modal renders the labelled dialog,
// not the inner explorer contents. Mocking them to diagnosable placeholders
// also avoids mounting `useRagProjects`/`useRagFileBrowser` real IPC. The
// mock paths match ProductionCard's direct sibling imports (`./RagExplorer`,
// `./ProjectSettings`) — not the feature barrel — because ProjectCard
// imported them as siblings to avoid creating a barrel → ProjectList →
// ProjectCard cycle (dep-cruiser `no-circular`).
vi.mock('./RagExplorer', () => ({
  RagExplorer: ({ projectId }: { projectId?: string }) => (
    <div data-testid="rag-explorer-stub" data-project-id={projectId}>
      RagExplorer
    </div>
  ),
}));
vi.mock('./ProjectSettings', () => ({
  ProjectSettings: ({ projectId }: { projectId: string }) => (
    <div data-testid="project-settings-stub" data-project-id={projectId}>
      ProjectSettings
    </div>
  ),
}));

const mockProject = (overrides: Partial<RagProject> = {}): RagProject => ({
  id: 'proj-1',
  name: 'Test Project',
  path: '/test/path',
  embeddingModel: 'nomic-embed-text',
  ignorePatterns: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  indexedAt: null,
  fileCount: 0,
  chunkCount: 0,
  totalBytes: 0,
  status: 'ready',
  retryAttempts: 0,
  lastError: null,
  ...overrides,
});

vi.mock('@/lib/i18n', async () => {
  const actual = await vi.importActual('@/lib/i18n');
  return {
    ...(actual as object),
    useTranslation: () => ({
      t: (key: string, values?: Record<string, string | number | boolean>) => {
        if (values && key === 'a11y.browseFiles') return `browse ${values.name}`;
        if (values && key === 'a11y.projectSettings') return `settings ${values.name}`;
        return key;
      },
      formatNumber: (num: number) => num.toString(),
      formatDate: (date: number | Date) => String(date),
      isRtl: false,
      formatFileSize: (bytes: number) => `${bytes} B`,
    }),
  };
});

const baseProps = {
  isActive: false,
  onSelect: vi.fn(),
  onIndex: vi.fn(),
  onReindex: vi.fn(),
  onAbort: vi.fn(),
  onRemove: vi.fn(),
};

describe('ProjectCard', () => {
  beforeEach(() => {
    clearMocks();
    useSettingsStore.setState({
      globalSettings: {
        temperature: 0.7,
        topK: 40,
        topP: 0.9,
        numPredict: 2048,
        numCtx: 4096,
        stop: [],
        systemPrompt: '',
        ollamaUrl: 'http://localhost:11434',
        language: 'en',
        theme: 'light',
        hasDetectedLanguage: false,
        enterToSend: true,
        chatRetentionDays: 0,
        enableLatex: false,
        enableMermaid: true,
        density: 1.0,
        sidebarWidth: 260,
        sidebarCollapsed: false,
        closeToTray: true,
        showTokenIndicator: true,
      },
    });
    useRagStore.setState({
      projects: { 'proj-1': mockProject() },
      projectIds: ['proj-1'],
      activeProjectId: null,
      indexProgress: {},
    });
  });

  describe('ready project', () => {
    it('renders Browse Files + Settings buttons only when status is ready', () => {
      render(<ProjectCard project={mockProject()} {...baseProps} />);
      expect(screen.getByRole('button', { name: 'browse Test Project' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'settings Test Project' })).toBeInTheDocument();
    });

    it('does not render Browse Files / Settings buttons when status is idle', () => {
      render(<ProjectCard project={mockProject({ status: 'idle' })} {...baseProps} />);
      expect(screen.queryByRole('button', { name: 'browse Test Project' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'settings Test Project' })).toBeNull();
    });

    it('does not render Browse Files / Settings buttons while indexing', () => {
      render(<ProjectCard project={mockProject({ status: 'indexing' })} {...baseProps} />);
      expect(screen.queryByRole('button', { name: 'browse Test Project' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'settings Test Project' })).toBeNull();
    });
  });

  describe('Browse Files modal', () => {
    it('opens RagExplorer in a dialog when the Browse Files button is clicked', () => {
      render(<ProjectCard project={mockProject()} {...baseProps} />);
      const browseButton = screen.getByRole('button', { name: 'browse Test Project' });
      // Stop the click from bubbling to the card row (which would call onSelect).
      fireEvent.click(browseButton);

      const dialog = screen.getByRole('dialog', { hidden: true });
      expect(dialog).toBeInTheDocument();
      expect(screen.getByTestId('rag-explorer-stub')).toBeInTheDocument();
    });

    it('closes the dialog on Escape', () => {
      render(<ProjectCard project={mockProject()} {...baseProps} />);
      fireEvent.click(screen.getByRole('button', { name: 'browse Test Project' }));
      expect(screen.getByRole('dialog', { hidden: true })).toBeInTheDocument();

      // ModalLayout listens for Escape at the document level.
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();
    });
  });

  describe('Settings modal', () => {
    it('opens ProjectSettings in a dialog when the Settings button is clicked', () => {
      render(<ProjectCard project={mockProject()} {...baseProps} />);
      fireEvent.click(screen.getByRole('button', { name: 'settings Test Project' }));
      const dialog = screen.getByRole('dialog', { hidden: true });
      expect(dialog).toBeInTheDocument();
      expect(screen.getByTestId('project-settings-stub')).toBeInTheDocument();
    });

    it('binds settings to the card project, not the sidebar-selected project', () => {
      useRagStore.setState({ activeProjectId: 'other-project' });
      render(<ProjectCard project={mockProject()} {...baseProps} />);

      fireEvent.click(screen.getByRole('button', { name: 'settings Test Project' }));

      expect(screen.getByTestId('project-settings-stub')).toHaveAttribute(
        'data-project-id',
        'proj-1'
      );
    });

    it('binds the explorer to the card project, not the sidebar-selected project', () => {
      useRagStore.setState({ activeProjectId: 'other-project' });
      render(<ProjectCard project={mockProject()} {...baseProps} />);

      fireEvent.click(screen.getByRole('button', { name: 'browse Test Project' }));

      expect(screen.getByTestId('rag-explorer-stub')).toHaveAttribute('data-project-id', 'proj-1');
    });
  });

  describe('card row selection', () => {
    it('selects the project when the row header is clicked (not when action buttons are clicked)', () => {
      const onSelect = vi.fn();
      render(<ProjectCard project={mockProject()} {...baseProps} onSelect={onSelect} />);
      // Click on the row body (not an action button) — find the body by the
      // project name's parent row.
      fireEvent.click(screen.getByText('Test Project'));
      expect(onSelect).toHaveBeenCalled();
    });

    it('does not call onSelect when an action button is clicked (stopPropagation)', () => {
      const onSelect = vi.fn();
      render(<ProjectCard project={mockProject()} {...baseProps} onSelect={onSelect} />);
      fireEvent.click(screen.getByRole('button', { name: 'browse Test Project' }));
      expect(onSelect).not.toHaveBeenCalled();
    });
  });

  describe('active-state toggle icon', () => {
    it('renders a Check icon with deselect aria-label when project is active', () => {
      render(<ProjectCard project={mockProject()} {...baseProps} isActive />);
      const deselectButton = screen.getByRole('button', { name: 'a11y.deselectProject' });
      expect(deselectButton).toBeInTheDocument();
    });

    it('does not render the deselect button when project is not active', () => {
      render(<ProjectCard project={mockProject()} {...baseProps} isActive={false} />);
      expect(screen.queryByRole('button', { name: 'a11y.deselectProject' })).toBeNull();
    });

    it('calls onSelect when the deselect Check button is clicked', () => {
      const onSelect = vi.fn();
      render(<ProjectCard project={mockProject()} {...baseProps} isActive onSelect={onSelect} />);
      fireEvent.click(screen.getByRole('button', { name: 'a11y.deselectProject' }));
      expect(onSelect).toHaveBeenCalled();
    });
  });

  describe('remove button', () => {
    it('renders with aria-label a11y.removeProject', () => {
      render(<ProjectCard project={mockProject()} {...baseProps} />);
      expect(screen.getByRole('button', { name: 'a11y.removeProject' })).toBeInTheDocument();
    });

    it('calls onRemove when clicked', () => {
      const onRemove = vi.fn();
      render(<ProjectCard project={mockProject()} {...baseProps} onRemove={onRemove} />);
      fireEvent.click(screen.getByRole('button', { name: 'a11y.removeProject' }));
      expect(onRemove).toHaveBeenCalled();
    });
  });

  describe('indexing progress', () => {
    const progress: IndexProgress = {
      projectId: 'proj-1',
      phase: 'embeddingChunks',
      current: 12,
      total: 20,
      message: 'Embedding batch 1/2',
      retryAttempt: 0,
    };

    it('renders progress fed by the shared rag-store listener', () => {
      useRagStore.setState({
        projects: { 'proj-1': mockProject({ status: 'indexing' }) },
        indexProgress: { 'proj-1': progress },
      });

      render(<ProjectCard project={mockProject({ status: 'indexing' })} {...baseProps} />);

      expect(screen.getByText(/rag.indexPhase.embeddingChunks/)).toBeInTheDocument();
      expect(screen.getByText(/12\/20/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'rag.cancel' })).toBeInTheDocument();
    });

    it('does not render progress for a terminal ready project', () => {
      useRagStore.setState({
        projects: { 'proj-1': mockProject({ status: 'ready' }) },
        indexProgress: { 'proj-1': progress },
      });

      render(<ProjectCard project={mockProject({ status: 'ready' })} {...baseProps} />);
      expect(screen.queryByText('rag.indexPhase.embeddingChunks')).toBeNull();
    });

    it('renders the cancelled progress state without cancel or retry actions', () => {
      const cancelledProgress: IndexProgress = {
        ...progress,
        phase: 'cancelled',
        message: 'Cancelled by user',
      };
      useRagStore.setState({
        projects: { 'proj-1': mockProject({ status: 'cancelled' }) },
        indexProgress: { 'proj-1': cancelledProgress },
      });

      render(<ProjectCard project={mockProject({ status: 'cancelled' })} {...baseProps} />);

      expect(screen.getByText(/rag.indexPhase.cancelled/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'rag.cancel' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'rag.retry' })).toBeNull();
      // Cancellation is neutral, not an error: indexing can be started again.
      expect(screen.getByTitle('rag.indexProject')).toBeInTheDocument();
    });

    it('renders the failed progress detail and retry affordance for a failed project', () => {
      const failedProgress: IndexProgress = {
        ...progress,
        phase: 'failed',
        current: 0,
        total: 0,
        message: 'Embedding request returned status 500',
      };
      useRagStore.setState({
        projects: {
          'proj-1': mockProject({
            status: 'error',
            retryAttempts: 1,
            lastError: failedProgress.message,
          }),
        },
        activeProjectId: 'proj-1',
        indexProgress: { 'proj-1': failedProgress },
      });

      render(<ProjectCard project={mockProject({ status: 'error' })} {...baseProps} />);

      expect(screen.getByText(/rag.indexPhase.failed/)).toBeInTheDocument();
      expect(screen.getByText('rag.retryMessages.lastError')).toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: 'rag.retry' }).length).toBeGreaterThan(0);
      expect(screen.queryByRole('button', { name: 'rag.cancel' })).toBeNull();
    });

    it('renders the retry limit message after the maximum retry attempts', () => {
      const failedProgress: IndexProgress = {
        ...progress,
        phase: 'failed',
        current: 0,
        total: 0,
        message: 'Embedding request returned status 500',
      };
      useRagStore.setState({
        projects: {
          'proj-1': mockProject({
            status: 'error',
            retryAttempts: 3,
            lastError: failedProgress.message,
          }),
        },
        activeProjectId: 'proj-1',
        indexProgress: { 'proj-1': failedProgress },
      });

      render(<ProjectCard project={mockProject({ status: 'error' })} {...baseProps} />);

      expect(screen.getByText('rag.retryMessages.maxRetriesReached')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'rag.cancel' })).toBeNull();
    });

    it('does not render non-failed progress for a project already in the error state', () => {
      useRagStore.setState({
        projects: { 'proj-1': mockProject({ status: 'error', retryAttempts: 1 }) },
        activeProjectId: 'proj-1',
        indexProgress: { 'proj-1': progress },
      });

      render(<ProjectCard project={mockProject({ status: 'error' })} {...baseProps} />);

      expect(screen.queryByText(/rag.indexPhase.embeddingChunks/)).toBeNull();
    });
  });
});
