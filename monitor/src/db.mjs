import pg from 'pg'

export const TASK_STATUSES = ['queued', 'running', 'completed', 'failed', 'timed_out', 'cancelled', 'needs_review']
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value)
}

export class StoreError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

const CURRENT_SQL = `
select
  t.id, t.agent_id, t.project_key, t.project_dir, t.prompt, t.priority, t.status,
  t.thread_id, t.session_mode, t.resume_session_id, t.timeout_sec,
  t.attempt_count, t.created_at, t.started_at, t.finished_at, t.heartbeat_at,
  t.error_message,
  r.id as result_id, r.success, r.final_result, r.session_id as result_session_id,
  r.exit_code, r.duration_ms, r.error_details, r.created_at as result_created_at,
  extract(epoch from (coalesce(t.finished_at, now()) - coalesce(t.started_at, t.created_at))) as elapsed_sec,
  extract(epoch from (now() - t.heartbeat_at)) as task_heartbeat_age_sec,
  now() as db_now
from agent_bridge.tasks t
left join lateral (
  select r.* from agent_bridge.results r
  where r.task_id = t.id
  order by r.created_at desc
  limit 1
) r on true
where t.agent_id = $1
order by
  case when t.status = 'running' then 0 else 1 end,
  coalesce(t.started_at, t.created_at) desc
limit 1`

const HISTORY_SELECT = `
select
  t.id, t.project_key, t.project_dir, t.priority, t.status, t.session_mode,
  t.thread_id, t.resume_session_id, t.attempt_count, t.created_at, t.started_at,
  t.finished_at, t.heartbeat_at, t.error_message,
  r.id as result_id, r.success, r.exit_code, r.duration_ms, r.session_id as result_session_id,
  r.error_details,
  length(r.final_result) as final_result_length,
  left(coalesce(r.final_result, ''), 400) as final_result_excerpt,
  (r.id is not null) as has_result,
  extract(epoch from (coalesce(t.finished_at, now()) - coalesce(t.started_at, t.created_at))) as elapsed_sec
from agent_bridge.tasks t
left join lateral (
  select r.* from agent_bridge.results r
  where r.task_id = t.id
  order by r.created_at desc
  limit 1
) r on true`

export function historyFilters(agentId, { status, project, q }) {
  const where = ['t.agent_id = $1']
  const values = [agentId]
  if (status) {
    values.push(status)
    where.push(`t.status = $${values.length}`)
  }
  if (project) {
    values.push(project)
    where.push(`t.project_key = $${values.length}`)
  }
  const query = String(q || '').trim()
  if (query) {
    values.push(query)
    const n = values.length
    where.push(`(t.id::text = $${n} or strpos(lower(t.prompt), lower($${n})) > 0 or strpos(lower(t.project_key), lower($${n})) > 0)`)
  }
  return { where: where.join(' and '), values }
}

