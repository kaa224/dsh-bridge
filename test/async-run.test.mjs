import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import net from 'node:net'
import { createRunStore, publicRun } from '../run-store.mjs'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-async-test-'))
}

test('run store: durable create, idempotency, finish, no prompt leak', () => {
  const dir = tempDir()
  try {
    const store = createRunStore({ dir })
    const first = store.create({ task: 'secret prompt', threadId: 't1', idempotencyKey: 'key-1' })
    assert.equal(first.deduplicated, false)
    assert.equal(first.run.status, 'queued')
    const second = store.create({ task: 'secret prompt', threadId: 't1', idempotencyKey: 'key-1' })
    assert.equal(second.deduplicated, true)
    assert.equal(second.run.run_id, first.run.run_id)

    store.update(first.run.run_id, { status: 'running', heartbeat_at: new Date().toISOString() })
    const done = store.finish(first.run.run_id, {
      status: 'completed', sessionId: 'session-x', text: 'OK', code: 0, killed: false, ms: 123,
      reason: { kind: 'completed' }, error: null, stderr: null,
    })
    assert.equal(done.status, 'completed')
    assert.equal(done.text, 'OK')
    assert.equal(done.session_id, 'session-x')

    const view = publicRun(done)
    assert.equal(view.task, undefined)
    assert.equal(view.idempotency_key, undefined)
    assert.equal(view.text, 'OK')
    assert.equal(readFileSync(join(dir, `${first.run.run_id}.json`), 'utf8').includes('secret prompt'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('run store: restart reconciliation is needs_review, never auto-retry', () => {
  const dir = tempDir()
  try {
    const store = createRunStore({ dir })
    const { run } = store.create({ task: 'x', threadId: 't1' })
    store.update(run.run_id, { status: 'running', started_at: new Date().toISOString() })
    assert.equal(store.markInterrupted(), 1)
    const after = store.get(run.run_id)
    assert.equal(after.status, 'needs_review')
    assert.match(after.error, /автоматический повтор запрещён/)
    assert.equal(store.markInterrupted(), 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

async function freePort() {
  return await new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port
      s.close(() => resolve(port))
    })
  })
}

async function waitFor(fn, timeoutMs = 5000, interval = 50) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await new Promise((r) => setTimeout(r, interval))
  }
  throw new Error('timeout waiting for condition')
}

test('async HTTP: short start, idempotency, poll result, sync compatibility', async () => {
  const dir = tempDir()
  const port = await freePort()
  const fake = join(dir, 'fake-dsh.mjs')
  writeFileSync(fake, `
let input = ''
process.stdin.on('data', (d) => { input += d })
process.stdin.on('end', () => {
  setTimeout(() => {
    console.log(JSON.stringify({ type: 'session', sessionId: 'session-async-test' }))
    console.log(JSON.stringify({ type: 'final', text: 'DONE:' + input, reason: { kind: 'completed' } }))
    process.exit(0)
  }, 120)
})
`)
  const child = spawn(process.execPath, ['bridge.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      BRIDGE_TOKEN: 'test-token',
      NODE_BIN: process.execPath,
      DSH_CLI: fake,
      RUNS_DIR: join(dir, 'runs'),
      SESSIONS_FILE: join(dir, 'sessions.json'),
      TIMEOUT_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (d) => { output += d })
  child.stderr.on('data', (d) => { output += d })
  const base = `http://127.0.0.1:${port}`
  const headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' }
  try {
    await waitFor(() => output.includes('bridge listening'))
    const start = await fetch(`${base}/runs`, {
      method: 'POST', headers: { ...headers, 'idempotency-key': 'test-key-1' },
      body: JSON.stringify({ threadId: 'thread-1', task: 'hello' }),
    })
    assert.equal(start.status, 202)
    const started = await start.json()
    assert.equal(started.status, 'queued')
    assert.match(started.run_id, /^[0-9a-f-]{36}$/)

    const duplicate = await fetch(`${base}/runs`, {
      method: 'POST', headers: { ...headers, 'idempotency-key': 'test-key-1' },
      body: JSON.stringify({ threadId: 'thread-1', task: 'hello' }),
    })
    assert.equal(duplicate.status, 202)
    const dup = await duplicate.json()
    assert.equal(dup.run_id, started.run_id)
    assert.equal(dup.deduplicated, true)

    const done = await waitFor(async () => {
      const r = await fetch(`${base}/runs/${started.run_id}`, { headers })
      const j = await r.json()
      return j.terminal ? j : null
    }, 8000)
    assert.equal(done.status, 'completed')
    assert.equal(done.text, 'DONE:hello')
    assert.equal(done.session_id, 'session-async-test')
    assert.equal(done.killed, false)

    const sync = await fetch(`${base}/hooks/sheet`, {
      method: 'POST', headers,
      body: JSON.stringify({ threadId: 'thread-2', task: 'sync' }),
    })
    assert.equal(sync.status, 200)
    const syncBody = await sync.json()
    assert.equal(syncBody.ok, true)
    assert.equal(syncBody.text, 'DONE:sync')
  } finally {
    child.kill('SIGTERM')
    await new Promise((r) => child.once('exit', r))
    rmSync(dir, { recursive: true, force: true })
  }
})
