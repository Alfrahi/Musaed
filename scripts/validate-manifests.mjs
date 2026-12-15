#!/usr/bin/env node
"use strict";

import { readFileSync, readdirSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, "..");
const FEATURES_DIR = join(PROJECT_ROOT, "apps/web/src/features");
const STORE_DIR = join(PROJECT_ROOT, "apps/web/src/store");
const SRC_DIR = join(PROJECT_ROOT, "apps/web/src");
const IPC_TS = join(PROJECT_ROOT, "apps/web/src/lib/ipc.ts");
const IPC_DIR = join(PROJECT_ROOT, "apps/web/src/lib/ipc");

/**
 * Commands that are infrastructure / cross-cutting and may be called from
 * any feature without being declared in a feature manifest.
 *
 * Single source of truth: `SHARED_COMMANDS` in
 * `packages/contracts/src/command-versions.ts`. The list is extracted from
 * that source text at runtime so the two copies can never drift (audit
 * finding DUP-07 — the previously hard-coded list here had silently fallen
 * out of sync with the contracts package).
 *
 * @returns {Set<string>} - The shared command names.
 */
function loadSharedCommands() {
  const contractsSource = readFileSync(
    join(PROJECT_ROOT, "packages", "contracts", "src", "command-versions.ts"),
    "utf-8"
  );
  const block = contractsSource.match(/export const SHARED_COMMANDS = \{([\s\S]*?)\} as const/);
  if (!block) {
    console.error(
      "❌ Could not parse SHARED_COMMANDS from packages/contracts/src/command-versions.ts.\n" +
        "   Expected the source to contain a block shaped like:\n" +
        "     export const SHARED_COMMANDS = {\n" +
        "       cmd_dialog_ask: true,\n" +
        "       ...\n" +
        "     } as const;\n" +
        "   If the declaration was renamed or restructured, update loadSharedCommands() " +
        "in this script — refusing to validate against an unknown allowlist."
    );
    process.exit(1);
  }
  const names = new Set();
  for (const m of block[1].matchAll(/(cmd_\w+)\s*:\s*true/g)) {
    names.add(m[1]);
  }
  if (names.size === 0) {
    console.error(
      "❌ SHARED_COMMANDS parsed as empty from packages/contracts/src/command-versions.ts — " +
        "the extraction regex and the source have diverged."
    );
    process.exit(1);
  }
  return names;
}

const SHARED_COMMANDS = loadSharedCommands();

/**
 * Extract stateSchemas from a feature manifest file.
 * @param {string} filePath - Path to the feature manifest file.
 * @returns {Record<string, number>} - stateSchemas object.
 */
function extractStateSchemas(filePath) {
  const content = readFileSync(filePath, "utf-8");
  const obj = extractObjectLiteral(content, "stateSchemas");
  if (!obj) return {};

  const schemas = {};
  const pairMatches = obj.matchAll(/(\w+)\s*:\s*(\d+)/g);
  for (const pairMatch of pairMatches) {
    schemas[pairMatch[1]] = parseInt(pairMatch[2], 10);
  }
  return schemas;
}

/**
 * Extract a top-level object literal value from source by counting braces.
 * Handles nested objects (e.g. failureModes) without over-matching.
 *
 * @param {string} content - Source file content.
 * @param {string} key - The object key to find (e.g. "stateSchemas").
 * @returns {string|null} - The raw object literal text, or null.
 */
function extractObjectLiteral(content, key) {
  const startRegex = new RegExp(`${key}:\\s*\\{`);
  const match = content.match(startRegex);
  if (!match) return null;
  let idx = match.index + match[0].length;
  let depth = 1;
  while (idx < content.length && depth > 0) {
    if (content[idx] === '{') depth++;
    else if (content[idx] === '}') depth--;
    idx++;
  }
  if (depth !== 0) return null;
  return content.substring(match.index + match[0].length - 1, idx);
}

/**
 * Extract publicApi.hooks and publicApi.components from a feature manifest file.
 * @param {string} filePath - Path to the feature manifest file.
 * @returns {{ hooks: string[], components: string[], utils: string[] }} - publicApi hooks, components, and utils.
 */
