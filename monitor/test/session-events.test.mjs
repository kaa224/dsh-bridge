import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { zstdCompressSync } from 'node:zlib'
import { createSessionEventReader, isSafeSessionId, mapSessionEvents } from '../src/session-events.mjs'
import { createRedactor } from '../src/redact.mjs'

const SECRET = 'super-secret-token-123'
const { redact } = createRedactor([SECRET])

const events = [
  { type: 'session', version: 4, id: 'session-test-1234', time: 1000 },
  { type: 'turn/start', seq: 1, time: 1100, data: { turn: 1 } },
  { type: 'tool/call', seq: 2, time: 1200, data: { turn: 1, step: 1, name: 'bash', arguments: JSON.stringify({ command: `echo ${SECRET} && curl -H "Authorization: Bearer abcdefghijklmnop" https://example.com` }) } },
  { type: 'tool/result', seq: 3, time: 1300, data: { turn: 1, step: 1, toolCallId: 'call_1', message: { role: 'tool', isError: false, content: [{ type: 'text', text: `${SECRET} output` }] } } },
  { type: 'assistant/message', seq: 4, time: 1400, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: `answer ${SECRET}` }] } } },
  { type: 'turn/end', seq: 5, time: 1500, data: { turn: 1, reason: { kind: 'completed' } } },
  { type: 'error', seq: 6, time: 1600, data: { message: 'password=hunter2 failed' } },
]

test('session id validation blocks traversal', () => {
  assert.equal(isSafeSessionId('session-11111111-1111-4111-8111-111111111111'), true)
  assert.equal(isSafeSessionId('../../etc/passwd'), false)
  assert.equal(isSafeSessionId('session/abc'), false)
  assert.equal(isSafeSessionId('..'), false)
  assert.equal(isSafeSessionId(''), false)
})

test('mapSessionEvents hides content and redacts secrets', () => {
  const mapped = mapSessionEvents(events, redact, 40)
  const json = JSON.stringify(mapped)
  assert.ok(!json.includes(SECRET), 'secret leaked')
  assert.ok(!json.includes('abcdefghijklmnop'), 'bearer leaked')
  assert.ok(!json.includes('hunter2'), 'password leaked')
  assert.ok(mapped.items.some((item) => item.action.includes('Вызов инструмента')))
  assert.ok(mapped.items.some((item) => item.action.includes('завершён')))
  assert.ok(mapped.items.some((item) => item.action.includes('Ошибка')))
  assert.ok(mapped.items.some((item) => item.detail?.includes('[redacted]')))
})

test('reads actual session JSONL.zstd and reports availability', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-test-'))
  try {
    const dir = join(home, 'sessions', '--work--', 'session-test-1234')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(events.map((event) => JSON.stringify(event)).join('\n') + '\n')))
    const config = { dshHome: home, sessionEvents: true, sessionEventLimit: 40 }
    const reader = createSessionEventReader(config, { redact })
    const result = await reader.read('session-test-1234')
    assert.equal(result.available, true)
    assert.equal(result.source, 'dsh_session')
    assert.ok(result.items.length >= 3)
    assert.ok(!JSON.stringify(result).includes(SECRET))
    assert.match(result.note, /live-стрим/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('missing session is unavailable, not fabricated', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-test-'))
  try {
    const reader = createSessionEventReader({ dshHome: home, sessionEvents: true, sessionEventLimit: 40 }, { redact })
    const result = await reader.read('session-does-not-exist')
    assert.equal(result.available, false)
    assert.match(result.reason, /не найден/)
    const disabled = createSessionEventReader({ dshHome: home, sessionEvents: false, sessionEventLimit: 40 }, { redact })
    assert.equal((await disabled.read('session-test-1234')).available, false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
