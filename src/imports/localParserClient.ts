import type { SupabaseClient } from '@supabase/supabase-js'
import { getErrorMessage, withTimeout } from '../lib/errors'
import type { ImportCandidatePage, LocalImportServiceClient, PublicationReport } from './service.ts'
import type { ImportCandidate, ImportRun } from './types.ts'
import { localParserProtocolVersion } from './protocol.ts'

const localParserBase = 'http://127.0.0.1:43127'
export const localParserLaunchUrl = 'pahota-parser://start'
const tokenStorageKey = 'pahota.local-parser-token.v1'
const developmentPairingToken = import.meta.env.DEV ? import.meta.env.VITE_LOCAL_PARSER_TOKEN : undefined

interface ParserConnection extends LocalImportServiceClient {
  readToken(): string | null
  clearToken(): void
  connectManual(token: string): Promise<void>
  connectFromBrowser(signal: AbortSignal): Promise<void>
}

export function localImportServiceClient(
  client: SupabaseClient, workspaceId: string, userId: string, onConnectionLost: () => void,
): ParserConnection {
  const key = `pahota.local-parser-token.v2:${workspaceId}:${userId}`
  let inMemoryToken: string | null = null
  let pending: Promise<string> | null = null
  const readToken = () => {
    if (inMemoryToken) return inMemoryToken
    try { return sessionStorage.getItem(key) ?? developmentPairingToken ?? sessionStorage.getItem(tokenStorageKey) }
    catch { return developmentPairingToken ?? null }
  }
  const saveToken = (token: string) => {
    inMemoryToken = token
    try { sessionStorage.setItem(key, token) } catch { /* connection remains available in memory */ }
  }
  const clearToken = () => {
    inMemoryToken = null
    try { sessionStorage.removeItem(key); sessionStorage.removeItem(tokenStorageKey) } catch { /* no browser storage */ }
  }
  const exchange = async (signal?: AbortSignal): Promise<string> => {
    if (pending) return pending
    pending = (async () => {
      const { data: code, error } = await withTimeout(client.rpc('crm_issue_parser_pairing', {
        p_workspace_id: workspaceId, p_origin: window.location.origin,
      }), 8_000)
      signal?.throwIfAborted()
      if (error) throw new Error(getErrorMessage(error))
      if (typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code)) throw new Error('CRM вернула некорректный код подключения.')
      const result = await requestLocal<{ token?: string }>('/v1/pair', null, {
        method: 'POST', body: JSON.stringify({ code }), signal,
      }, 12_000)
      if (typeof result.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(result.token)) {
        throw new Error('Парсер вернул некорректный токен подключения.')
      }
      saveToken(result.token)
      return result.token
    })().finally(() => { pending = null })
    return pending
  }
  const request = async <T = Record<string, unknown>>(path: string, init: RequestInit): Promise<T> => {
    const token = readToken()
    if (!token) throw new Error('Подключите локальный парсер.')
    try { return await requestLocal<T>(path, token, init) }
    catch (error) {
      if (error instanceof LocalParserConnectionError || (error instanceof LocalParserHttpError && error.status === 503)) {
        onConnectionLost()
        throw error
      }
      // The API checks authorization before carrying out any action.
      if (!(error instanceof LocalParserHttpError) || error.status !== 401) throw error
      if (readToken() === token) {
        try { await checkBootstrap() }
        catch (failure) {
          if (failure instanceof LocalParserHttpError && [401, 404].includes(failure.status)) throw error
          throw failure
        }
        if (readToken() === token) await exchange()
      }
      return requestLocal<T>(path, readToken(), init)
    }
  }

  const post = <T = { ok: true }>(runId: string, action: string, workspace: string, body: Record<string, unknown> = {}) =>
    request<T>(`${runPath(runId)}/${action}`, { method: 'POST', body: JSON.stringify({ workspaceId: workspace, ...body }) })
  return {
    readToken, clearToken,
    connectManual: async (value) => {
      const clean = value.trim()
      if (clean.length < 32 || clean.length > 200) throw new Error('Введите токен из окна локального парсера.')
      assertProtocol(await requestLocal<ParserHealth>('/v1/health', clean, { method: 'GET' }))
      saveToken(clean)
    },
    connectFromBrowser: async (signal) => {
      await waitForBootstrap(signal)
      await exchange(signal)
    },
    health: async () => assertProtocol(await request<ParserHealth>('/v1/health', { method: 'GET' })),
    listRuns: async (workspaceId, limit = 25) => {
      const data = await request<{ runs: ImportRun[] }>(`/v1/runs?workspaceId=${encodeURIComponent(workspaceId)}&limit=${limit}`, { method: 'GET' })
      return data.runs
    },
    getRun: async (workspaceId, runId) => {
      const data = await request<{ run: ImportRun } | { error: string }>(`${runPath(runId)}?workspaceId=${encodeURIComponent(workspaceId)}`, { method: 'GET' })
      return 'run' in data ? data.run : null
    },
    listCandidates: async (workspaceId, runId, page, pageSize, search = '') => {
      const query = new URLSearchParams({ workspaceId, page: String(page), pageSize: String(pageSize), search })
      return request<ImportCandidatePage>(`${runPath(runId)}/candidates?${query}`, { method: 'GET' })
    },
    startRun: async (parameters, createdBy) => {
      const data = await request<{ run: ImportRun }>('/v1/runs', { method: 'POST', body: JSON.stringify({ ...parameters, createdBy }) })
      return data.run
    },
    collectNextPage: async (workspaceId, runId) => {
      const data = await post<{ run: ImportRun }>(runId, 'collect', workspaceId)
      return data.run
    },
    cancelRun: async (workspaceId, runId) => (await post<{ run: ImportRun }>(runId, 'cancel', workspaceId)).run,
    continueRun: async (workspaceId, runId) => (await post<{ run: ImportRun }>(runId, 'continue', workspaceId)).run,
    rejectRun: async (workspaceId, runId) => (await post<{ run: ImportRun }>(runId, 'reject', workspaceId)).run,
    decideCandidates: (workspaceId, runId, candidateIds, decision) => post(runId, 'decision', workspaceId, { candidateIds, decision }),
    reviewBranchGroup: (workspaceId, runId, groupKey, classification) => post(runId, 'branch-review', workspaceId, { groupKey, classification }),
    editCandidate: async (workspaceId, runId, candidateId, fields) => {
      const data = await request<{ candidate: ImportCandidate }>(`${runPath(runId)}/candidate/${encodeURIComponent(candidateId)}/edit`, {
        method: 'POST', body: JSON.stringify({ workspaceId, fields }),
      })
      return data.candidate
    },
    addCandidate: async (workspaceId, runId, fields) => {
      const data = await post<{ candidate: ImportCandidate }>(runId, 'candidates', workspaceId, { fields })
      return data.candidate
    },
    deleteRun: async (workspaceId, runId) => {
      await request(`${runPath(runId)}?workspaceId=${encodeURIComponent(workspaceId)}`, { method: 'DELETE' })
    },
    preparePublication: async (workspaceId, runId) => {
      const data = await post<{ idempotencyKey: string }>(runId, 'publication-key', workspaceId)
      return data.idempotencyKey
    },
    recordPublication: async (workspaceId, runId, report: PublicationReport) => {
      const data = await post<{ run: ImportRun }>(runId, 'publication', workspaceId, { report })
      return data.run
    },
  }
}

