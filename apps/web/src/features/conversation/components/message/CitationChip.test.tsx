import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { CitationChip } from './CitationChip';
import type { SourceReference } from './types';
import { translate } from '@/lib/i18n';
import type { Language } from '@musaed/contracts';

const source: SourceReference = {
  filePath: 'src/app.ts',
  startLine: 12,
  endLine: 30,
  language: 'typescript',
};

/** Real translator bound to a language — exercises the actual locale files,
 *  matching how the chip receives its `t` prop in production. */
const tFor =
  (lang: Language) =>
  (key: string, values?: Record<string, string | number | boolean>): string =>
    translate(key, lang, values);

describe('CitationChip', () => {
  it('renders the visible line-range label in English', () => {
    render(<CitationChip source={source} onOpen={() => {}} t={tFor('en')} />);
    expect(screen.getByText('(lines 12–30)')).toBeInTheDocument();
    expect(
      screen.getByRole('button', {
        name: 'Open src/app.ts (lines 12–30) in the file browser',
      })
    ).toBeInTheDocument();
  });

  it('renders the translated line-range label in Arabic', () => {
    render(<CitationChip source={source} onOpen={() => {}} t={tFor('ar')} />);
    expect(screen.getByText('(الأسطر 12–30)')).toBeInTheDocument();
    // The label must be localized — the untranslated English form must not
    // survive in the Arabic UI.
    expect(screen.queryByText('(lines 12–30)')).not.toBeInTheDocument();
  });

  it('keeps the visible label consistent with the translated accessible name in Arabic', () => {
    render(<CitationChip source={source} onOpen={() => {}} t={tFor('ar')} />);
    expect(
      screen.getByRole('button', {
        name: 'فتح src/app.ts (الأسطر 12–30) في متصفح الملفات',
      })
    ).toBeInTheDocument();
    // The line range shown inside the accessible name is the same one the
    // user sees in the visible span — the two cannot drift apart.
    const button = screen.getByRole('button');
    const accessibleName = button.getAttribute('aria-label') ?? '';
    const visibleRange = screen.getByText('(الأسطر 12–30)').textContent ?? '';
    expect(accessibleName).toContain(visibleRange);
    // The accessible name is exposed both as the aria-label and the tooltip.
    expect(button).toHaveAttribute('title', accessibleName);
  });
});
