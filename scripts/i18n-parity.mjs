/**
 * Shared i18n key-parity helpers — the single implementation of the
 * leaf-key walk used by every i18n validation script (audit finding DUP-06).
 *
 * Consumers:
 *   - `scripts/validate-i18n.mjs`   (CI gate: parity + naming convention, plain Node)
 *   - `apps/web/scripts/check-i18n.ts`  (web i18n:check, via tsx)
 *   - `apps/web/scripts/sync-i18n.ts`   (web i18n:sync, via tsx)
 *
 * Semantics (previously duplicated with subtle drift):
 *   - Arrays are skipped: their elements never form leaf keys.
 *   - Any other non-object value is a leaf at its dot-separated path.
 */

/**
 * Recursively collect all leaf keys with dot-separated paths.
 * @param {unknown} obj - Parsed locale dictionary.
 * @param {string} prefix - Accumulated dot-separated path (internal).
 * @returns {string[]} Leaf key paths, e.g. ["settings.title", "chat.send"].
 */
export function getLeafKeys(obj, prefix = '') {
  if (Array.isArray(obj)) return [];
  if (typeof obj !== 'object' || obj === null) return [prefix];

  return Object.keys(obj).reduce((acc, key) => {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    const value = obj[key];
    return [...acc, ...getLeafKeys(value, fullKey)];
  }, []);
}

/**
 * Compare two locale dictionaries for key parity.
 * @param {unknown} en - Parsed en.json dictionary.
 * @param {unknown} ar - Parsed ar.json dictionary.
 * @returns {{ missingInAr: string[], missingInEn: string[] }} Keys present in
 *   one dictionary but absent from the other. Empty arrays on both sides
 *   mean the dictionaries are key-synchronized.
 */
export function compareParity(en, ar) {
  const enKeys = getLeafKeys(en);
  const arKeys = getLeafKeys(ar);

  return {
    missingInAr: enKeys.filter((k) => !arKeys.includes(k)),
    missingInEn: arKeys.filter((k) => !enKeys.includes(k)),
  };
}
