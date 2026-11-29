import test from 'node:test'
import assert from 'node:assert/strict'
import { createApp } from '../src/app.mjs'
import { createAutomation } from '../src/automation.mjs'

test('automation binding requires admin; private poll survives page closure without administrator cookies', async t => {
  let state
  let adminChecks = 0
  const origin = 'https://fixture.example'
  const settings = { enabled: true, authorizationConcurrency: 2, inactivityTimeoutSeconds: 30 }
  const vault = {
    getAutomation: async () => structuredClone(state),
    setAutomation: async value => { state = structuredClone(value) },
    get: async () => null,
  }
  const automation = await createAutomation({ vault, run: async () => {} })
  const app = await createApp({ origin, automation, vault, run: async () => {}, upstream: async path => {
    assert.equal(path, '/api/auth/status')
    adminChecks++
    return { authenticated: true, session: { role: 'admin' } }
  } })
  t.after(() => app.close())
  const url = '/api/admin/twofa/automation/bind'
  const denied = await app.inject({ method: 'POST', url, payload: { settings } })
  assert.equal(denied.statusCode, 403)
  const headers = { origin, cookie: 'cpr_session=fixture-admin', 'x-cpr-twofa': '1' }
  const token = 'a'.repeat(64)
  const bind = await app.inject({ method: 'POST', url, headers, payload: { token, settings } })
  assert.equal(bind.statusCode, 200)
  const issuedToken = bind.json().data.token
  assert.equal(typeof issuedToken, 'string')
  const status = await app.inject({ url: '/api/admin/twofa/automation', headers })
  assert.deepEqual(status.json().data.settings, settings)
  assert.equal(status.body.includes(issuedToken), false)
  const previousChecks = adminChecks
  const poll = await app.inject({ method: 'POST', url: '/internal/twofa/automation/poll', headers: { authorization: `Bearer ${issuedToken}` }, payload: {} })
  assert.equal(poll.statusCode, 200)
  assert.equal(adminChecks, previousChecks)
  assert.equal(poll.body.includes(issuedToken), false)
  const invalid = await app.inject({ method: 'POST', url: '/internal/twofa/automation/poll', payload: {} })
  assert.equal(invalid.statusCode, 401)
  const wrongScope = await app.inject({ url: '/api/admin/twofa/accounts', headers: { authorization: `Bearer ${issuedToken}` } })
  assert.equal(wrongScope.statusCode, 403)
})
