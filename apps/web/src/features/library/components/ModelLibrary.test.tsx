import { render, screen } from '@testing-library/react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import ModelLibrary from './ModelLibrary';
import { useModelStore } from '@/store/model-store';
import { useSettingsStore } from '@/store/settings-store';
import { useUIStore } from '@/store/ui-store';
import { DEFAULT_SETTINGS } from '@musaed/contracts';

// react-virtuoso depends on layout measurement that jsdom does not implement;
// render the virtualized items directly so the card content is testable.
vi.mock('react-virtuoso', () => ({
  Virtuoso: ({ data, itemContent }: any) => (
    <div>
      {data.map((item: any, i: number) => (
        <div key={item.name ?? i}>{itemContent(i, item)}</div>
      ))}
    </div>
  ),
  VirtuosoGrid: ({ data, itemContent }: any) => (
    <div>
      {data.map((item: any, i: number) => (
        <div key={item.name ?? i}>{itemContent(i, item)}</div>
      ))}
    </div>
  ),
}));

const FEATURED_MODEL = 'deepseek-r1:1.5b';

const setLanguage = (language: 'en' | 'ar') =>
  useSettingsStore.setState({ globalSettings: { ...DEFAULT_SETTINGS, language } });

describe('ModelLibrary pull status display', () => {
  beforeEach(() => {
    useModelStore.setState({ models: [], pullStatus: {}, fetchError: null });
    useUIStore.setState({ isOllamaConnected: true });
  });

  it('shows the completed pull state in Arabic when the raw status reports success', () => {
    setLanguage('ar');
    useModelStore.setState({
      pullStatus: {
        [FEATURED_MODEL]: { status: 'success', progress: 100, completed: 100, total: 100 },
      },
    });

    render(<ModelLibrary isOpen onClose={() => {}} />);

    expect(screen.getByText('اكتمل التنزيل بنجاح!')).toBeInTheDocument();
    expect(document.querySelector('.animate-spin')).toBeNull();
    expect(screen.queryByLabelText('إلغاء التنزيل')).toBeNull();
  });

  it('shows the completed pull state in English when the raw status reports success', () => {
    setLanguage('en');
    useModelStore.setState({
      pullStatus: {
        [FEATURED_MODEL]: { status: 'success', progress: 100, completed: 100, total: 100 },
      },
    });

    render(<ModelLibrary isOpen onClose={() => {}} />);

    expect(screen.getByText('Success!')).toBeInTheDocument();
    expect(document.querySelector('.animate-spin')).toBeNull();
    expect(screen.queryByLabelText('Cancel')).toBeNull();
  });

  it('keeps the running pull state with its cancel control while the status is not success', () => {
    setLanguage('ar');
    useModelStore.setState({
      pullStatus: {
        [FEATURED_MODEL]: { status: 'downloading', progress: 40, completed: 400, total: 1000 },
      },
    });

    render(<ModelLibrary isOpen onClose={() => {}} />);

    expect(screen.getByText('جاري التحميل...')).toBeInTheDocument();
    expect(screen.getByLabelText('إلغاء التنزيل')).toBeInTheDocument();
  });
});
