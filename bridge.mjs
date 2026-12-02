// DSH webhook-bridge: принимает задание от n8n (или напрямую от Apps Script),
// запускает одноразовый прогон `dsh headless` и возвращает финальный ответ.
//
// Синхронный режим POST /hooks/sheet сохранён для обратной совместимости.
// Асинхронный режим: POST /runs + GET /runs/:id (durable run_id, polling).
//
// Запуск: node bridge.mjs  (слушает 127.0.0.1:8787)
// ENV: BRIDGE_TOKEN, AGENT_WORKDIR, DSH_HOME, PORT, TIMEOUT_MS,
//      RUNS_DIR, RUN_HEARTBEAT_MS, RUN_STALE_MS

import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { DEFAULT_KILL_GRACE_MS, DEFAULT_TIMEOUT_MS, createTimeoutGuard, parseTimeoutMs } from './timeout.mjs'
import { createRunStore, isRunId, isTerminal, publicRun } from './run-store.mjs'

const NODE = process.env.NODE_BIN || '/opt/node24/bin/node'
const CLI = process.env.DSH_CLI || '/opt/dsh-0.2.2/node_modules/@deepseek-ai/dsh/lib/bin.js'
const TOKEN = process.env.BRIDGE_TOKEN || ''
const WORKDIR = process.env.AGENT_WORKDIR || '/var/lib/sheet-agent/work'
const DSH_HOME = process.env.DSH_HOME || '/var/lib/sheet-agent/home'
const PORT = Number(process.env.PORT || 8787)
// 0 = без лимита длительности. Ограничение задаётся только явно.
const TIMEOUT_MS = parseTimeoutMs(process.env.TIMEOUT_MS, DEFAULT_TIMEOUT_MS)
const KILL_GRACE_MS = parseTimeoutMs(process.env.KILL_GRACE_MS, DEFAULT_KILL_GRACE_MS)
const RUN_HEARTBEAT_MS = Math.max(1000, parseTimeoutMs(process.env.RUN_HEARTBEAT_MS, 15_000))
const RUN_STALE_MS = Math.max(10_000, parseTimeoutMs(process.env.RUN_STALE_MS, 120_000))
const MAX_PROMPT = 64 * 1024
const STATE_FILE = process.env.SESSIONS_FILE || join(dirname(fileURLToPath(import.meta.url)), 'sessions.json')
const RUNS_DIR = process.env.RUNS_DIR || join(dirname(fileURLToPath(import.meta.url)), 'runs')

mkdirSync(WORKDIR, { recursive: true })
mkdirSync(DSH_HOME, { recursive: true })

const store = createRunStore({ dir: RUNS_DIR })
const active = new Map() // run_id -> { child, cancelled }

function loadSessions() {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')) } catch { return {} }
}
function saveSessions(s) {
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 1), { mode: 0o600 })
}
function rememberSession(threadId, sessionId) {
  if (!sessionId) return
  const sessions = loadSessions()
  if (sessions[threadId] === sessionId) return
  sessions[threadId] = sessionId
  saveSessions(sessions)
}

/** Один прогон. Возвращает { ok, sessionId, text, reason, stderr, ms }. */
function runAgent(task, sessionId, hooks = {}) {
  return new Promise((resolvePromise) => {
    const started = Date.now()
    const args = [CLI, 'headless', '--json']
    if (process.env.PERMISSION_MODE) args.push('--permission-mode', process.env.PERMISSION_MODE)
    args.push('--approval-policy', 'never')
    if (sessionId) args.push('--session-id', sessionId)
    args.push('-')

    const child = spawn(NODE, args, {
      cwd: WORKDIR,
      env: { ...process.env, DSH_HOME },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    hooks.onSpawn?.(child)

    let out = ''
    let err = ''
    let killed = false
    const guard = createTimeoutGuard({
      timeoutMs: TIMEOUT_MS,
      graceMs: KILL_GRACE_MS,
      kill: (signal) => { killed = true; child.kill(signal) },
    })

    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000) })
    child.on('error', (e) => err += `\nspawn error: ${e.message}`)

    child.on('close', (code) => {
      guard.disarm()
      const events = out.split('\n').filter(Boolean).flatMap((line) => {
        try { return [JSON.parse(line)] } catch { return [] }
      })
      const session = events.find((e) => e.type === 'session')
      const final = events.find((e) => e.type === 'final')
      const error = events.find((e) => e.type === 'error')
      const result = {
        ok: code === 0 && !killed && final?.reason?.kind === 'completed',
        code,
        killed,
        sessionId: session?.sessionId ?? sessionId ?? null,
        text: final?.text ?? '',
        reason: final?.reason ?? null,
        error: error?.message ?? null,
        stderr: err.trim().slice(-2000) || null,
        ms: Date.now() - started,
      }
      hooks.onClose?.(result)
      resolvePromise(result)
    })

    child.stdin.end(task)
  })
}