function extractPublicApi(filePath) {
  const content = readFileSync(filePath, "utf-8");

  // Extract hooks - match only the array content between [ and ]
  const hooksMatch = content.match(/publicApi:\s*{\s*hooks:\s*\[([^\]]*)\]/);
  let hooks = [];
  if (hooksMatch) {
    hooks = hooksMatch[1].split(",")
      .map(s => s.trim().replace(/["'\s]/g, ""))
      .filter(s => s.length > 0 && !s.startsWith("//"));
  }

  // Extract components - match only the array content between [ and ]
  const componentsMatch = content.match(/publicApi:\s*{\s*[^}]*components:\s*\[([^\]]*)\]/);
  let components = [];
  if (componentsMatch) {
    components = componentsMatch[1].split(",")
      .map(s => s.trim().replace(/["'\s]/g, ""))
      .filter(s => s.length > 0 && !s.startsWith("//"));
  }

  // Extract utils - match only the array content between [ and ]
  const utilsMatch = content.match(/publicApi:\s*{\s*[^}]*utils:\s*\[([^\]]*)\]/);
  let utils = [];
  if (utilsMatch) {
    utils = utilsMatch[1].split(",")
      .map(s => s.trim().replace(/["'\s]/g, ""))
      .filter(s => s.length > 0 && !s.startsWith("//"));
  }

  return { hooks, components, utils };
}

/**
 * Extract the store version from a store file.
 * @param {string} filePath - Path to the store file.
 * @returns {number} - The store version.
 */
function extractStoreVersion(filePath) {
  const content = readFileSync(filePath, "utf-8");
  
  // First try to find version in persist config
  let versionMatch = content.match(/version:\s*(\d+)/);
  if (versionMatch) {
    return parseInt(versionMatch[1], 10);
  }
  
  // Then try to find a constant like RAG_STORE_VERSION
  versionMatch = content.match(/const\s+[A-Z_]+VERSION\s*=\s*(\d+)/);
  if (versionMatch) {
    return parseInt(versionMatch[1], 10);
  }
  
  return null;
}

/**
 * Extract exports from an index.ts file.
 * @param {string} filePath - Path to the index.ts file.
 * @returns {{ hooks: string[], components: string[] }} - Exported hooks and components.
 */
function extractExports(filePath) {
  const content = readFileSync(filePath, "utf-8");
  
  const hooks = [];
  const components = [];
  
  // Extract re-exports from store files (e.g., conversation-store, message-store, etc.)
  const storeExports = content.match(/export\s+{\s*([^}]+)\s*}\s+from\s+["']@\/store\/[^"']+["']/g);
  if (storeExports) {
    for (const exportLine of storeExports) {
      const exportedItems = exportLine.match(/{\s*([^}]+)\s*}/)[1].split(",").map(s => s.trim());
      hooks.push(...exportedItems);
    }
  }
  
  // Extract direct exports from hooks
  const hookExports = content.match(/export\s+{\s*([^}]+)\s*}\s+from\s+["']\.\/hooks\/[^"']+["']/g);
  if (hookExports) {
    for (const exportLine of hookExports) {
      const exportedItems = exportLine.match(/{\s*([^}]+)\s*}/)[1].split(",").map(s => s.trim());
      hooks.push(...exportedItems);
    }
  }
  
  // Extract direct exports from utils
  const utilExports = content.match(/export\s+{\s*([^}]+)\s*}\s+from\s+["']\.\/utils\/[^"']+["']/g);
  if (utilExports) {
    for (const exportLine of utilExports) {
      const exportedItems = exportLine.match(/{\s*([^}]+)\s*}/)[1].split(",").map(s => s.trim());
      hooks.push(...exportedItems);
    }
  }
  
  // Extract direct exports from components - handle both named and default exports
  const componentExports = content.match(/export\s+{\s*([^}]+)\s*}\s+from\s+["']\.\/components["']/g);
  if (componentExports) {
    for (const exportLine of componentExports) {
      const exportedItems = exportLine.match(/{\s*([^}]+)\s*}/)[1].split(",").map(s => s.trim().replace(/^default\s+as\s+/, ""));
      components.push(...exportedItems);
    }
  }
  
  // Extract default exports from components (e.g., export { default as Component } from './components/Component')
  const defaultComponentExports = content.match(/export\s+{\s*default\s+as\s+(\w+)\s*}\s+from\s+["']\.\/components\/[^"']+["']/g);
  if (defaultComponentExports) {
    for (const exportLine of defaultComponentExports) {
      const exportedItem = exportLine.match(/default\s+as\s+(\w+)/)[1];
      components.push(exportedItem);
    }
  }
  
  // Extract named exports from component files (e.g., export { ProjectList } from './components/ProjectList')
  const namedComponentExports = content.matchAll(/export\s+\{\s*([^}]+)\s*\}\s+from\s+["']\.\/components\/[^"']+["']/g);
  for (const exportLine of namedComponentExports) {
    const exportedItems = exportLine[1].split(",").map(s => s.trim())
      // Filter out type exports
      .filter(s => !s.startsWith("type "));
    for (const item of exportedItems) {
      const cleaned = item.replace(/^type\s+/, "").trim();
      if (cleaned && !components.includes(cleaned)) {
        components.push(cleaned);
      }
    }
  }
  
  // Extract direct function/class exports
  const directExports = content.match(/export\s+(?:function|const|class)\s+(\w+)/g);
  if (directExports) {
    for (const exportLine of directExports) {
      const exportedItem = exportLine.match(/export\s+(?:function|const|class)\s+(\w+)/)[1];
      hooks.push(exportedItem);
    }
  }
  
  // Extract default exports from feature.manifest
  const manifestExport = content.match(/export\s+{\s*default\s+as\s+default\s*}\s*from\s+["']\.\/feature\.manifest["']/);
  if (manifestExport) {
    hooks.push("default");
  }

  // Catch-all: named re-exports from submodules not covered by the
  // hooks/utils/components/store matchers above (e.g. `./image-attachment`).
  // These are non-component named value exports, so push them into the
  // `hooks` bucket — the same bucket the validator checks manifest `utils`
  // against (see the "Check utils" block below). `type`-only specifiers and
  // `export { default as Foo }` aliases are skipped: the former are not part
  // of the runtime public surface, and the latter are already captured by
  // the component-specific matchers when they come from `./components/*`.
  const seen = new Set([...hooks, ...components]);
  const allNamedReExports = content.matchAll(/export\s+\{\s*([^}]+)\s*\}\s+from\s+["'](\.\/[^"']+)["']/g);
  for (const m of allNamedReExports) {
    const specifierPath = m[2];
    // Skip paths the dedicated matchers above already handle.
    if (
      specifierPath.startsWith("./hooks/") ||
      specifierPath.startsWith("./utils/") ||
      specifierPath.startsWith("./components") ||
      specifierPath.startsWith("@/store/") ||
      specifierPath === "./feature.manifest"
    ) {
      continue;
    }
    const names = m[1].split(",").map(s => s.trim());
    for (const raw of names) {
      // Drop `type Foo` and `type { ... }` specifiers.
      if (raw.startsWith("type ") || raw === "type") continue;
      // Drop `default as Foo` — already captured by ./components/* matchers.
      if (raw.startsWith("default as")) continue;
      const name = raw.replace(/^type\s+/, "").trim();
      if (name && !seen.has(name)) {
        hooks.push(name);
        seen.add(name);
      }
    }
  }

  return { hooks, components };
}

/**
 * Extract ipcEndpoints from a feature manifest file.
 * @param {string} filePath - Path to the feature manifest file.
 * @returns {string[]} - ipcEndpoints array.
 */
function extractIpcEndpoints(filePath) {
  const content = readFileSync(filePath, "utf-8");
  // Strip comments before parsing so inline `// TODO` notes between
  // endpoints don't merge with the next entry and get filtered together.
  const stripped = content
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  const match = stripped.match(/ipcEndpoints:\s*\[([^\]]*)\]/);
  if (!match) return [];
  const inner = match[1].trim();
  if (inner === '') return [];
  const endpoints = [];
  for (const part of inner.split(',')) {
    const cleaned = part.trim();
    if (!cleaned) continue;
    const strMatch = cleaned.match(/['"]([^'"]+)['"]/);
    if (strMatch) endpoints.push(strMatch[1]);
  }
  return endpoints;
}

