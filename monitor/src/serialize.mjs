// Преобразование строк БД в безопасный JSON для браузера. Здесь же — семантика
// heartbeat и занятости, чтобы клиент не вычислял статусы по-своему.

const TERMINAL = new Set(['completed', 'failed', 'timed_out', 'cancelled', 'needs_review'])
const STATUSES = new Set(['queued', 'running', 'completed', 'failed', 'timed_out', 'cancelled', 'needs_review'])
const METADATA_KEYS = new Set([
  'source', 'network_error', 'attempt', 'status', 'reason', 'kind', 'http_status',
  'exit_code', 'duration_ms', 'resume_session_id', 'demo', 'error_code', 'synthetic',
])

export function toIso(value) {
  if (value == null || value === '') return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

export function seconds(value) {
  if (value == null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(0, Math.round(n * 10) / 10) : null
}

function integer(value) {
  if (value == null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? Math.trunc(n) : null
}

function text(value, max, redact) {
  if (value == null) return null
  const result = redact(String(value), max)
  return result.length ? result : ''
}

export function connectionState(ageSec, staleSec, offlineSec) {
  if (ageSec == null || !Number.isFinite(Number(ageSec))) return 'unknown'
  const age = Number(ageSec)
  if (age <= staleSec) return 'online'
  if (age <= offlineSec) return 'stale'
  return 'offline'
}

export function serializeAgent(agent, current, config) {
  if (!agent) {
    return {
      agent_id: config.agentId,
      name: config.agentId,
      agent_type: null,
      hostname: null,
      enabled: null,
      known: false,
      db_status: null,
      connection: 'unknown',
      occupancy: current?.status === 'running' ? 'busy' : 'unknown',
      busy: current?.status === 'running',
      heartbeat_at: null,
      heartbeat_age_sec: null,
      heartbeat_source: 'agent_bridge.agents.last_heartbeat_at',
      thresholds: { stale_sec: config.heartbeatStaleSec, offline_sec: config.heartbeatOfflineSec },
      note: 'Агент ещё не зарегистрирован в agent_bridge.agents',
    }
  }

  const age = seconds(agent.heartbeat_age_sec)
  const running = current?.status === 'running' ? current : null
  const busy = Boolean(running)
  let connection = connectionState(age, config.heartbeatStaleSec, config.heartbeatOfflineSec)
  let note = null

  if (agent.enabled === false) {
    connection = 'disabled'
    note = 'Агент отключён в реестре (enabled=false)'
  } else if (busy) {
    const runtime = seconds(current.elapsed_sec) ?? 0
    const limitSec = integer(current.timeout_sec)
    const hasLimit = limitSec != null && limitSec > 0
    const maxRuntime = hasLimit ? limitSec + config.runningGraceSec : null
    if (age != null && age <= config.heartbeatStaleSec) {
      connection = 'online'
    } else if (hasLimit && runtime <= maxRuntime) {
      connection = 'stale'
      note = `Агент занят: n8n синхронно ждёт DSH и не обновляет heartbeat. Это ожидаемо до ${maxRuntime} с; если дольше — задание зависло.`
    } else if (!hasLimit && age != null && age <= config.heartbeatOfflineSec) {
      connection = 'stale'
      note = `Агент занят ${Math.round(runtime)} с; лимита длительности нет, но heartbeat не обновлялся ${age} с.`
    } else if (hasLimit) {
      connection = 'offline'
      note = `Задание выполняется ${Math.round(runtime)} с при лимите ${maxRuntime} с; heartbeat устарел — задание зависло. Нужен needs_review/оператор.`
    } else {
      connection = 'offline'
      note = `Агент занят ${Math.round(runtime)} с без лимита длительности, но heartbeat не обновлялся ${age} с — задание зависло. Нужен оператор.`
    }
  } else if (connection === 'stale') {
    note = `Heartbeat не обновлялся ${age} с (stale-порог ${config.heartbeatStaleSec} с).`
  } else if (connection === 'offline') {
    note = `Heartbeat не обновлялся ${age} с (offline-порог ${config.heartbeatOfflineSec} с).`
  }

  return {
    agent_id: String(agent.agent_id || config.agentId),
    name: String(agent.name || agent.agent_id || config.agentId),
    agent_type: agent.agent_type ? String(agent.agent_type) : null,
    hostname: agent.hostname ? String(agent.hostname) : null,
    enabled: agent.enabled !== false,
    known: true,
    db_status: agent.status ? String(agent.status) : null,
    connection,
    occupancy: busy ? 'busy' : 'idle',
    busy,
    running_task_id: running?.id ?? null,
    running_since: running?.started_at ?? null,
    heartbeat_at: toIso(agent.last_heartbeat_at),
    heartbeat_age_sec: age,
    heartbeat_source: 'agent_bridge.agents.last_heartbeat_at',
    thresholds: { stale_sec: config.heartbeatStaleSec, offline_sec: config.heartbeatOfflineSec },
    note,
  }
}

export function serializeTask(task, config, redact, { includeResult = false, excerptOnly = false, promptLimit = config.maxPromptChars } = {}) {
  if (!task) return null
  const prompt = text(task.prompt, promptLimit, redact) ?? ''
  const promptLength = task.prompt == null ? 0 : String(task.prompt).length
  const resultSource = task.final_result ?? null
  const resultLength = task.final_result_length != null ? integer(task.final_result_length) : (resultSource == null ? 0 : String(resultSource).length)
  let finalResult = null
  if (includeResult && resultSource != null) {
    finalResult = text(resultSource, config.maxResultChars, redact)
  } else if (excerptOnly && task.final_result_excerpt != null) {
    finalResult = text(task.final_result_excerpt, 400, redact)
  }
  const errorRaw = task.error_message || task.error_details || null
  const error = errorRaw ? text(errorRaw, 2000, redact) : null
  const status = STATUSES.has(task.status) ? task.status : 'unknown'
  const resultSessionId = task.result_session_id || null
  const sessionId = resultSessionId || task.resume_session_id || null
  const duration = task.duration_ms != null ? integer(task.duration_ms) : null
  const elapsed = task.elapsed_sec != null ? seconds(task.elapsed_sec) : null

  return {
    id: String(task.id),
    agent_id: task.agent_id ? String(task.agent_id) : null,
    project_key: task.project_key ? String(task.project_key) : null,
    project_dir: task.project_dir ? String(task.project_dir) : null,
    status,
    terminal: TERMINAL.has(status),
    needs_review: status === 'needs_review',
    session_mode: task.session_mode === 'resume' ? 'resume' : 'new',
    thread_id: task.thread_id ? String(task.thread_id) : null,
    resume_session_id: task.resume_session_id ? String(task.resume_session_id) : null,
    session_id: sessionId ? String(sessionId) : null,
    result_session_id: resultSessionId ? String(resultSessionId) : null,
    attempt_count: integer(task.attempt_count) ?? 0,
    priority: integer(task.priority),
    timeout_sec: integer(task.timeout_sec),
    created_at: toIso(task.created_at),
    started_at: toIso(task.started_at),
    finished_at: toIso(task.finished_at),
    heartbeat_at: toIso(task.heartbeat_at),
    task_heartbeat_age_sec: seconds(task.task_heartbeat_age_sec),
    elapsed_sec: elapsed,
    duration_ms: duration,
    exit_code: integer(task.exit_code),
    success: typeof task.success === 'boolean' ? task.success : null,
    has_result: Boolean(task.has_result ?? (resultSource != null)),
    result_available: Boolean(resultSource != null),
    result_truncated: Boolean(resultSource != null && String(resultSource).length > config.maxResultChars),
    result_length: resultLength,
    final_result: finalResult,
    error,
    prompt,
    prompt_truncated: promptLength > promptLimit,
    prompt_length: promptLength,
  }
}

export function serializeHistoryRow(task, config, redact) {
  return serializeTask(task, config, redact, { includeResult: false, excerptOnly: true, promptLimit: 400 })
}

export function serializeDbEvent(event, redact) {
  const type = /^[a-z0-9_]{1,40}$/i.test(String(event.event_type || '')) ? String(event.event_type) : 'event'
  return {
    id: event.id != null ? String(event.id) : null,
    source: 'agent_events',
    event_type: type,
    message: text(event.message, 1200, redact),
    metadata: sanitizeMetadata(event.metadata, redact),
    created_at: toIso(event.created_at),
  }
}

export function sanitizeMetadata(metadata, redact) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {}
  const output = {}
  for (const [key, value] of Object.entries(metadata)) {
    if (!METADATA_KEYS.has(key)) continue
    if (value == null) continue
    if (typeof value === 'boolean' || typeof value === 'number') output[key] = value
    else if (typeof value === 'string') output[key] = text(value, 300, redact)
    else if (Array.isArray(value)) output[key] = value.slice(0, 10).map((item) => (['string', 'number', 'boolean'].includes(typeof item) ? (typeof item === 'string' ? text(item, 200, redact) : item) : null)).filter((item) => item != null)
  }
  return output
}

export function serializeResult(result, config, redact) {
  return {
    id: result.id != null ? String(result.id) : null,
    success: typeof result.success === 'boolean' ? result.success : null,
    final_result: result.final_result == null ? null : text(result.final_result, config.maxResultChars, redact),
    result_truncated: result.final_result != null && String(result.final_result).length > config.maxResultChars,
    result_length: result.final_result == null ? 0 : String(result.final_result).length,
    session_id: result.session_id ? String(result.session_id) : null,
    exit_code: integer(result.exit_code),
    duration_ms: integer(result.duration_ms),
    error_details: result.error_details ? text(result.error_details, 2000, redact) : null,
    metadata: sanitizeMetadata(result.metadata, redact),
    created_at: toIso(result.created_at),
  }
}

export function serializeLock(lock, redact) {
  return {
    lock_key: text(lock.lock_key, 300, redact),
    project_key: text(lock.project_key, 200, redact),
    project_dir: text(lock.project_dir, 300, redact),
    branch: text(lock.branch, 200, redact),
    production_target: text(lock.production_target, 200, redact),
    agent_id: lock.agent_id ? String(lock.agent_id) : null,
    task_id: lock.task_id ? String(lock.task_id) : null,
    acquired_at: toIso(lock.acquired_at),
    expires_at: toIso(lock.expires_at),
    released_at: toIso(lock.released_at),
  }
}

export function serializeQueueRow(row, redact) {
  return {
    id: String(row.id),
    project_key: row.project_key ? String(row.project_key) : null,
    project_dir: row.project_dir ? String(row.project_dir) : null,
    priority: integer(row.priority),
    session_mode: row.session_mode === 'resume' ? 'resume' : 'new',
    attempt_count: integer(row.attempt_count) ?? 0,
    created_at: toIso(row.created_at),
    prompt_excerpt: text(row.prompt_excerpt, 280, redact),
    prompt_length: integer(row.prompt_length),
  }
}

export function serializeCounts(counts) {
  return {
    queued: integer(counts?.queued) ?? 0,
    running: integer(counts?.running) ?? 0,
    completed: integer(counts?.completed) ?? 0,
    failed: integer(counts?.failed) ?? 0,
    timed_out: integer(counts?.timed_out) ?? 0,
    cancelled: integer(counts?.cancelled) ?? 0,
    needs_review: integer(counts?.needs_review) ?? 0,
    total: integer(counts?.total) ?? 0,
  }
}

export function buildStatusPayload({ agent, current, queue, counts, sessionEvents, dbEvents, config, redact, dbNow }) {
  const currentTask = current ? serializeTask(current, config, redact, { includeResult: true }) : null
  const agentView = serializeAgent(agent, current, config)
  const limitations = [
    'Монитор работает в режиме только чтения: запуск, отмена, повтор и изменение статусов недоступны.',
    'Heartbeat пишет n8n отдельным расписанием раз в 15 с; длительность нормального задания не ограничена, пока агент жив.',
  ]
  if (config.demo) limitations.unshift('ДЕМО-РЕЖИМ: показаны синтетические данные, не production-телеметрия.')
  if (currentTask?.status === 'running' && !currentTask.session_id) {
    limitations.push('Для выполняющегося задания session_id ещё не подтверждён: промежуточные события DSH появятся после завершения, когда мост вернёт session_id.')
  } else if (sessionEvents && !sessionEvents.available) {
    limitations.push(`Промежуточные события DSH: ${sessionEvents.reason}`)
  }

  return {
    schema_version: 1,
    source: config.demo ? 'demo' : 'postgres',
    generated_at: new Date().toISOString(),
    server_time: toIso(dbNow) || new Date().toISOString(),
    agent: agentView,
    current: currentTask,
    queue: {
      count: integer(counts?.queued) ?? 0,
      items: (queue || []).map((row) => serializeQueueRow(row, redact)),
    },
    counts: serializeCounts(counts),
    events: {
      db: (dbEvents || []).map((event) => serializeDbEvent(event, redact)),
      session: sessionEvents || { available: false, source: 'dsh_session', reason: 'сессия не назначена', items: [] },
    },
    limitations,
  }
}
