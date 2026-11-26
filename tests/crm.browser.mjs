import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from '../local-parser/node_modules/playwright/index.mjs'

// Isolated real-browser regression: real React and Supabase SDK, mocked remote API.
// Start dev/build with the test-only VITE_SUPABASE_* settings documented in README.
const baseURL = process.env.CRM_TEST_URL ?? 'http://127.0.0.1:5175'
const baseline = process.argv.includes('--baseline')
const headed = process.argv.includes('--headed')
const manual = process.argv.includes('--manual')
const checkPreview = process.argv.includes('--check')
const mockOrigin = 'https://crm-regression.supabase.co'
const previewOrigin = new URL(baseURL).origin
if (manual && new URL(baseURL).hostname !== '127.0.0.1') throw new Error('The test preview must run on 127.0.0.1.')
let nativeBrowser
let browser
if (headed) {
  // Connecting without Playwright's forced-focus override gives native tab visibility.
  const profile = await mkdtemp(join(tmpdir(), 'pahota-crm-browser-test-'))
  nativeBrowser = spawn(chromium.executablePath(), ['--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', 'about:blank'],
  { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
  const endpointURL = await new Promise((resolve, reject) => {
    let stderr = ''
    nativeBrowser.on('error', reject)
    nativeBrowser.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
      const endpoint = stderr.match(/DevTools listening on (ws:\/\/\S+)/)?.[1]
      if (endpoint) resolve(endpoint)
    })
    nativeBrowser.on('exit', (code) => reject(new Error(`Chromium exited: ${code}`)))
  })
  browser = await chromium.connectOverCDP(endpointURL, { noDefaults: true })
} else browser = await chromium.launch({ headless: !manual || checkPreview,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] })
const context = headed ? browser.contexts()[0] : await browser.newContext({ serviceWorkers: 'block' })
const page = await context.newPage()
page.setDefaultTimeout(10_000)
if (!manual) await page.clock.install()
const errors = []
const consoleMessages = []
const requests = []
page.on('pageerror', (error) => errors.push(error.message))
page.on('console', (message) => consoleMessages.push(message.text()))
page.on('request', (request) => requests.push({ url: request.url(), type: request.resourceType() }))
const userId = '00000000-0000-4000-8000-000000000001'
const workspaceId = '00000000-0000-4000-8000-000000000002'
const ownerAvatar = `${mockOrigin}/avatars/owner.png`
const missingAvatar = `${mockOrigin}/avatars/missing.png`
function testSession(id, email, metadata = {}) {
  const expiresAt = Math.floor(Date.now() / 1000) + 3600
  const claims = Buffer.from(JSON.stringify({ sub: id, exp: expiresAt, role: 'authenticated' })).toString('base64url')
  return {
    access_token: `eyJhbGciOiJIUzI1NiJ9.${claims}.test`,
    refresh_token: id, token_type: 'bearer', expires_in: 3600, expires_at: expiresAt,
    user: { id, email, aud: 'authenticated', role: 'authenticated', user_metadata: metadata },
  }
}
const session = testSession(userId, manual ? 'owner@example.test' : 'regression@example.test', { picture: ownerAvatar })
const lead = (id, company_name, website, website_status = 'unknown', status = 'newLead') => ({
  id, company_name, website, website_status, status, workspace_id: workspaceId,
  niche: 'Кафе', priority: 'normal', phone: null, notes: null, yandex_maps_url: null,
  next_action_at: null, created_at: '2026-10-20T00:00:00Z', updated_at: '2026-10-20T00:00:00Z',
  version: 1, is_deleted: false, archived_at: null, manually_queued_for_calls: false, excluded_from_automatic_calls: false,
  has_contact_history: false,
})
const leads = [lead('1', 'Alpha', null), lead('2', 'Beta', 'example.com', 'unknown', 'waiting'),
  lead('3', 'Gamma', 'https://company.example', 'poorWebsite'),
  lead('4', 'Delta', 'https://vk.com/company', 'unknown', 'contacted'), lead('5', 'Epsilon', null, 'hasWebsite')]
