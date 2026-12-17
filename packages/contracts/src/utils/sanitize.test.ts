import { describe, it, expect } from 'vitest';
import { sanitizeError, BackendErrorCode } from '../index';

/**
 * Table-driven coverage for the error sanitizer's redaction passes. Each case
 * asserts the sensitive fragment is gone and (where applicable) replaced by
 * its placeholder, so a regression in any pass — or a placeholder label
 * change — fails loudly.
 */
describe('sanitizeError redaction', () => {
  describe('IP addresses', () => {
    it.each([
      ['private 10/8 range', 'request to 10.1.2.3 failed'],
      ['private 10/8 range with port', 'request to 10.1.2.3:8080 failed'],
      ['private 172.16/12 range', 'request to 172.16.0.9 failed'],
      ['private 172.16/12 upper bound', 'request to 172.31.255.1 failed'],
      ['private 192.168/16 range', 'request to 192.168.1.55:8080 failed'],
      ['public IPv4', 'request to 8.8.8.8 failed'],
      ['loopback-adjacent IPv4', 'request to 127.0.1.1 failed'],
    ])('redacts %s', (_name, input) => {
      const result = sanitizeError(input);
      expect(result.message).not.toMatch(/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/);
      expect(result.message).toContain('[IP REDACTED]');
    });

    it('keeps localhost addresses visible for debugging', () => {
      const result = sanitizeError('connection refused at 127.0.0.1:11434');
      expect(result.message).toContain('127.0.0.1');
      expect(result.message).toContain(':11434');
      expect(result.message).not.toContain('[IP REDACTED]');
    });

    it('redacts the port together with the address so no service hint survives', () => {
      const result = sanitizeError('connection refused for 10.1.2.3:8080');
      expect(result.message).not.toContain(':8080');
      expect(result.message).toContain('[IP REDACTED]');
    });

    it('still redacts longer quads that start with the localhost prefix', () => {
      const result = sanitizeError('request to 127.0.0.12 failed');
      expect(result.message).toContain('[IP REDACTED]');
      expect(result.message).not.toContain('127.0.0.12');
    });

    it('redacts private-range IPv6 literals (unique-local and link-local)', () => {
      const ula = sanitizeError('connect ECONNREFUSED fd00::a1b2:8787');
      expect(ula.message).toContain('[IP REDACTED]');
      expect(ula.message).not.toContain('fd00::a1b2:8787');

      const linkLocal = sanitizeError('ndp resolution failed for fe80::1%eth0');
      expect(linkLocal.message).toContain('[IP REDACTED]');
      expect(linkLocal.message).not.toContain('fe80::1');
    });

    it('leaves non-private hex/colon text unredacted to preserve diagnostics', () => {
      // The IPv6 pass only matches unique-local/link-local prefixes; other
      // hex/colon shapes (hex words, Rust module paths, timestamps) must
      // survive so diagnostics stay readable.
      const hexWord = sanitizeError('checksum mismatch dead::beef vs cafe::babe');
      expect(hexWord.message).toContain('dead::beef');

      const rustPath = sanitizeError('failed to open std::fd::File for writing');
      expect(rustPath.message).toContain('std::fd::File');

      const timestamp = sanitizeError('retry at 12:30:45 failed');
      expect(timestamp.message).toContain('12:30:45');
    });
  });

  describe('URLs and connection strings', () => {
    it.each([
      ['https URL', 'failed fetching https://example.com/api/v1?token=abc', '[URL REDACTED]'],
      [
        'postgres connection string',
        'cannot reach postgres://user:pw@db.internal:5432/app',
        '[CONNECTION STRING REDACTED]',
      ],
      [
        'redis connection string',
        'cannot reach redis://cache.internal:6379/0',
        '[CONNECTION STRING REDACTED]',
      ],
    ])('redacts %s', (_name, input, placeholder) => {
      const result = sanitizeError(input);
      expect(result.message).toContain(placeholder);
      expect(result.message).not.toContain('example.com');
      expect(result.message).not.toContain('db.internal');
      expect(result.message).not.toContain('cache.internal');
    });

    it('keeps localhost URLs visible for debugging — byte for byte', () => {
      // Byte-exact on purpose: the generic path pass matches `/segment/`
      // runs, so a clipped `/api/` here would mean the URL protection broke.
      const result = sanitizeError('cannot reach http://localhost:11434/api/tags');
      expect(result.message).toBe('cannot reach http://localhost:11434/api/tags');
    });

    it('keeps uppercase localhost URLs intact too', () => {
      const result = sanitizeError('cannot reach http://LOCALHOST:8080/api/tags');
      expect(result.message).toBe('cannot reach http://LOCALHOST:8080/api/tags');
    });

    it('keeps localhost URLs in the context field intact as well', () => {
      const result = sanitizeError({
        message: 'request completed',
        context: 'endpoint http://localhost:11434/v1/models responded',
      });
      expect(result.context).toBe('endpoint http://localhost:11434/v1/models responded');
    });

    it('redacts credentials embedded in the query string of a kept localhost URL', () => {
      // The content passes must see the full URL before it is parked for the
      // path passes; otherwise a query-string secret would survive.
      const result = sanitizeError('request to http://localhost:5432/?password=hunter2 failed');
      expect(result.message).toBe('request to http://localhost:5432/?password=[REDACTED] failed');

      const tokenResult = sanitizeError('ping http://localhost:8080/?token=ab12cd done');
      expect(tokenResult.message).toBe('ping http://localhost:8080/?token=[REDACTED] done');
    });

    it('redacts addresses embedded in the query string of a kept localhost URL', () => {
      const result = sanitizeError('callback http://localhost/x?ip=10.0.0.9 registered');
      expect(result.message).toBe('callback http://localhost/x?ip=[IP REDACTED] registered');
    });

    it('protects every kept localhost URL independently', () => {
      const input = 'a http://localhost:1/alpha/x b http://localhost:2/beta/y';
      const result = sanitizeError(input);
      expect(result.message).toBe(input);
    });

    it('redacts lookalike hosts that merely start with "localhost"', () => {
      const result = sanitizeError('fetched http://localhost.attacker.io/?token=abc123');
      expect(result.message).toContain('[URL REDACTED]');
      expect(result.message).not.toContain('localhost.attacker.io');
      expect(result.message).not.toContain('token=abc123');
    });

    it('redacts hosts that prefix localhost without a host boundary', () => {
      const result = sanitizeError('fetched http://localhosth/internal');
      expect(result.message).toContain('[URL REDACTED]');
      expect(result.message).not.toContain('localhosth');
    });
  });

  describe('credentials', () => {
    it.each([
      ['api_key assignment', 'api_key=abcdefgh123456789 rejected'],
      ['token assignment', 'token: supersecretvalue123 rejected'],
      ['password assignment', 'password="hunter2hunter2" rejected'],
      ['secret assignment', 'secret=t0ps3cr3tvalue rejected'],
      ['truncated short token', 'token=ab12 rejected by peer'],
      ['single-character password', 'pwd=x'],
      ['short secret with port-like tail', 'api_key=x9:8081'],
      ['JSON-serialized api_key', 'parse error near "api_key": "supersecret123"'],
      ['JSON-serialized token with spaces', 'auth failed: "token" : "hunter2value"'],
      ['pretty-printed JSON password', 'password"\n  : "hunter2hunter2" rejected'],
    ])('redacts %s', (_name, input) => {
      const result = sanitizeError(input);
      expect(result.message).toMatch(/=(\[REDACTED\])/);
      expect(result.message).not.toMatch(/abcdefgh|supersecret|hunter2|t0ps3cr3t|ab12|[^a-z]x9/);
    });

    it('does not treat credential key words without an assignment as secrets', () => {
      const result = sanitizeError('the token expired for user 12345');
      expect(result.message).toBe('the token expired for user 12345');
    });
  });

  describe('filesystem paths', () => {
    it.each([
      ['unix home path', 'no such file /home/user/projects/notes.md', '[PATH REDACTED]'],
      ['unix system path', 'cannot read /etc/passwd', '[PATH REDACTED]'],
      ['windows path', 'cannot read C:\\Users\\user\\secret.txt', '[PATH REDACTED]'],
    ])('redacts %s', (_name, input, placeholder) => {
      const result = sanitizeError(input);
      expect(result.message).toContain(placeholder);
      expect(result.message).not.toContain('/home/user');
      expect(result.message).not.toContain('/etc/passwd');
      expect(result.message).not.toContain('C:\\Users');
    });
  });

  it('applies the same redaction passes to the context field', () => {
    const result = sanitizeError({
      message: 'job failed',
      context: 'while reading /home/user/secret.md for 10.0.0.7',
    });
    expect(result.context).toContain('[PATH REDACTED]');
    expect(result.context).toContain('[IP REDACTED]');
    expect(result.context).not.toContain('/home/user');
    expect(result.context).not.toContain('10.0.0.7');
  });

  it('preserves structured error fields alongside the redacted message', () => {
    const result = sanitizeError({
      message: 'save failed for 192.168.0.20',
      code: 'WRITE_FAILED',
      requestId: 'req-42',
      isRetryable: true,
    });
    expect(result.code).toBe('WRITE_FAILED');
    expect(result.requestId).toBe('req-42');
    expect(result.isRetryable).toBe(true);
    expect(result.message).toContain('[IP REDACTED]');
  });

  it('uses the unknown-error fallback for non-error, non-string inputs', () => {
    expect(sanitizeError(42).message).toBe('An unknown error occurred');
    expect(sanitizeError(null).message).toBe('An unknown error occurred');
  });

  it('falls back to the unknown-error message for objects without a message field', () => {
    const withCodeOnly = sanitizeError({ code: 'WRITE_FAILED' });
    expect(withCodeOnly.message).toBe('An unknown error occurred');
    expect(withCodeOnly.code).toBe('WRITE_FAILED');

    const emptyObject = sanitizeError({});
    expect(emptyObject.message).toBe('An unknown error occurred');
    expect(emptyObject.code).toBe(BackendErrorCode.Unknown);

    const messagelessWithRetry = sanitizeError({ isRetryable: true, requestId: 'req-7' });
    expect(messagelessWithRetry.message).toBe('An unknown error occurred');
    expect(messagelessWithRetry.isRetryable).toBe(true);
    expect(messagelessWithRetry.requestId).toBe('req-7');
  });

  it('uses the generic fallback when nothing survives redaction', () => {
    const result = sanitizeError({ message: '' });
    expect(result.message).toBe('An error occurred. Please try again.');
  });

  it('defaults the code to the unknown backend error', () => {
    expect(sanitizeError('boom').code).toBe(BackendErrorCode.Unknown);
  });
});
