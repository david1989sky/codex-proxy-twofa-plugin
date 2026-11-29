import test from 'node:test'
import assert from 'node:assert/strict'
import { createAutomation } from '../src/automation.mjs'

function fixture() {
  let state
  let now = 100000
  const records = new Map([['a', { credentials: { email: 'a@example.com', password: 'test-password', totpSecret: 'ABCDEFGHIJKLMNOP' } }]])
  const vault = { get: async id => structuredClone(records.get(id)), getAutomation: async () => structuredClone(state),
    setAutomation: async value => { state = structuredClone(value) } }
  return { vault, advance: value => { now += value }, clock: () => now, state: () => state, targetLocks: new Set() }
}

test('background OAuth runs without any administrator session and exposes no public secrets', async () => {
  const f = fixture()
  const automation = await createAutomation({ ...f, run: async input => {
    assert.equal(input.cookie, undefined)
    const flow = await input.upstream('/api/admin/accounts/oauth/start', undefined, {})
    const url = new URL(flow.authorizationUrl)
    assert.equal(url.origin, 'https://auth.openai.com')
    return input.upstream('/api/admin/accounts/oauth/complete', undefined, { flowId: flow.flowId,
      callbackUrl: `http://127.0.0.1:1455/auth/callback?state=${url.searchParams.get('state')}&code=private-code` })
  } })
  const { token } = await automation.bind({ settings: { enabled: true, authorizationConcurrency: 2, inactivityTimeoutSeconds: 30 } })
  assert.equal(typeof token, 'string')
  await automation.start({ accountId: 'a', revision: 1, email: 'a@example.com' })
  await automation.idle()
  assert.equal(automation.status().items[0].status, 'ready')
  assert.equal(JSON.stringify(automation.status()).includes('private-code'), false)
  const claim = await automation.claim({ accountId: 'a', attemptId: automation.status().items[0].attemptId })
  assert.equal(claim.code, 'private-code')
  await assert.rejects(automation.claim({ accountId: 'a', attemptId: claim.attemptId }), /409/)
  await automation.ack({ accountId: 'a', attemptId: claim.attemptId, outcome: 'done' })
  assert.equal(automation.status().items[0].status, 'done')
  await automation.close()
})

test('consumed grants stay manual after restart and a new revision may recover', async () => {
  const f = fixture()
  let captured
  const run = async input => {
    captured = input.credentials
    return { code: 'private-grant', verifier: 'v'.repeat(64) }
  }
  const a = await createAutomation({ ...f, run })
  await a.bind({ token: 'a'.repeat(64), settings: { enabled: true, authorizationConcurrency: 1, inactivityTimeoutSeconds: 5 } })
  await a.start({ accountId: 'a', revision: 1, email: 'a@example.com' })
  await a.idle()
  assert.equal(captured.password, '')
  await a.claim({ accountId: 'a', attemptId: a.status().items[0].attemptId })
  await a.close()
  const b = await createAutomation({ ...f, run })
  assert.equal(b.status().items[0].status, 'manual')
  await b.start({ accountId: 'a', revision: 1, email: 'a@example.com' })
  assert.equal(b.status().items[0].status, 'manual')
  await b.start({ accountId: 'a', revision: 2, email: 'a@example.com' })
  await b.idle()
  assert.equal(b.status().items[0].status, 'ready')
  await b.close()
})

test('disabling automation aborts active work and releases its target', async () => {
  const f = fixture()
  let running
  const started = new Promise(resolve => { running = resolve })
  const automation = await createAutomation({ ...f, run: input => new Promise((_resolve, reject) => {
    running()
    input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true })
  }) })
  const enabled = { enabled: true, authorizationConcurrency: 1, inactivityTimeoutSeconds: 5 }
  const { token } = await automation.bind({ settings: enabled })
  await automation.start({ accountId: 'a', revision: 1, email: 'a@example.com' })
  await started
  await automation.bind({ token, settings: { ...enabled, enabled: false } })
  await automation.idle()
  assert.equal(automation.status().running, 0)
  assert.equal(f.targetLocks.has('a'), false)
  await automation.close()
})

test('host heartbeat expiry aborts unattended browsers independently of the page', async () => {
  const f = fixture()
  let running
  const started = new Promise(resolve => { running = resolve })
  const automation = await createAutomation({ ...f, run: input => new Promise((_resolve, reject) => {
    running()
    input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true })
  }) })
  await automation.bind({ settings: { enabled: true, authorizationConcurrency: 1, inactivityTimeoutSeconds: 600 } })
  await automation.poll()
  await automation.start({ accountId: 'a', revision: 1, email: 'a@example.com' })
  await started
  f.advance(181000)
  await automation.watchdog()
  await automation.idle()
  assert.equal(automation.status().running, 0)
  assert.equal(f.targetLocks.has('a'), false)
  await automation.close()
})

