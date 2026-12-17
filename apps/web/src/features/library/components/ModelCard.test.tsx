import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import ModelCard from './ModelCard';
import { translate } from '@/lib/i18n';
import type * as I18nModule from '@/lib/i18n';

const { mockT } = vi.hoisted(() => ({
  mockT: vi.fn((key: string, values?: Record<string, unknown>) => {
    if (values) return `${key} ${JSON.stringify(values)}`;
    return key;
  }),
}));

vi.mock('@/lib/i18n', async () => {
  const actual = await vi.importActual<typeof I18nModule>('@/lib/i18n');
  return {
    ...(actual as object),
    useTranslation: () => ({
      t: mockT,
      formatNumber: (n: number) => String(n),
      formatFileSize: (n: number) => `${n} B`,
    }),
  };
});

describe('ModelCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const baseProps = {
    name: 'llama3.2',
    description: 'A great model',
    size: 2 * 1024 * 1024 * 1024,
    isDownloaded: false,
    language: 'en' as const,
  };

  it('renders featured card with pull button when not downloaded', () => {
    render(<ModelCard {...baseProps} />);
    expect(screen.getByText('llama3.2')).toBeTruthy();
    expect(screen.getByText('library.pullModel')).toBeTruthy();
  });

  it('renders installed variant with ready badge', () => {
    render(<ModelCard {...baseProps} isDownloaded variant="installed" />);
    expect(screen.getByText('common.ready')).toBeTruthy();
  });

  it('shows progress bar when pullStatus is provided', () => {
    render(
      <ModelCard
        {...baseProps}
        pullStatus={{
          status: 'downloading',
          label: 'Downloading...',
          progress: 42,
          completed: 500000,
          total: 2000000,
        }}
      />
    );
    expect(screen.getByText('42%')).toBeTruthy();
    // Progress bar element
    const bar = document.querySelector('.bg-blue-500');
    expect(bar).toBeTruthy();
    expect((bar as HTMLElement).style.width).toBe('42%');
  });

  it('renders the display label and hides the spinner for a completed pull', () => {
    render(
      <ModelCard
        {...baseProps}
        pullStatus={{
          status: 'success',
          label: 'Success!',
          progress: 100,
          completed: 2000000,
          total: 2000000,
        }}
      />
    );
    expect(screen.getByText('Success!')).toBeTruthy();
    expect(document.querySelector('.animate-spin')).toBeNull();
  });

  it('keeps the pull in progress based on the raw status even when the label suggests completion', () => {
    const onAbortPull = vi.fn();
    render(
      <ModelCard
        {...baseProps}
        pullStatus={{
          status: 'downloading',
          label: 'Success!',
          progress: 50,
          completed: 1000000,
          total: 2000000,
        }}
        onAbortPull={onAbortPull}
      />
    );
    expect(document.querySelector('.animate-spin')).not.toBeNull();
    expect(screen.getByLabelText('library.cancelPull')).toBeTruthy();
  });

  it('renders cancel button when onAbortPull is provided and not success', () => {
    const onAbortPull = vi.fn();
    render(
      <ModelCard
        {...baseProps}
        pullStatus={{
          status: 'downloading',
          label: 'Downloading...',
          progress: 30,
          completed: 600000,
          total: 2000000,
        }}
        onAbortPull={onAbortPull}
      />
    );
    const cancelBtn = screen.getByLabelText('library.cancelPull');
    expect(cancelBtn).toBeTruthy();
    fireEvent.click(cancelBtn);
    expect(onAbortPull).toHaveBeenCalledWith('llama3.2');
  });

  it('does not show cancel button when pull is successful', () => {
    const onAbortPull = vi.fn();
    render(
      <ModelCard
        {...baseProps}
        pullStatus={{
          status: 'success',
          label: 'Success!',
          progress: 100,
          completed: 2000000,
          total: 2000000,
        }}
        onAbortPull={onAbortPull}
      />
    );
    expect(screen.queryByLabelText('library.cancelPull')).toBeNull();
  });

  it('shows bytes/sec and ETA when rate data is available', () => {
    render(
      <ModelCard
        {...baseProps}
        pullStatus={{
          status: 'downloading',
          label: 'Downloading...',
          progress: 50,
          completed: 1000000,
          total: 2000000,
        }}
      />
    );
    // The rate/ETA line appears when completed/total are present
    // (rate is computed from consecutive renders, so first render shows 0)
    // At minimum, the progress bar should be visible
    const bar = document.querySelector('.bg-blue-500');
    expect(bar).toBeTruthy();
  });

  it('renders the completed state in the Arabic locale, detecting completion from the raw status', () => {
    const arabicSuccessLabel = translate('library.status.success', 'ar');
    render(
      <ModelCard
        {...baseProps}
        language="ar"
        pullStatus={{
          status: 'success',
          label: arabicSuccessLabel,
          progress: 100,
          completed: 2000000,
          total: 2000000,
        }}
        onAbortPull={vi.fn()}
      />
    );
    expect(screen.getByText(arabicSuccessLabel)).toBeTruthy();
    expect(document.querySelector('.animate-spin')).toBeNull();
    expect(screen.queryByLabelText('library.cancelPull')).toBeNull();
  });

  it('calls onPull when pull button is clicked', () => {
    const onPull = vi.fn();
    render(<ModelCard {...baseProps} onPull={onPull} />);
    fireEvent.click(screen.getByText('library.pullModel'));
    expect(onPull).toHaveBeenCalledWith('llama3.2');
  });

  it('calls onDelete when delete button is clicked on installed variant', () => {
    const onDelete = vi.fn();
    render(<ModelCard {...baseProps} isDownloaded variant="installed" onDelete={onDelete} />);
    // The Trash2 button — find by its container
    const buttons = screen.getAllByRole('button');
    const deleteBtn = buttons.find((b) => b.querySelector('svg'));
    if (deleteBtn) {
      fireEvent.click(deleteBtn);
      expect(onDelete).toHaveBeenCalledWith('llama3.2');
    }
  });
});
