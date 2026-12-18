#!/usr/bin/env node

/**
 * Codegen: validation-limits.ts → generated_validation.rs
 *          constants.ts        → generated_defaults.rs
 *
 * Reads the TypeScript sources of truth (`packages/contracts/src/validation-limits.ts`
 * and `packages/contracts/src/constants.ts`), evaluates the exported constants, and
 * writes Rust files carrying the same data so that frontend and backend validation
 * limits and application defaults cannot drift apart.
 *
 * Usage:
 *   pnpm codegen:validation          # write generated files
 *   pnpm codegen:validation --check   # diff only, exit 1 on mismatch
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const TS_SRC = resolve(ROOT, 'packages/contracts/src/validation-limits.ts');
const RUST_DST = resolve(ROOT, 'src-tauri/src/generated_validation.rs');

const TS_CONSTANTS_SRC = resolve(ROOT, 'packages/contracts/src/constants.ts');
const DEFAULTS_DST = resolve(ROOT, 'src-tauri/src/generated_defaults.rs');

// ---------------------------------------------------------------------------
// 1. Parse the TypeScript file
// ---------------------------------------------------------------------------

function parseTsFile(tsContent) {
  const constants = {};
  const comments = {};

  const lines = tsContent.split('\n');
  let pendingComment = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    // Collect JSDoc comments
    if (line.startsWith('/**')) {
      const parts = [];
      // Could be single-line: /** text */ or multi-line
      let j = i;
      let closed = false;
      while (j < lines.length) {
        let cl = lines[j].trim();
        if (j === i && cl.startsWith('/**')) cl = cl.slice(3);
        if (cl.endsWith('*/')) {
          cl = cl.slice(0, -2);
          closed = true;
        }
        if (cl.startsWith('*')) cl = cl.slice(1);
        cl = cl.trim();
        if (cl) parts.push(cl);
        if (closed) break;
        j++;
      }
      pendingComment = parts.join(' ');
      continue;
    }

    // Match: export const NAME = VALUE;
    const constMatch = line.match(
      /^export\s+const\s+([A-Z_][A-Z0-9_]*)\s*=\s*(.+?)(?:\s+as\s+const)?\s*;/
    );
    if (constMatch) {
      const name = constMatch[1];
      let rawValue = constMatch[2].trim();

      if (pendingComment) {
        comments[name] = pendingComment;
        pendingComment = '';
      }

      // Parse value
      if (rawValue.startsWith('[')) {
        constants[name] = parseArrayValue(rawValue);
      } else if (rawValue.startsWith("'") || rawValue.startsWith('"')) {
        constants[name] = rawValue.slice(1, -1);
      } else if (/^-?\d+(\.\d+)?$/.test(rawValue)) {
        constants[name] = parseFloat(rawValue);
      } else {
        // Numeric expression — evaluate safely
        try {
          // eslint-disable-next-line no-eval
          constants[name] = eval(rawValue);
        } catch {
          console.error(`Failed to evaluate constant ${name} = ${rawValue}`);
          process.exit(1);
        }
      }
    } else if (!line.startsWith('//') && !line.startsWith('*') && !line.startsWith('/*')) {
      // Not a comment or constant — reset pending comment only if it's non-doc content
      // (blank lines between doc and const are fine)
      if (line !== '' && !line.startsWith('export')) {
        pendingComment = '';
      }
    }
  }

  return { constants, comments };
}

function parseArrayValue(raw) {
  const inner = raw.slice(1, -1).trim();
  if (inner.length === 0) return [];

  const items = [];
  let current = '';
  let depth = 0;
  let inString = false;
  let stringChar = '';

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];

    if (inString) {
      if (ch === stringChar) {
        inString = false;
      }
      current += ch;
    } else if (ch === "'" || ch === '"') {
      inString = true;
      stringChar = ch;
      current += ch;
    } else if (ch === '[') {
      depth++;
      current += ch;
    } else if (ch === ']') {
      depth--;
      current += ch;
    } else if (ch === ',' && depth === 0) {
      items.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }

  if (current.trim()) {
    items.push(current.trim());
  }

  return items.map((item) => {
    if (item.startsWith("'") || item.startsWith('"')) {
      return item.slice(1, -1);
    }
    const num = Number(item);
    if (!isNaN(num)) return num;
    try {
      // eslint-disable-next-line no-eval
      return eval(item);
    } catch {
      return item;
    }
  });
}

