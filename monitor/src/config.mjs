// Конфигурация монитора. Секреты читаются только из окружения/файла с правами 0600
// и никогда не попадают в клиент, логи или репозиторий.

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost'])

function intEnv(env, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[name]
  if (raw == null || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name}: ожидается целое число в диапазоне ${min}..${max}`)
  }
  return value
}

function boolEnv(env, name, fallback = false) {
  const raw = String(env[name] ?? '').trim().toLowerCase()
  if (!raw) return fallback
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true
  if (['0', 'false', 'no', 'off'].includes(raw)) return false
  throw new Error(`${name}: ожидается 1/0, true/false`)
}

function oneOf(value, allowed, name) {
  if (!allowed.includes(value)) throw new Error(`${name}: допустимо ${allowed.join(', ')}`)
  return value
}

/** @param {NodeJS.ProcessEnv} env */
export function loadConfig(env = process.env) {
  const host = String(env.MONITOR_HOST || '127.0.0.1').trim()
  const port = intEnv(env, 'MONITOR_PORT', 8791, { min: 0, max: 65535 })
  const authMode = oneOf(
    String(env.MONITOR_AUTH_MODE || 'basic').trim().toLowerCase(),
    ['basic', 'proxy', 'none'],
    'MONITOR_AUTH_MODE',
  )

  const authUser = String(env.MONITOR_AUTH_USER || '').trim()
  const authPassword = String(env.MONITOR_AUTH_PASSWORD || '')
  const authScrypt = String(env.MONITOR_AUTH_PASSWORD_SCRYPT || '').trim()
  const authSha256 = String(env.MONITOR_AUTH_PASSWORD_SHA256 || '').trim().toLowerCase()

  if (authMode === 'basic') {
    if (!authUser) throw new Error('MONITOR_AUTH_MODE=basic: задайте MONITOR_AUTH_USER')
    if (!authScrypt && !authSha256 && !authPassword) {
      throw new Error('MONITOR_AUTH_MODE=basic: задайте MONITOR_AUTH_PASSWORD_SCRYPT (рекомендуется), MONITOR_AUTH_PASSWORD_SHA256 или MONITOR_AUTH_PASSWORD')
    }
  }
  if (authMode === 'proxy' && !LOOPBACK.has(host)) {
    throw new Error('MONITOR_AUTH_MODE=proxy: сервис должен слушать только loopback (MONITOR_HOST=127.0.0.1), иначе аутентификация прокси обходится')
  }
  if (authMode === 'none') {
    if (!boolEnv(env, 'MONITOR_ALLOW_INSECURE')) {
      throw new Error('MONITOR_AUTH_MODE=none требует MONITOR_ALLOW_INSECURE=1; используйте только для локальных тестов')
    }
    if (!LOOPBACK.has(host)) throw new Error('MONITOR_AUTH_MODE=none разрешён только на loopback')
  }

  const dataSource = oneOf(
    String(env.MONITOR_DATA_SOURCE || (boolEnv(env, 'MONITOR_DEMO') ? 'demo' : 'postgres')).trim().toLowerCase(),
    ['postgres', 'demo'],
    'MONITOR_DATA_SOURCE',
  )
  if (dataSource === 'demo' && !boolEnv(env, 'MONITOR_DEMO')) {
    throw new Error('MONITOR_DATA_SOURCE=demo требует MONITOR_DEMO=1 (синтетические данные не должны включаться случайно)')
  }
  const databaseUrl = String(env.DATABASE_URL || '').trim()
  if (dataSource === 'postgres' && !databaseUrl) {
    throw new Error('DATABASE_URL не задан: нужна строка подключения роли agent_bridge_monitor (только SELECT)')
  }

  const sslMode = String(env.MONITOR_DB_SSL || 'verify-full').trim().toLowerCase()
  oneOf(sslMode, ['verify-full', 'require', 'disable'], 'MONITOR_DB_SSL')
  const ssl = sslMode === 'disable'
    ? false
    : sslMode === 'require'
      ? { rejectUnauthorized: false }
      : { rejectUnauthorized: true }

  const dshHome = String(env.DSH_HOME || '/var/lib/sheet-agent/home').trim()

  return {
    appName: 'DSH Bridge Monitor',
    version: '1.0.0',
    buildSha: String(env.MONITOR_BUILD_SHA || env.GIT_SHA || '').trim() || null,
    host,
    port,
    authMode,
    authUser,
    authPassword,
    authScrypt,
    authSha256,
    authRealm: String(env.MONITOR_AUTH_REALM || 'DSH Bridge Monitor').trim(),
    dataSource,
    demo: dataSource === 'demo',
    databaseUrl,
    dbSsl: ssl,
    dbPoolMax: intEnv(env, 'MONITOR_DB_POOL_MAX', 3, { min: 1, max: 10 }),
    dbStatementTimeoutMs: intEnv(env, 'MONITOR_DB_STATEMENT_TIMEOUT_MS', 5000, { min: 250, max: 30000 }),
    agentId: String(env.MONITOR_AGENT_ID || 'dsh').trim() || 'dsh',
    heartbeatStaleSec: intEnv(env, 'MONITOR_HEARTBEAT_STALE_SEC', 45, { min: 5, max: 3600 }),
    heartbeatOfflineSec: intEnv(env, 'MONITOR_HEARTBEAT_OFFLINE_SEC', 120, { min: 10, max: 7200 }),
    runningGraceSec: intEnv(env, 'MONITOR_RUNNING_GRACE_SEC', 300, { min: 30, max: 7200 }),
    historyLimit: intEnv(env, 'MONITOR_HISTORY_LIMIT', 25, { min: 1, max: 100 }),
    historyMaxLimit: 100,
    queueLimit: intEnv(env, 'MONITOR_QUEUE_LIMIT', 10, { min: 1, max: 50 }),
    sessionEvents: boolEnv(env, 'MONITOR_SESSION_EVENTS', true),
    sessionEventLimit: intEnv(env, 'MONITOR_SESSION_EVENT_LIMIT', 40, { min: 1, max: 200 }),
    dshHome,
    maxPromptChars: intEnv(env, 'MONITOR_MAX_PROMPT_CHARS', 20000, { min: 1000, max: 200000 }),
    maxResultChars: intEnv(env, 'MONITOR_MAX_RESULT_CHARS', 200000, { min: 1000, max: 2000000 }),
    logLevel: oneOf(String(env.MONITOR_LOG_LEVEL || 'info').toLowerCase(), ['debug', 'info', 'warn', 'error'], 'MONITOR_LOG_LEVEL'),
  }
}