test('pending native commits bound new browsers and interrupted login stages recover', async () => {
  const f = fixture()
  const automation = await createAutomation({ ...f, run: async () => ({ code: 'code', verifier: 'v'.repeat(64) }) })
  await automation.bind({ settings: { enabled: true, authorizationConcurrency: 1, inactivityTimeoutSeconds: 5 } })
  await automation.start({ accountId: 'a', revision: 1, email: 'a@example.com' })
  await automation.idle()
  assert.equal(automation.status().running, 1)
  f.state().items[0].status = 'password'
  await automation.close()
  const reopened = await createAutomation({ ...f, run: async () => {} })
  assert.equal(reopened.status().items[0].status, 'failed')
  assert.equal(reopened.status().running, 0)
  await reopened.close()
})

test('repeated polling stage does not renew background inactivity', async () => {
  const f = fixture()
  const automation = await createAutomation({ ...f, run: input => new Promise((_resolve, reject) => {
    const interval = setInterval(() => input.update('waiting'), 25)
    input.update('waiting')
    input.signal.addEventListener('abort', () => { clearInterval(interval); reject(input.signal.reason) }, { once: true })
  }) })
  await automation.bind({ settings: { enabled: true, authorizationConcurrency: 1, inactivityTimeoutSeconds: 5 } })
  const started = Date.now()
  await automation.start({ accountId: 'a', revision: 1, email: 'a@example.com' })
  await automation.idle()
  assert.equal(automation.status().items[0].status, 'skipped')
  assert.equal(automation.status().items[0].message, '无操作超时，已跳过')
  assert.ok(Date.now() - started < 6500)
  await automation.close()
})

test('durable configuration revisions reject delayed older settings after concurrent saves', async () => {
  const f = fixture()
  const automation = await createAutomation({ ...f, run: async () => {} })
  const settings = { enabled: false, authorizationConcurrency: 1, inactivityTimeoutSeconds: 5 }
  await automation.bind({ token: 'b'.repeat(64), settings })
  await automation.configure({ settings: { ...settings, enabled: true }, configRevision: 3 })
  await automation.configure({ settings, configRevision: 2 })
  assert.equal(automation.status().settings.enabled, true)
  const reopened = await createAutomation({ ...f, run: async () => {} })
  await reopened.configure({ settings, configRevision: 2 })
  assert.equal(reopened.status().settings.enabled, true)
  await assert.rejects(reopened.configure({ settings, configRevision: 3 }), /409/)
  await reopened.configure({ settings, configRevision: 4 })
  assert.equal(reopened.status().settings.enabled, false)
  await automation.close(); await reopened.close()
})

test('successful native authorization clears durable failure before notifying account UI', async () => {
  const f = fixture()
  const order = []
  f.vault.clearFailure = async id => { order.push(`clear:${id}`) }
  const automation = await createAutomation({ ...f, run: async () => ({ code: 'c', verifier: 'v'.repeat(64) }) })
  await automation.bind({ settings: { enabled: true, authorizationConcurrency: 1, inactivityTimeoutSeconds: 5 } })
  const unsubscribe = automation.onAuthorized(id => { assert.equal(f.state().items[0].status, 'done'); order.push(`notify:${id}`) })
  await automation.start({ accountId: 'a', revision: 1, email: 'a@example.com' })
  await automation.idle()
  await automation.ack({ accountId: 'a', attemptId: automation.status().items[0].attemptId, outcome: 'done' })
  assert.deepEqual(order, ['clear:a', 'notify:a'])
  unsubscribe()
  await automation.close()
})

test('a transient initial ledger write failure leaves a retryable terminal attempt', async () => {
  const f = fixture()
  const save = f.vault.setAutomation
  let fail = true
  f.vault.setAutomation = async value => {
    if (fail && value.items.some(item => item.status === 'queued')) { fail = false; throw new Error('disk unavailable') }
    await save(value)
  }
  let calls = 0
  const automation = await createAutomation({ ...f, run: async () => { calls++; return { code: 'c', verifier: 'v'.repeat(64) } } })
  await automation.bind({ settings: { enabled: true, authorizationConcurrency: 1, inactivityTimeoutSeconds: 5 } })
  await assert.rejects(automation.start({ accountId: 'a', revision: 1, email: 'a@example.com' }), /disk unavailable/)
  assert.equal(automation.status().running, 0)
  assert.equal(automation.status().items[0].status, 'failed')
  assert.equal(f.targetLocks.has('a'), false)
  assert.equal(calls, 0)
  f.advance(400000)
  await automation.start({ accountId: 'a', revision: 1, email: 'a@example.com' })
  await automation.idle()
  assert.equal(calls, 1)
  assert.equal(automation.status().items[0].attempts, 2)
  await automation.close()
})

