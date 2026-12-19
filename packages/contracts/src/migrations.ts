/**
 * Backend Migration Contracts
 *
 * Wire contracts for the backend SQLite migration commands exposed through
 * the typed IPC bridge (`migrationApi` in `apps/web/src/lib/ipc/migration.ts`).
 * Only the read-only surface is frontend-reachable: `cmd_get_migration_status`
 * and `cmd_list_migrations`. The destructive `cmd_run_migrations` /
 * `cmd_rollback_migrations` commands remain registered for the ACL validator
 * but are granted to no capability, so the webview cannot invoke them and the
 * frontend defines no wrappers for them.
 *
 * Frontend store schema evolution does not use IPC at all: each zustand store
 * migrates its own persisted state natively (see
 * `apps/web/src/lib/store-migrations/` and docs/migration-framework.md).
 *
 * @module migrations
 */

import { z } from 'zod';

/**
 * IPC response for migration operations.
 */
export const RunMigrationsResponseSchema = z.object({
  success: z.boolean(),
  fromVersion: z.number().int(),
  toVersion: z.number().int(),
  appliedMigrations: z.array(z.number().int()),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
    })
    .optional(),
});

export type RunMigrationsResponse = z.infer<typeof RunMigrationsResponseSchema>;

/**
 * Version info returned by migration status queries.
 */
export const MigrationStatusSchema = z.object({
  target: z.enum(['conversations']),
  currentVersion: z.number().int(),
  latestVersion: z.number().int(),
  needsMigration: z.boolean(),
  lastMigratedAt: z.string().datetime().optional(),
});

export type MigrationStatus = z.infer<typeof MigrationStatusSchema>;

/**
 * Metadata for a single available migration step, returned by `cmd_list_migrations`.
 */
export const MigrationInfoSchema = z.object({
  version: z.number().int(),
  description: z.string(),
  isRollbackable: z.boolean(),
});

export type MigrationInfo = z.infer<typeof MigrationInfoSchema>;
