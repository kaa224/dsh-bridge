import test from 'node:test'
import assert from 'node:assert/strict'
import { connectionState, serializeAgent, serializeHistoryRow, serializeTask, buildStatusPayload } from '../src/serialize.mjs'
import { createRedactor } from '../src/redact.mjs'

const config = {
  agentId: 'dsh', heartbeatStaleSec: 45, heartbeatOfflineSec: 120, runningGraceSec: 300,
  maxPromptChars: 20000, maxResultChars: 200000, demo: false,
  version: '1.0.0', buildSha: 'abc123',
}
const { redact } = createRedactor(['super-secret'])
const now = new Date()

test('connectionState thresholds', () => {
  assert.equal(connectionState(0, 45, 120), 'online')
  assert.equal(connectionState(45, 45, 120), 'online')
  assert.equal(connectionState(46, 45, 120), 'stale')
  assert.equal(connectionState(121, 45, 120), 'offline')
  assert.equal(connectionState(null, 45, 120), 'unknown')
})

test('busy agent with stale heartbeat stays stale within timeout+grace', () => {
  const agent = { agent_id: 'dsh', name: 'DSH', agent_type: 'dsh', enabled: true, status: 'busy', last_heartbeat_at: now, heartbeat_age_sec: 300, db_now: now }
  const current = { id: 't1', status: 'running', started_at: now, elapsed_sec: 60, timeout_sec: 900 }
  const view = serializeAgent(agent, current, config)
  assert.equal(view.busy, true)
  assert.equal(view.connection, 'stale')
  assert.match(view.note, /синхронно ждёт/)
})

test('busy agent beyond timeout+grace becomes offline', () => {
  const agent = { agent_id: 'dsh', name: 'DSH', enabled: true, status: 'busy', heartbeat_age_sec: 3000, db_now: now }
  const current = { id: 't1', status: 'running', started_at: now, elapsed_sec: 2000, timeout_sec: 900 }
  const view = serializeAgent(agent, current, config)
  assert.equal(view.connection, 'offline')
  assert.match(view.note, /зависло/)
})

test('idle heartbeat states and unknown agent', () => {
  const idle = { agent_id: 'dsh', name: 'DSH', enabled: true, heartbeat_age_sec: 50 }
  assert.equal(serializeAgent(idle, null, config).connection, 'stale')
  assert.equal(serializeAgent({ ...idle, heartbeat_age_sec: 130 }, null, config).connection, 'offline')
  assert.equal(serializeAgent(null, null, config).known, false)
})

test('task serialization includes required fields and redacts', () => {
  const task = {
    id: '00000001-0000-4000-8000-000000000001', project_key: 'p', project_dir: '/work/p',
    status: 'needs_review', session_mode: 'resume', thread_id: 'thread', resume_session_id: 'session-old',
    attempt_count: 2, created_at: now, started_at: now, finished_at: now, heartbeat_at: now,
    timeout_sec: 900, elapsed_sec: 42, exit_code: 1, duration_ms: 42000, success: false,
    error_message: 'boom super-secret', prompt: 'do it', final_result: '## result', has_result: true,
    result_session_id: 'session-new', result_length: 10,
  }
  const view = serializeTask(task, config, redact, { includeResult: true })
  assert.equal(view.status, 'needs_review')
  assert.equal(view.needs_review, true)
  assert.equal(view.terminal, true)
  assert.equal(view.session_mode, 'resume')
  assert.equal(view.session_id, 'session-new')
  assert.equal(view.exit_code, 1)
  assert.equal(view.duration_ms, 42000)
  assert.equal(view.attempt_count, 2)
  assert.match(view.error, /\[redacted\]/)
  assert.equal(view.final_result, '## result')
})

test('history row limits prompt and result excerpt', () => {
  const task = {
    id: '00000001-0000-4000-8000-000000000001', project_key: 'p', status: 'completed',
    prompt: 'word '.repeat(1000), final_result_excerpt: 'word '.repeat(300), final_result_length: 5000,
    has_result: true, elapsed_sec: 10, duration_ms: 10000, exit_code: 0, attempt_count: 1,
  }
  const view = serializeHistoryRow(task, config, redact)
  assert.ok(view.prompt.length <= 401)
  assert.equal(view.prompt_truncated, true)
  assert.ok(view.final_result.length <= 401)
  assert.equal(view.has_result, true)
})

test('status payload flags unavailable running session', () => {
  const payload = buildStatusPayload({
    agent: { agent_id: 'dsh', name: 'DSH', enabled: true, heartbeat_age_sec: 10 },
    current: { id: 't', status: 'running', started_at: now, elapsed_sec: 5, timeout_sec: 900, prompt: 'x' },
    queue: [], counts: { queued: 0 }, dbEvents: [],
    sessionEvents: { available: false, reason: 'session_id ещё не подтверждён' },
    config, redact, dbNow: now,
  })
  assert.equal(payload.current.status, 'running')
  assert.ok(payload.limitations.some((item) => /session_id/.test(item)))
  assert.equal(payload.read_only, undefined) // добавляется на уровне server
})
