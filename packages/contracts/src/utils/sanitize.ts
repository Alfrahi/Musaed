import { type BackendError, BackendErrorCode } from '../errors';

// ---------------------------------------------------------------------------
// Shared redaction pipeline
// ---------------------------------------------------------------------------

// Redact URLs, but preserve URLs whose host is exactly localhost for
// debugging. The lookahead requires the localhost host to end at a host
// boundary (`:`, `/`, `?`, or end of string) so lookalike hosts such as
// `localhost.attacker.com` — which would smuggle query strings past a
// naive prefix check — are still redacted.
const urlRegex = /https?:\/\/(?!localhost(?=[/:?]|$))[^\s]+/gi;

const dbRegex = /(mongodb|postgres|mysql|redis):\/\/[^\s]+/gi;

// Redact sensitive patterns (API keys, stack locations) before generic path
// redaction. Private-range IPv4 addresses need no separate pass here: the
// generic IPv4 pass below redacts every non-localhost dotted quad, which is
// a superset of the 10/8, 172.16/12, and 192.168/16 ranges.
const sensitivePatterns: Array<[RegExp, string]> = [
  // API keys/tokens. No minimum value length: a truncated credential is
  // still a credential, and the key words are specific enough that
  // short-value false positives are limited to harmless over-redaction.
  // Between the key and its `:`/`=` separator, JSON-serialized errors put
  // a quote (and pretty-printers add whitespace) — hence the bounded run
  // of whitespace/quote characters. The bound is what keeps the pass
  // linear-time: an unbounded `\s*` on both sides of the optional quote
  // would let ambiguous whitespace partitioning backtrack quadratically.
  [
    /(api[_-]?key|token|secret|password|passwd|pwd)(?:\s|["']){0,12}[:=]\s*["']?[\w-]+[^\s]*/gi,
    '$1=[REDACTED]',
  ],
  // Stack trace locations (File/at patterns)
  [/File\s+\"[^\"]+\"\s*,?\s*line\s+\d+(?:,\s*col(?:umn)?\s+\d+)?/gi, '[LOCATION REDACTED]'],
  [/at\s+File\s+[\"'][^\"']+[\"']:\d+:\d+/gi, '[LOCATION REDACTED]'],
];

// Redact any remaining IPv4 addresses (including private ranges) together
// with an attached port so `10.1.2.3:8080` leaves no service hint behind.
// localhost (optionally with its port) stays visible for debugging; the
// lookahead's trailing boundary keeps longer quads such as 127.0.0.12
// redactable.
const ipRegex = /\b(?!127\.0\.0\.1(?::\d+)?\b)(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g;

// Redact private-range IPv6 literals (unique-local fc00::/7 and link-local
// fe80::/10) without touching general hex/colon text: requiring a 4-hex
// first hextet from those prefixes plus at least one `:`-run excludes
// timestamps, MAC addresses, and Rust-style paths such as `std::fd::File`,
// which was the reason a general IPv6 pass was avoided. The deprecated
// site-local fec0::/13 range is deliberately not covered — it was never
// deployed in practice, and adding it would start redacting hex words
// like `feed::face`.
const privateIpv6Regex =
  /\b(?:fe[89ab][0-9a-f]|f[cd][0-9a-f]{2})(?::[0-9a-f]{0,4})+(?:%[0-9a-z]+)?/gi;

// Redact filesystem paths (Unix, Windows, generic)
const unixPathRegex =
  /\/(?:home|root|etc|usr|var|opt|srv|tmp|mnt|proc|sys|dev|boot|lib|bin|sbin|Applications?|Users?)[^\s]*/gi;

const winPathRegex = /[A-Za-z]:\\(?:[^\\\s]+\\)*[^\\\s]*/g;

const genericPathRegex = /([a-zA-Z]:\\(?:[^\\\s]+\\)+|(?:\/[^\s\/\\]+)+\/)/g;

/**
 * Applies the shared redaction passes to one piece of free-form text: URLs,
 * connection strings, credentials, stack locations, IP addresses, and
 * filesystem paths are replaced with stable placeholders, and whitespace is
 * collapsed so multi-line content lands as a single line.
 *
 * Every redaction entry point (`sanitizeError` for error objects,
 * `redactContext` for structured log contexts) routes through this one
 * pipeline so they all get exactly the same passes in the same order.
 */
const redactText = (text: string): string => {
  let out = text;

  // Content passes run first, while kept-localhost URLs are still fully
  // visible, so credentials or addresses embedded in a URL's query string
  // are redacted like any other occurrence.
  out = out.replace(urlRegex, '[URL REDACTED]');
  out = out.replace(dbRegex, '[CONNECTION STRING REDACTED]');
  for (const [pattern, replacement] of sensitivePatterns) {
    out = out.replace(pattern, replacement);
  }
  out = out.replace(ipRegex, '[IP REDACTED]');
  out = out.replace(privateIpv6Regex, '[IP REDACTED]');

  // Park the localhost URLs the URL pass deliberately kept behind
  // sentinels before the path passes: the generic path pass matches any
  // `/segment/` run, which would otherwise clip the path off a kept URL
  // (e.g. `http://localhost:11434/api/tags` losing `/api/`). The sentinel
  // contains no whitespace or path characters, so it survives the path
  // passes and is restored afterwards.
  const keptLocalhostUrls: string[] = [];
  out = out.replace(/https?:\/\/localhost(?=[/:?]|$)[^\s]*/gi, (url) => {
    keptLocalhostUrls.push(url);
    return `\u0000KEPT_LOCALHOST_URL_${keptLocalhostUrls.length - 1}\u0000`;
  });

  out = out.replace(unixPathRegex, '[PATH REDACTED]');
  out = out.replace(winPathRegex, '[PATH REDACTED]');
  out = out.replace(genericPathRegex, '[PATH REDACTED]');

  out = out.replace(
    /\u0000KEPT_LOCALHOST_URL_(\d+)\u0000/g,
    (_, index) => keptLocalhostUrls[Number(index)]
  );

  // Normalize whitespace and trim
  return out.replace(/\s+/g, ' ').trim();
};

// ---------------------------------------------------------------------------
// Structured-context redaction
// ---------------------------------------------------------------------------

/** Options controlling how deep and how large a redacted context may get. */
export interface RedactContextOptions {
  /** Nesting levels walked before deeper containers collapse to a marker. */
  maxDepth?: number;
  /** Maximum length a single string leaf keeps before truncation. */
  maxLeafLength?: number;
}

// Depth bound: log contexts are diagnostic metadata, not deep documents; six
// levels cover every real call site while guaranteeing termination even for
// cyclic structures (each nesting level recurses one deeper, so a cycle
// cannot exceed the cap).
const DEFAULT_MAX_REDACT_DEPTH = 6;

// Leaf bound: mirrors the per-value size cap the backend enforces on trace
// context values, so a frontend-persisted context and a backend trace entry
// agree on how large one piece of context may get.
const DEFAULT_MAX_REDACT_LEAF_LENGTH = 2048;

const TRUNCATED_MARKER = '... [TRUNCATED]';
const MAX_DEPTH_MARKER = '[MAX DEPTH]';

const truncateLeaf = (text: string, maxLeafLength: number): string =>
  text.length > maxLeafLength
    ? text.slice(0, Math.max(0, maxLeafLength - TRUNCATED_MARKER.length)) + TRUNCATED_MARKER
    : text;

const redactValue = (
  value: unknown,
  depth: number,
  maxDepth: number,
  maxLeafLength: number
): unknown => {
  if (typeof value === 'string') {
    return truncateLeaf(redactText(value), maxLeafLength);
  }
  if (Array.isArray(value)) {
    if (depth >= maxDepth) return MAX_DEPTH_MARKER;
    return value.map((item) => redactValue(item, depth + 1, maxDepth, maxLeafLength));
  }
  if (value !== null && typeof value === 'object') {
    if (depth >= maxDepth) return MAX_DEPTH_MARKER;
    const redacted: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      // Keys are free-form text too (call sites build them from model names,
      // file names, and similar content), so they pass the same pipeline.
      // Distinct keys may collapse onto one placeholder — for a persistent
      // sink, that over-redaction is the safe direction.
      const redactedKey = redactText(key);
      const redactedItem = redactValue(item, depth + 1, maxDepth, maxLeafLength);
      // JSON.parse (and therefore safeSerialize) can surface an own
      // `__proto__` key; plain assignment would trigger the prototype setter
      // instead of storing the field, so such keys go through defineProperty.
      if (redactedKey === '__proto__') {
        Object.defineProperty(redacted, redactedKey, {
          value: redactedItem,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        redacted[redactedKey] = redactedItem;
      }
    }
    return redacted;
  }
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    // Not JSON-serializable; a stable placeholder keeps the redacted result
    // serializable instead of letting JSON.stringify drop or throw on it.
    return `[${typeof value}]`;
  }
  // Numbers, booleans, null, and undefined carry no redactable text.
  return value;
};

/**
 * Redacts every string leaf of a JSON-like value with the same pipeline
 * `sanitizeError` uses, so structured log contexts get the same guarantee as
 * redacted messages: no filesystem paths, URLs, credentials, or IP addresses
 * reach persistent storage verbatim. Plain objects and arrays are walked
 * recursively (bounded depth); every string leaf and every object key passes
 * through the shared pipeline; oversized string leaves are truncated with an
 * explicit marker.
 *
 * The result is always JSON-serializable: values that cannot serialize
 * (functions, symbols, bigints) are replaced by short placeholders, and the
 * depth cap terminates even for cyclic structures. Whitespace inside string
 * leaves is collapsed, so multi-line values such as stack traces persist as
 * single lines. Over-redaction (e.g. a title that happens to contain an IP
 * literal) is accepted by design — for a persistent sink it is the safe
 * direction.
 */
export const redactContext = (value: unknown, options?: RedactContextOptions): unknown => {
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_REDACT_DEPTH;
  const maxLeafLength = options?.maxLeafLength ?? DEFAULT_MAX_REDACT_LEAF_LENGTH;
  return redactValue(value, 0, maxDepth, maxLeafLength);
};

/**
 * Sanitizes errors by redacting sensitive system paths, URLs, and stack traces
 * while ensuring type safety. Prevents information leakage from backend errors.
 */
export const sanitizeError = (error: unknown): BackendError => {
  let message = 'An unknown error occurred';
  let code = BackendErrorCode.Unknown;
  let requestId: string | undefined;
  let context: string | undefined;
  let isRetryable = false;

  if (typeof error === 'string') {
    message = error;
  } else if (error instanceof Error) {
    message = error.message;
  } else if (error !== null && typeof error === 'object') {
    const errObj = error as Record<string, unknown>;

    if (typeof errObj.message === 'string') {
      message = errObj.message;
    }

    if (typeof errObj.code === 'string') {
      code = errObj.code as BackendErrorCode;
    }

    const rid = errObj.requestId;
    if (typeof rid === 'string') {
      requestId = rid;
    }

    // Preserve structured context and retryability from backend errors so
    // downstream callers can branch on it; only fall back to null/false
    // when the source error does not carry these fields.
    const ctx = errObj.context;
    if (typeof ctx === 'string') {
      context = ctx;
    }

    if (typeof errObj.isRetryable === 'boolean') {
      isRetryable = errObj.isRetryable;
    }
  }

  message = redactText(message);

  // Apply the same redaction pipeline to `context` so backend-provided
  // context strings cannot leak sensitive paths/IPs/keys through a field
  // the previous sanitizer left untouched.
  if (context) {
    context = redactText(context);
  }

  // Fallback for empty messages
  if (!message || message.length < 2) {
    message = 'An error occurred. Please try again.';
  }

  return {
    code,
    message,
    requestId,
    context,
    isRetryable,
  };
};
