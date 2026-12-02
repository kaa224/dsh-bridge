import test from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig } from '../src/config.mjs'

const base = {
  MONITOR_AUTH_MODE: 'basic',
  MONITOR_AUTH_USER: 'monitor',
  MONITOR_AUTH_PASSWORD: 'a-very-long-password',
  MONITOR_DATA_SOURCE: 'demo',
  MONITOR_DEMO: '1',
}

test('valid demo config', () => {
  const config = loadConfig({ ...base })
  assert.equal(config.port, 8791)
  assert.equal(config.authMode, 'basic')
  assert.equal(config.demo, true)
  assert.equal(config.heartbeatStaleSec, 45)
  assert.equal(config.heartbeatOfflineSec, 120)
})

test('basic auth requires credentials', () => {
  assert.throws(() => loadConfig({ ...base, MONITOR_AUTH_USER: '' }), /MONITOR_AUTH_USER/)
  assert.throws(() => loadConfig({ ...base, MONITOR_AUTH_PASSWORD: '' }), /MONITOR_AUTH_PASSWORD/)
})

test('demo requires explicit opt-in', () => {
  assert.throws(() => loadConfig({ ...base, MONITOR_DEMO: '0' }), /MONITOR_DEMO/)
})

test('postgres requires DATABASE_URL', () => {
  assert.throws(() => loadConfig({ ...base, MONITOR_DATA_SOURCE: 'postgres', MONITOR_DEMO: '0' }), /DATABASE_URL/)
  const config = loadConfig({ ...base, MONITOR_DATA_SOURCE: 'postgres', MONITOR_DEMO: '0', DATABASE_URL: 'postgres://u:p@localhost/db' })
  assert.equal(config.demo, false)
  assert.deepEqual(config.dbSsl, { rejectUnauthorized: true })
})

test('proxy auth refuses non-loopback bind', () => {
  assert.throws(() => loadConfig({ ...base, MONITOR_AUTH_MODE: 'proxy', MONITOR_HOST: '0.0.0.0' }), /loopback/)
  const config = loadConfig({ ...base, MONITOR_AUTH_MODE: 'proxy' })
  assert.equal(config.host, '127.0.0.1')
})

test('none auth requires explicit insecure flag and loopback', () => {
  assert.throws(() => loadConfig({ ...base, MONITOR_AUTH_MODE: 'none' }), /MONITOR_ALLOW_INSECURE/)
  assert.throws(() => loadConfig({ ...base, MONITOR_AUTH_MODE: 'none', MONITOR_ALLOW_INSECURE: '1', MONITOR_HOST: '0.0.0.0' }), /loopback/)
  const config = loadConfig({ ...base, MONITOR_AUTH_MODE: 'none', MONITOR_ALLOW_INSECURE: '1' })
  assert.equal(config.authMode, 'none')
})

test('rejects bad numbers and unknown data source', () => {
  assert.throws(() => loadConfig({ ...base, MONITOR_PORT: 'x' }), /MONITOR_PORT/)
  assert.throws(() => loadConfig({ ...base, MONITOR_HISTORY_LIMIT: '0' }), /MONITOR_HISTORY_LIMIT/)
  assert.throws(() => loadConfig({ ...base, MONITOR_DATA_SOURCE: 'sqlite' }), /MONITOR_DATA_SOURCE/)
})
