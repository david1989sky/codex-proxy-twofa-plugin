import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createApp } from '../src/app.mjs'

const origin = 'https://fixture.example'
const headers = { origin, cookie: 'cpr_session=admin', 'x-cpr-twofa': '1' }
const prefix = '/api/admin/twofa'
const account = { id: 'fixture-account', provider: 'openai', authenticationKind: 'oauth', email: 'fixture@example.com' }
const credentials = { email: account.email, password: 'fixture-password', totpSecret: 'JBSWY3DPEHPK3PXP' }

async function setup(t, { exportedId = account.id, exportedEmail = account.email, saved = true } = {}) {
  const calls = []
  const upstream = async (path) => {
    calls.push(path)
    if (path === '/api/auth/status') return { authenticated: true, session: { role: 'admin' } }
    if (path.startsWith('/api/admin/accounts/detail?')) return { account }
    if (path.startsWith('/api/admin/accounts/export?')) return { documents: [{ provider: 'openai', document: { accounts: [{ id: exportedId, email: exportedEmail, refreshToken: 'fixture-refresh-token' }] } }] }
    if (path === '/api/admin/accounts?page=1&pageSize=100') return { items: [account], page: { totalPages: 1 } }
    if (path.includes('/account-groups/options?page=1')) return { items: [{ id: 'group-1', name: 'First', color: '#008000', enabled: true, privateField: 'private' }], page: { totalPages: 2 } }
    if (path.includes('/account-groups/options?page=2')) return { items: [{ id: 'group-2', name: 'Second', color: '#0070c0', enabled: true }], page: { totalPages: 2 } }
    throw new Error('unexpected upstream request')
  }
  const app = await createApp({ origin, upstream, run: async () => ({}), vault: { get: async () => saved ? { credentials: { ...credentials } } : null } })
  t.after(() => app.close())
  return { app, calls }
}

test('credential inspection is explicit, authorized and exports only the selected account', async t => {
  const { app, calls } = await setup(t)
  const metadata = await app.inject({ url: `${prefix}/accounts/${account.id}`, headers })
  assert.equal(metadata.statusCode, 200)
  assert.equal(metadata.body.includes(credentials.password), false)
  assert.equal(calls.some(path => path.includes('/export?')), false)
  const denied = await app.inject({ url: `${prefix}/accounts/${account.id}/credentials/view` })
  assert.equal(denied.statusCode, 403)
  const response = await app.inject({ url: `${prefix}/accounts/${account.id}/credentials/view`, headers })
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  const result = response.json().data
  assert.equal(result.email, account.email)
  assert.equal(result.password, credentials.password)
  assert.equal(result.totpSecret, credentials.totpSecret)
  assert.match(result.totpCode, /^\d{6}$/)
  assert.ok(result.totpExpiresAt > Date.now() && result.totpExpiresAt <= Date.now() + 30000)
  assert.equal(result.refreshToken, 'fixture-refresh-token')
  assert.equal(result.fullCredentials, `${account.email}----${credentials.password}----${credentials.totpSecret}`)
  const exports = calls.filter(path => path.includes('/export?'))
  assert.equal(exports.length, 1)
  const query = new URL(exports[0], origin).searchParams
  assert.equal(query.get('accountIds'), account.id)
  assert.equal(query.get('confirm'), 'export_sensitive_accounts')
})

test('credential inspection rejects mismatched exported identity without exposing tokens', async t => {
  for (const options of [{ exportedId: 'other-account' }, { exportedEmail: 'other@example.com' }, { saved: false }]) {
    const { app } = await setup(t, options)
    const response = await app.inject({ url: `${prefix}/accounts/${account.id}/credentials/view`, headers })
    assert.ok(response.statusCode >= 400)
    assert.equal(response.body.includes(credentials.password), false)
    assert.equal(response.body.includes('fixture-refresh-token'), false)
  }
})

test('group options paginate and whitelist fields for import selection', async t => {
  const { app } = await setup(t)
  const response = await app.inject({ url: `${prefix}/groups`, headers })
  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.json().data.items.map(item => item.id), ['group-1', 'group-2'])
  assert.equal(response.body.includes('privateField'), false)
})

test('task options and selected groups reach the scheduler without changing account concurrency', async t => {
  let received
  const app = await createApp({ origin, upstream: async () => ({ authenticated: true, session: { role: 'admin' } }), run: async input => { received = input; return { accountId: 'created' } } })
  t.after(() => app.close())
  const response = await app.inject({ method: 'POST', url: `${prefix}/tasks`, headers, payload: {
    text: `${credentials.email}----${credentials.password}----${credentials.totpSecret}`, submissionId: 'options',
    authorizationConcurrency: 3, inactivityTimeoutSeconds: 45,
    settings: { enabled: true, concurrencyLimit: null, weight: 1, groupIds: ['group-1'] },
  } })
  assert.equal(response.statusCode, 200)
  for (let i = 0; i < 30 && !received; i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.deepEqual(received.settings.groupIds, ['group-1'])
  assert.equal(received.settings.concurrencyLimit, null)
  assert.equal(response.json().data.authorizationConcurrency, 3)
  assert.equal(response.json().data.inactivityTimeoutSeconds, 45)
})
