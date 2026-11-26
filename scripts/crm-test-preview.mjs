import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import react from '@vitejs/plugin-react'
import { build, preview } from 'vite'

const tempRoot = await realpath(tmpdir())
const prefix = 'pahota-crm-preview-'
const directory = await mkdtemp(join(tempRoot, prefix))
const config = {
  configFile: false,
  envFile: false,
  base: './',
  cacheDir: join(directory, 'cache'),
  build: { outDir: join(directory, 'dist'), emptyOutDir: false, minify: false, reportCompressedSize: false },
}

process.env.VITE_SUPABASE_URL = 'https://crm-regression.supabase.co'
process.env.VITE_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_crm_regression_test_only'

let server
try {
  await build({ ...config, plugins: [react()] })
  server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0 } })
  process.env.CRM_TEST_URL = `http://127.0.0.1:${server.httpServer.address().port}`
  await import('../tests/crm.browser.mjs')
} finally {
  if (server) await new Promise((resolve) => server.httpServer.close(resolve))
  const resolved = await realpath(directory)
  if (dirname(resolved) === tempRoot && basename(resolved).startsWith(prefix)) {
    await rm(resolved, { recursive: true, force: true })
  }
}
