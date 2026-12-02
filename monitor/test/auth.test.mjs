import test from 'node:test'
import assert from 'node:assert/strict'
import { createAuth, hashPassword, parseBasicAuth, verifyPassword } from '../src/auth.mjs'

function request(authorization, ip = '10.0.0.1') {
  return { socket: { remoteAddress: ip }, headers: authorization ? { authorization } : {} }
}
const basic = (user, password) => `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`

test('parseBasicAuth', () => {
  assert.deepEqual(parseBasicAuth(basic('u', 'p:q')), { user: 'u', password: 'p:q' })
  assert.equal(parseBasicAuth('Bearer x'), null)
  assert.equal(parseBasicAuth('Basic !!!'), null)
  assert.equal(parseBasicAuth('Basic ' + 'A'.repeat(9000)), null)
})

test('scrypt hash verifies and rejects wrong password', () => {
  const hash = hashPassword('correct horse battery staple')
  assert.match(hash, /^scrypt\$16384\$8\$1\$/)
  const config = { authScrypt: hash }
  assert.equal(verifyPassword('correct horse battery staple', config), true)
  assert.equal(verifyPassword('wrong', config), false)
})

test('basic auth 401/200 and header cache', () => {
  const config = {
    authMode: 'basic', authUser: 'monitor', authPassword: 'long-password-123', authScrypt: '', authSha256: '',
    authRealm: 'test', authPasswordHash: '',
  }
  const auth = createAuth(config)
  const miss = auth.check(request(null))
  assert.equal(miss.ok, false)
  assert.equal(miss.status, 401)
  const bad = auth.check(request(basic('monitor', 'wrong')))
  assert.equal(bad.ok, false)
  const ok = auth.check(request(basic('monitor', 'long-password-123')))
  assert.equal(ok.ok, true)
  assert.equal(auth.check(request(basic('monitor', 'long-password-123'))).ok, true)
})

test('basic auth rate limits repeated failures', () => {
  const config = {
    authMode: 'basic', authUser: 'monitor', authPassword: 'long-password-123', authScrypt: '', authSha256: '',
    authRealm: 'test',
  }
  const auth = createAuth(config)
  for (let index = 0; index < 20; index++) {
    assert.equal(auth.check(request(basic('monitor', `wrong-${index}`), '10.0.0.9')).ok, false)
  }
  const limited = auth.check(request(basic('monitor', 'long-password-123'), '10.0.0.9'))
  assert.equal(limited.ok, false)
  assert.equal(limited.status, 429)
})

test('proxy/none modes do not authenticate at app level', () => {
  assert.equal(createAuth({ authMode: 'proxy' }).check(request(null)).ok, true)
  assert.equal(createAuth({ authMode: 'none' }).check(request(null)).ok, true)
})
