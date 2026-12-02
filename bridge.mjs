// DSH webhook-bridge: принимает задание от n8n (или напрямую от Apps Script),
// запускает одноразовый прогон `dsh headless` и возвращает финальный ответ.
//
// Запуск: node bridge.mjs  (слушает 127.0.0.1:8787)
// ENV: BRIDGE_TOKEN, AGENT_WORKDIR, DSH_HOME, PORT, TIMEOUT_MS

import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DEFAULT_KILL_GRACE_MS, DEFAULT_TIMEOUT_MS, createTimeoutGuard, parseTimeoutMs } from './timeout.mjs'

const NODE = process.env.NODE_BIN || '/opt/node24/bin/node'
const CLI = process.env.DSH_CLI || '/opt/dsh-0.2.2/node_modules/@deepseek-ai/dsh/lib/bin.js'
const TOKEN = process.env.BRIDGE_TOKEN || ''
const WORKDIR = process.env.AGENT_WORKDIR || '/var/lib/sheet-agent/work'
const DSH_HOME = process.env.DSH_HOME || '/var/lib/sheet-agent/home'
const PORT = Number(process.env.PORT || 8787)
// 0 = без лимита длительности. Ограничение задаётся только явно.
const TIMEOUT_MS = parseTimeoutMs(process.env.TIMEOUT_MS, DEFAULT_TIMEOUT_MS)
const KILL_GRACE_MS = parseTimeoutMs(process.env.KILL_GRACE_MS, DEFAULT_KILL_GRACE_MS)
const MAX_PROMPT = 64 * 1024
const STATE_FILE = join(dirname(new URL(import.meta.url).pathname), 'sessions.json')

mkdirSync(WORKDIR, { recursive: true })
mkdirSync(DSH_HOME, { recursive: true })

function loadSessions() {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')) } catch { return {} }
}
function saveSessions(s) {
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 1), { mode: 0o600 })
}

/** Один прогон. Возвращает { ok, sessionId, text, reason, stderr, ms }. */
function runAgent(task, sessionId) {
  return new Promise((resolve) => {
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
      resolve({
        ok: code === 0 && !killed && final?.reason?.kind === 'completed',
        code,
        killed,
        sessionId: session?.sessionId ?? sessionId ?? null,
        text: final?.text ?? '',
        reason: final?.reason ?? null,
        error: error?.message ?? null,
        stderr: err.trim().slice(-2000) || null,
        ms: Date.now() - started,
      })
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

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/healthz') {
    return json(res, 200, { ok: true, pending: 0 })
  }
  if (req.method !== 'POST' || req.url !== '/hooks/sheet') {
    return json(res, 404, { ok: false, error: 'not found' })
  }
  if (!TOKEN || req.headers.authorization !== `Bearer ${TOKEN}`) {
    return json(res, 401, { ok: false, error: 'unauthorized' })
  }

  let payload
  try {
    payload = JSON.parse(await readBody(req))
  } catch (e) {
    return json(res, 400, { ok: false, error: `bad request: ${e.message}` })
  }

  const { threadId, task, reset } = payload ?? {}
  if (typeof threadId !== 'string' || !threadId) return json(res, 400, { ok: false, error: 'threadId required' })
  if (typeof task !== 'string' || !task.trim()) return json(res, 400, { ok: false, error: 'task required' })

  const sessions = loadSessions()
  const known = sessions[threadId]
  if (reset && known) delete sessions[threadId]

  let result
  try {
    result = await enqueue(() => runAgent(task, sessions[threadId]))
  } catch (e) {
    return json(res, 500, { ok: false, error: String(e?.message || e) })
  }

  if (result.sessionId && sessions[threadId] !== result.sessionId) {
    sessions[threadId] = result.sessionId
    saveSessions(sessions)
  }
  json(res, result.ok ? 200 : 500, result)
})

server.listen(PORT, '127.0.0.1', () => {
  process.stdout.write(`bridge listening on 127.0.0.1:${PORT}\n`)
})
