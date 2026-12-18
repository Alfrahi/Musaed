// Every backend error code must resolve to a translation key that exists in
// BOTH locale dictionaries, so any backend failure can be rendered as a
// translated user-facing message instead of falling back to a raw key or an
// untranslated string.
//
// The code→key table below is the registered mapping for the contracts
// package's `BackendErrorCode` enum (exhaustive at compile time via the
// `Record<BackendErrorCode, string>` annotation). Adding a new enum member
// without a table entry fails `pnpm type-check`; removing a mapped key from
// either locale fails the runtime assertions here with the offending code and
// key in the message.
//
// Keys with an interpolation placeholder (e.g. `error.invalidRequest`'s
// `{message}`) are resolved by their call sites with backend-provided values;
// this test only pins that the keys exist and translate cleanly.
import { describe, it, expect } from 'vitest';
import { BackendErrorCode } from '@musaed/contracts';
import en from '../../locales/en.json';
import ar from '../../locales/ar.json';
import { translate } from '@/lib/i18n';

/**
 * Registered backend error code → locale key mapping.
 *
 * This table is the per-code message contract, not a description of a
 * production dispatch table: the IPC transport renders most backend errors
 * through the generic `error.backendError` wrapper carrying the backend's own
 * message, while dedicated cases can select their registered key directly.
 * The table pins, per code, which existing key must be available in both locales
 * so that user-facing error display (now and when per-code rendering lands)
 * always has a translated message to resolve. Codes without a dedicated
 * user-facing key map to that generic wrapper or the generic failure key.
 */
const ERROR_CODE_MESSAGE_KEYS: Record<BackendErrorCode, string> = {
  // ── Network / connectivity ─────────────────────────────
  [BackendErrorCode.NetworkError]: 'error.networkError',
  [BackendErrorCode.ConnectionFailed]: 'error.connectionError',
  [BackendErrorCode.Timeout]: 'error.connectionError',

  // ── Ollama service ─────────────────────────────────────
  [BackendErrorCode.OllamaUnavailable]: 'error.ollamaError',
  [BackendErrorCode.OllamaError]: 'error.ollamaError',
  [BackendErrorCode.NotOllama]: 'settings.notOllamaService',
  [BackendErrorCode.ModelNotFound]: 'error.ollamaError',
  [BackendErrorCode.HealthCheckTimeout]: 'error.ollamaError',
  [BackendErrorCode.HealthCheckFailed]: 'error.ollamaError',

  // ── Validation / input ─────────────────────────────────
  [BackendErrorCode.InvalidRequest]: 'error.invalidRequest',
  [BackendErrorCode.InvalidInput]: 'error.invalidRequest',
  [BackendErrorCode.InvalidUrl]: 'error.securityBlock',
  [BackendErrorCode.InvalidResponse]: 'error.backendError',
  [BackendErrorCode.ValidationError]: 'error.invalidRequest',

  // ── Rate limiting / concurrency ────────────────────────
  [BackendErrorCode.RateLimited]: 'error.rateLimited',
  [BackendErrorCode.DuplicateRequest]: 'error.rateLimited',

  // ── Streaming ──────────────────────────────────────────
  [BackendErrorCode.StreamTimeout]: 'error.connectionError',
  [BackendErrorCode.StreamIdleTimeout]: 'error.connectionError',

  // ── File system ────────────────────────────────────────
  [BackendErrorCode.FileSystemError]: 'error.genericError',
  [BackendErrorCode.FileTooLarge]: 'error.fileTooLarge',

  // ── Parse / response ───────────────────────────────────
  [BackendErrorCode.ParseError]: 'error.genericError',
  [BackendErrorCode.DeleteError]: 'error.genericError',

  // ── Title generation ───────────────────────────────────
  [BackendErrorCode.EmptyTitle]: 'error.genericError',
  [BackendErrorCode.ReasoningInsteadOfTitle]: 'error.genericError',

  // ── RAG ────────────────────────────────────────────────
  [BackendErrorCode.RagCreateError]: 'error.genericError',
  [BackendErrorCode.RagDeleteError]: 'error.genericError',
  [BackendErrorCode.RagUpdateError]: 'error.genericError',
  [BackendErrorCode.RagNotFoundError]: 'error.genericError',
  [BackendErrorCode.RagFetchError]: 'error.genericError',
  [BackendErrorCode.RagListError]: 'error.genericError',
  [BackendErrorCode.RagSearchError]: 'error.genericError',
  [BackendErrorCode.RagValidationError]: 'error.genericError',
  [BackendErrorCode.RagAlreadyIndexing]: 'error.genericError',
  [BackendErrorCode.RagIndexError]: 'error.genericError',

  // ── Conversation ───────────────────────────────────────
  [BackendErrorCode.ConversationNotFound]: 'error.genericError',
  [BackendErrorCode.ConversationFetchError]: 'error.genericError',
  [BackendErrorCode.ConversationListError]: 'error.genericError',
  [BackendErrorCode.ConversationCreateError]: 'error.genericError',
  [BackendErrorCode.ConversationDeleteError]: 'error.genericError',
  [BackendErrorCode.ConversationUpdateError]: 'error.genericError',
  [BackendErrorCode.MessageAppendError]: 'error.messageSaveFailed',
  [BackendErrorCode.MessageDeleteError]: 'error.genericError',

  // ── Dialog / context menu / tray ───────────────────────
  [BackendErrorCode.DialogError]: 'error.genericError',
  [BackendErrorCode.ContextMenuError]: 'error.genericError',
  [BackendErrorCode.TrayError]: 'error.genericError',

  // ── URL opener ─────────────────────────────────────────
  [BackendErrorCode.UrlBlocked]: 'error.unsupportedLink',
  [BackendErrorCode.OpenUrlError]: 'error.unsupportedLink',

  // ── Migration ──────────────────────────────────────────
  [BackendErrorCode.MigrationError]: 'error.genericError',

  // ── Confirmation tokens ────────────────────────────────
  [BackendErrorCode.InvalidToken]: 'error.genericError',
  [BackendErrorCode.TokenExpired]: 'error.genericError',

  // ── Generic ────────────────────────────────────────────
  [BackendErrorCode.InternalError]: 'error.somethingWentWrong',
  [BackendErrorCode.Aborted]: 'error.genericError',
  [BackendErrorCode.Unknown]: 'error.unknownError',
};

