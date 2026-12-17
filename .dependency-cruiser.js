/**
 * @type {import('dependency-cruiser').IConfiguration}
 *
 * Cross-feature import rules are generated from each feature's manifest
 * `dependencies:` array. See scripts/codegen-feature-deps.mjs and the
 * generated apps/web/src/generated-feature-deps.json. Every feature may import
 * from any feature it explicitly declares as a dependency; any other
 * cross-feature import is an error. `layout` is exempt from this rule
 * entirely — it is the composition root (see features/layout/README.md and
 * STANDARDS.md §3).
 *
 * If generated-feature-deps.json is missing or empty, config loading fails
 * hard — the cross-feature boundary rules cannot be derived without it, and a
 * misconfigured tree must fail loud and early rather than silently passing.
 * The `arch-check` and `test:arch` scripts verify the generated file first
 * (via `codegen:feature-deps --check`), so through npm entry points this
 * error can only surface from a direct `depcruise` invocation on a broken
 * tree — and even then the message names the fix.
 */

/**
 * Features exempt from cross-feature import rules.
 *
 * These features are composition roots that mount other features by design.
 * Adding a feature to this list is a Tier 3 architectural change
 * (STANDARDS.md §20) and requires updating STANDARDS.md §3.
 */
const EXEMPT_FEATURES = ['layout'];

const featureDeps = loadFeatureDeps();

function loadFeatureDeps() {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('./apps/web/src/generated-feature-deps.json');
  } catch {
    return null;
  }
}

function buildCrossFeatureRules() {
  if (!featureDeps || Object.keys(featureDeps).length === 0) {
    throw new Error(
      'Cross-feature boundary rules could not be derived: ' +
        'apps/web/src/generated-feature-deps.json is missing, unreadable, or empty. ' +
        'Run `pnpm codegen:feature-deps` and commit the generated file.',
    );
  }
  // The feature list comes from the generated dependency metadata itself, so
  // adding a feature manifest automatically produces its boundary rule here.
  const features = Object.keys(featureDeps);
  return features
    .filter((feature) => !EXEMPT_FEATURES.includes(feature))
    .map((feature) => {
    const allowed = featureDeps?.[feature] ?? [];
    // Build a regex that matches a path under ANY feature dir EXCEPT:
    //   - the source feature itself (intra-feature imports are fine)
    //   - any feature explicitly declared in this feature's manifest
    //     `dependencies: [...]`
    // For sidebar→conversation: sidebar's manifest declares no deps, so the
    // rule bans sidebar importing anything except files under
    // src/features/sidebar/ itself.
    // For conversation→library: conversation's manifest declares
    // `dependencies: ['library']`, so the lookahead group becomes
    // `(?!library|conversation)`, allowing implicit self-imports and the
    // declared library edge, while banning every other sibling.
    const exempt = [feature, ...allowed].join('|');
    const targetPattern = `^src/features/(?!${exempt}/)`;
    return {
      name: `no-${feature}-to-other-features`,
      comment: `${feature} feature must not import siblings — only features declared in its manifest dependencies: ${JSON.stringify(allowed)}`,
      from: { path: `^src/features/${feature}/` },
      to: { path: targetPattern },
      severity: 'error',
    };
  });
}

