import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  test: {
    alias: {
      'openclaw/plugin-sdk/plugin-entry': fileURLToPath(new URL('./test/fixtures/plugin-entry.ts', import.meta.url)),
    },
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
  },
});
