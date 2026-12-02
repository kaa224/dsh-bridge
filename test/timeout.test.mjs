import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_TIMEOUT_MS, createTimeoutGuard, parseTimeoutMs } from '../timeout.mjs'

test('default is no duration limit', () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 0)
  assert.equal(parseTimeoutMs(undefined), 0)
  assert.equal(parseTimeoutMs(''), 0)
  assert.equal(parseTimeoutMs('0'), 0)
})

test('explicit duration is honored and validated', () => {
  assert.equal(parseTimeoutMs('900000'), 900000)
  assert.equal(parseTimeoutMs('1.9'), 1)
  assert.throws(() => parseTimeoutMs('-1'), /TIMEOUT_MS/)
  assert.throws(() => parseTimeoutMs('nope'), /TIMEOUT_MS/)
})

test('zero timeout creates no timer and never kills', async () => {
  let killed = 0
  const guard = createTimeoutGuard({ timeoutMs: 0, kill: () => { killed++ } })
  assert.equal(guard.active, false)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(guard.timedOut, false)
  assert.equal(killed, 0)
})

test('explicit timeout sends SIGTERM then SIGKILL after grace', async () => {
  const signals = []
  const guard = createTimeoutGuard({ timeoutMs: 10, graceMs: 15, kill: (signal) => signals.push(signal) })
  assert.equal(guard.active, true)
  await new Promise((resolve) => setTimeout(resolve, 12))
  assert.equal(guard.timedOut, true)
  assert.deepEqual(signals, ['SIGTERM'])
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'])
  guard.disarm()
})
