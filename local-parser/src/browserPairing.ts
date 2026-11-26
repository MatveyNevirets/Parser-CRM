import { randomBytes } from 'node:crypto'

const sessionLifetime = 5 * 60_000
const tokenPattern = /^[A-Za-z0-9_-]{43}$/
export const pairingCodePattern = /^[a-f0-9]{64}$/
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export interface ParserScope { workspaceId: string; userId: string }
interface ParserSession extends ParserScope { origin: string; expiresAt: number }
type VerifyPairingCode = (code: string, origin: string) => Promise<ParserScope | null>

export class BrowserPairing {
  private readonly sessions = new Map<string, ParserSession>()

  constructor(private readonly verify: VerifyPairingCode | null) {}

  get enabled(): boolean { return this.verify !== null }

  authorize(token: string | undefined, origin: string): ParserScope | null {
    if (!token || !tokenPattern.test(token)) return null
    const session = this.sessions.get(token)
    if (!session) return null
    if (session.expiresAt <= Date.now()) { this.sessions.delete(token); return null }
    return session.origin === origin ? session : null
  }

  async exchange(code: string, origin: string): Promise<{ token: string } | null> {
    if (!this.verify || !pairingCodePattern.test(code)) return null
    const scope = await this.verify(code, origin)
    if (!scope) return null
    const now = Date.now()
    for (const [token, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(token)
    }
    const token = randomBytes(32).toString('base64url')
    this.sessions.set(token, { ...scope, origin, expiresAt: now + sessionLifetime })
    return { token }
  }
}

export function supabasePairingVerifier(url: string | undefined, key: string | undefined): VerifyPairingCode | null {
  if (!url && !key) return null
  const project = new URL(url ?? '')
  const local = project.protocol === 'http:' && project.hostname === '127.0.0.1'
  if ((!local && project.protocol !== 'https:') || project.pathname !== '/' || project.search
      || project.hash || project.username || project.password || !isPublicKey(key)) {
    throw new Error('Укажите адрес проекта Supabase и его публичный ключ для подключения парсера.')
  }
  const endpoint = new URL('/rest/v1/rpc/crm_consume_parser_pairing', project)
  return async (code, origin) => {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { apikey: key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_code: code, p_origin: origin }),
      redirect: 'error', signal: AbortSignal.timeout(8_000),
    }).catch(() => { throw new Error('Не удалось проверить подключение в Supabase.') })
    if (!response.ok) throw new Error('Supabase отклонил подключение. Проверьте настройки проекта и миграции.')
    const result = await response.json() as { workspace_id?: unknown; user_id?: unknown } | null
    if (result === null) return null
    if (typeof result.workspace_id !== 'string' || !uuidPattern.test(result.workspace_id)
        || typeof result.user_id !== 'string' || !uuidPattern.test(result.user_id)) {
      throw new Error('Supabase вернул некорректное разрешение на подключение.')
    }
    return { workspaceId: result.workspace_id, userId: result.user_id }
  }
}

function isPublicKey(key: string | undefined): key is string {
  if (!key) return false
  if (key.startsWith('sb_publishable_') && key.length > 25) return true
  try {
    const segments = key.split('.')
    return segments.length === 3 && JSON.parse(Buffer.from(segments[1], 'base64url').toString()).role === 'anon'
  } catch { return false }
}
