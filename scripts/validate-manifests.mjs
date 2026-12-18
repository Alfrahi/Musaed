#!/usr/bin/env node
"use strict";

/**
 * Feature manifest validator.
 *
 * Feature manifests are typed TS objects already compiler-checked against the
 * shared `FeatureManifest` contract. This script cross-checks their
 * declarations against reality, parsing every file with the TypeScript
 * compiler API rather than text scraping, so formatting, comments, and
 * re-export styles cannot hide drift:
 *
 *   1. presence/structure — every feature directory declares a manifest with
 *      name/publicApi/ipcEndpoints/dependencies (stateSchemas/failureModes
 *      optional) as plain literals; malformed manifests fail loud instead of
 *      silently shrinking a check to a no-op;
 *   2. publicApi ↔ barrel — the declared public API exactly matches the
 *      runtime value exports of the feature's index.ts, checked in both
 *      directions. Type-only re-exports carry no runtime surface, and the
 *      barrel's re-export of its own `feature.manifest` module is
 *      architectural metadata consumed by the composition root, so neither
 *      counts as public API;
 *   3. stateSchemas ↔ store files — the declared version matches the store's
 *      persist `version:` property or `<NAME>_VERSION` constant;
 *   4. failureModes — non-blocking warning when a feature declares IPC
 *      endpoints without documenting failure modes (STANDARDS.md §13).
 *
 * Manifest `ipcEndpoints` and `failureModes` are documentation: IPC surface
 * enforcement is machine-checked where it is authoritative — command/contract
 * alignment by validate:contracts, command ⇄ permission coverage by
 * validate:acl, and cross-feature import rules by codegen-feature-deps.mjs +
 * .dependency-cruiser.js (guarded by dep-cruiser-guard.test.mjs). This script
 * deliberately does not re-derive any of those by scraping call sites.
 *
 * Run: node scripts/validate-manifests.mjs  (via `pnpm validate:manifests`)
 */

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FEATURES_DIR = join(PROJECT_ROOT, "apps/web/src/features");
const STORE_DIR = join(PROJECT_ROOT, "apps/web/src/store");
const SRC_DIR = join(PROJECT_ROOT, "apps/web/src");

/** Parse a TS/TSX file into an AST (parser only — no type-check needed). */
function parseSourceFile(filePath) {
  const scriptKind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(
    filePath,
    readFileSync(filePath, "utf-8"),
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    scriptKind,
  );
}

function parseOrSkip(filePath, errors) {
  try {
    return parseSourceFile(filePath);
  } catch (err) {
    if (errors) errors.push(`Could not read ${filePath}: ${err.message}`);
    return null;
  }
}

/** Property/element name text for identifier and string-literal keys. */
function propertyNameText(name) {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
}

/** Strip `as const`/`as T`/`satisfies`/paren wrappers around a value. */
function unwrapValueExpression(node) {
  while (
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isParenthesizedExpression(node)
  ) {
    node = node.expression;
  }
  return node;
}

