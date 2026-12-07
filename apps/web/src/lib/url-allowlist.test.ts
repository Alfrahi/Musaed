import { describe, it, expect } from 'vitest';
import {
  isValidOllamaUrl,
  sanitizeOllamaUrl,
  isOpenerUrlAllowed,
  resolveAllowedHref,
} from './url-allowlist';

/**
 * URL-security policy tests.
 *
 * PARITY (audit DUP-05): the Ollama base-URL policy and the opener allowlist
 * are enforced on BOTH sides of the IPC boundary — this file for the
 * frontend pre-filter, `src-tauri/src/ollama_url.rs` and
 * `src-tauri/src/opener.rs` unit tests for the authoritative Rust checks.
 * The verdict tables below must stay synchronized with those Rust tests:
 * when adding a case here, add the mirror case there (and vice versa).
 */

describe('isValidOllamaUrl (frontend pre-filter; Rust mirror: ollama_url.rs)', () => {
  it.each([
    ['http://localhost:11434', true],
    ['http://127.0.0.1:11434', true],
    ['http://[::1]:11434', true],
    ['http://myserver.local:11434', true],
    ['http://192.168.1.5:11434', true],
    ['http://10.0.0.2:11434', true],
    ['http://172.16.0.1:11434', true],
    ['http://172.31.255.255:11434', true],
    // Rejections
    ['http://8.8.8.8:11434', false],
    ['http://ollama.com', false],
    ['http://localhost.evil.com', false],
    ['http://172.32.0.1:11434', false],
    ['not-a-url', false],
    ['', false],
  ])('%s → %s', (url, expected) => {
    expect(isValidOllamaUrl(url)).toBe(expected);
  });

  it('accepts both http and https schemes', () => {
    expect(isValidOllamaUrl('https://localhost:11434')).toBe(true);
    expect(isValidOllamaUrl('http://localhost:11434')).toBe(true);
  });
});

describe('sanitizeOllamaUrl', () => {
  it('strips path, query, and fragment (SSRF path-injection defense)', () => {
    expect(sanitizeOllamaUrl('http://localhost:11434/api/tags')).toBe('http://localhost:11434');
    expect(sanitizeOllamaUrl('http://127.0.0.1:8080/internal/delete?x=1#f')).toBe(
      'http://127.0.0.1:8080'
    );
  });

  it('fails closed — never echoes unparseable input (audit M-1)', () => {
    expect(sanitizeOllamaUrl('not-a-url')).toBe('');
    expect(sanitizeOllamaUrl('')).toBe('');
  });
});

describe('isOpenerUrlAllowed (frontend pre-filter; Rust mirror: opener.rs)', () => {
  it.each([
    // GitHub — exact-case variants only (mirrors the Rust allowlist)
    ['https://github.com/alfrahi/musaed', true],
    ['https://github.com/Alfrahi/Musaed', true],
    ['https://github.com/alfrahi/musaed/issues', true],
    ['https://github.com/Alfrahi/Musaed/pull/123', true],
    // Ollama sites
    ['https://ollama.com', true],
    ['https://ollama.com/library', true],
    ['https://ollama.ai', true],
    ['https://ollama.ai/blog', true],
    // Bare mailto only
    ['mailto:', true],
    ['mailto:/', true],
    // Rejections
    ['https://github.com/Alfrahi/musaed', false],
    ['https://github.com/alfrahi/Musaed', false],
    ['https://github.com/other/repo', false],
    ['https://gist.github.com/alfrahi/musaed', false],
    ['https://raw.githubusercontent.com/alfrahi/musaed', false],
    ['http://github.com/alfrahi/musaed', false],
    ['https://ollama.org', false],
    ['mailto:user@example.com', false],
    ['https://google.com', false],
    ["javascript:alert('xss')", false],
    ['file:///etc/passwd', false],
    ['', false],
  ])('%s → %s', (url, expected) => {
    expect(isOpenerUrlAllowed(url)).toBe(expected);
  });
});

describe('resolveAllowedHref (markdown link sanitizer)', () => {
  it('permits http, https, and mailto protocols', () => {
    expect(resolveAllowedHref('https://example.com')).toBe('https://example.com/');
    expect(resolveAllowedHref('http://example.com')).toBe('http://example.com/');
    expect(resolveAllowedHref('mailto:user@example.com')).toBe('mailto:user@example.com');
  });

  it('rejects unsafe protocols and empty input', () => {
    expect(resolveAllowedHref("javascript:alert('xss')")).toBeNull();
    expect(resolveAllowedHref('file:///etc/passwd')).toBeNull();
    expect(resolveAllowedHref('')).toBeNull();
    expect(resolveAllowedHref(undefined)).toBeNull();
    expect(resolveAllowedHref(null)).toBeNull();
  });
});
