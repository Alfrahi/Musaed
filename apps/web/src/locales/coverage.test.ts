import { describe, it, expect } from 'vitest';
import en from '../../locales/en.json';
import ar from '../../locales/ar.json';

describe('Locale JSON validity', () => {
  it('English locale should be a non-empty object', () => {
    expect(typeof en).toBe('object');
    expect(Object.keys(en).length).toBeGreaterThan(0);
  });

  it('Arabic locale should be a non-empty object', () => {
    expect(typeof ar).toBe('object');
    expect(Object.keys(ar).length).toBeGreaterThan(0);
  });
});

/**
 * Extracts the ICU simple-argument names of a message with an innermost-brace
 * walk (`{name}` and `{name, type, …}` both reduce to `name`). Used to pin the
 * interpolation shape of locale strings whose Arabic translations previously
 * drifted from the English placeholders.
 */
function placeholderNames(message: string): string[] {
  let work = message;
  const names = new Set<string>();
  while (work.includes('{')) {
    const matches = [...work.matchAll(/\{([^{}]*)\}/g)];
    if (matches.length === 0) break;
    for (const match of matches) {
      const name = match[1].split(',')[0].trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) names.add(name);
    }
    work = work.replace(/\{[^{}]*\}/g, ' ');
  }
  return [...names].sort();
}

function localeLeaf(dict: Record<string, unknown>, key: string): string {
  const value = key
    .split('.')
    .reduce<unknown>(
      (acc, part) =>
        acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[part] : undefined,
      dict
    );
  expect(value, `locale leaf "${key}" must be a string`).toEqual(expect.any(String));
  return value as string;
}

describe('Interpolation placeholder parity', () => {
  // Every key here is pinned so dropping a placeholder from either locale
  // fails the suite instead of silently losing the value at render time.
  const pinnedKeys: Array<{ key: string; placeholders: string[] }> = [
    { key: 'chat.welcome', placeholders: ['appName'] },
    { key: 'chat.tokenContext.nearlyFull', placeholders: ['context', 'used'] },
    { key: 'rag.lineRange', placeholders: ['end', 'start'] },
  ];

  for (const { key, placeholders } of pinnedKeys) {
    it(`resolves every placeholder of "${key}" in both locales`, () => {
      expect(placeholderNames(localeLeaf(en, key))).toEqual(placeholders);
      expect(placeholderNames(localeLeaf(ar, key))).toEqual(placeholders);
    });
  }
});