/** Resolve a dot-separated key against a locale dictionary (no fallback). */
function resolveKey(dict: Record<string, unknown>, key: string): string | undefined {
  return key
    .split('.')
    .reduce<unknown>(
      (acc, part) =>
        acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[part] : undefined,
      dict
    ) as string | undefined;
}

describe('backend error code message mapping', () => {
  it('registers a message key for every backend error code', () => {
    const registered = new Set(Object.keys(ERROR_CODE_MESSAGE_KEYS));
    const unmapped = Object.values(BackendErrorCode).filter((code) => !registered.has(code));
    expect(
      unmapped,
      `backend error codes without a registered message key: ${unmapped.join(', ')}`
    ).toEqual([]);
  });

  it('resolves every registered key to a translated string in both locales', () => {
    for (const [code, key] of Object.entries(ERROR_CODE_MESSAGE_KEYS)) {
      const enMessage = resolveKey(en, key);
      const arMessage = resolveKey(ar, key);
      expect(enMessage, `error code ${code}: key "${key}" is missing from en.json`).toBeTruthy();
      expect(arMessage, `error code ${code}: key "${key}" is missing from ar.json`).toBeTruthy();

      // The user-facing translate() path must resolve the key in both
      // languages — translate() falls back to rendering the key itself when
      // the lookup fails, so a returned key means a broken message path.
      expect(
        translate(key, 'en'),
        `error code ${code}: translate() fell back to the raw key for "en"`
      ).not.toBe(key);
      expect(
        translate(key, 'ar'),
        `error code ${code}: translate() fell back to the raw key for "ar"`
      ).not.toBe(key);
    }
  });
});
