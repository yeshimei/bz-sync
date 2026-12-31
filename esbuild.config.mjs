import esbuild from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const ROOT = import.meta.dirname
const mode = process.argv[2] ?? 'once'
const prod = mode === 'production'

/* 版本号唯一来源是 manifest.json。发布构建必须是确定性的：
   BUILD_TAG 默认只取 manifest.version，不含时间戳；要打临时构建标记才显式给
   BZ_BUILD_TAG。CI 与本地产物的 sha256 才能一致，attestation 按 digest 关联才验得过。 */
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'))
const BUILD_TAG = process.env.BZ_BUILD_TAG || manifest.version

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
  /* 赞赏码是构建期 dataurl 内联的 png：弹窗直接拿字符串塞给 <img>，
     不去 vault 里读文件（没有库权限也能显示）。 */
  loader: { '.png': 'dataurl' },
  define: {
    __BZ_BUILD_TAG__: JSON.stringify(BUILD_TAG),
  },
  outfile: 'main.js',
  minify: prod,
})

console.log(`built main.js (${mode}, build ${BUILD_TAG})`)