/**
 * Check if a feature manifest has failureModes defined.
 * @param {string} filePath - Path to the feature manifest file.
 * @returns {boolean} - Whether failureModes is present.
 */
function hasFailureModes(filePath) {
  const content = readFileSync(filePath, "utf-8");
  return extractObjectLiteral(content, "failureModes") !== null;
}

/**
 * Parse ipc.ts and build a map of `NamespaceApi.method` → Set<`cmd_xxx`>.
 *
 * The IPC layer exports typed API namespaces (ragApi, chatApi, ollamaApi, etc.)
 * whose methods delegate to `callInternal('cmd_xxx', ...)`. A single method
 * may invoke multiple commands (e.g. `logApi.clear` calls both
 * `cmd_logs_request_clear_token` and `cmd_logs_clear`), so the value is a
 * Set rather than a single string.
 *
 * @returns {Map<string, Set<string>>} - Map of `"namespaceApi.method"` → `Set<cmd_xxx>`.
 */
function parseIpcNamespaceToCommandMap() {
  // Read the barrel plus every domain module under lib/ipc/. The barrel
  // re-exports them, so the per-module files are where the `export const
  // <name>Api = { ... }` namespaces now live.
  let content = readFileSync(IPC_TS, "utf-8");
  try {
    for (const entry of readdirSync(IPC_DIR, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".ts")) {
        content += "\n" + readFileSync(join(IPC_DIR, entry.name), "utf-8");
      }
    }
  } catch {
    // Pre-split layout: lib/ipc.ts was the single file; no dir to read.
  }
  const map = new Map();

  // Match: export const <name>Api = { ... }
  const namespaceRegex = /export\s+const\s+(\w+Api)\s*=\s*\{/g;
  let nsMatch;
  while ((nsMatch = namespaceRegex.exec(content)) !== null) {
    const nsName = nsMatch[1];
    const nsBodyStart = nsMatch.index + nsMatch[0].length;
    // Find the matching closing brace for this object
    let depth = 1;
    let nsBodyEnd = nsBodyStart;
    for (let i = nsBodyStart; i < content.length; i++) {
      if (content[i] === '{') depth++;
      else if (content[i] === '}') {
        depth--;
        if (depth === 0) { nsBodyEnd = i; break; }
      }
    }
    const nsBody = content.substring(nsBodyStart, nsBodyEnd);

    // Walk the namespace body. Track the current method name (set by a
    // method-signature pattern at start-of-line) and map every callInternal
    // invocation to it. This correctly handles methods that invoke multiple
    // commands (e.g. logApi.clear → request_clear_token + clear) and avoids
    // capturing words from JSDoc comments, option-object keys, or the
    // `callInternal` token itself when it wraps to start-of-line.
    const methodSigRegex = /(?:^|\n)\s*([a-zA-Z_$][\w$]*)\s*[:(]/g;
    const callInternalRegex = /callInternal\(\s*['"]([^'"]+)['"]/g;
    const RESERVED = new Set(["callInternal", "if", "return", "const", "let", "var", "async", "await", "new", "function", "export"]);
    const sigPositions = [];
    let sigMatch;
    while ((sigMatch = methodSigRegex.exec(nsBody)) !== null) {
      if (RESERVED.has(sigMatch[1])) continue;
      sigPositions.push({ name: sigMatch[1], pos: sigMatch.index });
    }
    let callMatch;
    while ((callMatch = callInternalRegex.exec(nsBody)) !== null) {
      const callPos = callMatch.index;
      let methodName = null;
      for (let i = sigPositions.length - 1; i >= 0; i--) {
        if (sigPositions[i].pos <= callPos) {
          methodName = sigPositions[i].name;
          break;
        }
      }
      if (methodName) {
        const key = `${nsName}.${methodName}`;
        if (!map.has(key)) map.set(key, new Set());
        map.get(key).add(callMatch[1]);
      }
    }
  }
  return map;
}

/**
 * Build the combined regex matching any `namespaceApi.method` call, tolerating
 * whitespace (including newlines) between the namespace and the `.method`
 * accessor — common in chained-promise call sites like `ollamaApi\n  .foo()`.
 *
 * @param {Map<string, Set<string>>} nsToCmd - Map from parseIpcNamespaceToCommandMap().
 * @returns {RegExp|null} - Combined matcher, or null when no namespaces exist.
 */
function buildIpcCallMatcher(nsToCmd) {
  const patterns = [];
  for (const [nsKey] of nsToCmd) {
    const [ns, method] = nsKey.split('.');
    patterns.push(`${ns}\\s*\\.${method}\\b`);
  }
  return patterns.length > 0 ? new RegExp(patterns.join('|'), 'g') : null;
}

/**
 * Match IPC namespace calls in one file's source text and add the mapped
 * `cmd_xxx` commands to `used`.
 */
function collectIpcCommands(content, combined, nsToCmd, used) {
  // Strip comments so JSDoc mentions like `traceApi.append` in
  // `* and the underlying trace record persisted via \`traceApi.append\``
  // don't register as real calls.
  const stripped = content
    .replace(/\/\*[\s\S]*?\*\//g, '')   // block comments
    .replace(/\/\/[^\n]*/g, '');        // line comments
  // No known namespaces (e.g. ipc.ts is a pure barrel): nothing to match.
  // An empty regex would otherwise match the empty string forever.
  if (!combined) return;
  let match;
  while ((match = combined.exec(stripped)) !== null) {
    // Normalize whitespace (incl. newlines) so `ns\n  .method` maps
    // to the canonical `ns.method` key the map is built with.
    const nsKey = match[0].replace(/\s+/g, '');
    const cmds = nsToCmd.get(nsKey);
    if (cmds) for (const cmd of cmds) used.add(cmd);
    // Safe-guard: zero-length matches don't advance lastIndex on old
    // V8; don't rely on it.
    if (combined.lastIndex === match.index) combined.lastIndex++;
  }
}

/**
 * Scan one .ts/.tsx file for IPC namespace API usage.
 *
 * @param {string} filePath - Path to a TypeScript source file.
 * @param {Map<string, Set<string>>} nsToCmd - Map from parseIpcNamespaceToCommandMap().
 * @returns {Set<string>} - Set of `cmd_xxx` names invoked in the file.
 */
function scanFileIpcUsage(filePath, nsToCmd) {
  const used = new Set();
  try {
    const raw = readFileSync(filePath, 'utf-8');
    collectIpcCommands(raw, buildIpcCallMatcher(nsToCmd), nsToCmd, used);
  } catch { /* unreadable or missing file contributes nothing */ }
  return used;
}

/**
 * Scan all .ts/.tsx files in a feature directory for IPC namespace API usage
 * and return the set of `cmd_xxx` commands actually invoked.
 *
 * @param {string} featureDir - Path to the feature root directory.
 * @param {Map<string, Set<string>>} nsToCmd - Map from parseIpcNamespaceToCommandMap().
 * @returns {Set<string>} - Set of `cmd_xxx` names found in feature source.
 */
function scanFeatureIpcUsage(featureDir, nsToCmd) {
  const used = new Set();
  const combined = buildIpcCallMatcher(nsToCmd);

  function walkDir(dir) {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.includes('.test.') || entry.name.includes('.spec.')) continue;
      if (entry.name === 'node_modules' || entry.name === '__tests__' || entry.name === '__mocks__') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walkDir(full);
      } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
        collectIpcCommands(readFileSync(full, 'utf-8'), combined, nsToCmd, used);
      }
    }
  }
  walkDir(featureDir);
  return used;
}

