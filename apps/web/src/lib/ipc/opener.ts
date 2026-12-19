import { callInternal } from './transport';

/**
 * Opener API - handles external URL opening.
 */
export const openerApi = {
  /**
   * Opens a URL in the user's default browser.
   * @param url - The URL to open
   * @param options - Optional transport options. `quiet: true` suppresses the
   *   transport's generic error toast for callers that own the user-facing
   *   feedback for the outcome (they report the refusal themselves).
   * @returns true if URL was opened successfully; null when the open did not
   *   happen (blocked by the backend allowlist, open failure, or no opener in
   *   this environment)
   */
  openUrl: (url: string, options?: { quiet?: boolean }) =>
    callInternal('cmd_opener_open_url', { url }, options),
};