// ---------------------------------------------------------------------------
// 2. Categorise constants
// ---------------------------------------------------------------------------

const CHAT_CONSTS = [
  'MAX_MODEL_NAME_LEN',
  'MAX_REQUEST_ID_LEN',
  'MAX_MESSAGE_CONTENT_LEN',
  'MAX_MESSAGES_COUNT',
  'MAX_IMAGES_PER_MESSAGE',
  'MAX_IMAGE_B64_LEN',
  'MAX_TOTAL_IMAGE_B64_LEN',
  'MAX_LOG_ENTRY_LEN',
  'MAX_LOG_CLEAR_TOKEN_LEN',
  'MAX_TITLE_INPUT_LEN',
  'MAX_ROLE_LEN',
  // Key-value store
  'MAX_STORE_FILENAME_LEN',
  'MAX_STORE_KEY_LEN',
  'MAX_STORE_VALUE_LEN',
  // Structured logging
  'MAX_FEATURE_NAME_LEN',
  'MAX_ACTION_NAME_LEN',
  'MAX_TRACE_MESSAGE_LEN',
  'MAX_TRACE_CONTEXT_FIELDS',
  'MAX_TRACE_CONTEXT_VALUE_LEN',
  'TEMPERATURE_RANGE',
  'TOP_K_RANGE',
  'TOP_P_RANGE',
  'NUM_PREDICT_RANGE',
  'NUM_CTX_RANGE',
  'MAX_STOP_SEQUENCES',
  'MAX_STOP_SEQUENCE_LEN',
];

const ALLOWED_VALUES = ['VALID_ROLES', 'VALID_LANGUAGES'];

const RAG_CONSTS = [
  'MAX_PROJECT_NAME_LEN',
  'MAX_PROJECT_PATH_LEN',
  'MAX_IGNORE_PATTERNS',
  'MAX_IGNORE_PATTERN_LEN',
  'MAX_SEARCH_QUERY_LEN',
  'MAX_TOP_K',
  'MIN_TOP_K',
  'MAX_THRESHOLD',
  'MIN_THRESHOLD',
  'MAX_FILE_CHUNKS_QUERY',
  'MAX_FILE_PATH_LEN',
  'MAX_FILE_READ_LEN',
  'MAX_FILE_WRITE_LEN',
  'MAX_RAG_CONTEXT_CHARS',
];

// Constants that are f32 in Rust (floats, not integers)
const F32_CONSTS = new Set(['MAX_THRESHOLD', 'MIN_THRESHOLD']);

// Ranges that are (f32, f32) in Rust
const F32_RANGES = new Set(['TEMPERATURE_RANGE', 'TOP_P_RANGE']);

// Ranges that are (i32, i32) in Rust — can hold negative sentinels
const I32_RANGES = new Set(['NUM_PREDICT_RANGE']);

// ---------------------------------------------------------------------------
// 3. Generate Rust code
// ---------------------------------------------------------------------------

function formatRustValue(name, value) {
  if (Array.isArray(value)) {
    if (typeof value[0] === 'string') {
      const items = value.map((s) => `"${s}"`).join(', ');
      return `&[${items}]`;
    }
    // Numeric range
    if (F32_RANGES.has(name)) {
      const a = value[0];
      const b = value[1];
      return `(${a}${a % 1 === 0 ? '.0' : ''}, ${b}${b % 1 === 0 ? '.0' : ''})`;
    }
    // Integer range
    return `(${value[0]}, ${value[1]})`;
  }
  if (typeof value === 'string') return `"${value}"`;
  if (F32_CONSTS.has(name)) {
    return `${value}${value % 1 === 0 ? '.0' : ''}`;
  }
  if (Number.isInteger(value)) return value.toString();
  return value.toString();
}

