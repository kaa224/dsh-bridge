import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { gzip as gzipCallback } from 'node:zlib'
import { promisify } from 'node:util'

import { loadConfig } from './config.mjs'
import { createAuth } from './auth.mjs'
import { createRedactor } from './redact.mjs'
import { createPgStore, isUuid, StoreError, TASK_STATUSES } from './db.mjs'
import { createDemoStore } from './demo.mjs'
import { createSessionEventReader } from './session-events.mjs'
import {
  buildStatusPayload,
  serializeCounts,
  serializeDbEvent,
  serializeHistoryRow,
  serializeLock,
  serializeResult,
  serializeTask,
  toIso,
} from './serialize.mjs'

const gzip = promisify(gzipCallback)
const __dirname = fileURLToPath(new URL('.', import.meta.url))
const DEFAULT_PUBLIC = resolve(__dirname, '..', 'public')
const STARTED_AT = Date.now()

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
}

function securityHeaders(config, isApi) {
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'geolocation=(), microphone=(), camera=(), payment=()',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
    'Cache-Control': 'no-store',
  }
  if (isApi) headers['Content-Type'] = 'application/json; charset=utf-8'
  return headers
}

function applyHeaders(res, headers) {
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value)
}

async function sendJson(req, res, status, payload, config) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  const headers = securityHeaders(config, true)
  headers['Content-Length'] = String(body.length)
  const accept = String(req.headers['accept-encoding'] || '')
  let output = body
  if (body.length > 1024 && /\bgzip\b/.test(accept)) {
    output = await gzip(body)
    headers['Content-Encoding'] = 'gzip'
    headers['Vary'] = 'Accept-Encoding'
    headers['Content-Length'] = String(output.length)
  }
  applyHeaders(res, headers)
  res.writeHead(status)
  if (req.method === 'HEAD') res.end()
  else res.end(output)
}

