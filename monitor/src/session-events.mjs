// Чтение фактического журнала DSH headless (session.v4.jsonl.zstd) и преобразование
// его в безопасную ленту событий. Содержимое команд/вывода/промптов не отдаётся:
// только тип события, имя инструмента, короткий редактированный аргумент и размеры.

import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{3,120}$/
const FILE_CANDIDATES = ['session.v4.jsonl.zstd', 'session.v4.jsonl', 'session.jsonl.zstd', 'session.jsonl']
const MAX_LINES = 20000

export function isSafeSessionId(value) {
  return typeof value === 'string' && SESSION_ID_RE.test(value) && !value.includes('..')
}

function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => (part && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''))
    .join('')
}

function parseToolArguments(raw) {
  if (typeof raw !== 'string' || !raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function toolDetail(name, rawArgs, redact) {
  const args = parseToolArguments(rawArgs)
  const firstLine = (value) => String(value || '').split('\n')[0]
  if (name === 'bash' || name === 'shell' || name === 'pwsh') {
    const command = firstLine(args.command || args.cmd || args.script)
    return command ? redact(command, 160) : 'команда'
  }
  if (name === 'read' || name === 'write' || name === 'edit' || name === 'apply_patch') {
    const path = args.path || args.file_path || args.file || args.target
    return path ? redact(String(path), 160) : 'файл'
  }
  if (name === 'web' || name === 'webfetch' || name === 'fetch') {
    return args.url ? redact(String(args.url), 160) : 'запрос'
  }
  if (name === 'task' || name === 'subagent') {
    return args.description ? redact(String(args.description), 160) : 'подагент'
  }
  const keys = Object.keys(args).slice(0, 4)
  return keys.length ? keys.join(', ') : 'без аргументов'
}

/**
 * @param {Record<string, any>[]} events
 * @param {(value: unknown, max?: number) => string} redact
 */
export function mapSessionEvents(events, redact, limit = 40) {
  const items = []
  let title = null
  let lastApproval = null
  let lastSandbox = null

  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    const type = String(event.type || '')
    const data = event.data && typeof event.data === 'object' ? event.data : {}
    const time = Number.isFinite(event.time) ? new Date(event.time).toISOString() : null
    const base = { time, type, level: 'info' }

    if (type === 'session/title') {
      if (data.title && !title) title = redact(data.title, 160)
      continue
    }
    if (type === 'turn/start') {
      items.push({ ...base, action: `Ход ${data.turn ?? '?'} начат` })
      continue
    }
    if (type === 'tool/call') {
      const name = String(data.name || 'tool')
      items.push({
        ...base,
        action: `Вызов инструмента «${redact(name, 60)}»`,
        detail: toolDetail(name, data.arguments, redact),
        level: 'tool',
      })
      continue
    }
    if (type === 'tool/result') {
      const message = data.message || {}
      const content = textOf(message.content)
      const call = data.toolCallId ? ` · ${String(data.toolCallId).slice(0, 12)}` : ''
      items.push({
        ...base,
        action: 'Инструмент завершён',
        detail: `${message.isError ? 'ошибка' : 'ok'} · ${content.length} симв.${call}`,
        level: message.isError ? 'error' : 'success',
      })
      continue
    }
    if (type === 'assistant/message') {
      const message = data.message || {}
      const content = textOf(message.content)
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls.length : 0
      if (content.length > 0 || toolCalls > 0) {
        items.push({
          ...base,
          action: 'Ответ модели',
          detail: `${content.length} симв.${toolCalls ? ` · инструментов: ${toolCalls}` : ''}`,
        })
      }
      continue
    }
    if (type === 'turn/end') {
      const kind = data.reason?.kind || 'unknown'
      items.push({
        ...base,
        action: `Ход ${data.turn ?? '?'} завершён`,
        detail: redact(kind, 80),
        level: kind === 'completed' ? 'success' : 'warning',
      })
      continue
    }
    if (type === 'error' || type === 'session/error') {
      const message = data.message || data.error || data.reason || 'ошибка'
      items.push({ ...base, action: 'Ошибка DSH', detail: redact(message, 240), level: 'error' })
      continue
    }
    if (type === 'approval/policy') {
      const value = redact(data.policy ?? 'unknown', 40)
      if (lastApproval !== value) {
        lastApproval = value
        items.push({ ...base, action: 'Политика подтверждений', detail: value })
      }
      continue
    }
    if (type === 'sandbox/mode') {
      const value = redact(data.mode ?? 'unknown', 40)
      if (lastSandbox !== value) {
        lastSandbox = value
        items.push({ ...base, action: 'Режим песочницы', detail: value })
      }
      continue
    }
    // system/user/request/step/job/session-log и прочий шум намеренно не выводим.
  }

  return { items: items.slice(-limit), title, total: items.length }
}

async function findSessionDir(dshHome, sessionId) {
  const sessionsRoot = join(dshHome, 'sessions')
  let roots
  try {
    roots = await readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    return null
  }
  let best = null
  for (const root of roots) {
    if (!root.isDirectory()) continue
    const candidate = join(sessionsRoot, root.name, sessionId)
    try {
      const info = await stat(candidate)
      if (info.isDirectory() && (!best || info.mtimeMs > best.mtimeMs)) best = { dir: candidate, mtimeMs: info.mtimeMs }
    } catch {
      // нет такой сессии в этом корне — нормально
    }
  }
  return best?.dir || null
}

export function createSessionEventReader(config, { logger = console, redact = (value) => String(value ?? '') } = {}) {
  const cache = new Map()
  const CACHE_TTL_MS = 1500
  const MAX_COMPRESSED = 16 * 1024 * 1024
  const MAX_UNCOMPRESSED = 48 * 1024 * 1024

  async function read(sessionId) {
    if (!config.sessionEvents) {
      return { available: false, source: 'dsh_session', reason: 'чтение событий сессии отключено (MONITOR_SESSION_EVENTS=0)', items: [] }
    }
    if (!sessionId) {
      return { available: false, source: 'dsh_session', reason: 'session_id ещё не назначен', items: [] }
    }
    if (!isSafeSessionId(sessionId)) {
      return { available: false, source: 'dsh_session', reason: 'некорректный session_id', items: [] }
    }
    const cached = cache.get(sessionId)
    if (cached && cached.expires > Date.now()) return cached.value

    const dir = await findSessionDir(config.dshHome, sessionId)
    if (!dir) {
      const value = { available: false, source: 'dsh_session', reason: 'журнал сессии DSH не найден', items: [] }
      cache.set(sessionId, { expires: Date.now() + CACHE_TTL_MS, value })
      return value
    }

    let file = null
    for (const name of FILE_CANDIDATES) {
      const candidate = join(dir, name)
      try {
        const info = await stat(candidate)
        if (info.isFile() && info.size > 0) {
          file = { path: candidate, name, size: info.size, mtimeMs: info.mtimeMs }
          break
        }
      } catch {
        // пробуем следующий вариант
      }
    }
    if (!file) {
      const value = { available: false, source: 'dsh_session', reason: 'файл журнала сессии пуст или ещё не создан', items: [] }
      cache.set(sessionId, { expires: Date.now() + CACHE_TTL_MS, value })
      return value
    }
    if (file.size > MAX_COMPRESSED) {
      return { available: false, source: 'dsh_session', reason: 'журнал сессии слишком большой для безопасного чтения', items: [] }
    }

    let buffer
    try {
      buffer = await readFile(file.path)
    } catch (error) {
      const reason = error?.code === 'EACCES' ? 'нет прав на чтение журнала сессии (запустите сервис под пользователем с доступом к DSH_HOME)' : 'не удалось прочитать журнал сессии'
      const value = { available: false, source: 'dsh_session', reason, items: [] }
      cache.set(sessionId, { expires: Date.now() + CACHE_TTL_MS, value })
      return value
    }

    let text
    try {
      text = file.name.endsWith('.zstd')
        ? zstdDecompressSync(buffer, { maxOutputLength: MAX_UNCOMPRESSED }).toString('utf8')
        : buffer.toString('utf8')
    } catch {
      const value = { available: false, source: 'dsh_session', reason: 'не удалось распаковать журнал сессии (файл ещё дописывается?)', items: [] }
      cache.set(sessionId, { expires: Date.now() + CACHE_TTL_MS, value })
      return value
    }

    const events = []
    let malformed = 0
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      if (events.length >= MAX_LINES) break
      try {
        events.push(JSON.parse(line))
      } catch {
        malformed += 1
      }
    }
    const mapped = mapSessionEvents(events, redact, config.sessionEventLimit)
    const value = {
      available: true,
      source: 'dsh_session',
      file: basename(file.path),
      session_id: sessionId,
      title: mapped.title,
      items: mapped.items,
      total: mapped.total,
      malformed_lines: malformed,
      truncated: events.length >= MAX_LINES,
      note: 'Фактические события из локального журнала DSH; live-стрим в HTTP API моста не предусмотрен.',
    }
    cache.set(sessionId, { expires: Date.now() + CACHE_TTL_MS, value })
    if (cache.size > 200) {
      const oldest = cache.keys().next().value
      cache.delete(oldest)
    }
    return value
  }

  return { read }
}