type ParserHealth = { ok: true; storage: 'sqlite'; browser: 'local-chromium'; protocolVersion?: number }
type ParserBootstrap = { protocolVersion?: number; browserPairing?: boolean }

function assertProtocol<T extends { protocolVersion?: number }>(response: T): T & { protocolVersion: number } {
  if (response.protocolVersion !== localParserProtocolVersion) {
    throw new Error('Запущена устаревшая версия локального парсера. Обновите и перезапустите его. Сохранённые пакеты останутся доступны.')
  }
  return { ...response, protocolVersion: response.protocolVersion }
}

function requireBrowserPairing(data: ParserBootstrap): void {
  assertProtocol(data)
  if (data.browserPairing !== true) {
    throw new Error('Текущий процесс запущен без подключения из браузера. Остановите его и запустите установленный сборщик.')
  }
}

async function checkBootstrap(): Promise<void> {
  requireBrowserPairing(await requestLocal<ParserBootstrap>('/v1/bootstrap', null, { method: 'GET' }, 2_500))
}

async function waitForBootstrap(signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) {
    let data: ParserBootstrap
    try {
      data = await requestLocal<ParserBootstrap>('/v1/bootstrap', null, { method: 'GET', signal }, 2_500)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof LocalParserHttpError && [401, 404].includes(error.status)) {
        throw new Error('Запущена устаревшая версия локального парсера. Обновите и перезапустите его.')
      }
      await waitForLocalRetry(750, signal)
      continue
    }
    requireBrowserPairing(data)
    return
  }
  throw new Error('Парсер не ответил. Проверьте установку сборщика и разрешение браузера на доступ к локальному адресу.')
}

function runPath(runId: string): string { return `/v1/runs/${encodeURIComponent(runId)}` }

class LocalParserHttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

class LocalParserConnectionError extends Error {}

async function requestLocal<T>(path: string, token: string | null, init: RequestInit, timeoutMs = 45_000): Promise<T> {
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs)
  const signal = init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal
  const headers = new Headers(init.headers)
  if (token) headers.set('Authorization', `Bearer ${token}`)
  if (init.body) headers.set('Content-Type', 'application/json')
  const options: RequestInit & { targetAddressSpace: 'loopback' } = {
    ...init, headers, signal, credentials: 'omit', cache: 'no-store', mode: 'cors', redirect: 'error', targetAddressSpace: 'loopback',
  }
  try {
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetch(`${localParserBase}${path}`, options)
      const result = await response.json().catch(() => null) as (T & { error?: string }) | null
      // The local server rejects a rate-limited request before any mutation.
      // Never retry ambiguous writes after a network failure or timeout.
      if (token && response.status === 429 && attempt < 2) {
        const seconds = Number(response.headers.get('Retry-After') ?? '10')
        await waitForLocalRetry(Number.isFinite(seconds) ? Math.max(100, Math.min(10_000, seconds * 1000)) : 10_000, signal)
        continue
      }
      if (!response.ok) throw new LocalParserHttpError(response.status, result?.error ?? `Локальный парсер вернул HTTP ${response.status}.`)
      if (!result) throw new Error('Локальный парсер вернул пустой ответ.')
      return result
    }
  } catch (error) {
    init.signal?.throwIfAborted()
    if (error instanceof Error && error.name === 'AbortError') throw new LocalParserConnectionError('Локальный парсер не ответил вовремя. Проверьте, что процесс работает.')
    if (error instanceof TypeError) throw new LocalParserConnectionError('Не удалось подключиться к локальному парсеру. Проверьте процесс и разрешённый адрес CRM.')
    throw error
  } finally { window.clearTimeout(timeout) }
}

function waitForLocalRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => { window.clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')) }
    const timer = window.setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, delayMs)
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
  })
}