function sendText(req, res, status, text, config, extra = {}) {
  const body = Buffer.from(String(text), 'utf8')
  applyHeaders(res, { ...securityHeaders(config, false), 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': String(body.length), ...extra })
  res.writeHead(status)
  if (req.method === 'HEAD') res.end()
  else res.end(body)
}

function parseFilters(url, config, { forStatus = false } = {}) {
  const params = url.searchParams
  const statusRaw = params.get('status')
  let status = null
  if (statusRaw && statusRaw !== 'all') {
    if (!TASK_STATUSES.includes(statusRaw)) throw Object.assign(new Error('status: неизвестное значение'), { statusCode: 400 })
    status = statusRaw
  }
  const project = String(params.get('project') || '').trim().slice(0, 120) || null
  const q = String(params.get('q') || '').trim().slice(0, 200) || null
  const limitRaw = params.get('limit')
  let limit = config.historyLimit
  if (limitRaw != null && limitRaw !== '') {
    limit = Number(limitRaw)
    if (!Number.isInteger(limit) || limit < 1 || limit > config.historyMaxLimit) {
      throw Object.assign(new Error(`limit: целое 1..${config.historyMaxLimit}`), { statusCode: 400 })
    }
  }
  const offsetRaw = params.get('offset')
  let offset = 0
  if (offsetRaw != null && offsetRaw !== '') {
    offset = Number(offsetRaw)
    if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000) {
      throw Object.assign(new Error('offset: неотрицательное целое'), { statusCode: 400 })
    }
  }
  if (forStatus) return { status, project, q }
  return { status, project, q, limit, offset }
}

function serializeProject(row, redact) {
  return {
    project_key: row.project_key ? String(row.project_key) : null,
    total: Number(row.total) || 0,
    last_at: toIso(row.last_at),
  }
}

function loadStatic(publicDir) {
  const files = new Map()
  for (const name of ['index.html', 'app.js', 'markdown.mjs', 'styles.css', 'favicon.svg']) {
    const path = join(publicDir, name)
    const body = readFileSync(path)
    files.set(name, {
      body,
      gzip: null,
      etag: `"${createHash('sha1').update(body).digest('hex')}"`,
      type: MIME[extname(name)] || 'application/octet-stream',
      immutable: name !== 'index.html',
    })
  }
  return files
}

export function createMonitorApp({ config, store, auth, sessionReader, redact, logger = console, publicDir = DEFAULT_PUBLIC }) {
  const staticFiles = loadStatic(publicDir)

  async function handleStatic(req, res, name) {
    const file = staticFiles.get(name)
    if (!file) return false
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendText(req, res, 405, 'Method Not Allowed', config, { Allow: 'GET, HEAD' })
      return true
    }
    if (file.immutable && req.headers['if-none-match'] === file.etag) {
      applyHeaders(res, { ...securityHeaders(config, false), ETag: file.etag, 'Cache-Control': 'no-cache' })
      res.writeHead(304)
      res.end()
      return true
    }
    if (!file.gzip) file.gzip = await gzip(file.body)
    const accept = String(req.headers['accept-encoding'] || '')
    const useGzip = file.body.length > 1024 && /\bgzip\b/.test(accept)
    const body = useGzip ? file.gzip : file.body
    const headers = {
      ...securityHeaders(config, false),
      'Content-Type': file.type,
      'Content-Length': String(body.length),
      'Cache-Control': file.immutable ? 'no-cache' : 'no-store',
    }
    if (file.immutable) headers.ETag = file.etag
    if (useGzip) {
      headers['Content-Encoding'] = 'gzip'
      headers.Vary = 'Accept-Encoding'
    }
    applyHeaders(res, headers)
    res.writeHead(200)
    if (req.method === 'HEAD') res.end()
    else res.end(body)
    return true
  }

  async function handleApi(req, res, url) {
    const path = url.pathname
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(req, res, 405, { ok: false, error: 'method_not_allowed', message: 'Монитор только для чтения' }, config)
      return
    }

    if (path === '/api/status') {
      const [agent, counts, queue, current] = await Promise.all([
        store.getAgent(config.agentId),
        store.getCounts(config.agentId),
        store.getQueue(config.agentId, config.queueLimit),
        store.getCurrent(config.agentId),
      ])
      let dbEvents = []
      let sessionEvents = { available: false, source: 'dsh_session', reason: 'нет активного/последнего задания', items: [] }
      if (current) {
        const sessionId = current.result_session_id || current.resume_session_id || null
        const [events, session] = await Promise.all([
          store.getTaskEvents(current.id, 40),
          sessionId
            ? sessionReader.read(sessionId)
            : Promise.resolve({ available: false, source: 'dsh_session', reason: 'session_id ещё не подтверждён (для new-задания он появляется после завершения)', items: [] }),
        ])
        dbEvents = events
        sessionEvents = session
      }
      const payload = buildStatusPayload({
        agent,
        current,
        queue,
        counts,
        sessionEvents,
        dbEvents,
        config,
        redact,
        dbNow: agent?.db_now || current?.db_now || new Date(),
      })
      payload.read_only = true
      payload.meta = {
        version: config.version,
        build_sha: config.buildSha,
        uptime_sec: Math.round((Date.now() - STARTED_AT) / 1000),
        auth_mode: config.authMode,
        data_source: store.kind,
      }
      return sendJson(req, res, 200, payload, config)
    }

    if (path === '/api/tasks') {
      const filters = parseFilters(url, config)
      const [history, projects] = await Promise.all([
        store.getHistory(config.agentId, filters, filters.limit, filters.offset),
        store.getProjects(config.agentId),
      ])
      return sendJson(req, res, 200, {
        ok: true,
        items: history.rows.map((row) => serializeHistoryRow(row, config, redact)),
        total: history.total,
        limit: filters.limit,
        offset: filters.offset,
        filters,
        statuses: TASK_STATUSES,
        projects: projects.map((row) => serializeProject(row, redact)),
        read_only: true,
      }, config)
    }

    const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(path)
    if (taskMatch) {
      const id = taskMatch[1]
      if (!isUuid(id)) {
        return sendJson(req, res, 400, { ok: false, error: 'invalid_task_id', message: 'Ожидается UUID задания' }, config)
      }
      const details = await store.getTask(config.agentId, id)
      if (!details) return sendJson(req, res, 404, { ok: false, error: 'not_found' }, config)
      const latest = details.results[0] || null
      const merged = {
        ...details.task,
        final_result: latest?.final_result ?? details.task.final_result ?? null,
        result_session_id: latest?.session_id ?? details.task.result_session_id ?? null,
        exit_code: latest?.exit_code ?? details.task.exit_code ?? null,
        duration_ms: latest?.duration_ms ?? details.task.duration_ms ?? null,
        success: latest?.success ?? details.task.success ?? null,
        error_details: latest?.error_details ?? details.task.error_details ?? null,
      }
      const sessionId = latest?.session_id || details.task.resume_session_id || null
      const session = sessionId
        ? await sessionReader.read(sessionId)
        : { available: false, source: 'dsh_session', reason: 'session_id отсутствует', items: [] }
      return sendJson(req, res, 200, {
        ok: true,
        task: serializeTask(merged, config, redact, { includeResult: true }),
        results: details.results.map((result) => serializeResult(result, config, redact)),
        events: {
          db: details.events.map((event) => serializeDbEvent(event, redact)),
          session,
        },
        locks: details.locks.map((lock) => serializeLock(lock, redact)),
        read_only: true,
      }, config)
    }

    if (path === '/api/projects') {
      const projects = await store.getProjects(config.agentId)
      return sendJson(req, res, 200, {
        ok: true,
        items: projects.map((row) => serializeProject(row, redact)),
        read_only: true,
      }, config)
    }

    if (path === '/api/health') {
      const health = await store.health()
      return sendJson(req, res, 200, {
        ok: true,
        source: store.kind,
        db: health.ok,
        db_now: toIso(health.dbNow),
        version: config.version,
        build_sha: config.buildSha,
        uptime_sec: Math.round((Date.now() - STARTED_AT) / 1000),
        read_only: true,
      }, config)
    }

    return sendJson(req, res, 404, { ok: false, error: 'not_found' }, config)
  }

  const server = createServer(async (req, res) => {
    let url
    try {
      url = new URL(req.url || '/', 'http://monitor.local')
    } catch {
      return sendText(req, res, 400, 'Bad Request', config)
    }
    let pathname
    try {
      pathname = decodeURIComponent(url.pathname)
    } catch {
      return sendText(req, res, 400, 'Bad Request', config)
    }
    if (pathname.includes('..') || pathname.includes('\\') || pathname.includes('\0')) {
      return sendText(req, res, 400, 'Bad Request', config)
    }

    try {
      if (pathname === '/healthz') {
        let dbOk = false
        try {
          dbOk = (await store.health()).ok
        } catch {
          dbOk = false
        }
        return sendJson(req, res, dbOk ? 200 : 503, {
          ok: dbOk,
          service: 'dsh-bridge-monitor',
          source: store.kind,
          db: dbOk,
          version: config.version,
          build_sha: config.buildSha,
          read_only: true,
        }, config)
      }

      if (pathname.startsWith('/api/')) {
        const decision = auth.check(req)
        if (!decision.ok) {
          if (decision.status !== 429) res.setHeader('WWW-Authenticate', `Basic realm="${config.authRealm.replace(/["\\]/g, '')}", charset="UTF-8"`)
          return await sendJson(req, res, decision.status || 401, { ok: false, error: decision.status === 429 ? 'too_many_requests' : 'unauthorized' }, config)
        }
        return await handleApi(req, res, url)
      }

      let file = null
      if (pathname === '/' || pathname === '/index.html') file = 'index.html'
      else if (pathname === '/app.js') file = 'app.js'
      else if (pathname === '/markdown.mjs') file = 'markdown.mjs'
      else if (pathname === '/styles.css') file = 'styles.css'
      else if (pathname === '/favicon.svg') file = 'favicon.svg'
      if (file) {
        const decision = auth.check(req)
        if (!decision.ok) {
          res.setHeader('WWW-Authenticate', `Basic realm="${config.authRealm.replace(/["\\]/g, '')}", charset="UTF-8"`)
          return sendText(req, res, decision.status || 401, decision.status === 429 ? 'Too Many Requests' : 'Authentication required', config)
        }
        return await handleStatic(req, res, file)
      }

      return sendText(req, res, 404, 'Not Found', config)
    } catch (error) {
      if (error instanceof StoreError || error?.code === 'database_unavailable') {
        logger.error?.('[api] store error:', error.code)
        return sendJson(req, res, 503, { ok: false, error: 'database_unavailable', message: 'База данных временно недоступна' }, config)
      }
      if (error?.statusCode === 400) {
        return sendJson(req, res, 400, { ok: false, error: 'bad_request', message: String(error.message) }, config)
      }
      logger.error?.('[api] unexpected error:', redact(String(error?.message || error), 500))
      if (!res.headersSent) return sendJson(req, res, 500, { ok: false, error: 'internal_error' }, config)
      res.destroy()
    }
  })

  server.requestTimeout = 15000
  server.headersTimeout = 10000
  server.keepAliveTimeout = 5000

  return { server, staticFiles }
}

