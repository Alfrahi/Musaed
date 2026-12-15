/**
 * Validates i18n JSON files for:
 * 1. Key parity between en.json and ar.json (no missing keys in either).
 * 2. Key naming convention: `feature.subfeature.key` (dot-separated, lowercase).
 * 3. t()/translate() literal existence: every static string-literal key used
 *    in the web source must resolve against en.json (a missing key would be
 *    rendered to users as the raw key itself).
 *
 * Usage: pnpm validate:i18n
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { getLeafKeys, compareParity } from './i18n-parity.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LOCALES_DIR = resolve(__dirname, '..', 'apps', 'web', 'locales');
const WEB_SRC_DIR = resolve(__dirname, '..', 'apps', 'web', 'src');

// ── Helpers ────────────────────────────────────────────────

/**
 * @param {string} lang
 * @returns {Record<string, unknown>}
 */
function loadDict(lang) {
  const filePath = resolve(LOCALES_DIR, `${lang}.json`);
  if (!existsSync(filePath)) {
    console.error(`❌ Missing locale file: ${filePath}`);
    process.exit(1);
  }
  const raw = readFileSync(filePath, 'utf-8');
  return JSON.parse(raw);
}

// ── Validation 1: Key parity ───────────────────────────────

function validateKeyParity() {
  const en = loadDict('en');
  const ar = loadDict('ar');

  const { missingInAr, missingInEn } = compareParity(en, ar);

  if (missingInAr.length === 0 && missingInEn.length === 0) {
    console.log('✅ Key parity: en.json and ar.json are synchronized.');
    return true;
  }

  console.error('❌ Key parity check failed:');
  for (const k of missingInAr) {
    console.error(`   Missing in ar.json: ${k}`);
  }
  for (const k of missingInEn) {
    console.error(`   Missing in en.json: ${k}`);
  }
  return false;
}

// ── Validation 2: Key naming convention ────────────────────

/**
 * Valid keys follow: feature[.subfeature...].leafKey
 * Each segment must start with lowercase or digit, contain alphanumeric chars
 * and underscores. camelCase segments are valid (e.g. "sidebar.noConversations").
 * Numeric-only segments are valid for lookup keys (e.g. "retention.30").
 */
const VALID_KEY_RE = /^[a-z0-9][a-zA-Z0-9_]*(\.[a-z0-9][a-zA-Z0-9_]*)*$/;

function validateKeyNaming() {
  const en = loadDict('en');
  const enKeys = getLeafKeys(en);

  const invalid = enKeys.filter((k) => !VALID_KEY_RE.test(k));

  if (invalid.length === 0) {
    console.log('✅ Key naming: all keys follow the `feature.subfeature.key` convention.');
    return true;
  }

  console.error('❌ Key naming convention violations:');
  for (const k of invalid) {
    console.error(
      `   Invalid key: "${k}" — must be lowercase dot-separated (e.g. "sidebar.noConversations").`,
    );
  }
  return false;
}

// ── Validation 3: t()/translate() literal existence ─────────

const SOURCE_FILE_RE = /\.(ts|tsx|js|jsx)$/;
// Test files are excluded: they deliberately exercise missing-key fallback
// paths with fake keys, which is not a user-facing surface.
const TEST_FILE_RE = /\.(test|spec)\.[jt]sx?$/;

// Extraction uses the TypeScript parser (a workspace root devDependency) so
// the scan is lexically correct: comments, JSX text, and non-call string
// literals can never be mistaken for call sites, escaped quotes are decoded
// into the cooked key, and whitespace before the call parenthesis is
// irrelevant. Both i18n entry points are free identifiers — the `t`
// destructured from the translation hook and the module-level `translate`
// export.
const I18N_CALL_NAMES = new Set(['t', 'translate']);

