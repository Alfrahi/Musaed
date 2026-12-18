/**
 * Self-tests for the feature manifest validator.
 *
 * Mirrors scripts/validate-contracts.test.mjs: the validator's pure
 * `runValidation` entry point is exercised against the live tree (must stay
 * green) and against small synthetic feature trees that pin each check's
 * behavior — publicApi ↔ barrel agreement in both directions across every
 * export style (named re-exports, bare export { }, export *, export
 * default), the manifest re-export and type-only re-exports staying out of
 * the public-API surface, manifest structure errors, store-version matching
 * including conflicting version literals, and fail-loud manifest/store
 * presence.
 *
 * Runs via the node:test runner: `pnpm test:manifests` (wired into CI and
 * the `gate` script).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runValidation } from './validate-manifests.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const LIVE_PATHS = {
  featuresDir: join(ROOT, 'apps/web/src/features'),
  storeDir: join(ROOT, 'apps/web/src/store'),
  srcDir: join(ROOT, 'apps/web/src'),
};

const DEFAULT_MANIFEST = `const manifest = {
  name: 'alpha',
  version: '1.0.0',
  publicApi: { hooks: ['useThing'], components: [], utils: [] },
  ipcEndpoints: ['cmd_alpha_ping'],
  stateSchemas: { alphaStore: 2 },
  failureModes: {},
  dependencies: [],
} as const;
export default manifest;
`;

const DEFAULT_BARREL = `export { useThing } from './hooks/useThing';
export { default as AlphaFeature } from './feature.manifest';
`;

const DEFAULT_HOOK = `export function useThing() {
  return null;
}
`;

const DEFAULT_STORE = `export const persistedConfig = { version: 2 };
`;

/**
 * Build a synthetic feature tree and run the validator against it. Every
 * file can be replaced or omitted via `overrides` (features/alpha/**,
 * store/alpha-store.ts).
 */
