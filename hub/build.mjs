#!/usr/bin/env node
/**
 * 把 Hub CLI 打成单文件 ESM：`hub/src/cli.ts` → `hub/dist/cli.mjs`。
 * 使用根 devDependency 的 esbuild（hub 自身没有、也不需要 npm 依赖）；产物只 import node: 内置模块。
 * `hub/dist/` 是构建产物（hub/.gitignore），不提交。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import esbuild from 'esbuild'

const here = path.dirname(fileURLToPath(import.meta.url))
const outfile = path.join(here, 'dist', 'cli.mjs')

await esbuild.build({
  entryPoints: [path.join(here, 'src', 'cli.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  banner: { js: '#!/usr/bin/env node' },
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'info',
})

console.log(`built ${path.relative(process.cwd(), outfile)}`)
