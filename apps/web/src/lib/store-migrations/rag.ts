/**
 * RAG store migrations.
 *
 * Zustand's persist middleware owns schema evolution for this store: on
 * rehydration it compares the persisted envelope's `version` with the store
 * version and calls `migrate(persistedState, version)` on mismatch, passing
 * the inner persisted state (not the envelope). These helpers implement that
 * migration: version transforms are applied strictly in order from the
 * persisted version up to the current schema, and the entry point never
 * throws — a failed migration degrades to a best-effort salvage of the raw
 * persisted fields so hydration always proceeds.
 *
 * Version history (applied to the persisted project map):
 * - v1: Normalize arbitrary legacy state into the v1 shape (defaults for
 *       top-level fields, projectIds synced with the project keys).
 * - v2: Per-project defaults backfill (timestamps, counters, status) plus
 *       projectIds normalization.
 * - v3: Add retryAttempts/lastError for indexing retry state.
 */

import { RagProjectSchema, type RagProject, type SearchResult } from '@musaed/contracts';
import { z } from 'zod';
import { logger } from '@/lib/logger';

/** Current RAG store schema version; matches the store's `version`. */
export const RAG_STORE_VERSION = 3;

/**
 * Pre-v1 legacy schema (no required fields, no status sync).
 * Strict passthrough to tolerate any legacy persisted partial.
 */
const RagStateV0Schema = z
  .object({
    projects: z.record(z.string(), z.unknown()).optional().default({}),
    projectIds: z.array(z.string()).optional().default([]),
    activeProjectId: z.string().nullable().optional().default(null),
    searchResults: z.array(z.unknown()).optional().default([]),
    isSearching: z.boolean().optional().default(false),
  })
  .passthrough();

/**
 * Partial schema for v1 projects (before migration to v2).
 * Allows missing fields that will be added during migration.
 */
const RagProjectV1Schema = RagProjectSchema.partial().extend({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  embeddingModel: z.string(),
  ignorePatterns: z.array(z.string()),
});

/**
 * Partial schema for v1 data (before migration).
 */
const RagStateV1Schema = z
  .object({
    projects: z.record(z.string(), RagProjectV1Schema),
    projectIds: z.array(z.string()),
    activeProjectId: z.string().nullable(),
  })
  .passthrough();

/**
 * RAG state shape for migration purposes (avoids circular import).
 */
export interface RagStateShape {
  projects: Record<string, RagProject>;
  projectIds: string[];
  activeProjectId: string | null;
  searchResults: SearchResult[];
  isSearching: boolean;
}