/**
 * Resolve the shared-layer modules (`@/lib/...`, `@/store/...`, `@/hooks/...`)
 * that a feature's own source imports, to concrete file paths. Used to
 * attribute IPC calls made inside shared infrastructure to the feature that
 * consumes it — import-scoped, so a shared call can only count for a feature
 * that actually imports the module making it.
 *
 * @param {string} featureDir - Path to the feature root directory.
 * @returns {Set<string>} - Existing file paths imported via `@/` aliases into
 *   the shared layers.
 */
function scanImportedSharedModules(featureDir) {
  const specifiers = new Set();

  function walkDir(dir) {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.includes('.test.') || entry.name.includes('.spec.')) continue;
      if (entry.name === 'node_modules' || entry.name === '__tests__' || entry.name === '__mocks__') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walkDir(full);
      } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
        const raw = readFileSync(full, 'utf-8');
        let stripped = raw
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/\/\/[^\n]*/g, '');
        // Drop type-only import/export statements: they create no runtime
        // dependency, so a module imported only for types must not have its
        // IPC calls attributed to the importing feature.
        stripped = stripped.replace(
          /(?:import|export)\s+type\s+[^;]*?from\s*["'][^"']*["']/g,
          ''
        );
        for (const m of stripped.matchAll(/(?:from|import|require)\s*["']@\/(lib|store|hooks)\/([^"']+)["']/g)) {
          specifiers.add(`${m[1]}/${m[2]}`);
        }
      }
    }
  }
  walkDir(featureDir);

  const resolved = new Set();
  for (const spec of specifiers) {
    const base = join(SRC_DIR, spec);
    for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
      if (existsSync(candidate)) {
        resolved.add(candidate);
        break;
      }
    }
  }
  return resolved;
}

