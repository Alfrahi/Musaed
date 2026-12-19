import { callInternal } from './transport';

/**
 * Migration API — reports backend SQLite schema migration state
 * (conversations) for the Settings/Diagnostics surface.
 *
 * Only the read-only commands are exposed. The destructive
 * `cmd_run_migrations`/`cmd_rollback_migrations` commands are deliberately
 * unreachable from the webview (registered for the ACL validator but not
 * granted to any capability), so the frontend intentionally defines no
 * wrappers for them. Frontend store schema evolution runs natively inside
 * each zustand store's `migrate` — see docs/migration-framework.md.
 */
export const migrationApi = {
  /**
   * Reports current vs latest version for a target database.
   * @param target - 'conversations'
   * @returns Migration status including `needsMigration` flag
   */
  status: (target: 'conversations') => callInternal('cmd_get_migration_status', { target }),
  /**
   * Lists the available migration steps for a target database.
   * @param target - 'conversations'
   * @returns Array of migration info (version, description, isRollbackable)
   */
  list: (target: 'conversations') => callInternal('cmd_list_migrations', { target }),
};
