import { spawn } from 'node:child_process'
import { closeSync, openSync, readFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [uri] = process.argv.slice(2)
if (process.argv.length !== 3 || !['pahota-parser://start', 'pahota-parser://start/'].includes(uri)) process.exit(1)
if (!process.env.LOCALAPPDATA) process.exit(1)

const directory = join(process.env.LOCALAPPDATA, 'PahotaCRM')
const log = openSync(join(directory, 'browser-launcher.log'), 'a')
try {
  const { origin, supabaseUrl, publishableKey } = JSON.parse(readFileSync(join(directory, 'browser-launcher.json'), 'utf8'))
  const entry = fileURLToPath(new URL('../local-parser/.launcher-output/local-parser/src/server.js', import.meta.url))
  const child = spawn(process.execPath, [entry], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    detached: true,
    windowsHide: true,
    stdio: ['ignore', log, log],
    env: {
      ...process.env,
      PARSER_PORT: '43127',
      PARSER_ALLOWED_ORIGINS: origin,
      PARSER_SUPABASE_URL: supabaseUrl,
      PARSER_SUPABASE_PUBLISHABLE_KEY: publishableKey,
      PARSER_REQUIRE_BROWSER_PAIRING: 'true',
      PARSER_PRINT_PAIRING_TOKEN: 'false',
    },
  })
  child.once('error', (error) => {
    writeSync(log, `${new Date().toISOString()} Не удалось запустить парсер (${error.code || 'ошибка процесса'}).\n`)
    closeSync(log)
    process.exitCode = 1
  })
  child.once('spawn', () => { closeSync(log); child.unref() })
} catch {
  writeSync(log, `${new Date().toISOString()} Не удалось прочитать настройки запуска парсера.\n`)
  closeSync(log)
  process.exitCode = 1
}
