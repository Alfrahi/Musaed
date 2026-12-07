import en from '../locales/en.json';
import ar from '../locales/ar.json';
// Shared leaf-key walk from the repo root's scripts/ directory — same
// cross-workspace pattern as ../../eslint.config.mjs; requires a full
// workspace checkout (audit finding 8).
import { getLeafKeys } from '../../../scripts/i18n-parity.mjs';
import { writeFileSync } from 'fs';
import { logger } from '@/lib/logger';
import path from 'path';

type Dictionary = { [key: string]: string | Dictionary | string[] };
const enAny = en as Dictionary;
const arAny = ar as Dictionary;

// Leaf-key walk shared with the root validator (audit finding DUP-06).
const enKeys = new Set(getLeafKeys(en));
const arKeys = new Set(getLeafKeys(ar));

// Add missing keys with empty string values
for (const key of [...enKeys].filter((k) => !arKeys.has(k))) {
  arAny[key] = '';
}
for (const key of [...arKeys].filter((k) => !enKeys.has(k))) {
  enAny[key] = '';
}

const enPath = path.resolve(__dirname, '../locales/en.json');
const arPath = path.resolve(__dirname, '../locales/ar.json');
writeFileSync(enPath, JSON.stringify(en, null, 2));
writeFileSync(arPath, JSON.stringify(ar, null, 2));
logger.info('✅ i18n keys synchronized between en.json and ar.json');