test('a failed success cleanup retries finalization without replaying OAuth or leaking target locks', async () => {
  const f = fixture()
  let clears = 0
  f.vault.clearFailure = async () => { if (++clears === 1) throw new Error('disk unavailable') }
  let calls = 0
  const automation = await createAutomation({ ...f, run: async () => { calls++; return { code: 'c', verifier: 'v'.repeat(64) } } })
  await automation.bind({ settings: { enabled: true, authorizationConcurrency: 1, inactivityTimeoutSeconds: 5 } })
  await automation.start({ accountId: 'a', revision: 1, email: 'a@example.com' })
  await automation.idle()
  const grant = await automation.claim({ accountId: 'a', attemptId: automation.status().items[0].attemptId })
  await assert.rejects(automation.ack({ accountId: 'a', attemptId: grant.attemptId, outcome: 'done' }), /disk unavailable/)
  assert.equal(f.targetLocks.has('a'), true)
  await automation.watchdog()
  assert.equal(automation.status().items[0].status, 'done')
  assert.equal(f.targetLocks.has('a'), false)
  assert.equal(calls, 1)
  assert.equal(clears, 2)
  await automation.close()
})

test('more than two hundred accounts retain retry and uncertain-exchange suppression across restart', async () => {
  const f = fixture()
  const settings = { enabled: true, authorizationConcurrency: 1, inactivityTimeoutSeconds: 5 }
  await f.vault.setAutomation({ version: 1, token: 'a'.repeat(64), settings,
    items: [{ accountId: 'a', status: 'manual', revision: 1, attempts: 3 },
      ...Array.from({ length: 200 }, (_, index) => ({ accountId: `other-${index}`, status: 'failed', revision: 1, attempts: 3 }))] })
  let calls = 0
  const run = async () => { calls++; return { code: 'c', verifier: 'v'.repeat(64) } }
  const a = await createAutomation({ ...f, run })
  assert.equal(a.status().items.length, 200)
  assert.equal((await a.start({ accountId: 'a', revision: 1, email: 'a@example.com' })).accepted, false)
  await a.close()
  const b = await createAutomation({ ...f, run })
  assert.equal((await b.start({ accountId: 'a', revision: 1, email: 'a@example.com' })).accepted, false)
  assert.equal(calls, 0)
  assert.equal(f.state().items.length, 201)
  await b.start({ accountId: 'a', revision: 2, email: 'a@example.com' })
  await b.idle()
  assert.equal(b.status().items.at(-1).accountId, 'a')
  assert.equal(calls, 1)
  await b.close()
})

test('settings and cooldown survive reopening with no UI lease', async () => {
  const f = fixture()
  const run = async () => { throw new Error('secret network error') }
  const a = await createAutomation({ ...f, run })
  await a.bind({ settings: { enabled: true, authorizationConcurrency: 1, inactivityTimeoutSeconds: 5 } })
  await a.start({ accountId: 'a', revision: 4, email: 'a@example.com' })
  await a.idle()
  const b = await createAutomation({ ...f, run })
  assert.equal(b.status().settings.enabled, true)
  await b.start({ accountId: 'a', revision: 4, email: 'a@example.com' })
  assert.equal(b.status().items[0].attempts, 1)
  assert.equal(JSON.stringify(b.status()).includes('secret network error'), false)
  for (let i = 0; i < 6; i++) {
    f.advance(24 * 60 * 60 * 1000)
    await b.start({ accountId: 'a', revision: 4, email: 'a@example.com' })
    await b.idle()
  }
  assert.equal(b.status().items[0].attempts, 3)
  await a.close(); await b.close()
})

test('disabled automation and mismatching saved email never start browsers', async () => {
  const f = fixture()
  let calls = 0
  const automation = await createAutomation({ ...f, run: async () => { calls++ } })
  await automation.start({ accountId: 'a', revision: 1, email: 'a@example.com' })
  await automation.bind({ settings: { enabled: true, authorizationConcurrency: 1, inactivityTimeoutSeconds: 5 } })
  await automation.start({ accountId: 'a', revision: 1, email: 'other@example.com' })
  assert.equal(calls, 0)
  await automation.close()
})

test('private API rejects absent and incorrect tokens without an admin upstream call', async () => {
  const f = fixture()
  const automation = await createAutomation({ ...f, run: async () => {} })
  const { token } = await automation.bind({ settings: { enabled: true, authorizationConcurrency: 1, inactivityTimeoutSeconds: 5 } })
  await assert.rejects(automation.authorizePrivate({ url: '/internal/twofa/automation/poll', headers: {} }), /401/)
  await assert.rejects(automation.authorizePrivate({ url: '/internal/twofa/automation/poll', headers: { authorization: 'Bearer wrong' } }), /401/)
  assert.equal(await automation.authorizePrivate({ url: '/internal/twofa/automation/poll', headers: { authorization: `Bearer ${token}` } }), true)
  await automation.close()
})