export async function start() {
  const config = loadConfig()
  const redact = createRedactor([config.databaseUrl, config.authPassword, config.authScrypt]).redact
  const logger = {
    debug: (...args) => config.logLevel === 'debug' && console.error(...args),
    info: (...args) => ['debug', 'info'].includes(config.logLevel) && console.error(...args),
    warn: (...args) => ['debug', 'info', 'warn'].includes(config.logLevel) && console.error(...args),
    error: (...args) => console.error(...args),
  }
  const auth = createAuth(config)
  const store = config.demo ? createDemoStore(config) : createPgStore(config, { logger })
  const sessionReader = createSessionEventReader(config, { logger, redact })
  const { server } = createMonitorApp({ config, store, auth, sessionReader, redact, logger })

  await new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, () => {
      server.off('error', reject)
      resolvePromise()
    })
  })

  logger.info(`[monitor] listening on http://${config.host}:${config.port} | source=${config.demo ? 'demo' : 'postgres'} | auth=${config.authMode} | agent=${config.agentId} | version=${config.version}${config.buildSha ? ` | sha=${config.buildSha}` : ''}`)
  if (config.authMode === 'basic' && config.authPassword) logger.warn('[monitor] MONITOR_AUTH_PASSWORD задан открытым текстом; используйте MONITOR_AUTH_PASSWORD_SCRYPT')
  if (config.authMode === 'proxy') logger.warn('[monitor] auth=proxy: сервис не аутентифицирует сам; доступ должен быть закрыт reverse proxy (Caddy basic_auth) на loopback')

  let closing = false
  const shutdown = async (signal) => {
    if (closing) return
    closing = true
    logger.info(`[monitor] ${signal}: shutting down`)
    server.close()
    try {
      await store.close()
    } catch (error) {
      logger.error?.('[monitor] store close error:', error?.message)
    }
    setTimeout(() => process.exit(0), 50).unref()
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
  return { server, store, config }
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
if (isMain) {
  start().catch((error) => {
    console.error('[monitor] startup failed:', error?.message || error)
    process.exit(1)
  })
}
