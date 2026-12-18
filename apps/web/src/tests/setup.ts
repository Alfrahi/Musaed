import '@testing-library/jest-dom/vitest';
import { vi } from 'vitest';

// ── Crypto ──────────────────────────────────────────────────────────────────
// Deterministic UUID for snapshot stability. Uses a zero-padded v4 layout so
// any Zod `.uuid()` validator (trace entries, trace contexts, IPC payloads)
// accepts it during test runs.

Object.defineProperty(window, 'crypto', {
  value: {
    randomUUID: () => '00000000-0000-4000-8000-000000000000',
  },
});

// ── Scroll ──────────────────────────────────────────────────────────────────
// Virtuoso / Window scroll mocks for headless test environment.

window.HTMLElement.prototype.scrollTo = vi.fn();
