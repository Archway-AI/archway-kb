import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    maxWorkers: Number(process.env.VITEST_MAX_WORKERS ?? 2),
  },
})
