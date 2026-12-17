import { type BackendError, BackendErrorCode } from '../errors';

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

  // One shared pipeline for the message and the context field so both get
  // exactly the same redaction passes in the same order.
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
