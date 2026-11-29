import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import * as core from '../src/core.mjs'
const { parseAccounts, oauthTarget, Jobs, AuthorizationLimiter } = core

const secret = 'JBSWY3DPEHPK3PXP'
const line = (email = 'fixture@example.com') => `${email}----private----password----${secret}`
const credentials = () => parseAccounts(line())
const owner = 'session-a'
async function settled(jobs, id) {
  for (let n = 0; n < 100; n++) {
    const task = jobs.read(id, owner)
    if (!task.running) return task
    await delay(10)
  }
  throw new Error('task did not settle')
}

test('TXT parses BOM, CRLF and password delimiters without losing password bytes', () => {
  const rows = parseAccounts(`\ufeff ${line()}\r\n\r\n`)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].password, 'private----password')
  assert.equal(rows[0].totpSecret, secret)
})
test('invalid lines, duplicate identities and batch limits fail without echoing credentials', () => {
  for (const text of ['', 'fixture@example.com----private----BAD!', `${line()}\n${line()}`, Array.from({ length: 51 }, (_, i) => line(`${i}@example.com`)).join('\n')]) {
    assert.throws(() => parseAccounts(text), error => !error.message.includes('private') && !error.message.includes(secret))
  }
})
test('OAuth nested desktop URL is validated and callback is fixed', () => {
  const inner = 'https://auth.openai.com/oauth/authorize?state=fixture-state&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback'
  assert.equal(oauthTarget(`https://chatgpt.com/codex/desktop-auth?authorize_url=${encodeURIComponent(inner)}`).state, 'fixture-state')
  const current = inner.replace('localhost', '127.0.0.1')
  assert.equal(oauthTarget(`https://chatgpt.com/codex/desktop-auth?authorize_url=${encodeURIComponent(current)}`).callback, 'http://127.0.0.1:1455/auth/callback')
  assert.throws(() => oauthTarget('https://evil.example/?state=x'))
  assert.throws(() => oauthTarget(inner.replace('localhost', 'evil.example')))
  assert.throws(() => oauthTarget(current.replace('1455', '1456')))
})
test('tasks bind to session, propagate settings, retry only failures, erase success secrets', async () => {
  let attempts = 0
  let captured
  const jobs = new Jobs({ run: async (input) => {
    captured = input.credentials
    assert.equal(input.settings.weight, 2)
    if (++attempts === 1) throw new Error(`raw secret ${secret}`)
    return { accountId: 'fixture-account' }
  } })
  const task = jobs.create({ owner, cookie: 'cookie', submissionId: 'fixture', credentials: credentials(), settings: { weight: 2 } })
  assert.throws(() => jobs.read(task.id, 'session-b'), /404/)
  const failed = await settled(jobs, task.id)
  assert.equal(failed.items[0].status, 'failed')
  assert.ok(!JSON.stringify(failed).includes(secret))
  jobs.retry(task.id, owner, 'cookie')
  const success = await settled(jobs, task.id)
  assert.equal(success.items[0].status, 'succeeded')
  assert.equal(success.items[0].accountId, 'fixture-account')
  assert.equal(captured.password, '')
  assert.equal(captured.totpSecret, '')
  jobs.close()
})
test('cancel erases running and queued secrets; duplicate submissions do not repeat login', async () => {
  let captured
  const jobs = new Jobs({ run: async ({ credentials, signal }) => {
    captured = credentials
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    throw new Error('cancelled')
  } })
  const input = { owner, cookie: 'cookie', submissionId: 'fixture', credentials: credentials(), settings: {} }
  const task = jobs.create(input)
  assert.equal(jobs.create({ ...input, credentials: credentials() }).id, task.id)
  await delay(10)
  jobs.cancel(task.id, owner)
  assert.equal((await settled(jobs, task.id)).items[0].status, 'cancelled')
  assert.equal(captured.password, '')
  jobs.close()
})
test('abandoned task expires and clears retry credentials', async () => {
  let captured
  const jobs = new Jobs({ leaseMs: 60, run: async ({ credentials }) => { captured = credentials; throw new Error('fixture') } })
  const task = jobs.create({ owner, cookie: 'cookie', submissionId: 'fixture', credentials: credentials(), settings: {} })
  await settled(jobs, task.id)
  await delay(80)
  jobs.sweep()
  assert.equal(captured.totpSecret, '')
  assert.throws(() => jobs.read(task.id, owner), /404/)
  jobs.close()
})