const numbers = ['+7 (999) 999-99-99', '8 (999) 999-99-99', '89999999999', '+79999999999', '+70000000000']
leads.forEach((row, index) => { row.phone = numbers[index] })
leads[0].source_url = 'https://2gis.ru/volgograd/firm/1234'
Object.assign(leads[1], { city: 'Волгоград', address: 'ул. Мира, 10' })
leads[2].priority = 'high'
leads[3].yandex_maps_url = 'https://yandex.ru/maps/org/1234'
const calls = []
const outreach = []
const employeeId = '00000000-0000-4000-8000-000000000003'
const teammateId = '00000000-0000-4000-8000-000000000004'
const employeeLogin = manual ? 'staff@example.test' : 'employee@example.test'
const staffSession = testSession(employeeId, employeeLogin)
const accounts = manual ? [session, staffSession] : [session]
const earnings = []
const activityCorrections = []
let workspaceOwner = userId
const memberRoles = new Map()
const roleOf = (id) => id === workspaceOwner ? 'admin' : memberRoles.get(id) ?? 'employee'
let reconciliation = null
const analyticsToday = '2024-02-29'
const periodTotals = (value) => ({ day: value, week: value, month: value, year: value, total: value })
const analytics = (messages, payments) => ({
  today: analyticsToday, week_start: '2024-02-26', zone: 'Europe/Volgograd',
  counts: periodTotals(messages), daily: { [analyticsToday]: messages }, hourly: { 10: messages },
  earnings: payments === null ? null : { ...periodTotals(payments), daily: { [analyticsToday]: payments } },
})
const recordings = new Map()
const counts = { workspace: 0, leads: 0, writes: 0 }
const testPassword = manual ? 'demo1234' : 'regression-test-password'
const unavailablePassword = 'simulate-auth-outage'
let passwordAttempts = 0
let failNextWorkspaceLoad = false
if (manual) {
  const fontHosts = new Set(['fonts.googleapis.com', 'fonts.gstatic.com'])
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    return url.origin === previewOrigin || (url.protocol === 'https:' && fontHosts.has(url.hostname))
      ? route.continue() : route.abort()
  })
  await context.routeWebSocket('**/*', (socket) => socket.close())
}
await context.route(`${mockOrigin}/**`, async (route) => {
  const request = route.request()
  const url = new URL(request.url())
  const actor = accounts.find((account) => request.headers().authorization === `Bearer ${account.access_token}`)?.user.id ?? userId
  if (url.href === ownerAvatar) {
    await route.fulfill({ contentType: 'image/png', body: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAxUlEQVR4nO3XwRHDIAxEUbfkOtKCG/cpFaQHV+BEUhYWzJ/Rnf8ugLbz8556NnsBAHcBAHcBAHcBAHcBAHcBAHfBiID9eN3NBIAv9S0MSsDP9BYMAKV6oUEDKNSrDAAAAAAAAIDLIDmXv9CTAEGG9jg2MvcAcA+3UD59rJe4nK5i1AGS9P8ZRYC8vmxIAxqllxmLATrUZw0JQLf6lCEK6FwfN6wBsNQHDQAAAAAAAACA4QHT/4WeAJh+H+hsiCctthMPCLgABo8rH4/IdfYAAAAASUVORK5CYII=', 'base64') })
    return
  }
  if (url.href === missingAvatar) {
    await route.fulfill({ status: 404 })
    return
  }
  let body
  if (url.pathname.endsWith('/token') && url.searchParams.get('grant_type') === 'password') {
    const credentials = request.postDataJSON()
    if (!manual) assert.equal(credentials.email, session.user.email)
    const account = accounts.find((entry) => entry.user.email === credentials.email)
    passwordAttempts++
    if (credentials.password === unavailablePassword) {
      await route.fulfill({ status: 503, json: { message: 'Auth service unavailable at https://crm-regression.supabase.co' } })
      return
    }
    if (!account || credentials.password !== testPassword) {
      await route.fulfill({
        status: 400,
        headers: { 'x-supabase-api-version': '2024-01-01', 'access-control-expose-headers': 'x-supabase-api-version' },
        json: { code: 'invalid_credentials', message: 'Invalid login credentials' },
      })
      return
    }
    body = account
  } else if (manual && url.pathname.endsWith('/token') && url.searchParams.get('grant_type') === 'refresh_token') {
    const { refresh_token } = request.postDataJSON()
    const account = accounts.find((entry) => entry.refresh_token === refresh_token)
    if (!account) return route.fulfill({ status: 400, json: { message: 'Invalid test session' } })
    body = Object.assign(account, testSession(account.user.id, account.user.email, account.user.user_metadata))
  } else if (url.pathname.endsWith('/rpc/crm_my_workspace_role')) {
    assert.equal(request.postDataJSON().p_workspace_id, workspaceId)
    body = roleOf(actor)
  } else if (url.pathname.endsWith('/workspace_members')) {
    counts.workspace++
    if (failNextWorkspaceLoad) {
      failNextWorkspaceLoad = false
      await route.fulfill({ status: 500, json: { code: 'XX000', message: 'Temporary workspace failure' } })
      return
    }
    // Make the original unmount visible and deterministic.
    await new Promise((resolve) => setTimeout(resolve, 80))
    body = { workspace_id: workspaceId }
  } else if (url.pathname.endsWith('/workspaces')) {
    body = { id: workspaceId, name: 'Regression Team', invite_code: 'test', owner_id: workspaceOwner }
  } else if (url.pathname.endsWith('/leads')) {
    if (request.method() === 'PATCH') {
      counts.writes++
      const id = url.searchParams.get('id')?.slice(3)
      const row = leads.find((item) => item.id === id)
      assert.ok(row)
      assert.equal(url.searchParams.get('version'), `eq.${row.version}`)
      const patch = request.postDataJSON()
      if (patch.status && row.status !== patch.status) patch.excluded_from_automatic_calls = false
      Object.assign(row, patch, { version: row.version + 1 })
      body = [{ id }]
    } else { counts.leads++; body = leads.filter((item) => !item.is_deleted) }
  } else if (url.pathname.endsWith('/lead_calls') || url.pathname.endsWith('/lead_outreach')) {
    const rows = url.pathname.endsWith('/lead_calls') ? calls : outreach
    const id = url.searchParams.get('lead_id')?.slice(3)
    body = rows.filter((row) => row.lead_id === id).sort((a, b) => b.occurred_at.localeCompare(a.occurred_at))
  } else if (url.pathname.endsWith('/rpc/save_lead_call')) {
    const data = request.postDataJSON()
    const row = leads.find((lead) => lead.id === data.p_lead_id)
    assert.equal(row.version, data.p_version)
    if (data.p_occurred_at) {
      calls.push({ id: data.p_id, lead_id: data.p_lead_id, occurred_at: data.p_occurred_at, outcome: data.p_outcome,
        went_well: data.p_went_well, went_poorly: data.p_went_poorly, notes: data.p_notes,
        audio_mime: data.p_audio_mime, audio_duration_seconds: data.p_audio_duration })
      row.has_contact_history = true
    }
    if (data.p_audio_base64) recordings.set(data.p_id, data.p_audio_base64)
    if (data.p_outcome || data.p_return_to_all) {
      row.status = { rejected: 'rejected', interested: 'inProgress', offer_sent: 'offer',
        no_answer: 'waiting', call_later: 'waiting' }[data.p_outcome] ?? row.status
      row.manually_queued_for_calls = false
      row.excluded_from_automatic_calls = row.status === 'waiting' && !data.p_follow_up_at
      row.next_action_at = data.p_follow_up_at ?? row.next_action_at
    }
    row.version++
    body = row
  } else if (url.pathname.endsWith('/rpc/get_lead_call_audio')) {
    body = recordings.get(request.postDataJSON().p_call_id)
  } else if (url.pathname.endsWith('/rpc/attach_lead_call_audio')) {
    const data = request.postDataJSON()
    const call = calls.find((item) => item.id === data.p_call_id)
    assert.equal(call.audio_mime, null)
    call.audio_mime = data.p_mime
    call.audio_duration_seconds = data.p_duration
    recordings.set(call.id, data.p_base64)
    body = null
  } else if (url.pathname.endsWith('/rpc/mark_mailing_message')) {
    const data = request.postDataJSON()
    const row = leads.find((lead) => lead.id === data.p_lead_id)
    assert.equal(row.version, data.p_version)
    assert.equal(row.status, 'newLead')
    assert.equal(row.has_contact_history, false)
    Object.assign(row, { status: 'inProgress', version: row.version + 1, has_contact_history: true })
    outreach.push({ id: data.p_id, lead_id: data.p_lead_id, kind: 'telegram_message', occurred_at: new Date().toISOString() })
    body = row
  } else if (url.pathname.endsWith('/rpc/crm_employee_activity')) {
    const target = request.postDataJSON().p_user_id
    const mine = target === userId
    const adjustment = activityCorrections.filter((item) => item.user_id === target).reduce((sum, item) => sum + item.delta, 0)
    body = { ...analytics((mine ? outreach.length : 2) + adjustment, earnings.filter((item) => item.user_id === target)
      .reduce((sum, item) => sum + item.amount_kopecks, 0)), profile: {
      id: target, login: mine ? session.user.email : employeeLogin, created_at: '2020-01-01T00:00:00Z',
      role: roleOf(target), is_admin: roleOf(target) === 'admin',
    } }
  } else if (url.pathname.endsWith('/rpc/crm_team_activity')) {
    body = { ...analytics(outreach.length, roleOf(actor) === 'admin'
      ? earnings.reduce((sum, item) => sum + item.amount_kopecks, 0) : null), reconciliation }
    body.daily['2024-02-28'] = 39
    for (const key of ['week', 'month', 'year', 'total']) body.counts[key] += 39
  } else if (url.pathname.endsWith('/rpc/crm_team_members')) {
    assert.equal(roleOf(actor), 'admin')
    body = [{ id: userId, login: session.user.email, role: roleOf(userId), avatar_url: ownerAvatar,
      today: outreach.length, total: outreach.length, earnings: 0, last_activity: null },
      { id: employeeId, login: employeeLogin, role: roleOf(employeeId), today: 2, total: 2,
        earnings: earnings.reduce((sum, item) => sum + item.amount_kopecks, 0),
        last_activity: '2024-02-29T07:00:00Z', avatar_url: manual ? null : missingAvatar },
      { id: teammateId, login: manual ? 'broken@example.test' : 'teammate@example.test', role: roleOf(teammateId),
        today: 0, total: 0, earnings: 0, last_activity: null, avatar_url: manual ? missingAvatar : null }]
  } else if (url.pathname.endsWith('/rpc/crm_set_workspace_member_role')) {
    assert.equal(actor, workspaceOwner)
    const { p_workspace_id, p_user_id, p_role } = request.postDataJSON()
    assert.equal(p_workspace_id, workspaceId)
    assert.ok([userId, employeeId, teammateId].includes(p_user_id) && p_user_id !== workspaceOwner)
    assert.ok(['admin', 'employee'].includes(p_role))
    memberRoles.set(p_user_id, p_role)
    body = null
  } else if (url.pathname.endsWith('/rpc/crm_mailing_leaderboard')) {
    assert.equal(roleOf(actor), 'admin')
    const { p_on: day, p_period: period } = request.postDataJSON()
    const employeeDaily = { '2024-02-28': 39,
      [analyticsToday]: activityCorrections.filter((item) => item.user_id === employeeId).reduce((sum, item) => sum + item.delta, 0) }
    const ownerDaily = { [analyticsToday]: outreach.length }
    const start = period === 'week' ? '2024-02-26' : period === 'month' ? '2024-02-01' : day
    const end = period === 'week' ? '2024-03-03' : period === 'month' ? analyticsToday : day
    const members = [[employeeId, employeeLogin, employeeDaily], [userId, session.user.email, ownerDaily]].map(([id, login, daily]) => {
      const selected = Object.fromEntries(Object.entries(daily).filter(([date]) => date >= start && date <= end))
      return { id, login, daily: selected, total: Object.values(selected).reduce((sum, value) => sum + value, 0) }
    }).sort((a, b) => b.total - a.total).map((member, index) => ({ ...member, position: index + 1 }))
    body = { start, end, members }
  } else if (url.pathname.endsWith('/rpc/crm_activity_correction_history')) {
    body = activityCorrections.filter((item) => item.user_id === request.postDataJSON().p_user_id)
  } else if (url.pathname.endsWith('/rpc/crm_add_daily_activity_correction')) {
    const params = request.postDataJSON()
    assert.equal(params.p_date, '2024-02-29')
    activityCorrections.push({ id: params.p_id, user_id: params.p_user_id, hour_start: '2024-02-28T21:00:00Z',
      delta: params.p_delta, reason: params.p_reason })
    body = null
  } else if (url.pathname.endsWith('/rpc/crm_earnings_history')) {
    body = earnings.filter((item) => item.user_id === request.postDataJSON().p_user_id)
  } else if (url.pathname.endsWith('/rpc/crm_save_earning')) {
    const params = request.postDataJSON()
    const prior = earnings.find((item) => item.id === params.p_id)
    const entry = { id: params.p_id, user_id: params.p_user_id, amount_kopecks: params.p_amount_kopecks,
      earned_on: params.p_earned_on, comment: params.p_comment, lead_id: params.p_lead_id,
      company_name: params.p_lead_id ? 'Alpha' : null, version: prior ? prior.version + 1 : 1 }
    if (prior) Object.assign(prior, entry)
    else earnings.push(entry)
    body = null
  } else if (url.pathname.endsWith('/rpc/crm_reconcile_mailing')) {
    const params = request.postDataJSON()
    assert.equal(params.p_cutoff, '2024-02-28T12:00')
    if (params.p_expected_recorded !== null) reconciliation = { additional: 16, cutoff: '2024-02-28T09:00:00Z' }
    body = { recorded: 39, additional: 16, applied: reconciliation !== null }
  } else if (url.pathname.endsWith('/rpc/crm_sales_statistics')) {
    const active = leads.filter((lead) => !lead.archived_at)
    const queue = active.filter((lead) => lead.status !== 'rejected' && (lead.manually_queued_for_calls
      || (lead.status === 'waiting' && !lead.excluded_from_automatic_calls
        && (!lead.next_action_at || Date.parse(lead.next_action_at) <= Date.now()))))
    const newNormal = active.filter((lead) => lead.priority === 'normal' && lead.status === 'newLead')
    body = { total: newNormal.length, mailing: newNormal.filter((lead) => !lead.has_contact_history && !queue.includes(lead)).length,
      archived: leads.length - active.length, calls_queue: queue.length,
      rejected_or_hidden: leads.filter((lead) => lead.archived_at || lead.status === 'rejected').length,
      messaged: new Set(outreach.map((event) => event.lead_id)).size,
      offers: outreach.filter((event) => event.kind === 'telegram_offer').length,
      waiting: leads.filter((lead) => lead.status === 'waiting').length, calls_made: calls.filter((call) => call.outcome).length,
      interested: new Set(calls.filter((call) => call.outcome === 'interested').map((call) => call.lead_id)).size }
  } else if (url.pathname.endsWith('/logout')) body = {}
  else if (url.pathname.endsWith('/user')) {
    body = accounts.find((account) => request.headers().authorization === `Bearer ${account.access_token}`)?.user ?? session.user
  }
  else throw new Error(`Unexpected API: ${request.method()} ${url.pathname}`)
  if (body === null) await route.fulfill({ status: 204 })
  else await route.fulfill({ json: body })
})
await context.route('https://t.me/**', (route) => route.fulfill({ body: 'Telegram link regression' }))
await context.routeWebSocket(`wss://${new URL(mockOrigin).host}/**`, (socket) => {
  socket.onMessage((raw) => {
    const message = JSON.parse(raw.toString())
    if (message.event === 'phx_join' || message.event === 'heartbeat') {
      socket.send(JSON.stringify({ topic: message.topic, event: 'phx_reply', ref: message.ref,
        payload: { status: 'ok', response: { postgres_changes: [] } } }))
    }
  })
})
if (!manual) await context.addInitScript(({ session }) => {
  if (!sessionStorage.getItem('skip-test-session') && !localStorage.getItem('sb-crm-regression-auth-token')) {
    localStorage.setItem('sb-crm-regression-auth-token', JSON.stringify(session))
  }
}, { session })

async function lifecycle() {
  // Dispatch the same DOM lifecycle consumed by Supabase (window) and useLeads (document).
  for (const visibility of ['hidden', 'visible']) {
    await page.evaluate((visibility) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: visibility })
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
      window.dispatchEvent(new Event(visibility === 'hidden' ? 'blur' : 'focus'))
    }, visibility)
  }
  await page.waitForTimeout(400)
}
async function rows(names) {
  await page.waitForFunction((names) => JSON.stringify([...document.querySelectorAll('.company-cell strong')].map((el) => el.textContent)) === JSON.stringify(names), names)
}