/** Syncs projectIds with the actual project keys (drops orphans, appends missing). */
function normalizeProjectIds(projects: Record<string, RagProject>, projectIds: string[]): string[] {
  const ids = projectIds.filter((id) => id in projects);
  for (const id of Object.keys(projects)) {
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * v0 → v1: normalise arbitrary legacy persisted state into the v1 shape:
 * asserts top-level fields exist with safe defaults and filters `projectIds`
 * to ids that actually have a project entry (backfilling any missing keys).
 * Idempotent: re-running on already-v1 state is a no-op.
 */
export function migrateRagStateToV1(data: unknown): Partial<RagStateShape> {
  const parsed = RagStateV0Schema.parse(data);

  const projects = parsed.projects as Record<string, RagProject>;
  const projectIds = normalizeProjectIds(projects, parsed.projectIds ?? []);

  const rawRecord = parsed as unknown as {
    searchResults?: SearchResult[];
    isSearching?: boolean;
  };

  return {
    projects,
    projectIds,
    activeProjectId: parsed.activeProjectId,
    searchResults: rawRecord.searchResults ?? [],
    isSearching: rawRecord.isSearching ?? false,
  };
}

/**
 * v1 → v2: per-project defaults backfill (createdAt/updatedAt/indexedAt,
 * counters, status) and projectIds normalization. Idempotent: fields already
 * present are preserved.
 */
export function migrateRagStateToV2(data: unknown): Partial<RagStateShape> {
  // Use v1 schema to allow partial data, then transform to v2
  const parsed = RagStateV1Schema.parse(data);

  // Ensure all projects have all required fields and status
  const migratedProjects = {} as Record<string, RagProject>;
  for (const [id, project] of Object.entries(parsed.projects)) {
    migratedProjects[id] = {
      id: project.id,
      name: project.name,
      path: project.path,
      embeddingModel: project.embeddingModel,
      ignorePatterns: project.ignorePatterns ?? [],
      createdAt: project.createdAt ?? new Date().toISOString(),
      updatedAt: project.updatedAt ?? new Date().toISOString(),
      indexedAt: project.indexedAt ?? null,
      fileCount: project.fileCount ?? 0,
      chunkCount: project.chunkCount ?? 0,
      totalBytes: project.totalBytes ?? 0,
      status: project.status ?? 'idle',
      retryAttempts: project.retryAttempts ?? 0,
      lastError: project.lastError ?? null,
    };
  }

  return {
    projects: migratedProjects,
    projectIds: normalizeProjectIds(migratedProjects, []),
    activeProjectId: parsed.activeProjectId,
    searchResults: (parsed as { searchResults?: SearchResult[] }).searchResults ?? [],
    isSearching: (parsed as { isSearching?: boolean }).isSearching ?? false,
  };
}

/**
 * v2 → v3: adds retryAttempts and lastError fields to track indexing retry
 * state. Idempotent: if the input already carries these fields the data is
 * returned unchanged.
 */
export function migrateRagStateToV3(data: unknown): Partial<RagStateShape> {
  // Detect if data already includes retry fields (already at v3)
  if (typeof data === 'object' && data !== null && 'projects' in data) {
    const projects = (data as { projects?: Record<string, unknown> }).projects;
    if (projects) {
      const firstKey = Object.keys(projects)[0];
      const firstProject = firstKey ? projects[firstKey] : undefined;
      const fp = firstProject as object | undefined;
      if (fp && ('retryAttempts' in fp || 'lastError' in fp)) {
        return data as Partial<RagStateShape>;
      }
    }
  }

  // Otherwise perform standard v2 → v3 migration.
  const v2Data = migrateRagStateToV2(data);

  const migratedProjects = {} as Record<string, RagProject>;
  for (const [id, project] of Object.entries(v2Data.projects || {})) {
    migratedProjects[id] = {
      ...project,
      retryAttempts: 0,
      lastError: null,
    };
  }

  return {
    ...v2Data,
    projects: migratedProjects,
  };
}

const RAG_TRANSFORMS: Record<number, (data: unknown) => Partial<RagStateShape>> = {
  1: migrateRagStateToV1,
  2: migrateRagStateToV2,
  3: migrateRagStateToV3,
};

/** The persisted (partialize) shape of the RAG store. */
interface PersistedRagState {
  projects: Record<string, RagProject>;
  projectIds: string[];
  activeProjectId: string | null;
}

/**
 * Best-effort salvage used when a transform fails: keeps whatever raw
 * persisted fields are shape-valid instead of discarding user data, with
 * safe defaults for everything else.
 */
function salvagePersistedRag(persistedState: unknown): PersistedRagState {
  const raw =
    typeof persistedState === 'object' && persistedState !== null
      ? (persistedState as Record<string, unknown>)
      : {};
  const projects =
    typeof raw.projects === 'object' && raw.projects !== null
      ? (raw.projects as Record<string, RagProject>)
      : {};
  const rawIds = Array.isArray(raw.projectIds)
    ? (raw.projectIds as unknown[]).filter((id): id is string => typeof id === 'string')
    : [];
  return {
    projects,
    projectIds: normalizeProjectIds(projects, rawIds),
    activeProjectId: typeof raw.activeProjectId === 'string' ? raw.activeProjectId : null,
  };
}

/**
 * Migrates persisted RAG state to the current schema version.
 *
 * Called by the RAG store's persist config; `version` is the version stored
 * in the persisted envelope (0 for pre-versioned payloads) and
 * `persistedState` is the inner persisted state. Transforms run in strictly
 * ascending version order. Never throws: on a transform failure the raw
 * persisted fields are salvaged (shape-valid data is kept, the rest defaults)
 * and the failure is logged, so hydration always proceeds.
 */
export function migrateRagPersisted(persistedState: unknown, version: number): PersistedRagState {
  try {
    let state: Partial<RagStateShape> = {};
    if (typeof persistedState === 'object' && persistedState !== null) {
      state = persistedState;
    }
    for (let target = version + 1; target <= RAG_STORE_VERSION; target++) {
      const transform = RAG_TRANSFORMS[target];
      if (transform) {
        state = transform(state);
      }
    }
    return {
      projects: state.projects ?? {},
      projectIds: normalizeProjectIds(state.projects ?? {}, state.projectIds ?? []),
      activeProjectId: state.activeProjectId ?? null,
    };
  } catch (error) {
    logger.error('RAG store migration failed; keeping raw persisted project data', {
      fromVersion: version,
      error: String(error),
    });
    return salvagePersistedRag(persistedState);
  }
}
