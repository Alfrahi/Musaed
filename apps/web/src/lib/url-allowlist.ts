/**
 * URL security policy — allowlists for Ollama endpoints and the opener plugin.
 *
 * Extracted from `ipc.ts` (Finding 12) to keep the IPC bridge focused on
 * command routing and latency tracking.
 */

/**
 * Validates that a URL points to a permitted local Ollama endpoint.
 * Only allows localhost, loopback addresses, .local domains, and private
 * IP ranges (192.168.x.x, 10.x.x.x, 172.16-31.x.x).
 *
 * @param url - The URL to validate (full URL string)
 * @returns true if the URL is a permitted local address, false otherwise
 */
export const isValidOllamaUrl = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    // WHATWG URL keeps IPv6 brackets in `hostname` (e.g. "[::1]"); the policy
    // compares bare addresses so it matches the Rust allowlist exactly
    // (ollama_url.rs accepts IPv6 loopback — audit DUP-05 parity).
    const hostname = parsed.hostname.replace(/^\[/u, '').replace(/\]$/u, '');
    const isLocal =
      ['localhost', '127.0.0.1', '::1'].includes(hostname) || hostname.endsWith('.local');
    const isPrivateIP = /^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(hostname);
    return isLocal || isPrivateIP;
  } catch {
    return false;
  }
};

/**
 * Sanitizes a user-supplied Ollama URL by stripping path, query, and fragment.
 * Returns only scheme + host + port to prevent injection attacks.
 *
 * Fails closed: if URL parsing fails, returns an empty string rather than
 * echoing the raw input, so no caller can ever persist or render an
 * unsanitized value (audit M-1). Callers pair this with
 * {@link isValidOllamaUrl}, which rejects the empty string.
 *
 * @param url - The URL to sanitize
 * @returns A sanitized URL string containing only protocol, host, and optional port
 */
export const sanitizeOllamaUrl = (url: string): string => {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
};

/**
 * Allowed URL patterns for the opener plugin.
 *
 * SECURITY: this is the frontend *pre-filter*; `src-tauri/src/opener.rs`
 * (`OPENER_ALLOWED_PATTERNS`) is the authoritative enforcement at the click
 * boundary. The two lists must accept exactly the same URL set — the parity
 * is asserted by `url-allowlist.test.ts` on this side and the unit tests in
 * `opener.rs` on the Rust side (audit finding DUP-05: the previous pattern
 * `[Aa]lfrahi\/[Mm]usaed` admitted mixed-case variants the Rust allowlist
 * rejects).
 */
export const OPENER_ALLOWED_PATTERNS: readonly RegExp[] = [
  /^https:\/\/github\.com\/alfrahi\/musaed(?:\/.+)?$/,
  /^https:\/\/github\.com\/Alfrahi\/Musaed(?:\/.+)?$/,
  /^https:\/\/ollama\.com(?:\/.+)?$/,
  /^https:\/\/ollama\.ai(?:\/.+)?$/,
  // Bare mailto only — matches the Rust allowlist `^mailto:/?$` in
  // src-tauri/src/opener.rs. A mailto with a recipient is not opened.
  /^mailto:\/?$/,
];

/**
 * Checks whether a URL matches the opener allowlist. Used by MarkdownRenderer
 * to resolve safe markdown hrefs and by the opener plugin to enforce the same
 * allowlist on click.
 */
export function isOpenerUrlAllowed(url: string): boolean {
  return OPENER_ALLOWED_PATTERNS.some((pattern) => pattern.test(url));
}

/**
 * Allowed protocols for markdown links rendered in the conversation view.
 * Kept intentionally broad (http/https/mailto) at this layer; the opener
 * plugin narrows to the allowlist patterns above at the click boundary.
 */
export const ALLOWED_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/**
 * Sanitizes an href to only allow safe protocols and return a safe, resolved
 * URL string for rendering as a link. Returns null for unsafe/invalid URLs.
 *
 * Only ABSOLUTE http/https/mailto URLs pass: relative and scheme-relative
 * hrefs (e.g. "//evil.com/x", "/settings") are rejected — they would inherit
 * the webview origin, and a desktop app has no useful navigation target for
 * them anyway (audit M-2).
 */
export function resolveAllowedHref(href: string | undefined | null): string | null {
  if (!href?.trim()) return null;

  try {
    // Parse WITHOUT a base: relative and scheme-relative hrefs throw and are
    // rejected outright instead of being resolved against the page origin.
    const url = new URL(href);
    if (ALLOWED_LINK_PROTOCOLS.has(url.protocol)) return url.toString();
  } catch {
    /* Relative or invalid URL -> treat as unsafe */
  }

  return null;
}