module.exports = {
  forbidden: [
    // ── 1. Circular dependencies ──────────────────────────────
    {
      name: 'no-circular',
      comment: 'Circular dependencies create hidden coupling and break tree-shaking.',
      from: {},
      to: { circular: true },
      severity: 'error',
    },

    // ── 2. Cross-feature imports (manifest-driven DDD boundary) ───
    // `layout` is intentionally exempt: it is the composition root that
    // mounts every other feature (see features/layout/README.md). It has no
    // `no-layout-to-other-features` rule.
    ...buildCrossFeatureRules(),

    // ── 3. Feature internals only accessible via index.ts ────
    // Code outside a feature may only import its barrel (index.ts).
    {
      name: 'no-external-feature-internals',
      comment: 'Feature internals are private. Import only from feature barrel (index.ts).',
      from: { path: '^src/', pathNot: '^src/features/' },
      to: {
        path: '^src/features/[^/]+/',
        pathNot: '^src/features/[^/]+/index\\.ts$',
      },
      severity: 'error',
    },

    // ── 4-5b. Tauri access rules ─────────────────────────────
    // Scope intent: ONLY src/lib/ipc/transport.ts may depend on ANY
    // @tauri-apps/* package — not just api and plugin-* — so the rules
    // deliberately cover the whole scope. `to.path` matches
    // dependency-cruiser's RESOLVED module paths, which for npm packages
    // embed the package name under node_modules; each pattern is anchored
    // to a path boundary (`(?:^|/)`) so it matches the package name segment
    // in both the flat `node_modules/@tauri-apps/...` layout and pnpm
    // virtual-store paths (`node_modules/.pnpm/@tauri-apps+api@…/…`),
    // without matching unrelated substrings.

    // ── 4. Direct Tauri package access (whole scope) ─────────
    // Matches every @tauri-apps/* dependency edge — api, plugin-*, and any
    // other package in the scope. Rule 5 keeps a plugin-specific message and
    // rule 5b a dynamic-specific one for clearer reports.
    {
      name: 'no-direct-tauri-api',
      comment:
        'Only src/lib/ipc/transport.ts may depend on @tauri-apps packages — any other @tauri-apps/* dependency edge is forbidden.',
      from: {
        path: '^src/',
        pathNot: [
          '^src/lib/ipc/transport\\.ts$',
          '^src/__mocks__/',
          '^src/tests/',
          '^src/.*\\.test\\.',
        ],
      },
      to: { path: '(?:^|/)@tauri-apps' },
      severity: 'error',
    },

    // ── 5. Direct Tauri plugin access ────────────────────────
    {
      name: 'no-direct-tauri-plugin',
      comment:
        'Tauri plugins must be accessed via src/lib/ipc/transport.ts only.',
      from: {
        path: '^src/',
        pathNot: [
          '^src/lib/ipc/transport\\.ts$',
          '^src/__mocks__/',
          '^src/tests/',
          '^src/.*\\.test\\.',
        ],
      },
      to: { path: '(?:^|/)@tauri-apps/plugin-' },
      severity: 'error',
    },

    // ── 5b. Dynamic Tauri API access ─────────────────────────
    // `await import('@tauri-apps/...')` produces a dynamic-import edge that
    // the static rules above would also match, but this rule names the
    // dynamic mechanism explicitly so the report points at the right fix.
    {
      name: 'no-dynamic-tauri-api',
      comment:
        'Dynamic import() of @tauri-apps modules is forbidden outside src/lib/ipc/transport.ts.',
      from: {
        path: '^src/',
        pathNot: [
          '^src/lib/ipc/transport\\.ts$',
          '^src/__mocks__/',
          '^src/tests/',
          '^src/.*\\.test\\.',
        ],
      },
      to: { path: '(?:^|/)@tauri-apps', dependencyTypes: ['dynamic-import'] },
      severity: 'error',
    },

    // ── 6. Store must not depend on features ────────────────
    {
      name: 'no-store-to-feature',
      comment: 'Stores are shared infrastructure — must not depend on feature internals.',
      from: { path: '^src/store/' },
      to: { path: '^src/features/' },
      severity: 'error',
    },

    // ── 7. lib/ must not depend on features ──────────────────
    {
      name: 'no-lib-to-feature',
      comment: 'lib/ is shared infrastructure — must not depend on features.',
      from: { path: '^src/lib/' },
      to: { path: '^src/features/' },
      severity: 'error',
    },

    // ── 8. components/ui/ must stay feature-agnostic ─────────
    // STANDARDS.md §3: components in @/components/ui/ SHOULD be feature-agnostic
    // design primitives (buttons, modals, skeletons, badges). A component that
    // needs feature-specific behavior SHOULD live in the feature that owns it.
    // This `warn` rule flags any components/ui/ → @/features/* import so the
    // workaround pattern (relocating a feature component into the shared UI
    // layer to dodge cross-feature import rules) can be caught in review.
    {
      name: 'no-ui-to-feature',
      comment:
        'components/ui/ should be feature-agnostic primitives. Move feature-specific components into the owning feature. See STANDARDS.md §3.',
      from: { path: '^src/components/ui/' },
      to: { path: '^src/features/' },
      severity: 'warn',
    },

    // ── 9. hooks/ must not depend on features (allow-listed) ──
    {
      name: 'no-hooks-to-features',
      comment:
        'src/hooks/ is shared infrastructure. Hooks that cross feature ' +
        'boundaries must be explicitly allow-listed. See STANDARDS.md §3.',
      from: { path: '^src/hooks/' },
      to: {
        path: '^src/features/',
        pathNot: [
          // useAppInitialization — boot orchestrator that coordinates
          // settings, library, and conversation at startup. Lives in
          // hooks/ because no single feature owns cross-feature init.
          '^src/features/settings/index\\.ts$',
          '^src/features/library/index\\.ts$',
          '^src/features/conversation/index\\.ts$',
          // useGlobalShortcuts — registers app-wide keyboard shortcuts
          // that span conversation, settings, library, and info features.
          '^src/features/conversation/index\\.ts$',
        ],
      },
      severity: 'error',
    },
  ],

  options: {
    // node_modules is followed-into never (doNotFollow), but its dependency
    // edges are still recorded so the Tauri boundary rules above can match
    // them — excluding the folder here would hide those edges entirely.
    doNotFollow: {
      path: 'node_modules',
    },
    exclude: {
      path: [
        'dist',
        '^apps/web/out',
        '.next',
        'target',
        'coverage',
        'src-tauri',
        '__mocks__',
        '\\.test\\.',
        '\\.spec\\.',
        '\\.d\\.ts$',
      ],
    },
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: './tsconfig.json',
    },
    reporterOptions: {
      dot: {
        collapsePattern: 'node_modules/[^/]+',
      },
    },
  },
};