export function createPgStore(config, { logger = console } = {}) {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.dbPoolMax,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    query_timeout: config.dbStatementTimeoutMs,
    statement_timeout: config.dbStatementTimeoutMs,
    application_name: 'dsh-bridge-monitor',
    ssl: config.dbSsl,
  })

  pool.on('error', (error) => {
    logger.error?.('[db] idle client error:', error.code || error.message)
  })

  async function query(text, values = []) {
    try {
      const result = await pool.query({ text, values })
      return result.rows
    } catch (error) {
      logger.error?.(`[db] query failed: ${error.code || ''} ${String(error.message || '').slice(0, 300)}`)
      throw new StoreError('database_unavailable', 'база данных временно недоступна')
    }
  }

  async function health() {
    const rows = await query('select 1 as ok, now() as db_now')
    return { ok: rows[0]?.ok === 1, dbNow: rows[0]?.db_now ?? null }
  }

  async function getAgent(agentId) {
    const rows = await query(
      `select agent_id, name, agent_type, hostname, enabled, status, last_heartbeat_at,
              extract(epoch from (now() - last_heartbeat_at)) as heartbeat_age_sec,
              now() as db_now
         from agent_bridge.agents
        where agent_id = $1`,
      [agentId],
    )
    return rows[0] || null
  }

  async function getCounts(agentId) {
    const rows = await query(
      `select
         count(*) filter (where status = 'queued')::int as queued,
         count(*) filter (where status = 'running')::int as running,
         count(*) filter (where status = 'completed')::int as completed,
         count(*) filter (where status = 'failed')::int as failed,
         count(*) filter (where status = 'timed_out')::int as timed_out,
         count(*) filter (where status = 'cancelled')::int as cancelled,
         count(*) filter (where status = 'needs_review')::int as needs_review,
         count(*)::int as total
       from agent_bridge.tasks
       where agent_id = $1`,
      [agentId],
    )
    return rows[0] || { queued: 0, running: 0, completed: 0, failed: 0, timed_out: 0, cancelled: 0, needs_review: 0, total: 0 }
  }

  async function getQueue(agentId, limit) {
    return query(
      `select id, project_key, project_dir, priority, session_mode, attempt_count, created_at,
              left(prompt, 280) as prompt_excerpt, length(prompt) as prompt_length
         from agent_bridge.tasks
        where agent_id = $1 and status = 'queued'
        order by priority asc, created_at asc
        limit $2`,
      [agentId, limit],
    )
  }

  async function getCurrent(agentId) {
    const rows = await query(CURRENT_SQL, [agentId])
    return rows[0] || null
  }

  async function getHistory(agentId, filters, limit, offset) {
    const { where, values } = historyFilters(agentId, filters)
    const countRows = await query(
      `select count(*)::int as total from agent_bridge.tasks t where ${where}`,
      values,
    )
    const rows = await query(
      `${HISTORY_SELECT}
        where ${where}
        order by coalesce(t.finished_at, t.started_at, t.created_at) desc
        limit $${values.length + 1} offset $${values.length + 2}`,
      [...values, limit, offset],
    )
    return { rows, total: countRows[0]?.total ?? 0 }
  }

  async function getProjects(agentId) {
    return query(
      `select project_key, count(*)::int as total,
              max(coalesce(finished_at, started_at, created_at)) as last_at
         from agent_bridge.tasks
        where agent_id = $1
        group by project_key
        order by last_at desc
        limit 60`,
      [agentId],
    )
  }

  async function getTask(agentId, taskId) {
    const rows = await query(
      `select t.*, now() as db_now,
              extract(epoch from (coalesce(t.finished_at, now()) - coalesce(t.started_at, t.created_at))) as elapsed_sec,
              extract(epoch from (now() - t.heartbeat_at)) as task_heartbeat_age_sec
         from agent_bridge.tasks t
        where t.id = $1 and t.agent_id = $2`,
      [taskId, agentId],
    )
    if (!rows[0]) return null
    const task = rows[0]
    const [results, events, locks] = await Promise.all([
      query(
        `select id, success, final_result, session_id, exit_code, duration_ms, error_details, metadata, created_at
           from agent_bridge.results
          where task_id = $1
          order by created_at desc`,
        [taskId],
      ),
      query(
        `select id, event_type, message, metadata, created_at
           from agent_bridge.agent_events
          where task_id = $1
          order by created_at asc, id asc
          limit 200`,
        [taskId],
      ),
      query(
        `select lock_key, project_key, project_dir, branch, production_target, agent_id, task_id,
                acquired_at, expires_at, released_at
           from agent_bridge.project_locks
          where task_id = $1 and released_at is null`,
        [taskId],
      ),
    ])
    return { task, results, events, locks }
  }

  async function getTaskEvents(taskId, limit = 40) {
    return query(
      `select id, event_type, message, metadata, created_at
         from agent_bridge.agent_events
        where task_id = $1
        order by created_at desc, id desc
        limit $2`,
      [taskId, limit],
    )
  }

  async function close() {
    await pool.end()
  }

  return {
    kind: 'postgres',
    health,
    getAgent,
    getCounts,
    getQueue,
    getCurrent,
    getHistory,
    getProjects,
    getTask,
    getTaskEvents,
    close,
  }
}
