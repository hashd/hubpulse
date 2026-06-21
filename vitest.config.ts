import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    testTimeout: 30000, // git-based integration tests spawn processes
    include: ['test/**/*.test.ts'],
  },
});
