import { describe, it, expect, afterEach, vi } from 'vitest';
import { generateTraceId } from './trace-id';

// Version 4, RFC 4122 variant — the shape the backend's trace-id
// validation requires.
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('generateTraceId', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('emits a backend-accepted UUID v4', () => {
    expect(UUID_V4_RE.test(generateTraceId())).toBe(true);
  });

  it('assembles distinct v4 ids from getRandomValues when randomUUID is unavailable', () => {
    // The shared test setup pins crypto.randomUUID to a constant; replace
    // the whole crypto object with a deterministic wide-state random source
    // to exercise the getRandomValues fallback.
    let state = 1;
    vi.stubGlobal('crypto', {
      getRandomValues: (buf: Uint8Array) => {
        for (let i = 0; i < buf.length; i += 1) {
          state = (state * 1103515245 + 12345) % 2147483648;
          buf[i] = (state >>> 16) & 0xff;
        }
        return buf;
      },
    });

    const ids = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const id = generateTraceId();
      expect(UUID_V4_RE.test(id)).toBe(true);
      ids.add(id);
    }
    expect(ids.size).toBe(50);
  });

  it('still emits a valid v4 shape with no crypto access at all', () => {
    vi.stubGlobal('crypto', undefined);

    for (let i = 0; i < 20; i += 1) {
      expect(UUID_V4_RE.test(generateTraceId())).toBe(true);
    }
  });
});
