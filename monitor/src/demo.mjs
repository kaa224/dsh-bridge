// Синтетические данные для локальной проверки UI/API. Включаются только при
// MONITOR_DEMO=1; интерфейс всегда показывает баннер «ДЕМО». Это не телеметрия
// реального агента и не имитация production-прогресса.

import { randomUUID } from 'node:crypto'

const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString()
const uuid = (n) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`

const FINAL_MD = `## Итог

Монитор собран и проверен в **read-only** режиме. Ниже — таблица проверок.

| Проверка | Результат |
|---|---|
| API status | OK |
| Фильтры истории | OK |
| Экранирование HTML | OK |

- Промпт отображается как текст.
- \`final_result\` рендерится безопасным Markdown.
- Ссылки открываются только по http/https.

> Демонстрационные данные, не production.`

function makeTask(n, status, { project = 'dsh-bridge-monitor', prompt, final = null, error = null, startedAgo = 3600_000, duration = 42_000, exitCode = 0, mode = 'new', attempt = 1 } = {}) {
  const started = startedAgo
  const finished = ['queued'].includes(status) ? null : iso(Math.max(0, startedAgo - duration))
  return {
    id: uuid(n),
    agent_id: 'dsh',
    project_key: project,
    project_dir: `/var/lib/sheet-agent/work/${project}`,
    prompt: prompt || `Демонстрационное задание №${n}: проверь монитор и верни отчёт.`,
    priority: 100,
    status,
    thread_id: `dsh:${project}:${n}`,
    session_mode: mode,
    resume_session_id: mode === 'resume' ? `session-demo-${n}` : null,
    timeout_sec: 900,
    attempt_count: attempt,
    created_at: iso(startedAgo + 5000),
    started_at: status === 'queued' ? null : iso(startedAgo),
    finished_at: finished,
    heartbeat_at: status === 'running' ? iso(3000) : finished,
    error_message: error,
    elapsed_sec: status === 'queued' ? 0 : Math.max(1, Math.round(duration / 1000)),
    task_heartbeat_age_sec: status === 'running' ? 3 : null,
    result_id: final ? randomUUID() : null,
    success: final ? status === 'completed' : null,
    final_result: final,
    result_session_id: final ? `session-demo-${n}` : null,
    exit_code: final ? exitCode : null,
    duration_ms: final ? duration : null,
    error_details: error,
    result_created_at: finished,
    final_result_length: final ? final.length : null,
    final_result_excerpt: final ? final.slice(0, 400) : null,
    has_result: Boolean(final),
  }
}

