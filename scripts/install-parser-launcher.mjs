import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'win32') throw new Error('Установщик запуска из браузера предназначен для Windows.')
if (!process.env.LOCALAPPDATA) throw new Error('Переменная LOCALAPPDATA недоступна.')

const root = fileURLToPath(new URL('..', import.meta.url))
const launcher = fileURLToPath(new URL('./launch-local-parser.mjs', import.meta.url))
const defaults = JSON.parse(readFileSync(new URL('../src/lib/defaultSupabaseSettings.json', import.meta.url), 'utf8'))
const [crmUrl, projectUrl = process.env.VITE_SUPABASE_URL, key = process.env.VITE_SUPABASE_PUBLISHABLE_KEY] = process.argv.slice(2)
if (!crmUrl || Boolean(projectUrl) !== Boolean(key)) {
  throw new Error('Использование: npm.cmd run parser:install -- <адрес CRM> [<адрес Supabase> <публичный ключ>]')
}
const origin = readOrigin(crmUrl, true)
const supabaseUrl = readOrigin(projectUrl ?? defaults.url, false)
const publishableKey = key ?? defaults.key
if (!isPublicKey(publishableKey)) throw new Error('Для парсера нужен публичный ключ Supabase.')

const parser = join(root, 'local-parser')
execFileSync(process.execPath, [
  join(parser, 'node_modules', 'typescript', 'bin', 'tsc'),
  '--project', join(parser, 'tsconfig.build.json'), '--outDir', join(parser, '.launcher-output'),
], { cwd: root, stdio: 'inherit', windowsHide: true })

const directory = join(process.env.LOCALAPPDATA, 'PahotaCRM')
mkdirSync(directory, { recursive: true })
writeFileSync(join(directory, 'browser-launcher.json'), JSON.stringify({ origin, supabaseUrl, publishableKey }, null, 2) + '\n', 'utf8')

const registryRoot = 'HKCU\\Software\\Classes\\pahota-parser'
const reg = (keyPath, args) => execFileSync('reg.exe', ['add', keyPath, ...args, '/f'], { stdio: 'pipe', windowsHide: true })
reg(registryRoot, ['/ve', '/d', 'URL:Pahota CRM Parser'])
reg(registryRoot, ['/v', 'URL Protocol', '/t', 'REG_SZ', '/d', ''])
reg(registryRoot + '\\shell\\open\\command', ['/ve', '/d', `"${process.execPath}" "${launcher}" "%1"`])
console.log(`Запуск парсера из браузера установлен для ${origin}. Откройте «Парсер» в CRM и нажмите «Запустить парсер».`)

function readOrigin(value, allowLocal) {
  const url = new URL(value)
  const local = allowLocal && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname) && url.port
  if ((!local && url.protocol !== 'https:') || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('Укажите точный адрес сайта с HTTPS или локальный адрес CRM с портом.')
  }
  return url.origin
}

function isPublicKey(value) {
  if (value.startsWith('sb_publishable_') && value.length > 25) return true
  try {
    const segments = value.split('.')
    return segments.length === 3 && JSON.parse(Buffer.from(segments[1], 'base64url').toString()).role === 'anon'
  } catch { return false }
}
