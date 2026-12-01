import { defineConfig, type ViteUserConfig } from 'vitest/config';

// The Workers test starts `wrangler dev`, so it runs on its own: `pnpm test:workers`.
const config: ViteUserConfig = defineConfig({
  test: {
    include: ['test/workers/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 90_000,
  },
});

export default config;
