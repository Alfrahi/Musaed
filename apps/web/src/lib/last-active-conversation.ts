'use client';

/**
 * localStorage persistence for the id of the conversation the user had open
 * when the app last ran.
 *
 * The conversation store is the single owner of `currentConversationId` and
 * writes through to this module inside its own actions, so every write path
 * (direct setter and batch updates) persists in the same tick as the state
 * change — there is no reactive mirror that a crash could desynchronize.
 * Boot restore (`useConversationInitialization`) reads the value back
 * directly from localStorage.
 */

/**
 * Storage key for the last active conversation ID
 */
const LAST_ACTIVE_CONVERSATION_KEY = 'lastActiveConversationId';

/**
 * Mirror a `currentConversationId` change to localStorage: a truthy id is
 * persisted, `null` removes the entry (no conversation is open).
 * Safe to call during SSR — all operations are no-ops without `window`.
 */
export function syncLastActiveConversationId(conversationId: string | null): void {
  if (conversationId) {
    setLastActiveConversationId(conversationId);
  } else {
    clearLastActiveConversationId();
  }
}

/**
 * Get the last active conversation ID from localStorage
 * @returns The last active conversation ID or null if not found
 */
export function getLastActiveConversationId(): string | null {
  if (typeof window === 'undefined') {
    return null;
  }
  return localStorage.getItem(LAST_ACTIVE_CONVERSATION_KEY);
}

/**
 * Set the last active conversation ID in localStorage
 * @param conversationId - The conversation ID to persist
 */
export function setLastActiveConversationId(conversationId: string): void {
  if (typeof window === 'undefined') {
    return;
  }
  localStorage.setItem(LAST_ACTIVE_CONVERSATION_KEY, conversationId);
}

/**
 * Clear the last active conversation ID from localStorage
 */
export function clearLastActiveConversationId(): void {
  if (typeof window === 'undefined') {
    return;
  }
  localStorage.removeItem(LAST_ACTIVE_CONVERSATION_KEY);
}