test('successful authorization persists credentials before erasing and reports storage failures without repeating OAuth', async t => {
  let saved
  const jobs = new Jobs({ run: async () => ({ accountId: 'original' }), persist: async ({ credentials, accountId }) => {
    saved = { ...credentials, accountId }
    throw new Error('disk failure with secret')
  } })
  t.after(() => jobs.close())
  const task = jobs.create({ owner, cookie: 'cookie', submissionId: 'save', credentials: credentials(), targetAccountId: 'original' })
  const result = await settled(jobs, task.id)
  assert.equal(saved?.password, 'private----password')
  assert.equal(saved.accountId, 'original')
  assert.equal(result.items[0].status, 'succeeded')
  assert.equal(result.items[0].credentialsSaved, false)
  assert.match(result.items[0].message, /保存/)
  assert.throws(() => jobs.retry(task.id, owner, 'cookie'), /409/)
})

test('reauthorization locks the target across sessions and preserves committing credentials on cancel', async t => {
  let finish
  let saved
  const jobs = new Jobs({ run: async ({ targetAccountId, update }) => {
    assert.equal(targetAccountId, 'original')
    update('importing')
    await new Promise(resolve => { finish = resolve })
    return { accountId: 'original' }
  }, persist: async ({ credentials }) => { saved = { ...credentials } } })
  t.after(() => jobs.close())
  const input = { owner, cookie: 'cookie', submissionId: 'same', targetAccountId: 'original', credentials: credentials() }
  const task = jobs.create(input)
  assert.throws(() => jobs.create({ ...input, owner: 'another', credentials: credentials() }), /409/)
  assert.throws(() => jobs.create({ ...input, targetAccountId: 'different', credentials: credentials() }), /409/)
  jobs.cancel(task.id, owner)
  finish()
  const result = await settled(jobs, task.id)
  assert.equal(result.items[0].status, 'succeeded')
  assert.equal(result.items[0].credentialsSaved, true)
  assert.equal(saved.password, 'private----password')
})

test('retry cooldown prevents an immediate second authorization attempt', async t => {
  let attempts = 0
  let secondStarted
  const jobs = new Jobs({ retryDelayMs: 20, run: async () => {
    attempts++
    if (attempts === 1) throw new Error('fixture failure')
    secondStarted = Date.now()
    return { accountId: 'fixture-account' }
  } })
  t.after(() => jobs.close())
  const task = jobs.create({ owner, cookie: 'cookie', submissionId: 'retry-cooldown', credentials: credentials(), settings: {} })
  await settled(jobs, task.id)
  jobs.retry(task.id, owner, 'cookie')
  assert.equal(secondStarted, undefined)
  await delay(25)
  assert.ok(secondStarted)
})

test('cancelling a retry during cooldown prevents login and clears the old failure', async t => {
  let attempts = 0
  const jobs = new Jobs({ retryDelayMs: 200, run: async () => {
    attempts++
    throw new Error('fixture failure')
  } })
  t.after(() => jobs.close())
  const task = jobs.create({ owner, cookie: 'cookie', submissionId: 'cancel-cooldown', credentials: credentials(), settings: {} })
  await settled(jobs, task.id)
  const queued = jobs.retry(task.id, owner, 'cookie')
  assert.equal(queued.items[0].message, undefined)
  jobs.cancel(task.id, owner)
  const cancelled = await settled(jobs, task.id)
  assert.equal(attempts, 1)
  assert.equal(cancelled.items[0].status, 'cancelled')
  assert.equal(cancelled.items[0].message, '已取消')
})

test('authorization options default independently of RS concurrency and reject invalid bounds', async t => {
  const jobs = new Jobs({ run: async () => ({ accountId: 'ok' }) })
  t.after(() => jobs.close())
  const input = { owner, cookie: 'cookie', credentials: credentials(), settings: { concurrencyLimit: 99 } }
  for (const options of [{ authorizationConcurrency: 0 }, { authorizationConcurrency: 6 }, { authorizationConcurrency: 1.5 }, { inactivityTimeoutSeconds: 4 }, { inactivityTimeoutSeconds: 601 }]) {
    assert.throws(() => jobs.create({ ...input, ...options, submissionId: JSON.stringify(options) }), /400/)
  }
  const task = jobs.create({ ...input, submissionId: 'defaults' })
  assert.equal(task.authorizationConcurrency, 2)
  assert.equal(task.inactivityTimeoutSeconds, 30)
})

test('batch runs a bounded parallel pool and advances as individual browsers finish', async t => {
  const starts = []
  const finish = []
  let active = 0
  let maximum = 0
  const jobs = new Jobs({ run: async ({ credentials }) => {
    starts.push(credentials.email)
    maximum = Math.max(maximum, ++active)
    await new Promise(resolve => finish.push(resolve))
    active--
    return { accountId: credentials.email }
  } })
  t.after(() => jobs.close())
  const task = jobs.create({ owner, cookie: 'cookie', submissionId: 'parallel', authorizationConcurrency: 2,
    credentials: parseAccounts([0, 1, 2, 3].map(i => line(`${i}@example.com`)).join('\n')) })
  assert.equal(starts.length, 2)
  finish.shift()()
  await delay(0)
  assert.equal(starts.length, 3)
  finish.shift()()
  await delay(0)
  assert.equal(starts.length, 4)
  finish.splice(0).forEach(resolve => resolve())
  assert.equal((await settled(jobs, task.id)).items.filter(item => item.status === 'succeeded').length, 4)
  assert.equal(maximum, 2)
})

