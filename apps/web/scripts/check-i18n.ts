import en from '../locales/en.json';
import ar from '../locales/ar.json';
// Shared leaf-key walk from the repo root's scripts/ directory. This
// cross-workspace relative import matches the established repo pattern
// (e.g. this workspace's lint script consumes ../../eslint.config.mjs) and
// requires a full workspace checkout — which is how every pnpm script in
// this repo runs (audit finding 8).
import { compareParity } from '../../../scripts/i18n-parity.mjs';

/**
 * Key-parity gate for the web app's locale dictionaries (part of
 * `pnpm validate` via the web workspace's `i18n:check`). The leaf-key walk
 * is shared with the root naming-convention validator — see
 * `scripts/i18n-parity.mjs` (audit finding DUP-06).
 */
const { missingInAr, missingInEn } = compareParity(en, ar);

if (missingInAr.length > 0 || missingInEn.length > 0) {
  console.error('❌ I18n Sync Check Failed:');
  missingInAr.forEach((k) => console.error(` - Missing in ar.json: ${k}`));
  missingInEn.forEach((k) => console.error(` - Missing in en.json: ${k}`));
  process.exit(1);
} else {
  console.log('✅ I18n Sync Check Passed: English and Arabic keys are synchronized.');
  process.exit(0);
}
