// Durable-хранилище асинхронных прогонов.
//
// Один run = один JSON-файл с правами 0600 в каталоге 0700. Запись атомарная:
// temp + rename. Это позволяет пережить обрыв HTTP и перезапуск bridge, не
// теряя session_id/результат. Автоматического повтора после рестарта нет:
// такие run переводятся в needs_review.

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

const RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const TERMINAL = new Set(['completed', 'failed', 'timed_out', 'cancelled', 'needs_review'])

export function isRunId(value) {
  return typeof value === 'string' && RUN_ID_RE.test(value)
}

export function isTerminal(status) {
  return TERMINAL.has(status)
}

export function createRunStore({ dir, now = Date.now }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = (id) => join(dir, `${id}.json`)
  const idemFile = (key) => join(dir, `idem-${createHash('sha256').update(String(key)).digest('hex')}.json`)
  const stamp = () => new Date(now()).toISOString()

  function write(id, data) {
    const tmp = join(dir, `.${id}.${process.pid}.${now()}.tmp`)
    writeFileSync(tmp, JSON.stringify(data, null, 1), { mode: 0o600 })
    renameSync(tmp, file(id))
  }

  function get(id) {
    if (!isRunId(id)) return null
    try { return JSON.parse(readFileSync(file(id), 'utf8')) } catch { return null }
  }

  function update(id, patch) {
    const current = get(id)
    if (!current) return null
    const next = { ...current, ...patch, run_id: current.run_id, updated_at: stamp() }
    write(id, next)
    return next
  }

  function create({ task, threadId, reset = false, sessionId = null, idempotencyKey = null }) {
    if (idempotencyKey) {
      try {
        const index = JSON.parse(readFileSync(idemFile(idempotencyKey), 'utf8'))
        const existing = get(index.run_id)
        if (existing) return { run: existing, deduplicated: true }
      } catch { /* первый запуск */ }
    }
    const id = randomUUID()
    const createdAt = stamp()
    const run = {
      run_id: id,
      status: 'queued',
      thread_id: threadId,
      reset: Boolean(reset),
      task,
      session_id: sessionId,
      idempotency_key: idempotencyKey,
      attempt: 1,
      pid: null,
      created_at: createdAt,
      updated_at: createdAt,
      started_at: null,
      heartbeat_at: null,
      finished_at: null,
      cancel_requested: false,
      text: '',
      reason: null,
      error: null,
      exit_code: null,
      killed: false,
      ms: null,
      stderr: null,
    }
    write(id, run)
    if (idempotencyKey) {
      const tmp = `${idemFile(idempotencyKey)}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ run_id: id }), { mode: 0o600 })
      renameSync(tmp, idemFile(idempotencyKey))
    }
    return { run, deduplicated: false }
  }

  function finish(id, result) {
    const current = get(id)
    if (!current) return null
    const status = result.status
    return update(id, {
      status,
      session_id: result.sessionId ?? current.session_id,
      text: result.text ?? '',
      reason: result.reason ?? null,
      error: result.error ?? null,
      exit_code: result.code ?? null,
      killed: Boolean(result.killed),
      ms: result.ms ?? null,
      stderr: result.stderr ?? null,
      finished_at: stamp(),
      heartbeat_at: stamp(),
      pid: null,
    })
  }

  function list({ status = null, threadId = null, limit = 50 } = {}) {
    const runs = []
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json') || name.startsWith('idem-') || name.startsWith('.')) continue
      const run = get(name.slice(0, -5))
      if (!run) continue
      if (status && run.status !== status) continue
      if (threadId && run.thread_id !== threadId) continue
      runs.push(run)
    }
    runs.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    return runs.slice(0, Math.max(1, Math.min(200, limit)))
  }

  // После рестарта bridge не может восстановить stdout уже запущенного child.
  // Поэтому не повторяем run автоматически, а честно помечаем needs_review.
  function markInterrupted() {
    let count = 0
    for (const run of list({ limit: 200 })) {
      if (run.status !== 'running' && run.status !== 'queued' && run.status !== 'cancelling') continue
      update(run.run_id, {
        status: 'needs_review',
        finished_at: stamp(),
        heartbeat_at: stamp(),
        pid: null,
        error: 'bridge перезапущен: результат прогона неизвестен; автоматический повтор запрещён',
      })
      count++
    }
    return count
  }

  function cleanupTmp() {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith('.') || !name.endsWith('.tmp')) continue
      try { unlinkSync(join(dir, name)) } catch { /* ignore */ }
    }
  }

  return { dir, create, get, update, finish, list, markInterrupted, cleanupTmp }
}

// Наружу не отдаём prompt/idempotency_key; результат и session_id — отдаём.
export function publicRun(run) {
  if (!run) return null
  return {
    run_id: run.run_id,
    status: run.status,
    terminal: isTerminal(run.status),
    thread_id: run.thread_id,
    session_id: run.session_id,
    created_at: run.created_at,
    started_at: run.started_at,
    heartbeat_at: run.heartbeat_at,
    finished_at: run.finished_at,
    cancel_requested: Boolean(run.cancel_requested),
    attempt: run.attempt,
    exit_code: run.exit_code,
    killed: Boolean(run.killed),
    ms: run.ms,
    text: run.text,
    reason: run.reason,
    error: run.error,
    stderr: run.stderr,
    prompt_chars: typeof run.task === 'string' ? run.task.length : 0,
  }
}
