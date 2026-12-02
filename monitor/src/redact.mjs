// Единая точка редактирования секретов. Всё, что уходит в браузер из внешних
// источников (prompt, error, события сессии, metadata), проходит через redact().

const SECRET_ENV_RE = /(TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY|DATABASE_URL|CONNECTION_STRING)/i

const PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted private key]'],
  [/\b(?:postgres(?:ql)?|mysql|mariadb|redis|mongodb(?:\+srv)?|amqp):\/\/[^\s"'<>]+/gi, '[redacted connection string]'],
  [/\bhttps?:\/\/[^\s/@:"'<>]+:[^\s/@:"'<>]+@[^\s"'<>]+/gi, '[redacted url with credentials]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]'],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted key]'],
  [/\bghp_[A-Za-z0-9]{20,}/g, '[redacted token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[redacted token]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[redacted token]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[redacted jwt]'],
  [/\b(?:password|passwd|secret|token|api[_-]?key|authorization)\s*[:=]\s*["']?[^\s"',;]{6,}/gi, '$&'.replace(/.*/, '[redacted secret assignment]')],
  [/\b[A-Fa-f0-9]{48,}\b/g, '[redacted hex]'],
  [/\b[A-Za-z0-9+/]{60,}={0,2}\b/g, '[redacted base64]'],
]

export function createRedactor(extraSecrets = []) {
  const secrets = new Set()
  for (const value of extraSecrets) {
    if (typeof value === 'string' && value.length >= 8) secrets.add(value)
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (SECRET_ENV_RE.test(key) && typeof value === 'string' && value.length >= 8) secrets.add(value)
  }
  const ordered = [...secrets].sort((a, b) => b.length - a.length)

  function redact(value, maxLength = 4000) {
    if (value == null) return ''
    let text = String(value)
    if (text.length > maxLength) text = text.slice(0, maxLength) + '…'
    for (const secret of ordered) {
      if (text.includes(secret)) text = text.split(secret).join('[redacted]')
    }
    for (const [pattern, replacement] of PATTERNS) {
      text = text.replace(pattern, replacement)
    }
    return text
  }

  return { redact }
}
