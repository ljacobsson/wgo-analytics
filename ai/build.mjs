import { build } from 'esbuild'
import { execSync } from 'node:child_process'
import { rmSync } from 'node:fs'

rmSync('dist', { recursive: true, force: true })
// one shared chunk for the code the entry points have in common (the context store lives on globalThis too)
await build({
  entryPoints: { index: 'src/index.ts', 'convex/index': 'src/convex/index.ts', 'convex/client': 'src/convex/client.ts' },
  outdir: 'dist',
  bundle: true,
  splitting: true,
  format: 'esm',
  target: 'es2022',
  legalComments: 'none',
  logLevel: 'warning',
  external: ['ai', 'convex', 'convex/*'],
})
execSync('npx tsc -p tsconfig.build.json', { stdio: 'inherit' })
