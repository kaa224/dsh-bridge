import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { loadConfig } from '../src/config.mjs'
import { createAuth } from '../src/auth.mjs'
import { createRedactor } from '../src/redact.mjs'
import { createDemoStore } from '../src/demo.mjs'
import { createSessionEventReader } from '../src/session-events.mjs'
import { createMonitorApp } from '../src/server.mjs'

const PASSWORD = 'long-password-123'
const AUTH = `Basic ${Buffer.from(`monitor:${PASSWORD}`, 'utf8').toString('base64')}`
let server
let base

before(async () => {
  const config = loadConfig({
    MONITOR_AUTH_MODE: 'basic',
    MONITOR_AUTH_USER: 'monitor',
    MONITOR_AUTH_PASSWORD: PASSWORD,
    MONITOR_DATA_SOURCE: 'demo',
    MONITOR_DEMO: '1',
    MONITOR_PORT: '0',
  })
  const redact = createRedactor([]).redact
  const store = createDemoStore(config)
  const auth = createAuth(config)
  const sessionReader = createSessionEventReader(config, { redact })
  const app = createMonitorApp({ config, store, auth, sessionReader, redact, logger: { error() {}, info() {}, warn() {}, debug() {} } })
  server = app.server
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  if (server) {
    server.close()
    await once(server, 'close')
  }
})

async function get(path, { auth = true, method = 'GET', headers = {} } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { ...(auth ? { Authorization: AUTH } : {}), ...headers },
    redirect: 'manual',
  })
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch { json = null }
  return { response, text, json }
}

test('ES module assets used by the page are served', async () => {
  const mod = await get('/markdown.mjs')
  assert.equal(mod.response.status, 200)
  assert.match(mod.response.headers.get('content-type'), /javascript/)
  assert.match(mod.text, /export/)

  const app = await get('/app.js')
  assert.equal(app.response.status, 200)
  assert.match(app.text, /from '\.\/markdown\.mjs'/)
})

test('healthz is public, API is protected', async () => {
  const health = await get('/healthz', { auth: false })
  assert.equal(health.response.status, 200)
  assert.equal(health.json.ok, true)
  assert.equal(health.json.read_only, true)

  const denied = await get('/api/status', { auth: false })
  assert.equal(denied.response.status, 401)
  assert.match(denied.response.headers.get('www-authenticate'), /Basic realm=/)
  assert.equal(denied.json.error, 'unauthorized')

  const html = await get('/', { auth: false })
  assert.equal(html.response.status, 401)

  const ok = await get('/api/status')
  assert.equal(ok.response.status, 200)
  assert.equal(ok.json.source, 'demo')
  assert.equal(ok.json.read_only, true)
  assert.equal(ok.json.agent.busy, true)
  assert.equal(ok.json.current.status, 'running')
  assert.equal(ok.json.counts.needs_review, 1)
  assert.ok(ok.json.limitations.some((item) => /ДЕМО/.test(item)))
})

test('status shape has heartbeat, queue, events, counts', async () => {
  const { json } = await get('/api/status')
  assert.equal(typeof json.agent.heartbeat_age_sec, 'number')
  assert.equal(json.agent.thresholds.stale_sec, 45)
  assert.equal(json.queue.count, 3)
  assert.equal(json.queue.items.length, 3)
  assert.equal(json.counts.queued, 3)
  assert.equal(json.current.session_mode, 'new')
  assert.equal(typeof json.current.attempt_count, 'number')
  assert.ok(Array.isArray(json.events.db))
  assert.equal(json.events.session.available, false)
  assert.match(json.events.session.reason, /session_id/)
})

test('history filters and validation', async () => {
  const all = await get('/api/tasks?limit=50')
  assert.equal(all.response.status, 200)
  assert.equal(all.json.total, 8)
  assert.equal(all.json.items.length, 8)
  assert.ok(all.json.items.every((item) => item.prompt.length <= 400))

  const review = await get('/api/tasks?status=needs_review')
  assert.equal(review.response.status, 200)
  assert.equal(review.json.total, 1)
  assert.equal(review.json.items[0].status, 'needs_review')
  assert.equal(review.json.items[0].needs_review, true)

  const project = await get('/api/tasks?project=codex_bridge&limit=50')
  assert.ok(project.json.items.every((item) => item.project_key === 'codex_bridge'))

  const search = await get('/api/tasks?q=адаптивность&limit=50')
  assert.equal(search.response.status, 200)
  assert.equal(search.json.total, 0)

  assert.equal((await get('/api/tasks?status=bogus')).response.status, 400)
  assert.equal((await get('/api/tasks?limit=1000')).response.status, 400)
  assert.equal((await get('/api/tasks?offset=-1')).response.status, 400)
})

test('task detail for running and completed tasks', async () => {
  const status = await get('/api/status')
  const running = await get(`/api/tasks/${status.json.current.id}`)
  assert.equal(running.response.status, 200)
  assert.equal(running.json.task.status, 'running')
  assert.equal(running.json.results.length, 0)
  assert.equal(running.json.events.session.available, false)
  assert.equal(running.json.read_only, true)

  const completedId = '00000005-0000-4000-8000-000000000005'
  const completed = await get(`/api/tasks/${completedId}`)
  assert.equal(completed.response.status, 200)
  assert.equal(completed.json.task.status, 'completed')
  assert.match(completed.json.task.final_result, /## Итог/)
  assert.ok(completed.json.results.length >= 1)
  assert.match(completed.json.results[0].final_result, /Монитор собран/)

  assert.equal((await get('/api/tasks/not-a-uuid')).response.status, 400)
  assert.equal((await get('/api/tasks/00000000-0000-4000-8000-000000000000')).response.status, 404)
})

test('monitor is read-only: mutations and arbitrary SQL are not exposed', async () => {
  const post = await get('/api/status', { method: 'POST' })
  assert.equal(post.response.status, 405)
  assert.equal(post.json.error, 'method_not_allowed')

  const sql = await get('/api/sql')
  assert.equal(sql.response.status, 404)

  const arbitrary = await get('/api/tasks?sql=select%20*%20from%20agent_bridge.tasks')
  assert.equal(arbitrary.response.status, 200)
  assert.equal(arbitrary.json.filters.q, null)
})

test('security headers and static HTML', async () => {
  const { response, text } = await get('/')
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/)
  assert.match(response.headers.get('content-security-policy'), /script-src 'self'/)
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(response.headers.get('x-frame-options'), 'DENY')
  assert.match(text, /<meta name="viewport"/)
  assert.match(text, /<script type="module" src="app.js">/)
  assert.doesNotMatch(text, /onclick=/i)
  assert.match(text, /DSH Bridge Monitor/)
})

test('HEAD and 404', async () => {
  const head = await get('/api/status', { method: 'HEAD' })
  assert.equal(head.response.status, 200)
  const missing = await get('/nope')
  assert.equal(missing.response.status, 404)
})