/**
 * Check IPC endpoint drift between a feature's manifest and its actual source.
 *
 * Reports two kinds of drift:
 *  1. Manifest declares an endpoint that is never used — neither by the
 *     feature's own source nor by a shared-infrastructure module the feature
 *     imports (`@/lib/*`, `@/store/*`, `@/hooks/*` — e.g. a persistence
 *     wrapper shared with the stream coordinator). Attribution is
 *     import-scoped: a call living in shared code counts only for features
 *     that actually import that module, so it can never whitelist a stale
 *     declaration elsewhere.
 *  2. Feature source calls an endpoint not listed in the manifest. This
 *     direction is checked against the feature's OWN source only — it is
 *     NOT mechanically enforced for consumption routed exclusively through
 *     a shared wrapper (forcing importers of e.g. the composition root's
 *     shared shortcuts to declare the endpoints those wrappers call would
 *     contradict the documented composition-root delegation). By convention
 *     a feature consuming an endpoint through a wrapper declares it; the
 *     wrapper's own call site is covered by the declaring feature's
 *     direction-1 check.
 *
 * @param {string} feature - Feature name.
 * @param {string} manifestPath - Path to feature.manifest.ts.
 * @param {string} featureDir - Path to the feature directory.
 * @param {Map<string, string>} nsToCmd - Map from parseIpcNamespaceToCommandMap().
 * @returns {boolean} - True if any drift was found.
 */