function rustType(name, value) {
  if (Array.isArray(value)) {
    if (typeof value[0] === 'string') return '&[&str]';
    if (F32_RANGES.has(name)) return '(f32, f32)';
    if (I32_RANGES.has(name)) return '(i32, i32)';
    return '(u32, u32)';
  }
  if (typeof value === 'string') return '&str';
  if (F32_CONSTS.has(name)) return 'f32';
  if (Number.isInteger(value)) return 'usize';
  return 'f32';
}

function generateRust(tsContent) {
  const { constants, comments } = parseTsFile(tsContent);

  function decl(name) {
    const value = constants[name];
    const comment = comments[name];
    const lines = [];
    if (comment) lines.push(`/// ${comment}`);
    lines.push(`pub const ${name}: ${rustType(name, value)} = ${formatRustValue(name, value)};`);
    return lines.join('\n');
  }

  const chatDecls = CHAT_CONSTS.map(decl).join('\n\n');
  const allowedDecls = ALLOWED_VALUES.map(decl).join('\n\n');
  const ragDecls = RAG_CONSTS.map(decl).join('\n\n');

  const now = new Date().toISOString().split('T')[0];

  return `//! AUTO-GENERATED by scripts/codegen-validation.mjs
//! Source of truth: packages/contracts/src/validation-limits.ts
//! DO NOT EDIT THIS FILE MANUALLY — changes will be overwritten.
//! Regenerate with: pnpm codegen:validation
//! Generated: ${now}

// ====================== CHAT / OLLAMA LIMITS ======================

${chatDecls}

// ====================== ALLOWED VALUES ======================

${allowedDecls}

// ====================== RAG LIMITS ======================

${ragDecls}
`;
}

// ---------------------------------------------------------------------------
// 4. Defaults: constants.ts → generated_defaults.rs
// ---------------------------------------------------------------------------

// ChatSettings field descriptors: the TS property name as written in
// DEFAULT_SETTINGS, the Rust field name (serde rename_all = "camelCase"
// maps them back together), and the Rust type the emitted literal must
// satisfy. Order follows the TS constant; struct-literal order does not
// affect the compiled result.
const CHAT_SETTINGS_FIELDS = [
  { ts: 'temperature', rust: 'temperature', type: 'f64' },
  { ts: 'topK', rust: 'top_k', type: 'i32' },
  { ts: 'topP', rust: 'top_p', type: 'f64' },
  { ts: 'numPredict', rust: 'num_predict', type: 'i32' },
  { ts: 'numCtx', rust: 'num_ctx', type: 'i32' },
  { ts: 'stop', rust: 'stop', type: 'StringList' },
  { ts: 'systemPrompt', rust: 'system_prompt', type: 'String' },
  { ts: 'ollamaUrl', rust: 'ollama_url', type: 'String' },
  { ts: 'language', rust: 'language', type: 'String' },
  { ts: 'theme', rust: 'theme', type: 'String' },
  { ts: 'hasDetectedLanguage', rust: 'has_detected_language', type: 'bool' },
  { ts: 'enterToSend', rust: 'enter_to_send', type: 'bool' },
  { ts: 'chatRetentionDays', rust: 'chat_retention_days', type: 'i32' },
  { ts: 'enableLatex', rust: 'enable_latex', type: 'bool' },
  { ts: 'enableMermaid', rust: 'enable_mermaid', type: 'bool' },
  { ts: 'density', rust: 'density', type: 'f64' },
  { ts: 'sidebarWidth', rust: 'sidebar_width', type: 'u32' },
  { ts: 'sidebarCollapsed', rust: 'sidebar_collapsed', type: 'bool' },
  { ts: 'closeToTray', rust: 'close_to_tray', type: 'bool' },
  { ts: 'showTokenIndicator', rust: 'show_token_indicator', type: 'bool' },
];

