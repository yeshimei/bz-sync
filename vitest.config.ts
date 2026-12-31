import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    // obsidian 只有类型没有运行时（package.json 的 main 是空串），
    // 凡是 import 了 requestUrl 的模块（license/remote-source 等）走这个替身。
    alias: {
      obsidian: fileURLToPath(new URL('./tests/helpers/obsidian-stub.ts', import.meta.url)),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
    // 默认 node 环境；需要真实 DOM 的 UI 测试在文件头加
    // `// @vitest-environment jsdom` 单独声明，不改全局。
    environment: 'node',
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text-summary', 'json-summary', 'text'],
      reportsDirectory: 'coverage',
      thresholds: {
        lines: 80,
        statements: 80,
        functions: 80,
        branches: 75,
      },
    },
  },
})
