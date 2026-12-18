'use client';

// Public re-exports — any module added under packages/contracts/src/ that
// is consumed across packages MUST be re-exported below. Sub-path imports
// rely on bundler/tsconfig path-mapping and are forbidden except for tests.
import { type BackendError } from './errors';

// Core re-exports for the contracts package
export * from './errors';
export * from './constants';
export * from './command-registry';
export * from './latency';
export * from './migrations';
export type * from './manifest';
export type * from './types/ollama';
export type * from './types/chat';
export type * from './types/ui';
export type * from './types/conversation';
export type * from './types/rag';
export * from './schemas/ollama';
export * from './schemas/chat';
export * from './schemas/rag';
export * from './schemas/conversation';
export * from './schemas/validation';
export * from './schemas/context-menu';
export * from './schemas/tray';
export * from './schemas/menu-bar';
export * from './schemas/dialog';
export * from './schemas/metrics';
export * from './utils/sanitize';
export * from './redactedThinking';

// API response wrapper
export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: BackendError;
}

// IPC versioning
// Breaking-change detection is delegated to `pnpm validate:contracts --strict`,
// which cross-checks Rust #[tauri::command] signatures against the TypeScript
// CommandMap at CI time. See STANDARDS.md §7.4 and scripts/validate-contracts.mjs.

// Rust → TypeScript type sync: there is deliberately no generated-type
// exporter. Field-level drift is caught by the checked-in serde round-trip
// fixtures instead (src-tauri/tests/serde_fixtures.rs +
// serde-fixtures.test.ts in this package), which pin the exact wire JSON of
// the core structs against the zod schemas on both sides.