/**
 * Extract the object literal assigned to an exported constant, honoring
 * braces inside string values.
 */
function extractObjectLiteral(tsContent, constName) {
  const marker = `export const ${constName}`;
  const nameStart = tsContent.indexOf(marker);
  if (nameStart === -1) {
    throw new Error(`Could not find ${marker} in ${TS_CONSTANTS_SRC}`);
  }
  const objStart = tsContent.indexOf('{', tsContent.indexOf('=', nameStart));
  if (objStart === -1) {
    throw new Error(`Could not find the object literal of ${constName}`);
  }

  let depth = 0;
  let inString = false;
  let stringChar = '';
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = objStart; i < tsContent.length; i++) {
    const ch = tsContent[i];
    const next = tsContent[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      if (ch === '\\') {
        i++;
      } else if (ch === stringChar) {
        inString = false;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
    } else if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
    } else if (ch === "'" || ch === '"') {
      inString = true;
      stringChar = ch;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return tsContent.slice(objStart, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced braces in the object literal of ${constName}`);
}

/** Evaluate an extracted TS object literal (after stripping `as` casts). */
function evaluateObjectLiteral(literal, constName) {
  // Only the array-cast form occurs inside the extracted literals (`as const`
  // trails the closing brace and is never sliced). Other casts are left in
  // place so evaluation fails loudly instead of corrupting a value.
  const stripped = literal.replace(/\s+as\s+string\[\]/g, '');
  let value;
  try {
    value = new Function(`"use strict"; return (${stripped});`)();
  } catch (err) {
    throw new Error(`Failed to evaluate ${constName}: ${err.message}`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${constName} did not evaluate to a plain object`);
  }
  return value;
}

/** Render one TS value as the Rust literal for the field's declared type. */
function rustLiteralFor(field, value) {
  const fail = (msg) => {
    throw new Error(
      `DEFAULT_SETTINGS.${field.ts}: ${msg} (expected ${field.type})`
    );
  };
  switch (field.type) {
    case 'f64': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        fail(`value ${JSON.stringify(value)} is not a finite number`);
      }
      const text = String(value);
      return /\.[0-9]|e/i.test(text) ? text : `${text}.0`;
    }
    case 'i32':
    case 'u32': {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        fail(`value ${JSON.stringify(value)} is not an integer`);
      }
      return String(value);
    }
    case 'bool': {
      if (typeof value !== 'boolean') fail(`value ${JSON.stringify(value)} is not a boolean`);
      return value ? 'true' : 'false';
    }
    case 'String': {
      if (typeof value !== 'string') fail(`value ${JSON.stringify(value)} is not a string`);
      return `${JSON.stringify(value)}.to_string()`;
    }
    case 'StringList': {
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        fail(`value ${JSON.stringify(value)} is not a string array`);
      }
      if (value.length === 0) return 'Vec::new()';
      return `vec![${value.map((item) => `${JSON.stringify(item)}.to_string()`).join(', ')}]`;
    }
    default:
      throw new Error(`Unknown field type "${field.type}" for DEFAULT_SETTINGS.${field.ts}`);
  }
}