export function createDemoStore(config) {
  const now = Date.now()
  const current = makeTask(1, 'running', {
    prompt: 'Проверь адаптивность монитора на мобильном экране, сними скриншоты и верни отчёт. Это демонстрационное задание.',
    startedAgo: 96_000,
    duration: 96_000,
    mode: 'new',
    attempt: 1,
  })
  current.heartbeat_at = iso(8_000)
  current.task_heartbeat_age_sec = 8

  const queue = [
    { ...makeTask(2, 'queued', { prompt: 'Проверить фильтр needs_review и пустое состояние.', startedAgo: 20_000 }), created_at: iso(20_000) },
    { ...makeTask(3, 'queued', { prompt: 'Проверить проект codex_bridge в фильтре.', project: 'codex_bridge', startedAgo: 40_000 }), created_at: iso(40_000) },
    { ...makeTask(4, 'queued', { prompt: 'Проверить длинный prompt и перенос строк.', project: 'sheet-agent', startedAgo: 60_000 }), created_at: iso(60_000) },
  ]

  const history = [
    makeTask(5, 'completed', { project: 'codex_bridge', final: FINAL_MD, startedAgo: 600_000, duration: 83_000, mode: 'resume', attempt: 1 }),
    makeTask(6, 'needs_review', { project: 'sheet-agent', error: 'СЕТЕВАЯ ОШИБКА при обращении к DSH Bridge: timeout. Состояние прогона неизвестно; автоматический повтор запрещён.', startedAgo: 1_200_000, duration: 900_000, attempt: 1 }),
    makeTask(7, 'timed_out', { project: 'codex_bridge', error: 'Превышен timeout_sec=900', startedAgo: 2_000_000, duration: 900_000, exitCode: 124, attempt: 2 }),
    makeTask(8, 'failed', { project: 'dsh-bridge-monitor', error: 'мост вернул другую сессию', startedAgo: 3_000_000, duration: 12_000, exitCode: 1, mode: 'resume', attempt: 1 }),
    makeTask(9, 'completed', { project: 'dsh-bridge-monitor', final: 'Готово: **3** проверки пройдены.', startedAgo: 4_000_000, duration: 31_000, attempt: 1 }),
    makeTask(10, 'cancelled', { project: 'sheet-agent', error: 'Отменено оператором', startedAgo: 5_000_000, duration: 5_000, attempt: 1 }),
    makeTask(11, 'failed', { project: 'codex_bridge', error: 'DSH завершился с кодом 2', startedAgo: 6_000_000, duration: 44_000, exitCode: 2, attempt: 3 }),
    makeTask(12, 'completed', { project: 'sheet-agent', final: 'Ответ: `ok`.\n\n- строк: 17\n- ошибок: 0', startedAgo: 7_000_000, duration: 15_000, attempt: 1 }),
  ]

  const allTasks = [current, ...queue, ...history]
  const counts = {
    queued: queue.length,
    running: 1,
    completed: history.filter((t) => t.status === 'completed').length,
    failed: history.filter((t) => t.status === 'failed').length,
    timed_out: history.filter((t) => t.status === 'timed_out').length,
    cancelled: history.filter((t) => t.status === 'cancelled').length,
    needs_review: history.filter((t) => t.status === 'needs_review').length,
    total: allTasks.length,
  }

  const events = [
    { id: 1, event_type: 'claimed', message: 'Задание захвачено n8n', metadata: { attempt: 1 }, created_at: iso(96_000) },
    { id: 2, event_type: 'started', message: 'DSH headless запущен', metadata: {}, created_at: iso(95_000) },
  ]

  function matches(task, { status, project, q }) {
    if (status && task.status !== status) return false
    if (project && task.project_key !== project) return false
    if (q) {
      const needle = q.toLowerCase()
      if (!task.prompt.toLowerCase().includes(needle) && !task.project_key.toLowerCase().includes(needle) && task.id !== q) return false
    }
    return true
  }

  return {
    kind: 'demo',
    async health() {
      return { ok: true, dbNow: new Date() }
    },
    async getAgent() {
      return {
        agent_id: 'dsh',
        name: 'DSH (демо)',
        agent_type: 'dsh',
        hostname: 'demo-host',
        enabled: true,
        status: 'busy',
        last_heartbeat_at: iso(8_000),
        heartbeat_age_sec: 8,
        db_now: new Date(),
      }
    },
    async getCounts() {
      return counts
    },
    async getQueue(agentId, limit) {
      return queue.slice(0, limit)
    },
    async getCurrent() {
      return { ...current, db_now: new Date() }
    },
    async getHistory(agentId, filters, limit, offset) {
      const rows = history.filter((task) => matches(task, filters))
      return { rows: rows.slice(offset, offset + limit), total: rows.length }
    },
    async getProjects() {
      const map = new Map()
      for (const task of allTasks) {
        const item = map.get(task.project_key) || { project_key: task.project_key, total: 0, last_at: task.created_at }
        item.total += 1
        if (task.created_at > item.last_at) item.last_at = task.created_at
        map.set(task.project_key, item)
      }
      return [...map.values()]
    },
    async getTaskEvents(taskId, limit = 40) {
      if (taskId !== current.id) return []
      return events.slice(-limit).reverse()
    },
    async getTask(agentId, taskId) {
      const task = allTasks.find((item) => item.id === taskId)
      if (!task) return null
      const result = task.has_result
        ? [{ id: task.result_id, success: task.success, final_result: task.final_result, session_id: task.result_session_id, exit_code: task.exit_code, duration_ms: task.duration_ms, error_details: task.error_details, metadata: { demo: true }, created_at: task.finished_at }]
        : []
      return {
        task,
        results: result,
        events: task.id === current.id ? events.map((event) => ({ ...event, metadata: { ...event.metadata, demo: true } })) : [],
        locks: [],
      }
    },
    async close() {},
  }
}
