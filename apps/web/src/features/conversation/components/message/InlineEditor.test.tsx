import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { InlineEditor } from './InlineEditor';

const t = (key: string) => key;

afterEach(() => {
  cleanup();
});

describe('InlineEditor', () => {
  it('Escape cancels the edit without saving', () => {
    const onSave = vi.fn();
    const onCancel = vi.fn();
    render(<InlineEditor initialContent="draft text" onSave={onSave} onCancel={onCancel} t={t} />);

    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('Escape consumed by the editor does not reach document or window listeners', () => {
    const documentListener = vi.fn();
    const windowListener = vi.fn();
    document.addEventListener('keydown', documentListener);
    window.addEventListener('keydown', windowListener);
    try {
      render(
        <InlineEditor initialContent="draft text" onSave={vi.fn()} onCancel={vi.fn()} t={t} />
      );

      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });

      // The cancel consumes the keypress; lower layers (modal close, global
      // stream stop) must not observe the same press.
      expect(documentListener).not.toHaveBeenCalled();
      expect(windowListener).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', documentListener);
      window.removeEventListener('keydown', windowListener);
    }
  });

  it('Cmd/Ctrl+Enter saves the trimmed draft', () => {
    const onSave = vi.fn();
    const onCancel = vi.fn();
    render(
      <InlineEditor initialContent="  draft text  " onSave={onSave} onCancel={onCancel} t={t} />
    );

    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', ctrlKey: true });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith('draft text');
    expect(onCancel).not.toHaveBeenCalled();
  });
});