function hasExportModifier(statement) {
  if (!ts.canHaveModifiers(statement)) return false;
  return (ts.getModifiers(statement) ?? []).some(
    (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
  );
}

function hasObjectProperty(objectLiteral, key) {
  return objectLiteral.properties.some(
    (property) => ts.isPropertyAssignment(property) && propertyNameText(property.name) === key,
  );
}

/**
 * Resolve a module specifier to a concrete file inside the web app: relative
 * paths and the `@/` src alias only. Package imports return null — they
 * cannot expose feature API, though named re-exports from them still count
 * as runtime exports of the importing barrel.
 */
function resolveLocalModule(specifier, fromDir, srcDir) {
  const base =
    specifier.startsWith("./") || specifier.startsWith("../")
      ? resolve(fromDir, specifier)
      : specifier.startsWith("@/")
        ? join(srcDir, specifier.slice(2))
        : null;
  if (!base) return null;
  for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/**
 * Parse a feature.manifest.ts into its declared structure. The manifest must
 * be a plain object literal with string-literal arrays per the
 * `FeatureManifest` contract; structural violations are reported as errors
 * rather than silently defaulted.
 */
function parseManifestDeclaration(manifestPath) {
  const errors = [];
  const manifest = {
    name: undefined,
    publicApi: { hooks: [], components: [], utils: [] },
    ipcEndpoints: [],
    stateSchemas: {},
    dependencies: [],
    hasFailureModes: false,
  };

  const source = parseOrSkip(manifestPath, errors);
  if (!source) return { manifest, errors };

  // The manifest object: prefer the literal with the FeatureManifest shape
  // (name + publicApi), else the last object-literal declaration.
  const objectLiterals = [];
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const initializer = declaration.initializer && unwrapValueExpression(declaration.initializer);
      if (initializer && ts.isObjectLiteralExpression(initializer)) objectLiterals.push(initializer);
    }
  }
  if (objectLiterals.length === 0) {
    errors.push("Manifest must declare the feature manifest as an object literal (const manifest = { ... }).");
    return { manifest, errors };
  }
  const objectLiteral =
    objectLiterals.find(
      (candidate) => hasObjectProperty(candidate, "name") && hasObjectProperty(candidate, "publicApi"),
    ) ?? objectLiterals[objectLiterals.length - 1];

  const readStringArray = (property, label, target) => {
    const initializer = property.initializer && unwrapValueExpression(property.initializer);
    if (!initializer || !ts.isArrayLiteralExpression(initializer)) {
      errors.push(`\`${label}\` must be an array of string literals.`);
      return;
    }
    for (const element of initializer.elements) {
      if (ts.isStringLiteral(element)) target.push(element.text);
      else errors.push(`\`${label}\` must contain only string literals; found ${ts.SyntaxKind[element.kind]}.`);
    }
  };

  for (const property of objectLiteral.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const key = propertyNameText(property.name);
    const initializer = property.initializer && unwrapValueExpression(property.initializer);

    if (key === "name") {
      if (initializer && ts.isStringLiteral(initializer)) manifest.name = initializer.text;
      else errors.push("`name` must be a string literal.");
    } else if (key === "publicApi") {
      if (initializer && ts.isObjectLiteralExpression(initializer)) {
        for (const kind of ["hooks", "components", "utils"]) {
          const apiProperty = initializer.properties.find(
            (candidate) => ts.isPropertyAssignment(candidate) && propertyNameText(candidate.name) === kind,
          );
          if (apiProperty) readStringArray(apiProperty, `publicApi.${kind}`, manifest.publicApi[kind]);
          else errors.push(`\`publicApi.${kind}\` is required by the FeatureManifest contract.`);
        }
      } else {
        errors.push("`publicApi` must be an object with hooks/components/utils arrays.");
      }
    } else if (key === "ipcEndpoints") {
      readStringArray(property, "ipcEndpoints", manifest.ipcEndpoints);
    } else if (key === "dependencies") {
      readStringArray(property, "dependencies", manifest.dependencies);
    } else if (key === "stateSchemas") {
      if (initializer && ts.isObjectLiteralExpression(initializer)) {
        for (const schemaProperty of initializer.properties) {
          if (!ts.isPropertyAssignment(schemaProperty)) continue;
          const storeKey = propertyNameText(schemaProperty.name);
          if (storeKey === undefined) continue;
          const schemaInitializer =
            schemaProperty.initializer && unwrapValueExpression(schemaProperty.initializer);
          if (schemaInitializer && ts.isNumericLiteral(schemaInitializer)) {
            manifest.stateSchemas[storeKey] = Number(schemaInitializer.text);
          } else {
            errors.push(`\`stateSchemas.${storeKey}\` must be a numeric literal version.`);
          }
        }
      } else {
        errors.push("`stateSchemas` must be an object of numeric versions.");
      }
    } else if (key === "failureModes") {
      manifest.hasFailureModes = true;
    }
  }

  for (const required of ["name", "publicApi", "ipcEndpoints", "dependencies"]) {
    if (!hasObjectProperty(objectLiteral, required)) {
      errors.push(`\`${required}\` is required by the FeatureManifest contract.`);
    }
  }

  return { manifest, errors };
}

/**
 * Runtime (value) export names of a feature barrel, walked from its AST.
 * Type-only re-exports and the re-export of the feature's own
 * `feature.manifest` module are excluded; `export * from '...'` is followed
 * recursively (cycle-guarded) so the real surface is enumerated regardless
 * of the export style used.
 */
