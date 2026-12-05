import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    alias: {
      'openclaw/plugin-sdk/plugin-entry': new URL('./test/fixtures/plugin-entry.ts', import.meta.url).pathname,
    },
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
  },
});
