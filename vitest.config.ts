import { defineConfig, type ViteUserConfig } from 'vitest/config';

const config: ViteUserConfig = defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Started separately with `pnpm test:workers`.
    exclude: ['test/workers/**'],
  },
});

export default config;
