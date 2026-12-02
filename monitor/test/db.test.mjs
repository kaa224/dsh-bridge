import test from 'node:test'
import assert from 'node:assert/strict'
import { historyFilters, isUuid, TASK_STATUSES } from '../src/db.mjs'

test('uuid validation', () => {
  assert.equal(isUuid('00000001-0000-4000-8000-000000000001'), true)
  assert.equal(isUuid('not-a-uuid'), false)
  assert.equal(isUuid('00000001-0000-4000-8000-000000000001; drop table x'), false)
})

test('history filters are parameterized, never interpolated', () => {
  const injection = "x' or 1=1 --"
  const { where, values } = historyFilters('dsh', { status: 'completed', project: 'p', q: injection })
  assert.deepEqual(values, ['dsh', 'completed', 'p', injection])
  assert.deepEqual([...new Set(where.match(/\$[0-9]+/g) || [])].sort(), ['$1', '$2', '$3', '$4'])
  assert.ok(!where.includes(injection))
  assert.ok(!where.includes('completed'))
})

test('task statuses are the supported set', () => {
  assert.deepEqual(TASK_STATUSES, ['queued', 'running', 'completed', 'failed', 'timed_out', 'cancelled', 'needs_review'])
})