async function salesWorkflows() {
  const dialog = page.getByRole('dialog')
  const company = (name) => page.locator('.lead-row').filter({ has: page.getByRole('button', { name: new RegExp(`^${name} `) }) })
  const open = (name) => company(name).locator('.company-cell').click()
  const edit = (name) => company(name).getByTitle('Редактировать').click()
  const close = () => dialog.getByLabel('Закрыть', { exact: true }).click()
  const showCalls = () => page.getByRole('button', { name: /^Звонки / }).click()
  const showMailing = () => page.getByRole('button', { name: /^Рассылка / }).click()
  const showAll = () => page.getByRole('button', { name: /^Все / }).click()
  const status = () => dialog.getByRole('combobox', { name: 'Статус лида' })
  const save = async (button = 'Сохранить') => {
    await dialog.getByRole('button', { name: button, exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
  }

  await page.getByRole('button', { name: 'Лиды', exact: true }).click()
  await page.getByRole('button', { name: 'Сбросить', exact: true }).click()
  await rows(['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'])
  for (const [index, name] of ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'].entries()) {
    await open(name)
    assert.equal(await dialog.getByText('Следующее действие', { exact: true }).count(), 0)
    if (index === 4) assert.equal(await dialog.getByRole('button', { name: 'Проверить Telegram' }).isDisabled(), true)
    else {
      const telegram = dialog.getByRole('link', { name: 'Проверить Telegram' })
      assert.equal(await telegram.getAttribute('href'), 'https://t.me/+79999999999')
      assert.equal(await telegram.getAttribute('target'), '_blank')
      if (index === 0) {
        const popup = page.waitForEvent('popup')
        await telegram.click()
        const opened = await popup
        await opened.waitForURL('https://t.me/+79999999999')
        await opened.close()
      }
    }
    await close()
  }

  await edit('Delta')
  assert.equal(await dialog.getByLabel('Ссылка на Яндекс Карты').count(), 0)
  assert.equal(await status().inputValue(), 'inProgress')
  assert.equal(await status().locator('option[value=contacted]').count(), 0)
  assert.equal(await status().locator('option[value=qualified]').count(), 0)
  assert.equal(await dialog.getByRole('button', { name: /^(Прозвонить|Убрать)$/ }).count(), 0)
  await dialog.getByLabel('Заметки').fill('Заметка к прежней карточке')
  await save()
  assert.equal(leads[3].status, 'inProgress')
  assert.equal(leads[3].yandex_maps_url, 'https://yandex.ru/maps/org/1234')

  await showCalls()
  await rows(['Beta'])
  await showMailing()
  await rows(['Epsilon'])
  await showAll()
  await edit('Alpha')
  await status().selectOption('newLead')
  await save()
  await showMailing()
  await rows(['Alpha', 'Epsilon'])
  await open('Alpha')
  assert.equal(await dialog.getByRole('button', { name: 'Отметить оффер' }).count(), 0)
  await save('Отметить сообщение')
  assert.equal(leads[0].status, 'inProgress')
  await rows(['Epsilon'])
  await showAll()
  await open('Alpha')
  await dialog.getByText('Сообщение в Telegram', { exact: true }).waitFor()
  await close()
  await edit('Alpha')
  await status().selectOption('newLead')
  await save()
  await showMailing()
  await rows(['Epsilon'])
  await showAll()
  await open('Alpha')
  assert.equal(await dialog.getByRole('button', { name: 'Отметить сообщение' }).count(), 0)
  await save('Прозвонить')
  await page.getByText('Лид добавлен в список прозвонов.').waitFor()
  assert.equal(leads[0].status, 'waiting')
  await showMailing()
  await rows(['Epsilon'])
  await showAll()
  await open('Alpha')
  assert.equal(await dialog.getByRole('button', { name: 'Уже на прозвоне' }).isDisabled(), true)
  await close()
  await showCalls()
  await rows(['Alpha', 'Beta'])
  await edit('Alpha')
  await status().selectOption('inProgress')
  await save()
  await rows(['Alpha', 'Beta'])
  await edit('Beta')
  await status().selectOption('newLead')
  await save()
  await rows(['Alpha'])
  await showMailing()
  await edit('Beta')
  await status().selectOption('waiting')
  await save()
  await showCalls()
  await rows(['Alpha', 'Beta'])

  await open('Alpha')
  const twoGis = dialog.getByRole('link', { name: 'Открыть в 2ГИС' })
  assert.equal(await twoGis.getAttribute('href'), leads[0].source_url)
  assert.equal(await twoGis.getAttribute('target'), '_blank')
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await dialog.getByRole('button', { name: 'Копировать номер' }).click()
  await dialog.getByText('Номер скопирован.').waitFor()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), numbers[0])
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Denied', 'NotAllowedError'))
  })
  await dialog.getByRole('button', { name: 'Начать запись' }).click()
  await dialog.getByRole('alert').filter({ hasText: 'Доступ к микрофону запрещён' }).waitFor()
  await page.evaluate(() => { delete navigator.mediaDevices.getUserMedia })
  await context.grantPermissions(['microphone', 'clipboard-read', 'clipboard-write'])
  await dialog.getByRole('button', { name: 'Начать запись' }).click()
  await dialog.getByText(/Идёт запись/).waitFor()
  await dialog.getByText('0:01', { exact: true }).waitFor()
  await dialog.getByRole('button', { name: 'Остановить запись' }).click()
  const preview = dialog.locator('audio[aria-label="Предпросмотр записи"]')
  await preview.waitFor()
  await preview.evaluate((audio) => audio.play())
  await dialog.getByLabel('Результат звонка').selectOption('interested')
  await dialog.getByLabel('Что было хорошо').fill('Представился')
  await dialog.getByLabel('Что было плохо').fill('Пауза')
  await dialog.getByLabel('Общие заметки').fill('Перезвонить по запросу')
  await dialog.getByRole('button', { name: 'Сохранить звонок', exact: true }).click()
  await dialog.getByText('Звонок сохранён.').waitFor()
  await dialog.getByText('Перезвонить по запросу', { exact: true }).waitFor()
  assert.equal(leads[0].status, 'inProgress')
  await rows(['Beta'])
  assert.ok(calls[0].audio_duration_seconds >= 1)
  assert.ok(Buffer.from(recordings.get(calls[0].id), 'base64').length > 100)
  await close()
  await showAll()
  await open('Alpha')
  await save('Прозвонить')
  await showCalls()
  await open('Alpha')

  const fileInput = dialog.getByLabel('Загрузить аудио')
  await fileInput.setInputFiles({ name: 'wrong.wav', mimeType: 'audio/wav', buffer: Buffer.alloc(44) })
  await dialog.getByRole('alert').filter({ hasText: 'Поддерживаются аудио' }).waitFor()
  const wav = Buffer.from('524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000', 'hex')
  const audioFile = { name: 'call.wav', mimeType: 'audio/wav', buffer: wav }
  await fileInput.setInputFiles(audioFile)
  await dialog.getByText('Файл готов к сохранению.').waitFor()
  await dialog.getByRole('button', { name: 'Сохранить данные и дальше' }).click()
  await dialog.getByRole('heading', { name: 'Beta' }).waitFor()
  assert.equal(decodeURIComponent(await dialog.getByRole('link', { name: 'Найти в 2ГИС' }).getAttribute('href')),
    'https://2gis.ru/search/Beta Волгоград ул. Мира, 10')
  await close()

  await open('Alpha')
  await dialog.getByLabel('Результат звонка').selectOption('no_answer')
  const followUp = await page.evaluate(() => {
    const date = new Date(Date.now() + 24 * 60 * 60_000)
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
  })
  await dialog.getByLabel('Когда перезвонить').fill(followUp)
  await dialog.getByRole('button', { name: 'Сохранить звонок', exact: true }).click()
  const noAnswer = dialog.locator('.call-history-item').filter({ hasText: 'Не дозвонился' })
  await noAnswer.getByLabel('Прикрепить аудио').setInputFiles(audioFile)
  await noAnswer.getByText('Аудио прикреплено.').waitFor()
  assert.equal(leads[0].status, 'waiting')
  assert.ok(leads[0].next_action_at)
  await close()
  await page.reload()
  await showCalls()
  await rows(['Beta'])
  await showAll()
  await open('Alpha')
  await dialog.getByRole('button', { name: 'История звонков' }).click()
  await dialog.getByText('Заинтересован', { exact: true }).last().waitFor()
  assert.equal(await dialog.locator('.call-history-item').count(), 3)
  const recorded = dialog.locator('.call-history-item').filter({ hasText: 'Перезвонить по запросу' })
  await recorded.getByRole('button', { name: 'Открыть запись' }).click()
  await recorded.locator('audio').evaluate((audio) => audio.play())
  await noAnswer.getByRole('button', { name: 'Открыть запись' }).click()
  const startDownload = page.waitForEvent('download')
  await noAnswer.getByRole('link', { name: 'Скачать запись' }).click()
  const download = await startDownload
  assert.match(download.suggestedFilename(), /\.wav$/)
  assert.equal(await download.failure(), null)
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth), true)
  await page.setViewportSize({ width: 1280, height: 900 })
  await close()

  await showAll()
  await open('Alpha')
  await dialog.getByRole('button', { name: 'Убрать', exact: true }).click()
  const confirm = page.getByRole('alertdialog')
  await confirm.getByText('Убрать эту карточку из рассылки? Она будет перемещена в архив и не появится повторно при парсинге').waitFor()
  await confirm.getByRole('button', { name: 'Отмена' }).click()
  await dialog.getByRole('button', { name: 'Убрать', exact: true }).click()
  await confirm.getByRole('button', { name: 'Убрать в архив' }).click()
  await rows(['Beta', 'Gamma', 'Delta', 'Epsilon'])
  await page.getByRole('button', { name: 'Статистика', exact: true }).click()
  for (const [label, expected] of [['Всего', '5'], ['Рассылка', '1'],
    ['Отправлено офферов', '0'], ['Звонки с результатом', '2']]) {
    const card = page.locator('.stat-card').filter({ hasText: label })
    await card.getByText(expected, { exact: true }).waitFor()
  }
  for (const label of ['В архиве', 'Заинтересованные лиды', 'В статусе «Отложен»', 'Отказ / скрыто', 'Лиды, которым написали']) {
    assert.equal(await page.locator('.stat-card').getByText(label, { exact: true }).count(), 0)
  }
  await page.getByRole('button', { name: 'Архив', exact: true }).click()
  await page.getByLabel('Поиск', { exact: true }).fill('89999999999')
  await rows(['Alpha'])
  await open('Alpha')
  await dialog.getByText('Сообщение в Telegram', { exact: true }).waitFor()
  await dialog.getByRole('button', { name: 'История звонков' }).click()
  await dialog.getByText('Перезвонить по запросу', { exact: true }).waitFor()
  await close()
  await open('Alpha')
  await dialog.getByRole('button', { name: 'Восстановить' }).click()
  await rows([])
  await page.getByRole('button', { name: 'Лиды', exact: true }).click()
  await rows(['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'])
  await showCalls()
  await rows(['Beta'])
  await open('Beta')
  await dialog.getByLabel('Общие заметки').fill('Заметки перед возвратом')
  await dialog.getByRole('button', { name: 'Вернуть в общее' }).click()
  await page.getByText('Лид возвращён в общий список.').waitFor()
  assert.equal(leads[1].status, 'waiting')
  assert.equal(leads[1].excluded_from_automatic_calls, true)
  assert.equal(calls.filter((call) => call.lead_id === leads[1].id && call.notes === 'Заметки перед возвратом').length, 1)
  await rows(['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'])
  await page.reload()
  await showAll()
  await open('Alpha')
  await save('Прозвонить')
  await showCalls()
  await rows(['Alpha'])
  await open('Alpha')
  await dialog.getByRole('button', { name: 'Вернуть в общее' }).click()
  await page.getByText('Лид возвращён в общий список.').waitFor()
  assert.equal(leads[0].manually_queued_for_calls, false)
  assert.equal(leads[0].status, 'waiting')
  assert.equal(leads[0].excluded_from_automatic_calls, true)
  await showMailing()
  await rows(['Epsilon'])
  console.log('PASS: Telegram links, legacy status, queues, archive, statistics, recording, uploads, playback, download and reload')
}

