import { defineConfig, configDefaults } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  test: {
    include: [
      'src/**/*.{test,spec}.?(c|m)[jt]s?(x)',
      '../../packages/contracts/src/**/*.{test,spec}.?(c|m)[jt]s?(x)',
    ],
    // Integration tests (*.integration.test.ts) run in the dedicated
    // vitest.integration.config.ts suite with its own setup chain — exclude
    // them here so the unit suite does not double-run them.
    exclude: ['**/*.integration.{test,spec}.{ts,tsx}', ...configDefaults.exclude],
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/tests/setup.ts', './vitest.setup.ts'],
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@musaed/contracts': path.resolve(__dirname, '../../packages/contracts/src'),
    },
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
  },
});
