import { vi, beforeEach } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { applyIpcMockDefaults } from './src/lib/__mocks__/ipc';

// Mock window.__TAURI_INTERNALS__ for Tauri API. The implementation is passed
// as the mock's constructor argument so it survives the per-test mock reset
// below and every test starts from the same resolved-by-default invoke. The
// property stays configurable so tests can delete or replace it to simulate
// a non-Tauri environment.
Object.defineProperty(window, '__TAURI_INTERNALS__', {
  value: {
    invoke: vi.fn(async () => undefined),
  },
  writable: true,
  configurable: true,
});

// Mock Tauri store, ipc and logger modules
vi.mock('./src/lib/ipc', async () => {
  const actual = await vi.importActual('./src/lib/__mocks__/ipc');
  return actual;
});

// Reset every mock before each test: call history AND per-test stub
// implementations, so a rejected-promise stub configured in one test cannot
// leak into later tests of the same file. Shared environment defaults are
// re-applied right after the reset.
beforeEach(() => {
  vi.resetAllMocks();
  applyIpcMockDefaults();
});

// Mock ResizeObserver for chat components. A plain class (not a vi.fn
// constructor) so per-test mock resets cannot strip its implementation.
class ResizeObserverMock {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();

  constructor(_callback: ResizeObserverCallback) {}
}

global.ResizeObserver = ResizeObserverMock;

// Mock IntersectionObserver for virtualized chat components
// Must be a constructor function (called with `new` in ScrollShadow).
class IntersectionObserverMock {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
  takeRecords = vi.fn(() => []);
  root = null;
  rootMargin = '';
  thresholds = [];

  constructor(_callback: IntersectionObserverCallback, _options?: IntersectionObserverInit) {}
}

global.IntersectionObserver = IntersectionObserverMock as unknown as typeof IntersectionObserver;