function checkIpcEndpointDrift(feature, manifestPath, featureDir, nsToCmd) {
  const declared = new Set(extractIpcEndpoints(manifestPath));
  const ownUsage = scanFeatureIpcUsage(featureDir, nsToCmd);

  const effectiveUsage = new Set(ownUsage);
  for (const sharedFile of scanImportedSharedModules(featureDir)) {
    for (const cmd of scanFileIpcUsage(sharedFile, nsToCmd)) {
      effectiveUsage.add(cmd);
    }
  }

  let drift = false;
  for (const cmd of declared) {
    if (SHARED_COMMANDS.has(cmd)) continue;
    if (!effectiveUsage.has(cmd)) {
      console.error(
        `  ❌ IPC drift: manifest of ${feature} declares '${cmd}' but neither its source nor the shared modules it imports call it.`
      );
      drift = true;
    }
  }
  for (const cmd of ownUsage) {
    if (SHARED_COMMANDS.has(cmd)) continue;
    if (!declared.has(cmd)) {
      console.error(`  ❌ IPC drift: feature ${feature} calls '${cmd}' but manifest does not declare it.`);
      drift = true;
    }
  }
  return drift;
}

/**
 * Validate all feature manifests against their corresponding stores and exports.
 */
function validateManifests() {
  const nsToCmd = parseIpcNamespaceToCommandMap();
  const featureDirs = readdirSync(FEATURES_DIR, { withFileTypes: true })
    .filter(dirent => dirent.isDirectory())
    .map(dirent => dirent.name);

  let hasErrors = false;
  
  for (const feature of featureDirs) {
    const manifestPath = join(FEATURES_DIR, feature, "feature.manifest.ts");
    const indexPath = join(FEATURES_DIR, feature, "index.ts");
    
    if (!readFileSync(manifestPath, "utf-8")) continue;
    
    console.log(`\nValidating feature: ${feature}`);
    
    // Extract manifest data
    const stateSchemas = extractStateSchemas(manifestPath);
    const { hooks: manifestHooks, components: manifestComponents, utils: manifestUtils } = extractPublicApi(manifestPath);
    
    // Validate stateSchemas
    for (const [storeKey, expectedVersion] of Object.entries(stateSchemas)) {
      // Handle special cases
      let storeFileName;
      if (storeKey === "modelStore") {
        storeFileName = "model-store.ts";
      } else if (storeKey === "messageStore") {
        // messageStore is handled by Rust backend, skip version check
        console.log(`  ⚠️  ${storeKey} is handled by Rust backend, skipping version check`);
        continue;
      } else {
        storeFileName = `${storeKey.replace(/Store$/, "-store")}.ts`;
      }
      
      const storePath = join(STORE_DIR, storeFileName);
      
      try {
        const actualVersion = extractStoreVersion(storePath);
        if (actualVersion === null) {
          console.error(`  ❌ Could not extract version from store: ${storeFileName}`);
          hasErrors = true;
          continue;
        }

        if (actualVersion !== expectedVersion) {
          console.error(`  ❌ Version mismatch for ${storeKey}: manifest declares ${expectedVersion}, store has ${actualVersion}`);
          hasErrors = true;
        } else {
          console.log(`  ✅ Version match for ${storeKey}: ${expectedVersion}`);
        }
      } catch (err) {
        console.error(`  ❌ Store file not found: ${storeFileName}`);
        hasErrors = true;
        continue;
      }
    }

    // Validate publicApi (hooks and components)
    if (readFileSync(indexPath, "utf-8")) {
      const { hooks: exportedHooks, components: exportedComponents } = extractExports(indexPath);
      
      // Check hooks
      for (const hook of manifestHooks) {
        if (!exportedHooks.includes(hook)) {
          console.error(`  ❌ Hook '${hook}' declared in manifest but not exported in index.ts`);
          hasErrors = true;
        } else {
          console.log(`  ✅ Hook '${hook}' is exported`);
        }
      }
      
      // Check components
      for (const component of manifestComponents) {
        if (!exportedComponents.includes(component)) {
          console.error(`  ❌ Component '${component}' declared in manifest but not exported in index.ts`);
          hasErrors = true;
        } else {
          console.log(`  ✅ Component '${component}' is exported`);
        }
      }
      
      // Check utils (they might be mistakenly listed as components)
      for (const util of manifestUtils) {
        if (!exportedHooks.includes(util)) {
          console.error(`  ❌ Util '${util}' declared in manifest but not exported in index.ts`);
          hasErrors = true;
        } else {
          console.log(`  ✅ Util '${util}' is exported`);
        }
      }
    }

    // ── failureModes warning (STANDARDS.md §13) ──
    const ipcEndpoints = extractIpcEndpoints(manifestPath);
    if (ipcEndpoints.length > 0 && !hasFailureModes(manifestPath)) {
      console.warn("  ⚠️  Feature '" + feature + "' has " + ipcEndpoints.length + " IPC endpoint(s) but no failureModes defined.");
      console.warn("     See STANDARDS.md §13 — each feature SHOULD document failure modes.");
    }

    // ── IPC endpoint drift check ──
    if (checkIpcEndpointDrift(feature, manifestPath, join(FEATURES_DIR, feature), nsToCmd)) {
      hasErrors = true;
    }
  }
  
  if (hasErrors) {
    console.error("\n❌ Validation failed. See errors above.");
    process.exit(1);
  } else {
    console.log("\n✅ All validations passed.");
  }
}

validateManifests();