// Один прогон за раз: машина не должна захлебнуться от пачки правок.
let chain = Promise.resolve()
function enqueue(job) {
  const next = chain.then(job, job)
  chain = next.catch(() => {})
  return next
}

function json(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function jsonWithHeaders(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...headers,
  })
  res.end(body)
}

function authorized(req) {
  return Boolean(TOKEN) && req.headers.authorization === `Bearer ${TOKEN}`
}

async function readBody(req) {
  let size = 0
  const chunks = []
  for await (const c of req) {
    size += c.length
    if (size > MAX_PROMPT) throw new Error('payload too large')
    chunks.push(c)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parsePayload(payload) {
  const { threadId, task, reset } = payload ?? {}
  if (typeof threadId !== 'string' || !threadId) return { error: 'threadId required' }
  if (typeof task !== 'string' || !task.trim()) return { error: 'task required' }
  return { threadId, task, reset: Boolean(reset) }
}

function idempotencyKey(req, payload) {
  const header = req.headers['idempotency-key']
  const raw = (Array.isArray(header) ? header[0] : header) || payload?.idempotencyKey || payload?.idempotency_key
  if (typeof raw !== 'string' || !raw.trim()) return null
  return raw.trim().slice(0, 256)
}

function createAsyncRun(req, payload) {
  const parsed = parsePayload(payload)
  if (parsed.error) return { error: parsed.error, status: 400 }

  const key = idempotencyKey(req, payload)
  const sessions = loadSessions()
  if (parsed.reset && sessions[parsed.threadId]) {
    delete sessions[parsed.threadId]
    saveSessions(sessions)
  }
  const { run, deduplicated } = store.create({
    task: parsed.task,
    threadId: parsed.threadId,
    reset: parsed.reset,
    sessionId: sessions[parsed.threadId] ?? null,
    idempotencyKey: key,
  })
  if (!deduplicated) executeAsync(run.run_id)
  return { run, deduplicated, status: 202 }
}

function finishRun(runId, result, cancelled) {
  const latest = store.get(runId)
  if (!latest || isTerminal(latest.status)) return latest
  const status = cancelled || latest.cancel_requested
    ? 'cancelled'
    : result.ok
      ? 'completed'
      : result.killed
        ? 'timed_out'
        : 'failed'
  const final = store.finish(runId, { ...result, status })
  rememberSession(latest.thread_id, final?.session_id ?? result.sessionId)
  return final
}

function executeAsync(runId) {
  enqueue(async () => {
    let run = store.get(runId)
    if (!run || run.status !== 'queued') return
    if (run.cancel_requested) {
      store.finish(runId, { status: 'cancelled', sessionId: run.session_id, text: '', code: null, killed: false, ms: 0 })
      return
    }
    const started = Date.now()
    const entry = { child: null, cancelled: false }
    active.set(runId, entry)
    store.update(runId, {
      status: 'running',
      started_at: new Date(started).toISOString(),
      heartbeat_at: new Date(started).toISOString(),
    })
    const heartbeat = setInterval(() => {
      const latest = store.get(runId)
      if (!latest || latest.status !== 'running') return
      store.update(runId, {
        heartbeat_at: new Date().toISOString(),
        pid: entry.child?.pid ?? latest.pid ?? null,
      })
    }, RUN_HEARTBEAT_MS)
    try {
      const result = await runAgent(run.task, run.session_id, {
        onSpawn: (child) => {
          entry.child = child
          store.update(runId, { pid: child.pid, heartbeat_at: new Date().toISOString() })
        },
      })
      finishRun(runId, result, entry.cancelled)
    } catch (e) {
      finishRun(runId, {
        ok: false, code: null, killed: false, sessionId: run.session_id, text: '',
        reason: null, error: String(e?.message || e), stderr: null, ms: Date.now() - started,
      }, entry.cancelled)
    } finally {
      clearInterval(heartbeat)
      active.delete(runId)
    }
  }).catch((e) => {
    store.finish(runId, {
      status: 'needs_review', sessionId: null, text: '', code: null, killed: false,
      error: `async runner error: ${String(e?.message || e)}`, ms: null,
    })
  })
}

// Если bridge перезапустился, stdout уже потерян. Не повторяем run, а честно
// помечаем его needs_review; клиент/оператор увидит неизвестный результат.
function reconcile(run) {
  if (!run || run.status !== 'running' || active.has(run.run_id)) return run
  const last = Date.parse(run.heartbeat_at || run.started_at || run.updated_at || run.created_at) || 0
  if (Date.now() - last <= RUN_STALE_MS) return run
  let alive = false
  if (run.pid) {
    try { process.kill(run.pid, 0); alive = true } catch { alive = false }
  }
  if (alive) return run
  return store.update(run.run_id, {
    status: 'needs_review',
    finished_at: new Date().toISOString(),
    heartbeat_at: new Date().toISOString(),
    pid: null,
    error: 'прогон потерял heartbeat; результат неизвестен, автоматический повтор запрещён',
  })
}

function parseRunPath(url) {
  const match = url.match(/^\/runs\/([^/?#]+)(?:\/(cancel|result))?$/)
  if (!match) return null
  return { id: match[1], action: match[2] || null }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')

  if (req.method === 'GET' && url.pathname === '/healthz') {
    return json(res, 200, { ok: true, pending: 0 })
  }
  if (!authorized(req)) return json(res, 401, { ok: false, error: 'unauthorized' })

  if (req.method === 'GET' && url.pathname === '/runs') {
    const status = url.searchParams.get('status') || null
    const threadId = url.searchParams.get('threadId') || null
    const limit = Number(url.searchParams.get('limit') || 50)
    const items = store.list({ status, threadId, limit: Number.isFinite(limit) ? limit : 50 }).map(publicRun)
    return json(res, 200, { ok: true, count: items.length, items })
  }

  const runPath = parseRunPath(url.pathname)
  if (runPath) {
    if (!isRunId(runPath.id)) return json(res, 400, { ok: false, error: 'invalid run_id' })
    let run = reconcile(store.get(runPath.id))
    if (!run) return json(res, 404, { ok: false, error: 'run not found' })

    if (req.method === 'GET' && runPath.action !== 'cancel') {
      return json(res, 200, { ok: true, ...publicRun(run) })
    }
    if (req.method === 'POST' && runPath.action === 'cancel') {
      if (isTerminal(run.status)) return json(res, 409, { ok: false, error: `run is ${run.status}`, ...publicRun(run) })
      const entry = active.get(run.run_id)
      if (entry) {
        entry.cancelled = true
        store.update(run.run_id, { cancel_requested: true, status: 'cancelling' })
        if (entry.child) entry.child.kill('SIGTERM')
        return json(res, 202, { ok: true, cancel_requested: true, ...publicRun(store.get(run.run_id)) })
      }
      if (run.status === 'queued') {
        run = store.update(run.run_id, {
          status: 'cancelled', cancel_requested: true, finished_at: new Date().toISOString(),
          error: 'отменено до запуска',
        })
        return json(res, 200, { ok: true, ...publicRun(run) })
      }
      return json(res, 409, { ok: false, error: 'run is not active', ...publicRun(run) })
    }
    return json(res, 405, { ok: false, error: 'method not allowed' })
  }

  if (req.method === 'POST' && (url.pathname === '/runs' || url.pathname === '/hooks/sheet')) {
    let payload
    try {
      payload = JSON.parse(await readBody(req))
    } catch (e) {
      return json(res, 400, { ok: false, error: `bad request: ${e.message}` })
    }

    const wantsAsync = url.pathname === '/runs' || payload?.async === true || req.headers.prefer === 'respond-async'
    if (wantsAsync) {
      const created = createAsyncRun(req, payload)
      if (created.error) return json(res, created.status, { ok: false, error: created.error })
      return jsonWithHeaders(res, 202, {
        ok: true,
        run_id: created.run.run_id,
        status: created.run.status,
        deduplicated: created.deduplicated,
        poll: `/runs/${created.run.run_id}`,
        ...publicRun(created.run),
      }, { location: `/runs/${created.run.run_id}` })
    }

    const parsed = parsePayload(payload)
    if (parsed.error) return json(res, 400, { ok: false, error: parsed.error })

    const sessions = loadSessions()
    if (parsed.reset && sessions[parsed.threadId]) {
      delete sessions[parsed.threadId]
      saveSessions(sessions)
    }
    let result
    try {
      result = await enqueue(() => runAgent(parsed.task, sessions[parsed.threadId]))
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e?.message || e) })
    }
    rememberSession(parsed.threadId, result.sessionId)
    return json(res, result.ok ? 200 : 500, result)
  }

  return json(res, 404, { ok: false, error: 'not found' })
})

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  store.cleanupTmp()
  const interrupted = store.markInterrupted()
  server.listen(PORT, '127.0.0.1', () => {
    process.stdout.write(`bridge listening on 127.0.0.1:${PORT}${interrupted ? `; reconciled ${interrupted} interrupted run(s)` : ''}\n`)
  })
}

export { server, store, runAgent, createRunStore, randomUUID }
