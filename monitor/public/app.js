'use strict'

import { renderMarkdown } from './markdown.mjs'

// ── Утилиты DOM ─────────────────────────────────────────────────────────────
const $ = (selector) => document.querySelector(selector)
function node(tag, props = {}, ...children) {
  const element = document.createElement(tag)
  if (props.class) element.className = props.class
  if (props.text != null) element.textContent = String(props.text)
  if (props.title) element.title = String(props.title)
  if (props.attrs) for (const [key, value] of Object.entries(props.attrs)) element.setAttribute(key, String(value))
  if (props.dataset) for (const [key, value] of Object.entries(props.dataset)) element.dataset[key] = String(value)
  if (props.on) for (const [event, handler] of Object.entries(props.on)) element.addEventListener(event, handler)
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue
    element.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return element
}

function field(label, value, options = {}) {
  const cell = node('div', { class: 'field-cell' })
  cell.append(node('div', { class: 'label', text: label }))
  const valueClass = ['value', options.mono ? 'mono' : '', options.className || ''].filter(Boolean).join(' ')
  const valueNode = node('div', { class: valueClass })
  if (value instanceof Node) valueNode.append(value)
  else valueNode.textContent = value == null || value === '' ? '—' : String(value)
  cell.append(valueNode)
  return cell
}

function pill(text, className = 'pill-unknown') {
  return node('span', { class: `pill ${className}`, text })
}

function statusPill(status) {
  const labels = {
    queued: 'в очереди', running: 'выполняется', completed: 'завершено', failed: 'ошибка',
    timed_out: 'таймаут', cancelled: 'отменено', needs_review: 'нужен разбор', unknown: 'неизвестно',
  }
  return pill(labels[status] || status || 'неизвестно', `pill-status ${String(status || 'unknown')}`)
}

function modeBadge(mode) {
  return node('span', { class: 'pill pill-status', text: mode === 'resume' ? 'resume' : 'new' })
}

function empty(text) {
  return node('p', { class: 'empty', text })
}

function code(value) {
  return node('code', { text: value == null ? '—' : String(value) })
}

function promptDetails(prompt, truncated, key = 'prompt') {
  const details = node('details', { dataset: { key } })
  const summary = node('summary', { text: `Исходный prompt${prompt ? ` · ${String(prompt).length} симв.` : ''}` })
  const pre = node('pre', { class: 'pre', text: prompt || '—' })
  details.append(summary, pre)
  if (truncated) details.append(node('p', { class: 'muted small', text: 'Prompt показан не полностью (ограничение монитора).' }))
  return details
}

function markdownBlock(markdown) {
  const container = node('div', { class: 'markdown' })
  // renderMarkdown — escape-first: весь ввод экранируется до генерации разметки,
  // ссылки допускаются только http/https/mailto. См. тесты XSS.
  container.innerHTML = renderMarkdown(markdown)
  return container
}

function section(title, ...children) {
  return node('div', { class: 'detail-section' }, node('h3', { text: title }), ...children)
}

// ── Форматирование ─────────────────────────────────────────────────────────
const dateFormatter = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
})
const timeFormatter = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' })

function formatDate(value) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : dateFormatter.format(date)
}

function formatTime(value) {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : timeFormatter.format(date)
}

function formatSeconds(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—'
  const total = Math.max(0, Math.round(Number(value)))
  if (total < 60) return `${total} с`
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes < 60) return `${minutes} мин ${seconds} с`
  const hours = Math.floor(minutes / 60)
  return `${hours} ч ${minutes % 60} мин`
}

