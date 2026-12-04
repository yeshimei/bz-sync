import esbuild from 'esbuild'
import process from 'node:process'

const mode = process.argv[2] ?? 'once'
const prod = mode === 'production'

// 单文件产物：社区版只下发 main.js / manifest.json / styles.css。
// WebSocket 服务端是自带的轻量实现，不依赖 ws，也不额外产出第二个 JS。
await esbuild.build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  external: ['obsidian', 'electron'],
  format: 'cjs',
  target: 'es2018',
  platform: 'browser',
  logLevel: 'info',
  sourcemap: prod ? false : 'inline',
  treeShaking: true,
  outfile: 'main.js',
  minify: prod,
})

console.log(`built main.js (${mode})`)
