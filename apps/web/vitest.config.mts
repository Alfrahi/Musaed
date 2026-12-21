import { defineConfig, configDefaults } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  test: {
    // Coverage is a whole-process option: the thresholds are evaluated across
    // both projects below.
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: ['node_modules/', 'src/tests/setup.ts'],
      // Ratchet up as coverage improves. Measured baseline (2026-12):
      // 76.6% stmts, 70.6% branch, 68.4% funcs, 78.4% lines. Thresholds sit
      // ~2 points below the measured values so ordinary variance passes
      // while any large coverage drop fails the suite.
      thresholds: {
        statements: 74,
        branches: 68,
        functions: 66,
        lines: 76,
      },
    },
    projects: [
      {
        // Main unit project. jsdom environment construction dominated the
        // suite's tracked time (Vitest's per-run report: one environment per
        // file, >50% of tracked time). `vmThreads` builds the environment
        // once per worker while keeping per-file module isolation, so
        // stateful module singletons (stores, registries, the token
        // coalescer) still start fresh in every file. Worker-level globals
        // (window/document) persist across the files a worker executes, so
        // suites must not rely on mutating them: the setup files re-apply
        // the shared globals before every file. `isolate: false` was
        // rejected: a shared module registry makes those singletons
        // order-dependent across files.
        test: {
          name: 'unit',
          include: [
            'src/**/*.{test,spec}.?(c|m)[jt]s?(x)',
            '../../packages/contracts/src/**/*.{test,spec}.?(c|m)[jt]s?(x)',
          ],
          // The three error-boundary suites run in the project below; the
          // integration suite has its own config (vitest.integration.config.mts).
          exclude: [
            'src/components/ui/ErrorBoundary.test.tsx',
            'src/components/ui/FeatureErrorBoundary.test.tsx',
            'src/features/layout/components/HomeClient.error-boundaries.test.tsx',
            '**/*.integration.{test,spec}.{ts,tsx}',
            ...configDefaults.exclude,
          ],
          environment: 'jsdom',
          globals: true,
          setupFiles: ['./src/tests/setup.ts', './vitest.setup.ts'],
          alias: {
            '@': path.resolve(import.meta.dirname, './src'),
            '@musaed/contracts': path.resolve(import.meta.dirname, '../../packages/contracts/src'),
          },
          pool: 'vmThreads',
        },
      },
      {
        // The error-boundary suites stub `window.location` to observe
        // reloads. Under `vmThreads` test files are evaluated inside the real
        // jsdom window, where `location` is an unforgeable (non-configurable)
        // property that cannot be swapped or spied; under the default forks
        // pool Vitest copies jsdom globals onto the worker global as
        // configurable accessors, which is what the swap relies on. The test
        // options are duplicated deliberately so each project is fully
        // self-contained. Renaming or moving these files lands them back in
        // the project above, where the location swap throws — update both
        // lists together.
        test: {
          name: 'unit-location-stubs',
          include: [
            'src/components/ui/ErrorBoundary.test.tsx',
            'src/components/ui/FeatureErrorBoundary.test.tsx',
            'src/features/layout/components/HomeClient.error-boundaries.test.tsx',
          ],
          exclude: [...configDefaults.exclude],
          environment: 'jsdom',
          globals: true,
          setupFiles: ['./src/tests/setup.ts', './vitest.setup.ts'],
          alias: {
            '@': path.resolve(import.meta.dirname, './src'),
            '@musaed/contracts': path.resolve(import.meta.dirname, '../../packages/contracts/src'),
          },
        },
      },
    ],
  },
});