function extractI18nKeys(source, fileName) {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ false
  );
  const staticKeys = [];
  const dynamicPrefixes = [];

  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      I18N_CALL_NAMES.has(node.expression.text) &&
      node.arguments.length > 0
    ) {
      const firstArg = node.arguments[0];
      if (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) {
        staticKeys.push(firstArg.text);
      } else if (ts.isTemplateExpression(firstArg)) {
        // The template head's cooked text is the static portion before the
        // first `${` substitution.
        dynamicPrefixes.push(firstArg.head.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return { staticKeys, dynamicPrefixes };
}

/**
 * Prefixes of keys whose full form is completed dynamically at runtime via
 * template literals (e.g. t(`settings.themes.${id}`)). The literal-existence
 * check cannot resolve them to a single key, so each family is allowlisted
 * here as a deliberate, reviewed decision — adding a new template family
 * requires an entry here. A prefix qualifies only when it extends an
 * allowlisted family (an exact or deeper dotted path). The keys under every
 * family stay synchronized between en.json and ar.json through the parity
 * check above.
 */
const DYNAMIC_PREFIX_ALLOWLIST = [
  'common.', // `common.${language}` names and `common.units.${unit}` byte suffixes
  'settings.themes.', // `settings.themes.${themeId}` theme display names
  'rag.indexPhase.', // `rag.indexPhase.${phase}` indexing-phase labels
  'sidebar.', // `sidebar.${group}` sidebar date-group headings
];

/** Recursively collect non-test source files under the web src tree. */
function collectSourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (SOURCE_FILE_RE.test(entry.name) && !TEST_FILE_RE.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** True when `key` resolves to a string leaf in the given dictionary. */
function resolvesToLeaf(dict, key) {
  let current = dict;
  for (const part of key.split('.')) {
    if (current && typeof current === 'object' && part in current) {
      current = current[part];
    } else {
      return false;
    }
  }
  return typeof current === 'string';
}

/** A template prefix is covered when it extends an allowlisted family. */
function isAllowlistedDynamicPrefix(prefix) {
  return DYNAMIC_PREFIX_ALLOWLIST.some((allowed) => prefix.startsWith(allowed));
}

function validateTLiteralKeys() {
  const en = loadDict('en');
  const missingStatic = new Map(); // key -> Set(relative file paths)
  const unlistedDynamic = new Map(); // template prefix -> Set(relative file paths)

  for (const filePath of collectSourceFiles(WEB_SRC_DIR)) {
    const rel = relative(WEB_SRC_DIR, filePath);
    const source = readFileSync(filePath, 'utf-8');
    const { staticKeys, dynamicPrefixes } = extractI18nKeys(source, filePath);

    for (const key of staticKeys) {
      if (!resolvesToLeaf(en, key)) {
        if (!missingStatic.has(key)) missingStatic.set(key, new Set());
        missingStatic.get(key).add(rel);
      }
    }

    for (const prefix of dynamicPrefixes) {
      if (!isAllowlistedDynamicPrefix(prefix)) {
        if (!unlistedDynamic.has(prefix)) unlistedDynamic.set(prefix, new Set());
        unlistedDynamic.get(prefix).add(rel);
      }
    }
  }

  if (missingStatic.size === 0 && unlistedDynamic.size === 0) {
    console.log('✅ Literal existence: every t()/translate() literal resolves against en.json.');
    return true;
  }

  console.error('❌ t()/translate() literal existence check failed:');
  for (const [key, files] of missingStatic) {
    console.error(
      `   Missing key in en.json: "${key}" (used in ${[...files].sort().join(', ')})`,
    );
  }
  for (const [prefix, files] of unlistedDynamic) {
    console.error(
      `   Dynamic key template \`${prefix}\${…}\` has no allowlisted prefix (used in ${[...files].sort().join(', ')}). Add its prefix to DYNAMIC_PREFIX_ALLOWLIST or use a static key.`,
    );
  }
  return false;
}

// ── Main ───────────────────────────────────────────────────

function main() {
  console.log('🌐 Validating i18n keys...\n');

  const parityOk = validateKeyParity();
  const namingOk = validateKeyNaming();
  const literalsOk = validateTLiteralKeys();

  console.log(''); // blank line before summary

  if (parityOk && namingOk && literalsOk) {
    console.log('🎉 All i18n validations passed.');
    process.exit(0);
  } else {
    console.error('💥 i18n validation failed. Fix the issues above before committing.');
    process.exit(1);
  }
}

main();