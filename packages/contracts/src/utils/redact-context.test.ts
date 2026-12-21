import { describe, it, expect } from 'vitest';
import { redactContext } from '../index';

// Suite-level anchor — the log-redaction failure class: anything a caller
// passes as context (nested paths, URLs, credentials, stacks, hostile keys)
// must leave the persistence boundary carrying no secret-bearing material,
// whatever shape it arrived in.

/**
 * Walks a redacted result along a key path so deep assertions do not need
 * intermediate casts.
 */
const at = (value: unknown, ...path: string[]): unknown => {
  let cursor = value;
  for (const key of path) {
    if (cursor === null || typeof cursor !== 'object' || Array.isArray(cursor)) {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return cursor;
};

/**
 * Coverage for the structured-context redaction helper: every string leaf of
 * a JSON-like value must pass the same redaction pipeline as redacted
 * messages, with bounded depth and bounded leaf size. Each case asserts both
 * that the sensitive fragment is gone and that the redacted shape survives.
 */
describe('redactContext structured redaction', () => {
  it('redacts filesystem paths inside nested object leaves', () => {
    const result = redactContext({
      error: 'failed to read /home/user/projects/notes.md',
      nested: { detail: 'also touched /etc/passwd' },
    }) as Record<string, unknown>;

    const nested = result.nested as Record<string, string>;
    expect(result.error).toBe('failed to read [PATH REDACTED]');
    expect(nested.detail).toBe('also touched [PATH REDACTED]');
  });

  it('redacts URLs and credentials embedded in object leaves', () => {
    const result = redactContext({
      request: 'GET https://example.com/api/v1?token=abc123 failed',
      db: 'connect postgres://user:pw@db.internal:5432/app',
      credentials: 'auth rejected: api_key=abcd1234efgh',
    }) as Record<string, string>;

    // A credential embedded in a URL disappears with the whole URL (the URL
    // pass runs first); a standalone credential is replaced in place.
    expect(result.request).toBe('GET [URL REDACTED] failed');
    expect(result.request).not.toContain('example.com');
    expect(result.request).not.toContain('abc123');
    expect(result.db).toBe('connect [CONNECTION STRING REDACTED]');
    expect(result.credentials).toBe('auth rejected: api_key=[REDACTED]');
  });

  it('redacts IP addresses in leaves while keeping localhost visible', () => {
    const result = redactContext({
      peer: 'request to 10.1.2.3:8080 failed',
      local: 'connection refused at 127.0.0.1:11434',
    }) as Record<string, string>;

    expect(result.peer).toBe('request to [IP REDACTED] failed');
    expect(result.local).toBe('connection refused at 127.0.0.1:11434');
  });

  it('redacts keys built from free-form text as well as values', () => {
    const result = redactContext({
      '/home/user/leak.md': 'content is fine',
    }) as Record<string, string>;

    const keys = Object.keys(result);
    expect(keys).toEqual(['[PATH REDACTED]']);
    expect(result[keys[0]]).toBe('content is fine');
  });

  it('walks arrays and mixed nesting', () => {
    const result = redactContext([
      'no such file /root/secrets.key',
      { deep: ['still /etc/hosts'] },
      42,
      true,
      null,
    ]) as Array<unknown>;

    expect(result[0]).toBe('no such file [PATH REDACTED]');
    expect(result[1]).toEqual({ deep: ['still [PATH REDACTED]'] });
    expect(result[2]).toBe(42);
    expect(result[3]).toBe(true);
    expect(result[4]).toBeNull();
  });

  it('collapses multi-line values such as stack traces into single lines', () => {
    const result = redactContext({
      stack:
        'Error: boom\n    at readFile (File "/home/user/app/one.ts", line 1)\n    at /home/user/app/two.ts:2:2',
    }) as Record<string, string>;

    expect(result.stack).not.toContain('\n');
    expect(result.stack).not.toContain('/home/user');
    expect(result.stack).toContain('[LOCATION REDACTED]');
    expect(result.stack).toContain('[PATH REDACTED]');
  });

  it('terminates on cyclic structures with a depth marker', () => {
    const cyclic: Record<string, unknown> = { label: 'ok /home/user/self.md' };
    cyclic.self = cyclic;

    const result = redactContext(cyclic) as Record<string, unknown>;
    expect(result.label).toBe('ok [PATH REDACTED]');
    // The cycle must terminate in the depth marker, not recurse forever.
    let cursor: unknown = result;
    let depth = 0;
    while (
      cursor !== null &&
      typeof cursor === 'object' &&
      (cursor as Record<string, unknown>).self !== undefined
    ) {
      cursor = (cursor as Record<string, unknown>).self;
      depth += 1;
      expect(depth).toBeLessThanOrEqual(10);
    }
    expect(cursor).toBe('[MAX DEPTH]');
  });

  it('collapses containers beyond the depth cap to a marker', () => {
    const deep = { l1: { l2: { l3: { l4: { l5: { l6: { l7: 'too deep /etc/deep' } } } } } } };
    const result = redactContext(deep);
    // Six container levels are walked; the seventh (the value of l6) is
    // replaced by the marker instead of being recursed into.
    expect(at(result, 'l1', 'l2', 'l3', 'l4', 'l5', 'l6')).toBe('[MAX DEPTH]');
  });

  it('honors a custom depth cap', () => {
    const deep = { a: { b: { c: { d: 'leaf /home/user/x' } } } };
    const result = redactContext(deep, { maxDepth: 2 });
    expect(at(result, 'a', 'b')).toBe('[MAX DEPTH]');
    expect(result).not.toBe('[MAX DEPTH]');
  });

  it('truncates oversized string leaves with an explicit marker', () => {
    const longLeaf = 'y'.repeat(5000);
    const result = redactContext({ blob: longLeaf }) as Record<string, string>;

    expect(result.blob.length).toBeLessThanOrEqual(2048);
    expect(result.blob.endsWith('... [TRUNCATED]')).toBe(true);
  });

  it('honors a custom leaf bound', () => {
    const result = redactContext({ note: 'abcdef' }, { maxLeafLength: 4 }) as Record<
      string,
      string
    >;
    expect(result.note).toBe('... [TRUNCATED]');
  });

  it('stores a JSON-sourced __proto__ key as a plain own property', () => {
    // JSON.parse creates real own `__proto__` keys; the walk must store the
    // field, not mutate the result object's prototype.
    const parsed = JSON.parse('{"__proto__": {"leak": "/home/user/x.md"}, "normal": "ok"}');
    const result = redactContext(parsed) as Record<string, unknown>;

    expect(Object.prototype.hasOwnProperty.call(result, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(result.normal).toBe('ok');
    const stored = Object.getOwnPropertyDescriptor(result, '__proto__');
    expect(stored && typeof stored.value === 'object').toBe(true);
    expect(JSON.stringify(result)).not.toContain('/home/user');
  });

  it('keeps JSON-safe output for values JSON cannot serialize', () => {
    const result = redactContext({
      fn: () => 'boom',
      sym: Symbol('leak'),
      big: BigInt(1),
      plain: 'fine /home/user/plain.md',
    }) as Record<string, unknown>;

    expect(result.fn).toBe('[function]');
    expect(result.sym).toBe('[symbol]');
    expect(result.big).toBe('[bigint]');
    expect(result.plain).toBe('fine [PATH REDACTED]');
    expect(() => JSON.stringify(result)).not.toThrow();
  });
});
