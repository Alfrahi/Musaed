import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

/** Runs the `*.integration.test.ts` suite (multi-layer store/event tests). */
export default defineConfig({
  plugins: [react()],
  test: {
    include: ['**/*.integration.{test,spec}.{ts,tsx}'],
    // The suite must never pass vacuously: if no integration files match,
    // this is a gap to fix, not a green gate.
    passWithNoTests: false,
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/tests/setup.ts'],
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
      '@musaed/contracts': path.resolve(import.meta.dirname, '../../packages/contracts/src'),
    },
  },
});
