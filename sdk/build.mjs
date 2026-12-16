import { build } from 'esbuild'
import { execSync } from 'node:child_process'
import { gzipSync } from 'node:zlib'
import { readFileSync, rmSync } from 'node:fs'

rmSync('dist', { recursive: true, force: true })
const common = { bundle: true, target: 'es2020', legalComments: 'none', logLevel: 'warning' }

await build({ ...common, entryPoints: ['src/auto.ts'], outfile: 'dist/wgo.js', format: 'iife', globalName: 'WGO', minify: true })
await build({ ...common, entryPoints: ['src/index.ts'], outfile: 'dist/index.mjs', format: 'esm' })
// session recording: loaded by wgo.js (and the npm package) only when the project records sessions
await build({ ...common, entryPoints: ['src/replay/index.ts'], outfile: 'dist/wgo-replay.js', format: 'iife', minify: true })
// surveys: loaded by wgo.js (and the npm package) only when the project has active surveys
await build({ ...common, entryPoints: ['src/surveys/index.ts'], outfile: 'dist/wgo-surveys.js', format: 'iife', minify: true })
// feature flags and experiments: loaded when the project has active ones (or had them on the last page)
await build({ ...common, entryPoints: ['src/flags/index.ts'], outfile: 'dist/wgo-flags.js', format: 'iife', minify: true })
// the visual editor: loaded only on a page opened from the dashboard with an editor token
await build({ ...common, entryPoints: ['src/editor/index.ts'], outfile: 'dist/wgo-editor.js', format: 'iife', minify: true })
execSync('npx tsc -p tsconfig.build.json', { stdio: 'inherit' })

const raw = readFileSync('dist/wgo.js')
const gz = gzipSync(raw, { level: 9 }).length
console.log(`dist/wgo.js: ${raw.length} bytes minified, ${gz} bytes gzipped (${(gz / 1024).toFixed(2)} KB)`)
// 10 KB plus the session recording, survey and feature flag loaders (wgo-replay.js, wgo-surveys.js and wgo-flags.js
// are loaded only when needed), the request headers kept for flag targeting, and cookieless and simulated-visitor flags
if (gz > 12.5 * 1024) { console.error('Over the 12.5 KB gzip budget'); process.exit(1) }
const rp = readFileSync('dist/wgo-replay.js')
console.log(`dist/wgo-replay.js: ${rp.length} bytes minified, ${gzipSync(rp, { level: 9 }).length} bytes gzipped`)
const sv = readFileSync('dist/wgo-surveys.js')
console.log(`dist/wgo-surveys.js: ${sv.length} bytes minified, ${gzipSync(sv, { level: 9 }).length} bytes gzipped`)
for (const f of ['wgo-flags.js', 'wgo-editor.js']) {
  const b = readFileSync(`dist/${f}`)
  console.log(`dist/${f}: ${b.length} bytes minified, ${gzipSync(b, { level: 9 }).length} bytes gzipped`)
}