async function employeeAnalytics() {
  const connectionButton = page.getByRole('button', { name: 'Подключение к Supabase', exact: true })
  await connectionButton.click()
  const connection = page.getByRole('dialog', { name: 'Подключение к Supabase' })
  assert.equal(await connection.getByLabel('Project URL').inputValue(), 'https://crm-regression.supabase.co')
  await connection.getByRole('button', { name: 'Закрыть' }).click()
  const account = page.getByRole('button', { name: 'Меню аккаунта' })
  const accountMenu = page.getByRole('group', { name: 'Аккаунт', exact: true })
  await page.waitForFunction(() => document.querySelector('.account-trigger img')?.naturalWidth > 0)
  await account.press('Enter')
  await accountMenu.getByText(session.user.email, { exact: true }).waitFor()
  assert.equal(await account.getAttribute('aria-expanded'), 'true')
  await page.keyboard.press('Tab')
  assert.equal(await accountMenu.getByRole('button', { name: 'Личный кабинет' }).evaluate((button) => button === document.activeElement), true)
  await page.keyboard.press('Escape')
  await accountMenu.waitFor({ state: 'hidden' })
  assert.equal(await account.evaluate((button) => button === document.activeElement), true)
  await account.click()
  await page.getByRole('heading', { name: 'Лиды', exact: true }).click()
  await accountMenu.waitFor({ state: 'hidden' })
  await account.click()
  await accountMenu.getByRole('button', { name: 'Выйти', exact: true }).waitFor()
  await accountMenu.getByRole('button', { name: 'Личный кабинет' }).click()
  await page.getByRole('heading', { name: session.user.email }).waitFor()
  await accountMenu.waitFor({ state: 'hidden' })
  assert.equal(await page.locator('.sidebar').getByRole('button', { name: 'Личный кабинет' }).count(), 1)
  assert.equal(await page.getByRole('button', { name: 'Изменить статистику' }).count(), 0)
  await page.getByRole('region', { name: 'Указанный общий итог рассылок' }).getByText('56', { exact: true }).waitFor()
  const calendar = page.getByRole('group', { name: '365 дней активности' })
  assert.equal(await calendar.getByRole('button').count(), 365)
  await calendar.getByRole('button', { name: /29 февраля 2024.*1 рассылка/ }).click()
  const chart = page.getByRole('region', { name: 'Динамика рассылок' })
  for (const [period, size] of [['День', 24], ['Неделя', 7], ['Месяц', 29], ['Год', 12]]) {
    await chart.getByRole('button', { name: period, exact: true }).click()
    assert.equal(await chart.locator('.activity-bars button').count(), size)
  }
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.getByRole('button', { name: 'Пользователи', exact: true }).click()
  const ownerPhoto = page.getByRole('button', { name: session.user.email, exact: true }).locator('.avatar img')
  assert.equal(await ownerPhoto.getAttribute('src'), ownerAvatar)
  assert.equal(await ownerPhoto.getAttribute('referrerpolicy'), 'no-referrer')
  await page.getByRole('button', { name: employeeLogin, exact: true }).locator('.avatar').filter({ hasText: /^E$/ }).waitFor()
  await page.getByRole('button', { name: 'teammate@example.test', exact: true }).locator('.avatar').filter({ hasText: /^T$/ }).waitFor()
  await page.getByLabel('Поиск сотрудника').fill('employee')
  await page.getByRole('button', { name: employeeLogin, exact: true }).click()
  await page.getByRole('heading', { name: employeeLogin }).waitFor()
  await page.getByRole('button', { name: 'Изменить статистику' }).click()
  assert.equal(await page.getByLabel('Причина корректировки').count(), 0)
  assert.equal(await page.getByLabel('Час рассылок').count(), 0)
  await page.getByLabel('Количество рассылок').fill('3')
  await page.getByRole('button', { name: 'Сохранить корректировку' }).click()
  await page.getByRole('cell', { name: '+3', exact: true }).waitFor()
  await page.locator('.period-totals > div').filter({ hasText: 'Лично за всё время' }).getByText('5', { exact: true }).waitFor()
  await page.getByLabel('Действие', { exact: true }).selectOption({ label: 'Отнять' })
  await page.getByLabel('Количество рассылок').fill('1')
  await page.getByRole('button', { name: 'Сохранить корректировку' }).click()
  await page.getByRole('cell', { name: '-1', exact: true }).waitFor()
  await page.locator('.period-totals > div').filter({ hasText: 'Лично за всё время' }).getByText('4', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Добавить начисление' }).click()
  await page.getByLabel('Сумма в рублях').fill('120,75')
  await page.getByLabel('Комментарий или источник').fill('Оплата работы')
  await page.getByLabel('Связанный лид').selectOption('1')
  await page.getByRole('button', { name: 'Сохранить начисление' }).click()
  await page.getByText('Оплата работы', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Редактировать начисление' }).click()
  await page.getByLabel('Сумма в рублях').fill('145')
  await page.getByRole('button', { name: 'Сохранить начисление' }).click()
  await page.waitForFunction(() => document.querySelector('.analytics-money')?.textContent?.includes('145'))
  assert.equal(earnings.length, 1)
  await page.getByLabel('Сотрудник', { exact: true }).selectOption(userId)
  await page.getByRole('heading', { name: session.user.email }).waitFor()
  await page.getByRole('button', { name: 'Статистика', exact: true }).click()
  await page.getByRole('region', { name: 'Указанный общий итог рассылок' }).getByText('56', { exact: true }).waitFor()
  await page.getByRole('heading', { name: 'Заработано командой' }).waitFor()
  const board = page.getByRole('region', { name: 'Лидерборд рассылок' })
  const employeeRow = board.getByRole('row').filter({ hasText: employeeLogin })
  await employeeRow.getByRole('cell', { name: '41', exact: true }).waitFor()
  assert.equal(await employeeRow.getByRole('cell', { name: '39', exact: true }).count(), 1)
  assert.equal(await employeeRow.getByRole('cell', { name: '2', exact: true }).count(), 1)
  const boardPeriods = board.getByRole('group', { name: 'Период лидерборда' })
  await boardPeriods.getByRole('button', { name: 'День', exact: true }).click()
  await employeeRow.getByRole('cell', { name: '2', exact: true }).waitFor()
  await board.getByLabel('Дата лидерборда').fill('2024-02-28')
  await employeeRow.getByRole('cell', { name: '39', exact: true }).waitFor()
  await boardPeriods.getByRole('button', { name: 'Месяц', exact: true }).click()
  await employeeRow.getByRole('cell', { name: '41', exact: true }).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.getByText('Историческая сверка рассылок', { exact: true }).click()
  await page.getByLabel('Дата и время сверки').fill('2024-02-28T12:00')
  await page.getByRole('button', { name: 'Проверить события' }).click()
  await page.getByRole('button', { name: 'Подтвердить сверку до 55' }).click()
  await page.getByText(/Историческая сверка сохранена/).waitFor()
  await page.getByRole('region', { name: 'Рассылки команды' }).getByText('56', { exact: true }).waitFor()
  workspaceOwner = employeeId
  await page.evaluate((sessionWithoutPhoto) => localStorage.setItem('sb-crm-regression-auth-token', JSON.stringify(sessionWithoutPhoto)),
    { ...session, user: { ...session.user, user_metadata: {} } })
  await page.reload()
  await account.locator('.avatar').filter({ hasText: /^R$/ }).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await account.click()
  assert.equal(await accountMenu.evaluate((menu) => {
    const { left, right } = menu.getBoundingClientRect()
    return left >= 0 && right <= window.innerWidth
  }), true)
  await accountMenu.getByRole('button', { name: 'Личный кабинет' }).click()
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.getByRole('heading', { name: session.user.email }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Пользователи', exact: true }).count(), 0)
  assert.equal(await page.getByRole('button', { name: 'Парсер', exact: true }).count(), 0)
  assert.equal(await connectionButton.count(), 0)
  await page.getByRole('button', { name: 'Команда и код приглашения' }).click()
  const invite = page.getByRole('dialog', { name: 'Regression Team' })
  assert.doesNotMatch(await invite.innerText(), /Supabase|Project URL|публичный ключ/i)
  await invite.getByRole('button', { name: 'Закрыть' }).click()
  assert.equal(await page.getByRole('button', { name: 'Добавить начисление' }).count(), 0)
  assert.equal(await page.getByRole('button', { name: 'Изменить статистику' }).count(), 0)
  await page.getByRole('button', { name: 'Статистика', exact: true }).click()
  await page.getByRole('heading', { name: 'Активность команды' }).waitFor()
  await page.getByText(/исторических отправок без дат и авторов/).waitFor()
  assert.equal(await page.getByRole('heading', { name: 'Заработано командой' }).count(), 0)
  assert.equal(await page.getByRole('heading', { name: 'Лидерборд рассылок' }).count(), 0)
  console.log('PASS: employee and owner analytics, leap-day calendar, chart periods, earnings editor and historical review')
}
async function runBrowserRegression() {
  await rows(['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'])
  await page.getByLabel('Ниша', { exact: true }).selectOption('Кафе')
  await page.getByLabel('Поиск', { exact: true }).fill('Alpha')
  await page.getByTitle('Редактировать', { exact: true }).click()
  await page.getByLabel('Заметки', { exact: true }).fill('Unsaved focus regression draft')
  const shell = await page.locator('.app-shell').elementHandle()
  const timeOrigin = await page.evaluate(() => performance.timeOrigin)
  const before = { ...counts }
  await lifecycle()
  const evidence = {
    browserReload: await page.evaluate(() => performance.timeOrigin) !== timeOrigin,
    dashboardUnmounted: !await shell.evaluate((element) => element.isConnected),
    draftPreserved: await page.getByRole('dialog').locator('textarea').count() === 1,
    workspaceReloads: counts.workspace - before.workspace,
    leadRefetches: counts.leads - before.leads,
    documentRequests: requests.filter((item) => item.type === 'document').length,
  }
  console.log(JSON.stringify({ mode: baseline ? 'before-fix' : 'after-fix', focus: evidence }))
  assert.equal(evidence.browserReload, false)
  if (baseline) {
    assert.equal(evidence.dashboardUnmounted, true)
    assert.equal(evidence.draftPreserved, false)
    assert.ok(evidence.workspaceReloads > 0)
  } else {
    assert.equal(evidence.dashboardUnmounted, false)
    assert.equal(evidence.workspaceReloads, 0)
    assert.ok(evidence.leadRefetches > 0, 'Background sync must still run')
    assert.equal(await page.getByRole('dialog').locator('textarea').inputValue(), 'Unsaved focus regression draft')
    assert.equal(await page.getByLabel('Поиск', { exact: true }).inputValue(), 'Alpha')
    if (headed) {
      await page.evaluate(() => { delete document.visibilityState })
      const cdp = await context.newCDPSession(page)
      const newTab = context.waitForEvent('page')
      await page.evaluate(() => { window.open('about:blank', '_blank') })
      const otherTab = await newTab
      await otherTab.bringToFront()
      await page.waitForFunction(() => document.visibilityState === 'hidden')
      await page.bringToFront()
      await page.waitForFunction(() => document.visibilityState === 'visible')
      await page.waitForTimeout(400)
      const { windowId } = await cdp.send('Browser.getWindowForTarget')
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } })
      await page.waitForFunction(() => document.visibilityState === 'hidden')
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })
      await page.bringToFront()
      await page.waitForFunction(() => document.visibilityState === 'visible')
      await page.waitForTimeout(400)
      assert.equal(await shell.evaluate((element) => element.isConnected), true)
      assert.equal(await page.getByRole('dialog').locator('textarea').inputValue(), 'Unsaved focus regression draft')
      assert.equal(await page.evaluate(() => performance.timeOrigin), timeOrigin)
      await otherTab.close()
      console.log('PASS: actual browser tab switch and window minimize/restore')
    }
    const beforeTimer = counts.leads
    await page.clock.fastForward(120_000)
    await page.waitForTimeout(400)
    assert.ok(counts.leads > beforeTimer, 'Periodic reconciliation must still run')
    assert.equal(await page.getByRole('dialog').locator('textarea').inputValue(), 'Unsaved focus regression draft')
    await page.getByLabel('Закрыть', { exact: true }).click()
    await page.getByRole('button', { name: 'Сбросить', exact: true }).click()
    for (const width of [1440, 1100, 800, 390]) {
      await page.setViewportSize({ width, height: 1000 })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true,
        `Filters must fit the viewport at ${width}px`)
    }
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.getByLabel('Сайт', { exact: true }).selectOption('hasWebsite')
    await rows(['Beta', 'Gamma', 'Epsilon'])
    await page.getByLabel('Сайт', { exact: true }).selectOption('noWebsite')
    await rows(['Alpha', 'Delta'])
    await page.getByLabel('Сайт', { exact: true }).selectOption('')
    await rows(['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'])
    await page.getByLabel('Поиск', { exact: true }).fill('Alpha')
    await page.getByTitle('Редактировать', { exact: true }).click()
    await page.getByRole('combobox', { name: /^Статус лида/ }).selectOption('offer')
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
    await page.getByRole('dialog').waitFor({ state: 'detached' })
    assert.equal(leads[0].status, 'offer')
    assert.equal(counts.writes, 1)
    await page.reload()
    await page.getByLabel('Статус', { exact: true }).selectOption('offer')
    await page.getByLabel('Сайт', { exact: true }).selectOption('noWebsite')
    await rows(['Alpha'])
    await page.getByRole('button', { name: 'Alpha', exact: false }).click()
    assert.ok((await page.getByRole('dialog').innerText()).includes('Оффер'))
    await lifecycle()
    assert.equal(await page.getByRole('dialog').count(), 1)
    // Auth refresh / repeated sign-in from another tab must also preserve the card.
    await page.evaluate((session) => {
      const channel = new BroadcastChannel('sb-crm-regression-auth-token')
      channel.postMessage({ event: 'TOKEN_REFRESHED', session })
      channel.close()
    }, session)
    await page.waitForTimeout(200)
    assert.equal(await page.getByRole('dialog').count(), 1)
    await page.getByLabel('Закрыть', { exact: true }).click()
    await page.reload()
    await rows(['Alpha'])
    assert.equal(await page.getByLabel('Статус', { exact: true }).inputValue(), 'offer')
    assert.equal(await page.getByLabel('Сайт', { exact: true }).inputValue(), 'noWebsite')
    await page.getByRole('button', { name: 'Обзор', exact: true }).click()
    await page.getByRole('heading', { name: 'Обзор', exact: true }).waitFor()
    await lifecycle()
    assert.equal(await page.getByRole('heading', { name: 'Обзор', exact: true }).count(), 1)
    if (!headed) { await salesWorkflows(); await employeeAnalytics() }
    await page.getByTitle('Выйти', { exact: true }).click()
    const signIn = page.getByRole('button', { name: 'Войти', exact: true })
    await signIn.waitFor()
    await page.evaluate(() => sessionStorage.setItem('skip-test-session', '1'))
    await page.reload()
    await page.getByRole('heading', { name: 'Вход в Pahota CRM', exact: true }).waitFor()
    assert.equal(await page.locator('input').count(), 2)
    assert.equal(await page.getByRole('button').count(), 1)
    assert.doesNotMatch(await page.locator('main').innerText(), /Supabase|Project URL/i)
    await page.getByLabel('Логин (email)', { exact: true }).fill(session.user.email)
    const password = page.getByLabel('Пароль', { exact: true })
    await password.fill('wrong-password')
    await signIn.click()
    assert.equal(await page.getByRole('alert').innerText(), 'Неверный email или пароль.')
    await password.fill(unavailablePassword)
    await signIn.click()
    await page.getByRole('alert').filter({ hasText: 'Не удалось войти. Попробуйте ещё раз или обратитесь к администратору.' }).waitFor()
    failNextWorkspaceLoad = true
    await password.fill(testPassword)
    await signIn.click()
    await page.getByRole('heading', { name: 'Не удалось загрузить команду' }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Создать команду' }).count(), 0)
    await page.getByRole('button', { name: 'Повторить', exact: true }).click()
    await page.getByTitle('Выйти', { exact: true }).waitFor()
    await page.reload()
    await page.getByTitle('Выйти', { exact: true }).waitFor()
    assert.equal(passwordAttempts, 3)
    console.log('PASS: password sign-in, invalid credentials, workspace retry, session persistence')
    console.log('PASS: filters, offer PATCH/reload/details, draft/card/section preservation, token refresh, sign-out')
  }
  assert.deepEqual(errors, [])
  assert.equal(consoleMessages.some((message) => /\[vite\].*(reload|update)/i.test(message)), false)
  console.log(JSON.stringify({ pageErrors: errors, vite: consoleMessages.filter((message) => message.includes('[vite]')), counts }))
}

