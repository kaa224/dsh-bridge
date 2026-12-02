import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

const MAX_HEADER = 8192

function safeEqualText(a, b) {
  const left = Buffer.from(String(a), 'utf8')
  const right = Buffer.from(String(b), 'utf8')
  if (left.length !== right.length) {
    // Всё равно сравниваем фиксированное время, чтобы не выдавать длину.
    timingSafeEqual(left, Buffer.alloc(left.length))
    return false
  }
  return timingSafeEqual(left, right)
}

/** @returns {{user: string, password: string} | null} */
export function parseBasicAuth(header) {
  if (typeof header !== 'string' || header.length > MAX_HEADER) return null
  const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header)
  if (!match) return null
  let decoded
  try {
    decoded = Buffer.from(match[1], 'base64').toString('utf8')
  } catch {
    return null
  }
  const colon = decoded.indexOf(':')
  if (colon < 0) return null
  return { user: decoded.slice(0, colon), password: decoded.slice(colon + 1) }
}

/** scrypt$N$r$p$saltB64$hashB64 */
export function hashPassword(password, { N = 16384, r = 8, p = 1, keylen = 32 } = {}) {
  const salt = randomBytes(16)
  const hash = scryptSync(String(password), salt, keylen, { N, r, p, maxmem: 64 * 1024 * 1024 })
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${hash.toString('base64')}`
}

function verifyScrypt(password, stored) {
  const parts = String(stored).split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const N = Number(parts[1])
  const r = Number(parts[2])
  const p = Number(parts[3])
  if (![N, r, p].every(Number.isInteger) || N < 4096 || N > 1 << 20 || r < 1 || r > 32 || p < 1 || p > 16) return false
  let salt
  let expected
  try {
    salt = Buffer.from(parts[4], 'base64')
    expected = Buffer.from(parts[5], 'base64')
  } catch {
    return false
  }
  if (salt.length < 8 || expected.length < 16 || expected.length > 128) return false
  let actual
  try {
    actual = scryptSync(String(password), salt, expected.length, { N, r, p, maxmem: 128 * 1024 * 1024 })
  } catch {
    return false
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function verifySha256(password, stored) {
  const value = String(stored).replace(/^sha256\$/, '')
  if (!/^[0-9a-f]{64}$/.test(value)) return false
  const actual = createHash('sha256').update(String(password), 'utf8').digest('hex')
  return safeEqualText(actual, value)
}

export function verifyPassword(password, config) {
  if (config.authScrypt) return verifyScrypt(password, config.authScrypt)
  if (config.authSha256) return verifySha256(password, config.authSha256)
  if (config.authPassword) return safeEqualText(password, config.authPassword)
  return false
}

export function createAuth(config) {
  if (config.authMode === 'none') {
    return { required: false, check: () => ({ ok: true }), note: 'auth disabled for local tests' }
  }
  if (config.authMode === 'proxy') {
    return { required: false, check: () => ({ ok: true }), note: 'auth enforced by reverse proxy; service is loopback-only' }
  }

  const cache = new Map()
  const CACHE_TTL_MS = 5 * 60 * 1000
  const CACHE_MAX = 500
  const failures = new Map()
  const FAIL_WINDOW_MS = 5 * 60 * 1000
  const FAIL_MAX = 20

  function cacheGet(key) {
    const item = cache.get(key)
    if (!item) return false
    if (item.expires < Date.now()) {
      cache.delete(key)
      return false
    }
    return true
  }

  function cacheSet(key) {
    if (cache.size >= CACHE_MAX) {
      const oldest = cache.keys().next().value
      cache.delete(oldest)
    }
    cache.set(key, { expires: Date.now() + CACHE_TTL_MS })
  }

  function rateLimited(ip) {
    const item = failures.get(ip)
    if (!item) return false
    if (item.resetAt < Date.now()) {
      failures.delete(ip)
      return false
    }
    return item.count >= FAIL_MAX
  }

  function recordFailure(ip) {
    const now = Date.now()
    const item = failures.get(ip)
    if (!item || item.resetAt < now) failures.set(ip, { count: 1, resetAt: now + FAIL_WINDOW_MS })
    else item.count += 1
  }

  function check(req) {
    const ip = req.socket?.remoteAddress || 'unknown'
    if (rateLimited(ip)) return { ok: false, status: 429, reason: 'too many authentication failures' }
    const header = req.headers.authorization
    if (typeof header !== 'string' || !header) return { ok: false, status: 401, reason: 'authentication required' }
    const cacheKey = createHash('sha256').update(header).digest('base64')
    if (cacheGet(cacheKey)) return { ok: true }
    const parsed = parseBasicAuth(header)
    if (!parsed || !safeEqualText(parsed.user, config.authUser) || !verifyPassword(parsed.password, config)) {
      recordFailure(ip)
      return { ok: false, status: 401, reason: 'invalid credentials' }
    }
    failures.delete(ip)
    cacheSet(cacheKey)
    return { ok: true }
  }

  return { required: true, check, note: 'HTTP Basic auth' }
}