function generateDefaults(tsContent) {
  const settings = evaluateObjectLiteral(
    extractObjectLiteral(tsContent, 'DEFAULT_SETTINGS'),
    'DEFAULT_SETTINGS'
  );

  // DEFAULT_MODEL_PARAMS documents itself as mirroring the sampling subset
  // of DEFAULT_SETTINGS; failing the codegen when they disagree keeps the
  // two TS constants from silently diverging.
  const modelParams = evaluateObjectLiteral(
    extractObjectLiteral(tsContent, 'DEFAULT_MODEL_PARAMS'),
    'DEFAULT_MODEL_PARAMS'
  );
  for (const [key, value] of Object.entries(modelParams)) {
    if (!(key in settings) || settings[key] !== value) {
      console.error(
        `DEFAULT_MODEL_PARAMS.${key} (${JSON.stringify(value)}) does not match ` +
          `DEFAULT_SETTINGS.${key} (${JSON.stringify(settings[key])}). The two ` +
          `constants mirror the same sampling defaults — update them together.`
      );
      process.exit(1);
    }
  }

  const fieldNames = CHAT_SETTINGS_FIELDS.map((field) => field.ts);
  const unknown = Object.keys(settings).filter((key) => !fieldNames.includes(key));
  if (unknown.length > 0) {
    console.error(
      `DEFAULT_SETTINGS has field(s) not covered by the codegen field table: ` +
        `${unknown.join(', ')}. Add them to CHAT_SETTINGS_FIELDS in ` +
        `scripts/codegen-validation.mjs and to the Rust ChatSettings struct.`
    );
    process.exit(1);
  }
  const missing = fieldNames.filter((name) => !(name in settings));
  if (missing.length > 0) {
    console.error(
      `DEFAULT_SETTINGS is missing field(s) required by the codegen field ` +
        `table: ${missing.join(', ')}. Update DEFAULT_SETTINGS and the Rust ` +
        `ChatSettings struct together.`
    );
    process.exit(1);
  }

  const fields = CHAT_SETTINGS_FIELDS.map(
    (field) => `            ${field.rust}: ${rustLiteralFor(field, settings[field.ts])},`
  ).join('\n');

  const now = new Date().toISOString().split('T')[0];

  // Line comments instead of doc comments: the file is pasted into
  // conversation/models.rs via include!, where inner doc comments would be
  // misplaced.
  return `// AUTO-GENERATED by scripts/codegen-validation.mjs
// Source of truth: packages/contracts/src/constants.ts (DEFAULT_SETTINGS)
// DO NOT EDIT THIS FILE MANUALLY — changes will be overwritten.
// Regenerate with: pnpm codegen:validation
// Included by: src-tauri/src/conversation/models.rs
// Generated: ${now}

impl Default for ChatSettings {
    fn default() -> Self {
        Self {
${fields}
        }
    }
}
`;
}

// ---------------------------------------------------------------------------
// 5. Main
// ---------------------------------------------------------------------------

function main() {
  const isCheck = process.argv.includes('--check');

  // Ignore the generation date so a check only compares real content.
  const stripDateHeader = (code) =>
    code
      .split('\n')
      .filter((l) => !/^\/\/!? Generated:/.test(l))
      .join('\n');

  const artifacts = [
    {
      label: 'generated_validation.rs',
      dst: RUST_DST,
      code: generateRust(readFileSync(TS_SRC, 'utf-8')),
    },
    {
      label: 'generated_defaults.rs',
      dst: DEFAULTS_DST,
      code: generateDefaults(readFileSync(TS_CONSTANTS_SRC, 'utf-8')),
    },
  ];

  for (const { label, dst, code } of artifacts) {
    if (isCheck) {
      if (!existsSync(dst)) {
        console.error(`❌ ${label} does not exist. Run \`pnpm codegen:validation\` to create it.`);
        process.exit(1);
      }
      const current = stripDateHeader(readFileSync(dst, 'utf-8'));
      const regenerate = stripDateHeader(code);
      if (current !== regenerate) {
        console.error(`❌ ${label} is out of date. Run \`pnpm codegen:validation\` to regenerate.`);
        process.exit(1);
      }
      console.log(`✅ ${label} is up to date.`);
    } else {
      writeFileSync(dst, code, 'utf-8');
      console.log(`✅ Generated ${dst}`);
    }
  }
}

try {
  main();
} catch (err) {
  console.error(`❌ ${err.message}`);
  process.exit(1);
}