test('shared browser limiter bounds independent jobs and removes aborted waiters', async t => {
  const limiter = new AuthorizationLimiter({ capacity: 1 })
  const release = await limiter.acquire(new AbortController().signal)
  const abort = new AbortController()
  const waiting = limiter.acquire(abort.signal)
  abort.abort()
  await assert.rejects(waiting)
  let started = 0
  const jobs = new Jobs({ limiter, run: async () => { started++; return { accountId: 'ok' } } })
  t.after(() => jobs.close())
  const task = jobs.create({ owner, cookie: 'cookie', submissionId: 'capacity', credentials: credentials() })
  await delay(0)
  assert.equal(started, 0)
  release()
  release()
  assert.equal((await settled(jobs, task.id)).items[0].status, 'succeeded')
  assert.equal(started, 1)
})

test('inactivity ignores repeated stages and screen polling, skips only that browser, and advances queue', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let firstInput
  let firstSignal
  let stage
  const jobs = new Jobs({ run: async ({ credentials, signal, update }) => {
    if (credentials.email !== 'first@example.com') return { accountId: 'next' }
    firstInput = credentials
    firstSignal = signal
    stage = update
    update('waiting', { screen: async () => Buffer.from('screen'), input: () => {} })
    return new Promise(() => {})
  } })
  t.after(() => jobs.close())
  const task = jobs.create({ owner, cookie: 'cookie', submissionId: 'timeout', authorizationConcurrency: 1, inactivityTimeoutSeconds: 5,
    credentials: parseAccounts(`${line('first@example.com')}\n${line('next@example.com')}`) })
  const controls = jobs.controls(task.id, owner, task.items[0].id)
  t.mock.timers.tick(4000)
  stage('waiting', { screen: controls.screen, input: () => {} })
  await controls.screen()
  t.mock.timers.tick(1001)
  await new Promise(resolve => setImmediate(resolve))
  const result = jobs.read(task.id, owner)
  assert.equal(firstSignal.aborted, true)
  assert.equal(firstInput.password, '')
  assert.equal(result.items[0].status, 'skipped')
  assert.equal(result.items[1].status, 'succeeded')
  assert.throws(() => jobs.controls(task.id, owner, task.items[0].id), /409/)
})

test('actual stage changes and accepted human input renew inactivity without renewing invalid input', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let stage
  const controls = { screen: async () => Buffer.from('screen'), input: value => {
    if (value.kind !== 'resume') throw new Error('invalid')
  } }
  const jobs = new Jobs({ run: async ({ update }) => {
    stage = update
    update('login')
    return new Promise(() => {})
  } })
  t.after(() => jobs.close())
  const task = jobs.create({ owner, cookie: 'cookie', submissionId: 'activity', inactivityTimeoutSeconds: 5, credentials: credentials() })
  t.mock.timers.tick(4000)
  stage('waiting', controls)
  t.mock.timers.tick(4000)
  await jobs.controls(task.id, owner, task.items[0].id).input({ kind: 'resume' })
  t.mock.timers.tick(4000)
  assert.throws(() => jobs.controls(task.id, owner, task.items[0].id).input({ kind: 'invalid' }), /invalid/)
  assert.equal(jobs.read(task.id, owner).items[0].status, 'waiting')
  t.mock.timers.tick(1001)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(jobs.read(task.id, owner).items[0].status, 'skipped')
})