function collectBarrelValueExports(indexPath, { srcDir, manifestPath }) {
  const exported = new Set();
  const errors = [];
  const visited = new Set();

  const visitFile = (filePath) => {
    if (visited.has(filePath)) return;
    visited.add(filePath);
    const source = parseOrSkip(filePath, errors);
    if (!source) return;

    for (const statement of source.statements) {
      // `export default <expression>` — carries no export modifier, so it
      // must be recognized before the modifier-gated declarations below.
      if (ts.isExportAssignment(statement)) {
        // CommonJS-style `export =` has no ESM barrel surface.
        if (!statement.isExportEquals) exported.add("default");
        continue;
      }

      // Named export clauses: `export { a, default as b } from './x'`,
      // bare `export { a }` of local bindings, `export * as ns from './x'`,
      // and `export * from './x'`.
      if (ts.isExportDeclaration(statement)) {
        if (statement.isTypeOnly) continue;
        const specifier = statement.moduleSpecifier;
        if (!specifier) {
          if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
            for (const element of statement.exportClause.elements) {
              if (!element.isTypeOnly) exported.add(element.name.text);
            }
          }
          continue;
        }
        if (!ts.isStringLiteral(specifier)) continue;
        const specifierText = specifier.text;
        const resolved = resolveLocalModule(specifierText, dirname(filePath), srcDir);
        if (resolved && resolved === manifestPath) continue;
        if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
          for (const element of statement.exportClause.elements) {
            if (!element.isTypeOnly) exported.add(element.name.text);
          }
        } else if (statement.exportClause && ts.isNamespaceExport(statement.exportClause)) {
          exported.add(statement.exportClause.name.text);
        } else if (resolved) {
          visitFile(resolved);
        } else {
          errors.push(
            `${filePath}: could not resolve '${specifierText}' for \`export *\` — the barrel's export surface cannot be enumerated.`,
          );
        }
        continue;
      }

      // Local declarations carrying an `export` modifier.
      if (!hasExportModifier(statement)) continue;
      const isDefaultExport = (ts.getModifiers(statement) ?? []).some(
        (modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword,
      );
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) exported.add(declaration.name.text);
          else errors.push(`${filePath}: unsupported destructured export — use a simple named export.`);
        }
      } else if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
        // `export default function f() {}` — the runtime export name is
        // `default`; the declaration name is only a local binding. Anonymous
        // default declarations export `default` too.
        if (isDefaultExport) exported.add("default");
        else if (statement.name) exported.add(statement.name.text);
      } else if (ts.isEnumDeclaration(statement) && statement.name) {
        exported.add(statement.name.text);
      }
      // Type aliases and interfaces have no runtime surface.
    }
  };

  visitFile(indexPath);
  return { exported, errors };
}

/**
 * A store's persisted-schema version: the persist config's `version:` numeric
 * literal when present, else a `<NAME>_VERSION` numeric constant in the file
 * (stores that share the literal between the storage helper and persist
 * config).
 */
