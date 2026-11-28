import { fileURLToPath } from 'node:url'
import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'
import { standardDecoratorPlugin } from '../../vitest.shared.ts'

// Dev-only: runs the plugin's tests against the DSH source checkout this
// folder sits in, resolving @deepseek-ai/* through its tsconfig paths.
const here = fileURLToPath(new URL('.', import.meta.url))
const repo = fileURLToPath(new URL('../../', import.meta.url))

export default defineConfig({
  root: here,
  plugins: [standardDecoratorPlugin(), tsconfigPaths({ root: repo, projects: [`${repo}tsconfig.base.json`] })],
  test: { include: ['tests/**/*.spec.ts'], testTimeout: 20000 },
})