test('inactivity and cancellation preserve importing results and commit failure cannot repeat OAuth', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let rejectCommit
  let signal
  let runs = 0
  const jobs = new Jobs({ run: async input => {
    signal = input.signal
    runs++
    input.update('importing')
    return new Promise((_resolve, reject) => { rejectCommit = reject })
  } })
  t.after(() => jobs.close())
  const task = jobs.create({ owner, cookie: 'cookie', submissionId: 'commit-failure', inactivityTimeoutSeconds: 5, credentials: credentials() })
  t.mock.timers.tick(10000)
  assert.equal(jobs.read(task.id, owner).items[0].status, 'importing')
  jobs.cancel(task.id, owner)
  assert.equal(signal.aborted, false)
  rejectCommit(new Error('commit result unknown'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(jobs.read(task.id, owner).items[0].status, 'failed')
  assert.throws(() => jobs.retry(task.id, owner, 'cookie'), /409/)
  assert.equal(runs, 1)
})

test('a failed commit without cancellation is never retried', async t => {
  let runs = 0
  const jobs = new Jobs({ run: async ({ update }) => { runs++; update('importing'); throw new Error('unknown result') } })
  t.after(() => jobs.close())
  const task = jobs.create({ owner, cookie: 'cookie', submissionId: 'uncertain-commit', credentials: credentials() })
  assert.equal((await settled(jobs, task.id)).items[0].status, 'failed')
  assert.throws(() => jobs.retry(task.id, owner, 'cookie'), /409/)
  assert.equal(runs, 1)
})

test('external target locks prevent foreground replacement', async t => {
  const targetLocks = new Set(['original'])
  const jobs = new Jobs({ targetLocks, run: async () => ({ accountId: 'original' }) })
  t.after(() => jobs.close())
  assert.throws(() => jobs.assertTargetIdle('original'), /409/)
  assert.throws(() => jobs.create({ owner, cookie: 'cookie', submissionId: 'locked', targetAccountId: 'original', credentials: credentials() }), /409/)
})

test('cancelling a job queued behind the shared limiter removes it without starting a browser', async t => {
  const limiter = new AuthorizationLimiter({ capacity: 1 })
  const release = await limiter.acquire()
  let starts = 0
  const jobs = new Jobs({ limiter, run: async () => { starts++; return { accountId: 'ok' } } })
  t.after(() => jobs.close())
  const task = jobs.create({ owner, cookie: 'cookie', submissionId: 'cancel-capacity', credentials: credentials() })
  jobs.cancel(task.id, owner)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(limiter.queuedCount, 0)
  assert.equal(jobs.read(task.id, owner).running, false)
  assert.equal(jobs.read(task.id, owner).items[0].status, 'cancelled')
  release()
  assert.equal(starts, 0)
})

test('one item timing out leaves its parallel sibling and the sibling controls usable', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const signals = []
  const updates = []
  const finish = []
  const jobs = new Jobs({ run: async ({ signal, update }) => {
    signals.push(signal)
    updates.push(update)
    update('waiting', { screen: async () => Buffer.from('screen'), input: () => {} })
    return new Promise(resolve => finish.push(resolve))
  } })
  t.after(() => jobs.close())
  const task = jobs.create({ owner, cookie: 'cookie', submissionId: 'isolated-timeout', inactivityTimeoutSeconds: 5,
    credentials: parseAccounts(`${line('one@example.com')}\n${line('two@example.com')}`) })
  t.mock.timers.tick(4000)
  updates[1]('consent')
  updates[1]('waiting', { screen: async () => Buffer.from('screen'), input: () => {} })
  t.mock.timers.tick(1001)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(signals[0].aborted, true)
  assert.equal(signals[1].aborted, false)
  assert.ok(await jobs.controls(task.id, owner, task.items[1].id).screen())
  finish[1]({ accountId: 'second' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(jobs.read(task.id, owner).items.map(item => item.status), ['skipped', 'succeeded'])
})

test('a skipped browser keeps its global slot until its context cleanup finishes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const limiter = new AuthorizationLimiter({ capacity: 1 })
  let closeBrowser
  let starts = 0
  const jobs = new Jobs({ limiter, run: async ({ waitForCleanup }) => {
    if (++starts === 2) return { accountId: 'next' }
    waitForCleanup(new Promise(resolve => { closeBrowser = resolve }))
    return new Promise(() => {})
  } })
  t.after(() => jobs.close())
  const task = jobs.create({ owner, cookie: 'cookie', submissionId: 'cleanup-bound', authorizationConcurrency: 1, inactivityTimeoutSeconds: 5,
    credentials: parseAccounts(`${line('one@example.com')}\n${line('two@example.com')}`) })
  t.mock.timers.tick(5001)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(jobs.read(task.id, owner).items[0].status, 'skipped')
  assert.equal(limiter.activeCount, 1)
  assert.equal(starts, 1)
  closeBrowser()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(starts, 2)
  assert.equal(jobs.read(task.id, owner).items[1].status, 'succeeded')
})

test('recording a completed credential failure cannot turn it into an inactivity skip', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let finishFailure
  const jobs = new Jobs({ run: async () => { throw new core.PublicError(401, 'fixture failure') },
    onCredentialFailure: () => new Promise(resolve => { finishFailure = resolve }) })
  t.after(() => jobs.close())
  const task = jobs.create({ owner, cookie: 'cookie', submissionId: 'failure-record', inactivityTimeoutSeconds: 5, credentials: credentials() })
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(5001)
  finishFailure()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(jobs.read(task.id, owner).items[0].status, 'failed')
})
