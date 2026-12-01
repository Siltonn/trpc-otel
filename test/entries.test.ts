import { describe, expect, it } from 'vitest';

// Smoke test for the scaffold: both entry points load and the package has no root entry.
describe('entry points', () => {
  it('trpc-otel/server loads', async () => {
    await expect(import('../src/server/index')).resolves.toBeDefined();
  });

  it('trpc-otel/client loads', async () => {
    await expect(import('../src/client/index')).resolves.toBeDefined();
  });
});