async function runManualPreview() {
  if (!checkPreview) {
    console.log(`Тестовая CRM открыта в Chromium. Владелец: ${session.user.email}, сотрудник: ${employeeLogin}, пароль: ${testPassword}.`)
    console.log('Чтобы завершить тест, закройте окно Chromium.')
    if (!page.isClosed()) await new Promise((resolve) => page.once('close', resolve))
    return
  }

  const signIn = async (login) => {
    await page.getByLabel('Логин (email)', { exact: true }).fill(login)
    await page.getByLabel('Пароль', { exact: true }).fill(testPassword)
    await page.getByRole('button', { name: 'Войти', exact: true }).click()
    await page.getByRole('button', { name: 'Меню аккаунта' }).waitFor()
  }
  const account = page.getByRole('button', { name: 'Меню аккаунта' })
  const menu = page.getByRole('group', { name: 'Аккаунт', exact: true })
  const directory = page.getByRole('button', { name: 'Пользователи', exact: true })
  const sidebar = page.locator('.sidebar nav')
  const parser = sidebar.getByRole('button', { name: 'Парсер', exact: true })
  const parserHeading = page.getByRole('heading', { name: 'Парсер', exact: true })
  const connection = page.getByRole('button', { name: 'Подключение к Supabase', exact: true })
  const employeeRole = page.getByRole('combobox', { name: `Роль ${employeeLogin}` })
  const signOut = async () => {
    await account.click()
    await menu.getByRole('button', { name: 'Выйти', exact: true }).click()
  }
  const setEmployeeRole = async (role) => {
    const [response] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/crm_set_workspace_member_role')),
      employeeRole.selectOption(role),
    ])
    assert.equal(response.status(), 204)
  }
  await signIn(session.user.email)
  await page.waitForFunction(() => document.querySelector('.account-trigger img')?.naturalWidth > 0)
  await parser.click()
  await parserHeading.waitFor()
  await directory.click()
  await page.getByRole('button', { name: employeeLogin, exact: true }).locator('.avatar').filter({ hasText: /^S$/ }).waitFor()
  await page.getByRole('button', { name: 'broken@example.test', exact: true }).locator('.avatar').filter({ hasText: /^B$/ }).waitFor()
  const ownerRow = page.getByRole('row').filter({ has: page.getByRole('button', { name: session.user.email, exact: true }) })
  await ownerRow.getByText('Admin', { exact: true }).waitFor()
  assert.equal(await employeeRole.inputValue(), 'employee')
  await setEmployeeRole('admin')
  await signOut()
  await signIn(employeeLogin)
  await directory.click()
  const staffRow = page.getByRole('row').filter({ has: page.getByRole('button', { name: employeeLogin, exact: true }) })
  await staffRow.getByText('Admin', { exact: true }).waitFor()
  assert.equal(await page.locator('.member-role-select').count(), 0)
  assert.deepEqual((await sidebar.getByRole('button').allTextContents()).map((label) => label.trim()),
    ['Обзор', 'Лиды', 'Парсер', 'Статистика', 'Архив', 'Личный кабинет', 'Пользователи'])
  await connection.click()
  const connectionDialog = page.getByRole('dialog', { name: 'Подключение к Supabase' })
  await connectionDialog.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await parser.click()
  await parserHeading.waitFor()
  memberRoles.set(employeeId, 'employee')
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.getByRole('heading', { name: 'Лиды', exact: true }).waitFor()
  assert.equal(await parserHeading.count(), 0)
  assert.equal(await parser.count(), 0)
  assert.equal(await directory.count(), 0)
  memberRoles.set(employeeId, 'admin')
  await signOut()
  await signIn(session.user.email)
  await directory.click()
  assert.equal(await employeeRole.inputValue(), 'admin')
  await setEmployeeRole('employee')
  await signOut()
  await signIn(employeeLogin)
  await account.locator('.avatar').filter({ hasText: /^S$/ }).waitFor()
  assert.deepEqual((await sidebar.getByRole('button').allTextContents()).map((label) => label.trim()),
    ['Обзор', 'Лиды', 'Статистика', 'Архив', 'Личный кабинет'])
  assert.equal(await connection.count(), 0)
  await account.click()
  await menu.getByRole('button', { name: 'Личный кабинет', exact: true }).click()
  await page.getByRole('heading', { name: employeeLogin, exact: true }).waitFor()
  await page.locator('.employee-profile').getByText(/^Сотрудник/).waitFor()
  assert.deepEqual(errors, [])
  console.log('PASS: local test preview, account menu, avatars, role assignment and role-based panels')
}

try {
  await page.goto(baseURL)
  if (manual) await runManualPreview()
  else await runBrowserRegression()
} finally {
  if (nativeBrowser) {
    const shutdown = await browser.newBrowserCDPSession()
    await shutdown.send('Browser.close').catch(() => {})
    nativeBrowser.kill()
  }
  await browser.close()
}
