import test from 'node:test'
import assert from 'node:assert/strict'
import { createRedactor } from '../src/redact.mjs'

test('redacts exact secret values', () => {
  const { redact } = createRedactor(['super-secret-value-123'])
  const output = redact('before super-secret-value-123 after')
  assert.equal(output, 'before [redacted] after')
})

test('redacts common credential formats', () => {
  const { redact } = createRedactor([])
  const input = [
    'key sk-abcdefghijklmnop',
    'Authorization: Bearer abcdefghijklmnop',
    'postgres://user:pass@db.example/x',
    'password=hunter2',
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345',
    '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----',
  ].join('\n')
  const output = redact(input, 10000)
  for (const secret of ['abcdefghijklmnop', 'user:pass', 'hunter2', 'eyJhbGciOiJIUzI1NiJ9', 'MIIE']) {
    assert.ok(!output.includes(secret), `leaked ${secret}: ${output}`)
  }
  assert.match(output, /\[redacted/)
})

test('truncates long output', () => {
  const { redact } = createRedactor([])
  const output = redact('word '.repeat(1000), 100)
  assert.equal(output.length, 101)
  assert.ok(output.endsWith('…'))
})