function extractStoreVersion(storePath) {
  const source = parseOrSkip(storePath);
  if (!source) return { version: null, error: `Store file not found or unreadable: ${storePath}` };

  const propertyVersions = new Set();
  const constantVersions = new Set();
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && propertyNameText(node.name) === "version") {
      const initializer = node.initializer && unwrapValueExpression(node.initializer);
      if (initializer && ts.isNumericLiteral(initializer)) {
        propertyVersions.add(Number(initializer.text));
      }
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      /^[A-Z][A-Z0-9_]*VERSION$/.test(node.name.text)
    ) {
      const initializer = node.initializer && unwrapValueExpression(node.initializer);
      if (initializer && ts.isNumericLiteral(initializer)) {
        constantVersions.add(Number(initializer.text));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  // Fail loud on conflicting literals: the manifest check must compare
  // against the one real persisted-schema version, not whichever literal the
  // walk happened to reach first.
  if (propertyVersions.size > 1) {
    return {
      version: null,
      error:
        `Multiple conflicting \`version:\` literals in ${storePath}: ` +
        `${[...propertyVersions].sort((a, b) => a - b).join(", ")}.`,
    };
  }
  if (constantVersions.size > 1) {
    return {
      version: null,
      error:
        `Multiple conflicting \`<NAME>_VERSION\` constants in ${storePath}: ` +
        `${[...constantVersions].sort((a, b) => a - b).join(", ")}.`,
    };
  }

  const version = propertyVersions.values().next().value ?? constantVersions.values().next().value;
  if (version !== undefined) return { version, error: null };
  return {
    version: null,
    error:
      `Could not extract a persisted-schema version from ${storePath} — ` +
      "no numeric `version:` property and no `<NAME>_VERSION` constant were found.",
  };
}

/**
 * Validate every feature manifest. Pure with respect to process state: takes
 * explicit paths and returns ordered output lines plus an error list, so the
 * checks run unchanged against the live tree (CLI) and against fixtures
 * (scripts/validate-manifests.test.mjs).
 */
export function runValidation({ featuresDir, storeDir, srcDir }) {
  const errors = [];
  const output = [];
  const addError = (message) => {
    errors.push(message);
    output.push(`  ❌ ${message}`);
  };

  let featureDirs;
  try {
    featureDirs = readdirSync(featuresDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (err) {
    return {
      errors: [`Could not list ${featuresDir}: ${err.message}`],
      output: [`❌ Could not list ${featuresDir}: ${err.message}`],
    };
  }

  for (const feature of featureDirs) {
    output.push(`\nValidating feature: ${feature}`);
    const featureDir = join(featuresDir, feature);
    const manifestPath = join(featureDir, "feature.manifest.ts");
    const indexPath = join(featureDir, "index.ts");

    if (!existsSync(manifestPath)) {
      // Fail loud: a feature directory without a manifest would silently drop
      // out of every manifest-driven check (and out of the generated
      // dependency metadata the cross-feature import rules consume).
      addError(`Feature directory '${feature}' has no feature.manifest.ts.`);
      continue;
    }

    const { manifest, errors: structureErrors } = parseManifestDeclaration(manifestPath);
    for (const message of structureErrors) addError(`${feature}: ${message}`);
    if (structureErrors.length > 0) continue; // later checks need a usable manifest

    if (manifest.name !== feature) {
      addError(`Manifest \`name\` is '${manifest.name}' but the feature directory is '${feature}'.`);
    }

    // stateSchemas ↔ store files
    for (const [storeKey, declaredVersion] of Object.entries(manifest.stateSchemas)) {
      if (storeKey === "messageStore") {
        output.push(`  ⚠️  ${storeKey} is persisted by the Rust backend, skipping version check`);
        continue;
      }
      const storePath = join(storeDir, `${storeKey.replace(/Store$/, "-store")}.ts`);
      const { version, error } = extractStoreVersion(storePath);
      if (error) {
        addError(`${feature}: ${error}`);
      } else if (version !== declaredVersion) {
        addError(`Version mismatch for ${storeKey}: manifest declares ${declaredVersion}, store has ${version}.`);
      } else {
        output.push(`  ✅ Version match for ${storeKey}: ${declaredVersion}`);
      }
    }

    // publicApi ↔ barrel exports (both directions)
    const declaredPublicApi = new Set([
      ...manifest.publicApi.hooks,
      ...manifest.publicApi.components,
      ...manifest.publicApi.utils,
    ]);
    if (!existsSync(indexPath)) {
      addError(`Feature '${feature}' has no index.ts barrel — its public API is not exported.`);
      continue;
    }
    const { exported, errors: barrelErrors } = collectBarrelValueExports(indexPath, {
      srcDir,
      manifestPath,
    });
    for (const message of barrelErrors) addError(`${feature}: ${message}`);
    for (const name of declaredPublicApi) {
      if (!exported.has(name)) {
        addError(`Public API '${name}' is declared in the manifest but not exported from index.ts.`);
      } else {
        output.push(`  ✅ '${name}' is exported`);
      }
    }
    for (const name of exported) {
      if (!declaredPublicApi.has(name)) {
        addError(`Export '${name}' from index.ts is not declared in the manifest publicApi.`);
      }
    }

    // failureModes documentation note (non-blocking)
    if (manifest.ipcEndpoints.length > 0 && !manifest.hasFailureModes) {
      output.push(`  ⚠️  Feature '${feature}' declares ${manifest.ipcEndpoints.length} IPC endpoint(s) but no failureModes.`);
      output.push("     See STANDARDS.md §13 — each feature SHOULD document failure modes.");
    }
  }

  return { errors, output };
}

function main() {
  const result = runValidation({
    featuresDir: FEATURES_DIR,
    storeDir: STORE_DIR,
    srcDir: SRC_DIR,
  });

  for (const line of result.output) console.log(line);

  if (result.errors.length > 0) {
    console.error(`\n❌ Manifest validation failed with ${result.errors.length} error(s). See above.`);
    process.exit(1);
  }
  console.log("\n✅ All manifest validations passed.");
}

// ESM guard: only auto-run when invoked directly, not when imported.
// argv[1] is undefined for embedded runs (REPL, worker threads, --import),
// where pathToFileURL would throw.
const isMainModule =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  main();
}

// Export pure functions for programmatic use (e.g., tests)
export { parseManifestDeclaration, collectBarrelValueExports, extractStoreVersion };