function withFixture(overrides, run) {
  const root = mkdtempSync(join(tmpdir(), 'manifest-validator-'));
  try {
    const files = {
      'features/alpha/feature.manifest.ts': DEFAULT_MANIFEST,
      'features/alpha/index.ts': DEFAULT_BARREL,
      'features/alpha/hooks/useThing.ts': DEFAULT_HOOK,
      'store/alpha-store.ts': DEFAULT_STORE,
      ...overrides,
    };
    for (const [relativePath, content] of Object.entries(files)) {
      if (content === null) continue; // null = file intentionally absent
      const target = join(root, relativePath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, 'utf-8');
    }
    const result = runValidation({
      featuresDir: join(root, 'features'),
      storeDir: join(root, 'store'),
      srcDir: join(root, 'src'),
    });
    return run(result);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('live tree passes manifest validation', () => {
  const result = runValidation(LIVE_PATHS);
  assert.deepEqual(
    result.errors,
    [],
    `Live-tree validation must stay green:\n${result.errors.join('\n')}`,
  );
});

test('fixture tree with a manifest re-export and consistent declarations passes', () => {
  // The fixture manifest declares an endpoint no fixture source calls:
  // ipcEndpoints are documentation (enforced by the contract and ACL
  // validators), so that alone must not fail.
  withFixture({}, (result) => {
    assert.deepEqual(result.errors, []);
  });
});

test('a declared public-API export missing from the barrel fails', () => {
  withFixture(
    {
      'features/alpha/index.ts': `export { default as AlphaFeature } from './feature.manifest';\n`,
    },
    (result) => {
      const found = result.errors.find(
        (error) => error.includes('useThing') && error.includes('not exported'),
      );
      assert.ok(found, `Expected a missing-export error, got: ${result.errors.join('\n')}`);
    },
  );
});

test('an undeclared runtime export in the barrel fails', () => {
  withFixture(
    {
      'features/alpha/index.ts': `${DEFAULT_BARREL}export const extraUtil = 1;\n`,
    },
    (result) => {
      const found = result.errors.find(
        (error) => error.includes('extraUtil') && error.includes('not declared'),
      );
      assert.ok(found, `Expected an undeclared-export error, got: ${result.errors.join('\n')}`);
    },
  );
});

test('type-only re-exports are not treated as public API', () => {
  withFixture(
    {
      'features/alpha/index.ts':
        `${DEFAULT_BARREL}export type { default as AlphaFeatureShape } from './feature.manifest';\n`,
    },
    (result) => {
      assert.deepEqual(result.errors, []);
    },
  );
});

test('export * re-exports are followed when enumerating the barrel', () => {
  withFixture(
    {
      'features/alpha/index.ts':
        "export * from './hooks/useThing';\n" +
        "export { default as AlphaFeature } from './feature.manifest';\n",
    },
    (result) => {
      assert.deepEqual(result.errors, []);
    },
  );
});

test('bare export { } of local bindings is enumerated as a runtime export', () => {
  withFixture(
    {
      'features/alpha/index.ts':
        "import { useThing } from './hooks/useThing';\n" +
        'export { useThing };\n' +
        "export { default as AlphaFeature } from './feature.manifest';\n",
    },
    (result) => {
      assert.deepEqual(result.errors, []);
    },
  );
});

test('an undeclared export default in the barrel fails', () => {
  withFixture(
    {
      'features/alpha/index.ts': `${DEFAULT_BARREL}export default { notPartOfPublicApi: true };\n`,
    },
    (result) => {
      const found = result.errors.find(
        (error) => error.includes("'default'") && error.includes('not declared'),
      );
      assert.ok(found, `Expected an undeclared default-export error, got: ${result.errors.join('\n')}`);
    },
  );
});

test('a default-exported declaration exports default, not its local name', () => {
  withFixture(
    {
      'features/alpha/index.ts':
        `${DEFAULT_BARREL}export default function alphaHelper() {}\n` +
        'export default class {}\n',
    },
    (result) => {
      const defaultError = result.errors.find(
        (error) => error.includes("'default'") && error.includes('not declared'),
      );
      assert.ok(defaultError, `Expected an undeclared default-export error, got: ${result.errors.join('\n')}`);
      assert.ok(
        !result.errors.some((error) => error.includes('alphaHelper')),
        'The local binding name of a default-exported declaration must not be counted as a runtime export.',
      );
    },
  );
});

test('an unresolvable export * fails loud instead of silently shrinking the check', () => {
  withFixture(
    {
      'features/alpha/index.ts':
        "export * from './does-not-exist';\n" +
        "export { default as AlphaFeature } from './feature.manifest';\n",
    },
    (result) => {
      const found = result.errors.find((error) => error.includes('could not resolve'));
      assert.ok(found, `Expected an unresolvable-export error, got: ${result.errors.join('\n')}`);
    },
  );
});

test('a store version that disagrees with the manifest fails', () => {
  withFixture(
    {
      'features/alpha/feature.manifest.ts': DEFAULT_MANIFEST.replace(
        'alphaStore: 2',
        'alphaStore: 3',
      ),
    },
    (result) => {
      const found = result.errors.find((error) => error.includes('Version mismatch'));
      assert.ok(found, `Expected a version mismatch error, got: ${result.errors.join('\n')}`);
    },
  );
});

test('a store file that does not exist fails loud', () => {
  withFixture({ 'store/alpha-store.ts': null }, (result) => {
    const found = result.errors.find((error) => error.includes('Store file not found'));
    assert.ok(found, `Expected a missing-store error, got: ${result.errors.join('\n')}`);
  });
});

test('conflicting version literals in one store file fail loud', () => {
  withFixture(
    {
      'store/alpha-store.ts':
        'export const FIRST_CONFIG = { version: 2 };\nexport const SECOND_CONFIG = { version: 3 };\n',
    },
    (result) => {
      const found = result.errors.find((error) => error.includes('Multiple conflicting'));
      assert.ok(found, `Expected a conflicting-versions error, got: ${result.errors.join('\n')}`);
    },
  );
});

test('a non-object publicApi fails loud', () => {
  withFixture(
    {
      'features/alpha/feature.manifest.ts': DEFAULT_MANIFEST.replace(
        "publicApi: { hooks: ['useThing'], components: [], utils: [] },",
        "publicApi: 'not-an-object',",
      ),
    },
    (result) => {
      const found = result.errors.find((error) => error.includes('`publicApi` must be an object'));
      assert.ok(found, `Expected a publicApi-shape error, got: ${result.errors.join('\n')}`);
    },
  );
});

test('a non-numeric stateSchemas version fails loud', () => {
  withFixture(
    {
      'features/alpha/feature.manifest.ts': DEFAULT_MANIFEST.replace(
        'alphaStore: 2',
        "alphaStore: 'two'",
      ),
    },
    (result) => {
      const found = result.errors.find((error) => error.includes('numeric literal version'));
      assert.ok(found, `Expected a numeric-version error, got: ${result.errors.join('\n')}`);
    },
  );
});

test('a non-literal element in a declaration array fails loud', () => {
  withFixture(
    {
      'features/alpha/feature.manifest.ts': DEFAULT_MANIFEST.replace(
        "ipcEndpoints: ['cmd_alpha_ping'],",
        'ipcEndpoints: [42],',
      ),
    },
    (result) => {
      const found = result.errors.find((error) => error.includes('only string literals'));
      assert.ok(found, `Expected a non-literal-element error, got: ${result.errors.join('\n')}`);
    },
  );
});

test('a feature directory without a manifest fails loud', () => {
  withFixture({ 'features/alpha/feature.manifest.ts': null }, (result) => {
    const found = result.errors.find((error) => error.includes('no feature.manifest.ts'));
    assert.ok(found, `Expected a missing-manifest error, got: ${result.errors.join('\n')}`);
  });
});

test('a manifest missing a required contract field fails loud', () => {
  withFixture(
    {
      'features/alpha/feature.manifest.ts': DEFAULT_MANIFEST.replace(
        /\n  dependencies: \[\],/,
        '',
      ),
    },
    (result) => {
      const found = result.errors.find((error) => error.includes('`dependencies`'));
      assert.ok(found, `Expected a required-field error, got: ${result.errors.join('\n')}`);
    },
  );
});

test('a manifest name that disagrees with its directory fails', () => {
  withFixture(
    {
      'features/alpha/feature.manifest.ts': DEFAULT_MANIFEST.replace(
        "name: 'alpha'",
        "name: 'beta'",
      ),
    },
    (result) => {
      const found = result.errors.find((error) => error.includes('feature directory'));
      assert.ok(found, `Expected a name-mismatch error, got: ${result.errors.join('\n')}`);
    },
  );
});