function formatDurationMs(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—'
  const ms = Number(value)
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} мс`
  return formatSeconds(ms / 1000)
}

function formatAge(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—'
  return formatSeconds(value)
}

function shortId(value) {
  const text = String(value || '')
  return text.length > 20 ? `${text.slice(0, 12)}…${text.slice(-4)}` : text || '—'
}

// ── Состояние ───────────────────────────────────────────────────────────────
const state = {
  filters: { status: 'all', project: '', q: '' },
  offset: 0,
  limit: 25,
  total: 0,
  status: null,
  detailId: null,
  statusInFlight: false,
  historyInFlight: false,
  detailInFlight: false,
  lastStatusAt: 0,
  serverOffsetMs: 0,
  previousCurrentKey: null,
  projectsHash: '',
  historyHash: '',
  statusHash: '',
  statusTimer: null,
  historyTimer: null,
  detailTimer: null,
  tickTimer: null,
  qTimer: null,
  authFailed: false,
}

function setError(message) {
  const banner = $('#error-banner')
  banner.hidden = !message
  banner.textContent = message || ''
}

function setConnection(connection, age, note) {
  const pillNode = $('#conn-pill')
  const labels = { online: 'online', stale: 'stale', offline: 'offline', disabled: 'disabled', unknown: 'неизвестно' }
  const classes = { online: 'pill-online', stale: 'pill-stale', offline: 'pill-offline', disabled: 'pill-unknown', unknown: 'pill-unknown' }
  pillNode.className = `pill ${classes[connection] || 'pill-unknown'}`
  pillNode.textContent = age == null ? (labels[connection] || 'неизвестно') : `${labels[connection] || 'неизвестно'} · heartbeat ${formatAge(age)}`
  pillNode.title = note || ''
}

async function fetchJson(path, options = {}) {
  const response = await fetch(path, {
    cache: 'no-store',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    signal: options.signal,
  })
  let data = null
  try {
    data = await response.json()
  } catch {
    data = null
  }
  if (response.status === 401) {
    const error = new Error('Требуется авторизация')
    error.code = 'unauthorized'
    throw error
  }
  if (!response.ok) {
    const error = new Error(data?.message || data?.error || `HTTP ${response.status}`)
    error.status = response.status
    throw error
  }
  return data
}

function handleError(error, { quiet = false } = {}) {
  if (error?.name === 'AbortError') return
  if (error?.code === 'unauthorized') {
    state.authFailed = true
    clearInterval(state.statusTimer)
    clearInterval(state.historyTimer)
    setError('Требуется авторизация. Обновите страницу и войдите в существующую схему доступа.')
    setConnection('offline', null)
    return
  }
  if (!quiet) setError(`Нет связи с API монитора: ${error?.message || 'неизвестная ошибка'}`)
  setConnection('offline', null, 'Последний успешный ответ устарел')
}

// ── Рендер статуса ──────────────────────────────────────────────────────────
function renderAgent(data) {
  const agent = data.agent || {}
  const grid = $('#agent-grid')
  grid.replaceChildren()
  const connection = agent.connection || 'unknown'
  const connectionLabels = { online: 'online', stale: 'stale', offline: 'offline', disabled: 'disabled', unknown: 'неизвестно' }
  const connectionClasses = { online: 'pill-online', stale: 'pill-stale', offline: 'pill-offline', disabled: 'pill-unknown', unknown: 'pill-unknown' }
  grid.append(
    field('Связь', pill(`${connectionLabels[connection] || connection} · ${formatAge(agent.heartbeat_age_sec)}`, connectionClasses[connection] || 'pill-unknown')),
    field('Занятость', pill(agent.busy ? 'занят' : 'свободен', agent.busy ? 'pill-busy' : 'pill-online')),
    field('Последний heartbeat', formatDate(agent.heartbeat_at), { mono: true }),
    field('Возраст heartbeat', formatAge(agent.heartbeat_age_sec)),
    field('Порог stale / offline', `${agent.thresholds?.stale_sec ?? '—'} с / ${agent.thresholds?.offline_sec ?? '—'} с`),
    field('Статус в БД', agent.db_status || '—'),
    field('Очередь', String(data.counts?.queued ?? 0)),
    field('Выполняется', String(data.counts?.running ?? 0)),
    field('needs_review', String(data.counts?.needs_review ?? 0), { className: data.counts?.needs_review ? 'error-text' : '' }),
    field('Всего заданий', String(data.counts?.total ?? 0)),
  )
  $('#agent-note').textContent = agent.note || agent.heartbeat_source || ''
}

function captureOpenDetails(container) {
  return new Set([...container.querySelectorAll('details[open]')].map((item) => item.dataset.key).filter(Boolean))
}

function restoreOpenDetails(container, keys) {
  if (!keys.size) return
  for (const item of container.querySelectorAll('details')) {
    if (keys.has(item.dataset.key)) item.open = true
  }
}

function renderCurrent(data) {
  const body = $('#current-body')
  const detailsButton = $('#current-details')
  const current = data.current
  const openDetails = captureOpenDetails(body)
  body.replaceChildren()
  if (!current) {
    detailsButton.hidden = true
    body.append(empty('Нет активного или последнего задания.'))
    return
  }
  detailsButton.hidden = false
  detailsButton.onclick = () => openTask(current.id)

  const line = node('div', { class: 'rowline' })
  line.append(statusPill(current.status), node('h3', { text: current.project_key || 'без проекта' }), node('span', { class: 'id mono', text: current.id }))
  body.append(line)

  if (current.needs_review) {
    body.append(node('div', { class: 'alert needs-review', text: 'needs_review: состояние прогона неизвестно. Автоматического повтора нет — проверьте результат вручную.' }))
  }
  if (current.error) {
    body.append(node('div', { class: 'alert', text: current.error }))
  }

  const grid = node('div', { class: 'grid' })
  grid.append(
    field('Режим', modeBadge(current.session_mode)),
    field('Начато', formatDate(current.started_at), { mono: true }),
    field('Длительность', current.status === 'running'
      ? node('span', { class: 'value', text: formatSeconds(current.elapsed_sec) })
      : formatDurationMs(current.duration_ms ?? (current.elapsed_sec != null ? current.elapsed_sec * 1000 : null))),
    field('Attempt', String(current.attempt_count ?? 0)),
    field('Exit code', current.exit_code == null ? '—' : String(current.exit_code), { className: current.exit_code && current.exit_code !== 0 ? 'error-text' : '' }),
    field('Session ID', code(current.session_id), { mono: true }),
    field('Thread ID', code(current.thread_id), { mono: true }),
    field('Task heartbeat', current.task_heartbeat_age_sec == null ? '—' : `${formatAge(current.task_heartbeat_age_sec)} назад`),
    field('Завершено', formatDate(current.finished_at), { mono: true }),
    field('Размер результата', current.result_length == null ? '—' : `${current.result_length} симв.`),
  )
  // Живой счётчик длительности для running.
  const elapsed = grid.querySelector('.field-cell:nth-child(3) .value')
  if (elapsed && current.status === 'running') {
    elapsed.id = 'current-elapsed'
    elapsed.textContent = formatSeconds(current.elapsed_sec)
  }
  body.append(grid)

  body.append(promptDetails(current.prompt, current.prompt_truncated))

  const resultSection = node('div', { class: 'detail-section' })
  resultSection.append(node('h3', { text: 'Final result' }))
  if (current.final_result) {
    resultSection.append(markdownBlock(current.final_result))
    if (current.result_truncated) resultSection.append(node('p', { class: 'muted small', text: 'Результат показан не полностью: превышен лимит отображения.' }))
  } else if (current.status === 'running') {
    resultSection.append(node('div', { class: 'alert info', text: 'Задание ещё выполняется. Промежуточный результат не имитируется; итог появится после завершения.' }))
  } else if (current.terminal) {
    resultSection.append(empty('Результат не записан (final_result отсутствует).'))
  } else {
    resultSection.append(empty('Результат появится после выполнения.'))
  }
  body.append(resultSection)
  restoreOpenDetails(body, openDetails)
}

function renderQueue(data) {
  const wrap = $('#queue-body')
  wrap.replaceChildren()
  const queue = data.queue || { items: [], count: 0 }
  $('#queue-count').textContent = `${queue.count ?? 0} в очереди`
  if (!queue.items?.length) {
    wrap.append(empty('Очередь пуста.'))
    return
  }
  const table = node('table')
  const thead = node('thead')
  const headRow = node('tr')
  for (const label of ['#', 'Проект', 'Режим', 'Приоритет', 'Attempt', 'Создано', 'Prompt', '']) headRow.append(node('th', { text: label }))
  thead.append(headRow)
  const tbody = node('tbody')
  queue.items.forEach((item, index) => {
    const row = node('tr')
    row.append(
      node('td', { class: 'num', text: String(index + 1) }),
      node('td', { text: item.project_key || '—' }),
      node('td', {}, modeBadge(item.session_mode)),
      node('td', { class: 'num', text: item.priority == null ? '—' : String(item.priority) }),
      node('td', { class: 'num', text: String(item.attempt_count ?? 0) }),
      node('td', { class: 'nowrap', text: formatDate(item.created_at) }),
      node('td', { class: 'prompt-cell' }, node('div', { class: 'prompt-preview', text: item.prompt_excerpt || '—' })),
      node('td', {}, node('button', { class: 'link-button', text: 'Детали', attrs: { type: 'button' }, on: { click: () => openTask(item.id) } })),
    )
    tbody.append(row)
  })
  table.append(thead, tbody)
  wrap.append(table)
}

const DB_EVENT_LABELS = {
  claimed: 'Задание захвачено', started: 'Прогон начат', finished: 'Задание завершено',
  needs_review: 'Нужен разбор', resume_missing: 'Нет сохранённой сессии', failed: 'Ошибка',
  timed_out: 'Таймаут', cancelled: 'Отменено', heartbeat: 'Heartbeat', reaped: 'Зависшее задание',
}

function eventItem(event) {
  const isSession = event.source === 'dsh_session'
  const dotClass = event.level === 'error' ? 'error' : event.level === 'success' ? 'success' : event.level === 'tool' ? 'tool' : ''
  const li = node('li')
  li.append(node('span', { class: `dot ${dotClass}` }))
  const main = node('div')
  main.append(node('span', { class: `source-badge ${isSession ? 'dsh' : ''}`, text: isSession ? 'DSH' : 'DB' }))
  main.append(node('span', { class: 'action', text: event.action || event.event_type || 'событие' }))
  if (event.detail || event.message) main.append(node('div', { class: 'detail', text: event.detail || event.message }))
  li.append(main, node('span', { class: 'time', text: formatTime(event.time || event.created_at) }))
  return li
}

function renderEvents(data) {
  const body = $('#events-body')
  body.replaceChildren()
  const session = data.events?.session || {}
  const db = data.events?.db || []
  const merged = []
  for (const event of db) {
    merged.push({
      source: 'agent_events',
      time: event.created_at,
      action: DB_EVENT_LABELS[event.event_type] || event.event_type,
      detail: event.message,
      level: /error|fail|timed_out|cancel/.test(event.event_type) ? 'error' : 'info',
    })
  }
  for (const event of session.items || []) {
    merged.push({ source: 'dsh_session', time: event.time, action: event.action, detail: event.detail, level: event.level })
  }
  merged.sort((a, b) => (new Date(b.time || 0).getTime() || 0) - (new Date(a.time || 0).getTime() || 0))
  const count = merged.length
  const sourceParts = []
  if (session.available) sourceParts.push('DSH session JSONL')
  if (db.length) sourceParts.push('agent_events')
  $('#events-source').textContent = sourceParts.length ? `источник: ${sourceParts.join(' + ')}` : 'источник: agent_events'
  if (!count) {
    body.append(empty('Событий пока нет.'))
  } else {
    const list = node('ol', { class: 'timeline' })
    for (const event of merged.slice(0, 30)) list.append(eventItem(event))
    body.append(list)
  }
  if (!session.available && session.reason) {
    body.append(node('div', { class: 'alert info', text: `Промежуточные события DSH: ${session.reason}` }))
  } else if (session.note) {
    body.append(node('p', { class: 'muted small', text: session.note }))
  }
}

function renderLimits(data) {
  const list = $('#limits-list')
  list.replaceChildren()
  const items = [...(data.limitations || [])]
  if (data.events?.session?.available === false && data.events.session.reason && !items.some((item) => item.includes(data.events.session.reason))) {
    items.push(`События DSH: ${data.events.session.reason}`)
  }
  if (!items.length) {
    list.append(node('li', { class: 'muted', text: 'Дополнительных ограничений нет.' }))
    return
  }
  for (const item of items) list.append(node('li', { text: item }))
}

function renderStatus(data) {
  state.status = data
  state.lastStatusAt = Date.now()
  const serverTime = new Date(data.server_time).getTime()
  state.serverOffsetMs = Number.isFinite(serverTime) ? serverTime - Date.now() : 0
  const agent = data.agent || {}
  setConnection(agent.connection || 'unknown', agent.heartbeat_age_sec, agent.note)
  $('#last-update').textContent = `обновлено ${formatTime(data.generated_at || data.server_time)}`
  const demo = $('#demo-banner')
  if (data.source === 'demo') {
    demo.hidden = false
    demo.textContent = 'ДЕМО-РЕЖИМ: синтетические данные для проверки интерфейса. Это не production-телеметрия.'
  } else {
    demo.hidden = true
  }
  renderAgent(data)
  renderCurrent(data)
  renderQueue(data)
  renderEvents(data)
  renderLimits(data)
  const meta = data.meta || {}
  $('#build-info').textContent = `v${meta.version || '—'}${meta.build_sha ? ` · ${String(meta.build_sha).slice(0, 8)}` : ''} · ${meta.data_source || data.source || '—'} · auth: ${meta.auth_mode || '—'}`
  setError('')
  const key = data.current ? `${data.current.id}:${data.current.status}` : 'none'
  if (state.previousCurrentKey && state.previousCurrentKey !== key) {
    const previousStatus = state.previousCurrentKey.split(':').pop()
    if (previousStatus === 'running' || data.current?.terminal) loadHistory({ quiet: true })
  }
  state.previousCurrentKey = key
}

// ── История ─────────────────────────────────────────────────────────────────
function currentFilters() {
  return {
    status: $('#filter-status').value || 'all',
    project: $('#filter-project').value || '',
    q: $('#filter-q').value.trim(),
  }
}

function syncUrl() {
  const url = new URL(location.href)
  for (const [key, value] of Object.entries(state.filters)) {
    if (value && value !== 'all') url.searchParams.set(key, value)
    else url.searchParams.delete(key)
  }
  if (state.offset) url.searchParams.set('offset', String(state.offset))
  else url.searchParams.delete('offset')
  url.hash = state.detailId ? `task=${encodeURIComponent(state.detailId)}` : ''
  history.replaceState(null, '', url)
}

function updateProjectOptions(projects) {
  const select = $('#filter-project')
  const selected = state.filters.project
  const values = (projects || []).map((item) => item.project_key).filter(Boolean)
  const hash = values.join('|')
  if (hash === state.projectsHash) return
  state.projectsHash = hash
  const keep = values.includes(selected) ? selected : ''
  select.replaceChildren(node('option', { attrs: { value: '' }, text: 'все' }))
  for (const value of values) select.append(node('option', { attrs: { value }, text: value }))
  if (selected && !values.includes(selected)) select.append(node('option', { attrs: { value: selected }, text: selected }))
  select.value = keep || selected
}

function renderHistory(data) {
  state.total = data.total || 0
  updateProjectOptions(data.projects)
  const wrap = $('#history-body')
  const scrollLeft = wrap.scrollLeft
  wrap.replaceChildren()
  $('#history-total').textContent = `${state.total} заданий`
  if (!data.items?.length) {
    wrap.append(empty('По выбранным фильтрам заданий нет.'))
  } else {
    const table = node('table')
    const thead = node('thead')
    const headRow = node('tr')
    for (const label of ['Статус', 'Проект', 'Режим', 'Attempt', 'Начато', 'Длительность', 'Exit', 'Prompt', '']) headRow.append(node('th', { text: label }))
    thead.append(headRow)
    const tbody = node('tbody')
    for (const item of data.items) {
      const row = node('tr', { class: item.needs_review ? 'needs-review-row' : '' })
      row.append(
        node('td', {}, statusPill(item.status)),
        node('td', { text: item.project_key || '—' }),
        node('td', {}, modeBadge(item.session_mode)),
        node('td', { class: 'num', text: String(item.attempt_count ?? 0) }),
        node('td', { class: 'nowrap', text: formatDate(item.started_at || item.created_at) }),
        node('td', { class: 'nowrap', text: item.duration_ms != null ? formatDurationMs(item.duration_ms) : formatSeconds(item.elapsed_sec) }),
        node('td', { class: 'num', text: item.exit_code == null ? '—' : String(item.exit_code) }),
        node('td', { class: 'prompt-cell' }, node('div', { class: 'prompt-preview', text: item.prompt || item.final_result || '—' }), item.has_result ? node('span', { class: 'muted small', text: ' · есть результат' }) : null),
        node('td', {}, node('button', { class: 'link-button', text: 'Детали', attrs: { type: 'button' }, on: { click: () => openTask(item.id) } })),
      )
      tbody.append(row)
    }
    table.append(thead, tbody)
    wrap.append(table)
  }
  wrap.scrollLeft = scrollLeft
  const start = state.total === 0 ? 0 : data.offset + 1
  const end = Math.min(data.offset + data.limit, state.total)
  $('#page-info').textContent = state.total === 0 ? '0 заданий' : `${start}–${end} из ${state.total}`
  $('#page-prev').disabled = data.offset <= 0
  $('#page-next').disabled = data.offset + data.limit >= state.total
}

async function loadHistory({ quiet = false } = {}) {
  if (state.historyInFlight || state.authFailed) return
  state.historyInFlight = true
  try {
    const params = new URLSearchParams()
    params.set('limit', String(state.limit))
    params.set('offset', String(state.offset))
    if (state.filters.status && state.filters.status !== 'all') params.set('status', state.filters.status)
    if (state.filters.project) params.set('project', state.filters.project)
    if (state.filters.q) params.set('q', state.filters.q)
    const data = await fetchJson(`api/tasks?${params.toString()}`)
    const hash = JSON.stringify({ total: data.total, items: data.items, projects: data.projects })
    if (quiet && hash === state.historyHash) return
    state.historyHash = hash
    renderHistory(data)
    setError('')
  } catch (error) {
    handleError(error, { quiet })
  } finally {
    state.historyInFlight = false
  }
}

function applyFilters() {
  state.filters = currentFilters()
  state.offset = 0
  syncUrl()
  loadHistory()
}

// ── Детали задания ──────────────────────────────────────────────────────────
function renderEventList(events) {
  if (!events?.length) return empty('Событий нет.')
  const list = node('ol', { class: 'timeline' })
  for (const event of events.slice(0, 80)) list.append(eventItem(event))
  return list
}

function renderDetail(data) {
  const body = $('#detail-body')
  const openDetails = captureOpenDetails(body)
  body.replaceChildren()
  const task = data.task || {}
  $('#detail-title').textContent = `Детали задания · ${task.project_key || 'без проекта'}`
  const line = node('div', { class: 'rowline' })
  line.append(statusPill(task.status), node('h3', { text: task.project_key || 'без проекта' }), node('span', { class: 'id mono', text: task.id }))
  body.append(line)
  if (task.needs_review) body.append(node('div', { class: 'alert needs-review', text: 'needs_review: результат неизвестен, автоматический повтор запрещён.' }))
  if (task.error) body.append(node('div', { class: 'alert', text: task.error }))

  const grid = node('div', { class: 'grid detail-grid' })
  grid.append(
    field('Статус', statusPill(task.status)),
    field('Режим', modeBadge(task.session_mode)),
    field('Проект', task.project_key || '—'),
    field('Каталог', task.project_dir || '—', { mono: true }),
    field('Attempt', String(task.attempt_count ?? 0)),
    field('Приоритет', task.priority == null ? '—' : String(task.priority)),
    field('Timeout', task.timeout_sec == null ? '—' : `${task.timeout_sec} с`),
    field('Создано', formatDate(task.created_at), { mono: true }),
    field('Начато', formatDate(task.started_at), { mono: true }),
    field('Завершено', formatDate(task.finished_at), { mono: true }),
    field('Длительность', task.duration_ms != null ? formatDurationMs(task.duration_ms) : formatSeconds(task.elapsed_sec)),
    field('Exit code', task.exit_code == null ? '—' : String(task.exit_code), { className: task.exit_code && task.exit_code !== 0 ? 'error-text' : '' }),
    field('Session ID', code(task.session_id), { mono: true }),
    field('Thread ID', code(task.thread_id), { mono: true }),
    field('Resume session', code(task.resume_session_id), { mono: true }),
    field('Task heartbeat', task.task_heartbeat_age_sec == null ? '—' : `${formatAge(task.task_heartbeat_age_sec)} назад`),
  )
  const elapsed = grid.querySelector('.field-cell:nth-child(11) .value')
  if (elapsed && task.status === 'running') {
    elapsed.id = 'detail-elapsed'
    elapsed.textContent = formatSeconds(task.elapsed_sec)
  }
  body.append(grid)
  body.append(promptDetails(task.prompt, task.prompt_truncated))

  if (data.results?.length) {
    for (const result of data.results) {
      const block = node('div', { class: 'detail-section' })
      block.append(node('h3', { text: 'Результат прогона' }))
      const meta = node('div', { class: 'grid' })
      meta.append(
        field('success', result.success == null ? '—' : String(result.success)),
        field('Exit code', result.exit_code == null ? '—' : String(result.exit_code)),
        field('Длительность', formatDurationMs(result.duration_ms)),
        field('Session ID', code(result.session_id), { mono: true }),
        field('Записан', formatDate(result.created_at), { mono: true }),
        field('Размер', result.result_length == null ? '—' : `${result.result_length} симв.`),
      )
      block.append(meta)
      if (result.final_result) {
        block.append(markdownBlock(result.final_result))
        if (result.result_truncated) block.append(node('p', { class: 'muted small', text: 'Результат показан не полностью: превышен лимит отображения.' }))
      } else {
        block.append(empty('final_result отсутствует.'))
      }
      if (result.error_details) block.append(node('div', { class: 'alert', text: result.error_details }))
      body.append(block)
    }
  } else if (task.status === 'running') {
    body.append(section('Результат', node('div', { class: 'alert info', text: 'Задание ещё выполняется. Итог появится после завершения.' })))
  } else {
    body.append(section('Результат', empty('Результат не записан.')))
  }

  const dbEvents = data.events?.db || []
  body.append(section('События agent_bridge', renderEventList(dbEvents)))
  const session = data.events?.session || {}
  const sessionBlock = node('div')
  sessionBlock.append(node('p', { class: 'muted small', text: session.available ? `Источник: ${session.file || 'DSH session JSONL'}. Содержимое команд и вывода не показывается.` : (session.reason || 'Журнал DSH недоступен.') }))
  if (session.available) sessionBlock.append(renderEventList(session.items || []))
  body.append(section('Фактические события DSH', sessionBlock))

  if (data.locks?.length) {
    const table = node('table')
    const thead = node('thead')
    const headRow = node('tr')
    for (const label of ['lock_key', 'project', 'branch', 'target', 'acquired', 'expires']) headRow.append(node('th', { text: label }))
    thead.append(headRow)
    const tbody = node('tbody')
    for (const lock of data.locks) {
      const row = node('tr')
      row.append(
        node('td', { class: 'mono', text: lock.lock_key || '—' }),
        node('td', { text: lock.project_key || '—' }),
        node('td', { text: lock.branch || '—' }),
        node('td', { text: lock.production_target || '—' }),
        node('td', { class: 'nowrap', text: formatDate(lock.acquired_at) }),
        node('td', { class: 'nowrap', text: formatDate(lock.expires_at) }),
      )
      tbody.append(row)
    }
    table.append(thead, tbody)
    body.append(section('Блокировки', node('div', { class: 'table-wrap' }, table)))
  }
  body.append(node('p', { class: 'muted small', text: 'Только чтение: действия над заданием недоступны.' }))
  restoreOpenDetails(body, openDetails)
}

async function openTask(id, { scroll = true } = {}) {
  if (!id) return
  state.detailId = id
  const card = $('#detail-card')
  card.hidden = false
  $('#detail-body').replaceChildren(node('p', { class: 'muted', text: 'Загрузка деталей…' }))
  syncUrl()
  try {
    const data = await fetchJson(`api/tasks/${encodeURIComponent(id)}`)
    renderDetail(data)
    if (scroll) card.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' })
  } catch (error) {
    handleError(error)
    $('#detail-body').replaceChildren(node('div', { class: 'alert', text: `Не удалось загрузить задание: ${error?.message || 'ошибка'}` }))
  }
}

function closeDetail() {
  state.detailId = null
  $('#detail-card').hidden = true
  syncUrl()
}

// ── Тикеры ──────────────────────────────────────────────────────────────────
const VOLATILE_KEYS = new Set(['generated_at', 'server_time', 'heartbeat_age_sec', 'elapsed_sec', 'task_heartbeat_age_sec', 'uptime_sec'])
function stableStatusKey(data) {
  return JSON.stringify(data, (key, value) => (VOLATILE_KEYS.has(key) ? undefined : value))
}

async function refreshStatus() {
  if (state.statusInFlight || state.authFailed || document.hidden) return
  state.statusInFlight = true
  try {
    const data = await fetchJson('api/status')
    const serverTime = new Date(data.server_time).getTime()
    state.serverOffsetMs = Number.isFinite(serverTime) ? serverTime - Date.now() : 0
    state.status = data
    state.lastStatusAt = Date.now()
    const key = stableStatusKey(data)
    if (key !== state.statusHash) {
      state.statusHash = key
      renderStatus(data)
    } else {
      // Меняются только возраст heartbeat и счётчик elapsed — не перерисовываем
      // prompt/final_result и не сбрасываем открытые <details>.
      renderAgent(data)
      setConnection(data.agent?.connection || 'unknown', data.agent?.heartbeat_age_sec, data.agent?.note)
      $('#last-update').textContent = `обновлено ${formatTime(data.generated_at || data.server_time)}`
      setError('')
    }
  } catch (error) {
    handleError(error)
  } finally {
    state.statusInFlight = false
  }
}

async function refreshDetail() {
  if (!state.detailId || document.hidden || state.detailInFlight) return
  state.detailInFlight = true
  try {
    const data = await fetchJson(`api/tasks/${encodeURIComponent(state.detailId)}`)
    renderDetail(data)
  } catch (error) {
    if (error?.status === 404) closeDetail()
    else handleError(error, { quiet: true })
  } finally {
    state.detailInFlight = false
  }
}

function tickElapsed() {
  const current = state.status?.current
  if (!current || current.status !== 'running' || !current.started_at) return
  const started = new Date(current.started_at).getTime()
  if (!Number.isFinite(started)) return
  const seconds = Math.max(0, (Date.now() + state.serverOffsetMs - started) / 1000)
  for (const id of ['current-elapsed', 'detail-elapsed']) {
    const element = document.getElementById(id)
    if (element) element.textContent = formatSeconds(seconds)
  }
}

// ── Инициализация ───────────────────────────────────────────────────────────
function initFromUrl() {
  const params = new URLSearchParams(location.search)
  state.filters.status = params.get('status') || 'all'
  state.filters.project = params.get('project') || ''
  state.filters.q = params.get('q') || ''
  const offset = Number(params.get('offset') || 0)
  state.offset = Number.isInteger(offset) && offset >= 0 ? offset : 0
  $('#filter-status').value = state.filters.status
  $('#filter-q').value = state.filters.q
  const hash = new URLSearchParams(location.hash.replace(/^#/, ''))
  const taskId = hash.get('task')
  if (taskId) openTask(taskId, { scroll: false })
}

function bind() {
  $('#filter-status').addEventListener('change', applyFilters)
  $('#filter-project').addEventListener('change', applyFilters)
  $('#filter-q').addEventListener('input', () => {
    clearTimeout(state.qTimer)
    state.qTimer = setTimeout(applyFilters, 350)
  })
  $('#filter-reset').addEventListener('click', () => {
    $('#filter-status').value = 'all'
    $('#filter-project').value = ''
    $('#filter-q').value = ''
    applyFilters()
  })
  $('#filters').addEventListener('submit', (event) => event.preventDefault())
  $('#page-prev').addEventListener('click', () => {
    state.offset = Math.max(0, state.offset - state.limit)
    syncUrl()
    loadHistory()
  })
  $('#page-next').addEventListener('click', () => {
    if (state.offset + state.limit < state.total) {
      state.offset += state.limit
      syncUrl()
      loadHistory()
    }
  })
  $('#detail-close').addEventListener('click', closeDetail)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      refreshStatus()
      loadHistory({ quiet: true })
      refreshDetail()
    }
  })
  window.addEventListener('online', () => { state.authFailed = false; refreshStatus() })
}

function startTimers() {
  if (state.authFailed) return
  clearInterval(state.statusTimer)
  clearInterval(state.historyTimer)
  clearInterval(state.detailTimer)
  clearInterval(state.tickTimer)
  state.statusTimer = setInterval(refreshStatus, 2000)
  state.historyTimer = setInterval(() => {
    if (document.hidden) return
    const active = document.activeElement
    if (active && ['INPUT', 'SELECT', 'TEXTAREA'].includes(active.tagName)) return
    loadHistory({ quiet: true })
  }, 15000)
  state.detailTimer = setInterval(refreshDetail, 5000)
  state.tickTimer = setInterval(tickElapsed, 1000)
}

function boot() {
  initFromUrl()
  bind()
  refreshStatus()
  loadHistory()
  startTimers()
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot)
else boot()
