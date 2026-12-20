import type { IndexProgress, ProjectStatus, RagProject } from '@musaed/contracts';

export type ProjectStatusPatch = Pick<RagProject, 'status' | 'retryAttempts' | 'lastError'>;

/**
 * Derive the next project status, retry-attempt count, and last-error string
 * from an incoming indexing-progress event together with the existing project
 * record.
 *
 * Retry detection reads the event's explicit `retryAttempt` field: a
 * `discoveringFiles` event with `retryAttempt > 0` carries the retry count.
 * Any other `discoveringFiles` event (`retryAttempt === 0`) resets the
 * counter to 0 (a fresh indexing operation). The IndexProgress schema
 * defaults the field to 0, so events emitted by an older backend without it
 * parse and behave as fresh runs. Other phases never touch the counter —
 * only a new discovery run or an explicit retry signal changes it.
 *
 * Pure: reads only its two inputs and produces a patch — no I/O, no store
 * mutation. Lives in `src/lib/` so both `src/store/` and `src/features/rag/`
 * can depend on it without crossing the feature boundary (STANDARDS.md §9
 * forbids store → feature imports).
 */
export function deriveProjectStatus(
  progress: IndexProgress | null,
  existing: RagProject
): ProjectStatusPatch {
  const retryAttempts =
    progress?.phase === 'discoveringFiles'
      ? progress.retryAttempt > 0
        ? progress.retryAttempt // Explicit retry attempt signal
        : 0 // Fresh indexing operation
      : (existing.retryAttempts ?? 0);

  const lastError =
    progress?.phase === 'failed' && progress.message
      ? progress.message
      : (existing.lastError ?? null);

  const status: ProjectStatus = progress
    ? progress.phase === 'completed'
      ? 'ready'
      : progress.phase === 'failed'
        ? 'error'
        : progress.phase === 'cancelled'
          ? 'cancelled'
          : 'indexing'
    : existing.status;

  return { status, retryAttempts, lastError };
}
