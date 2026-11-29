import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { PublicError, authorizationLimiter, authorizationTargetLocks } from './core.mjs'
import { createBackgroundOAuth } from './background-oauth.mjs'

const privatePrefix = '/internal/twofa/automation/'
const defaults = { enabled: false, authorizationConcurrency: 2, inactivityTimeoutSeconds: 30 }
const terminal = new Set(['done', 'failed', 'stale', 'manual', 'skipped'])
const message = '后台授权失败，请稍后重试或手动授权'

function validSettings(value) {
  if (!value || typeof value.enabled !== 'boolean' || !Number.isInteger(value.authorizationConcurrency)
    || value.authorizationConcurrency < 1 || value.authorizationConcurrency > 5
    || !Number.isInteger(value.inactivityTimeoutSeconds) || value.inactivityTimeoutSeconds < 5 || value.inactivityTimeoutSeconds > 600
    || Object.keys(value).some(key => !Object.hasOwn(defaults, key))) throw new PublicError(400, '自动授权设置无效')
  return { ...value }
}
function equalToken(a, b) {
  return typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b)
    && timingSafeEqual(Buffer.from(a), Buffer.from(b))
}

export async function createAutomation({ vault, run, limiter = authorizationLimiter, targetLocks = authorizationTargetLocks, clock = Date.now }) {
  const saved = await vault.getAutomation()
  const state = saved ?? { version: 1, settings: { ...defaults }, items: [] }
  state.settings = validSettings(state.settings)
  if (state.version !== 1 || !Array.isArray(state.items)) throw new Error('自动授权加密状态无效')
  const active = new Map()
  const heldTargets = new Set()
  const authorizedListeners = new Set()
  const finalizations = new Map()
  let closed = false
  let lastHostPoll = clock()
  let writes = Promise.resolve()
  const persist = () => {
    const snapshot = structuredClone(state)
    writes = writes.catch(() => {}).then(() => vault.setAutomation(snapshot))
    return writes
  }
  const releaseTarget = id => { if (heldTargets.delete(id)) targetLocks.delete(id) }
  const retainTarget = id => { targetLocks.add(id); heldTargets.add(id) }
  for (const item of state.items) {
    if (item.pendingOutcome) {
      item.status = 'exchanging'; item.exchangeStartedAt ??= clock(); retainTarget(item.accountId)
    } else if (!terminal.has(item.status) && !['ready', 'exchanging'].includes(item.status)) {
      item.status = 'failed'; item.message = '登录服务已重启，稍后重新授权'; item.nextAttemptAt = clock() + 300000
      delete item.code; delete item.verifier
    } else if (item.status === 'ready' && item.expiresAt > clock()) retainTarget(item.accountId)
    else if (item.status === 'exchanging') {
      item.status = 'manual'; item.message = '上次令牌交换结果不确定，请手动授权'
      delete item.code; delete item.verifier
    } else if (item.status === 'ready') {
      item.status = 'failed'; item.message = '授权结果已过期，稍后重新授权'; item.nextAttemptAt = clock() + 300000
      delete item.code; delete item.verifier
    }
  }
  await persist()
  async function sweep() {
    for (const item of state.items) {
      if (item.status === 'ready' && item.expiresAt <= clock()) {
        item.status = 'failed'; item.message = '授权结果已过期，稍后重新授权'; item.nextAttemptAt = clock() + 300000
        delete item.code; delete item.verifier; releaseTarget(item.accountId)
      }
    }
    await persist()
  }
  const inFlight = () => state.items.filter(item => !terminal.has(item.status)).length
  const status = () => ({ settings: { ...state.settings }, running: inFlight(),
    ...(state.lastCheckedAt ? { lastCheckedAt: state.lastCheckedAt } : {}),
    ...(state.lastError ? { lastError: state.lastError } : {}),
    items: state.items.slice(-200).map(({ accountId, status, attempts, nextAttemptAt, message, attemptId }) => ({
      accountId, status, attempts, ...(nextAttemptAt ? { nextAttemptAt } : {}), ...(message ? { message } : {}), attemptId,
    })) })
  const controller = {
    status,
    onAuthorized(listener) {
      authorizedListeners.add(listener)
      return () => authorizedListeners.delete(listener)
    },
    async authorizePrivate(request) {
      if (!request.url.startsWith(privatePrefix)) return false
      if (request.url.includes('?') || !equalToken(request.headers.authorization, state.token ? `Bearer ${state.token}` : undefined))
        throw new PublicError(401, '后台维护认证失败')
      return true
    },
    async bind(body) {
      const settings = validSettings(body?.settings)
      if (state.token && !equalToken(state.token, body.token)) throw new PublicError(409, '自动授权服务绑定不一致')
      if (body.token !== undefined && !/^[a-f0-9]{64}$/.test(body.token)) throw new PublicError(400, '自动授权绑定信息无效')
      state.token ??= body.token ?? randomBytes(32).toString('hex')
      // 初始管理员绑定之后，只有带宿主版本的私有配置可以变更设置。
      if (state.configRevision > 0) return { token: state.token, status: status() }
      state.settings = settings
      if (!settings.enabled) {
        for (const current of active.values()) current.abort()
        for (const item of state.items) if (item.status === 'ready') {
          item.status = 'failed'; delete item.code; delete item.verifier; releaseTarget(item.accountId)
        }
      }
      await persist()
      return { token: state.token, status: status() }
    },
    async configure(body) {
      const settings = validSettings(body?.settings)
      if (!Number.isSafeInteger(body?.configRevision) || body.configRevision < 1) throw new PublicError(400, '自动授权配置版本无效')
      if (body.configRevision < (state.configRevision ?? 0)) return status()
      if (body.configRevision === state.configRevision && JSON.stringify(settings) !== JSON.stringify(state.settings))
        throw new PublicError(409, '自动授权配置版本冲突')
      state.configRevision = body.configRevision
      state.settings = settings
      if (!settings.enabled) {
        for (const current of active.values()) current.abort()
        for (const item of state.items) if (item.status === 'ready') {
          item.status = 'failed'; delete item.code; delete item.verifier; releaseTarget(item.accountId)
        }
      }
      await persist()
      return status()
    },
    async poll() {
      lastHostPoll = clock()
      await sweep()
      state.lastCheckedAt = clock()
      await persist()
      return { ...status(), ready: state.items.filter(item => item.status === 'ready').map(({ accountId, attemptId, revision }) => ({ accountId, attemptId, revision })) }
    },
    async start({ accountId, revision, email }) {
      if (closed || !state.settings.enabled) return { accepted: false }
      if (typeof accountId !== 'string' || !accountId || accountId.length > 128 || !Number.isSafeInteger(revision) || revision < 1
        || typeof email !== 'string' || email.length > 254) throw new PublicError(400, '自动授权目标无效')
      await sweep()
      let item = state.items.find(value => value.accountId === accountId)
      if (item && (!terminal.has(item.status) || item.revision === revision && (item.status === 'manual' || item.attempts >= 3 || item.nextAttemptAt > clock())))
        return { accepted: false }
      if (inFlight() >= state.settings.authorizationConcurrency || targetLocks.has(accountId)) return { accepted: false }
      const saved = await vault.get(accountId)
      const erase = credentials => { if (credentials) { credentials.password = ''; credentials.totpSecret = '' } }
      if (!saved?.credentials?.email || saved.credentials.email.toLowerCase() !== email.toLowerCase()
        || !saved.credentials.password || !saved.credentials.totpSecret) { erase(saved?.credentials); return { accepted: false } }
      if (targetLocks.has(accountId) || inFlight() >= state.settings.authorizationConcurrency || !state.settings.enabled) { erase(saved.credentials); return { accepted: false } }
      const attempts = item?.revision === revision ? item.attempts + 1 : 1
      if (item) {
        state.items.splice(state.items.indexOf(item), 1)
        Object.keys(item).forEach(key => delete item[key])
        state.items.push(item)
      }
      else { item = {}; state.items.push(item) }
      Object.assign(item, { accountId, revision, attempts, attemptId: randomUUID(), status: 'queued', updatedAt: clock() })
      retainTarget(accountId)
      const aborter = new AbortController()
      active.set(accountId, aborter)
      try { await persist() } catch (error) {
        item.status = 'failed'; item.message = message; item.nextAttemptAt = clock() + 300000
        active.delete(accountId); releaseTarget(accountId); erase(saved.credentials)
        await persist().catch(() => {})
        throw error
      }
      const promise = (async () => {
        let release
        let timer
        let lastStage
        let credentials
        let timedOut = false
        const reset = () => { clearTimeout(timer); timer = setTimeout(() => { timedOut = true; aborter.abort() }, state.settings.inactivityTimeoutSeconds * 1000); timer.unref() }
        try {
          release = await limiter.acquire(aborter.signal)
          aborter.signal.throwIfAborted()
          item.status = 'starting'; reset(); await persist()
          credentials = structuredClone(saved.credentials)
          erase(saved.credentials)
          const result = await run({ credentials, targetAccountId: accountId,
            upstream: createBackgroundOAuth(), signal: aborter.signal,
            update(stage) { if (stage !== lastStage) { lastStage = stage; item.status = stage; reset() } },
          })
          aborter.signal.throwIfAborted()
          if (!result?.code || !result?.verifier) throw new Error('Invalid background OAuth result')
          Object.assign(item, { status: 'ready', code: result.code, verifier: result.verifier, expiresAt: clock() + 300000 })
          await persist()
        } catch {
          item.status = timedOut ? 'skipped' : 'failed'; item.message = timedOut ? '无操作超时，已跳过' : message; item.nextAttemptAt = clock() + Math.min(3600000, 300000 * 2 ** (attempts - 1))
          delete item.code; delete item.verifier; state.lastError = message; releaseTarget(accountId)
          await persist()
        } finally {
          clearTimeout(timer); erase(saved.credentials); erase(credentials); release?.(); active.delete(accountId)
          if (item.status !== 'ready') releaseTarget(accountId)
        }
      })()
      aborter.promise = promise
      void promise.catch(() => {})
      return { accepted: true, attemptId: item.attemptId }
    },
    async claim({ accountId, attemptId }) {
      await sweep()
      const item = state.items.find(value => value.accountId === accountId && value.attemptId === attemptId)
      if (!state.settings.enabled || item?.status !== 'ready') throw new PublicError(409, '授权结果已被领取或已过期')
      const grant = { accountId, attemptId, revision: item.revision, code: item.code, verifier: item.verifier }
      item.status = 'exchanging'; item.exchangeStartedAt = clock(); delete item.code; delete item.verifier
      await persist()
      return grant
    },
    async ack({ accountId, attemptId, outcome }) {
      const item = state.items.find(value => value.accountId === accountId && value.attemptId === attemptId)
      if (!item || !['ready', 'exchanging', 'done', 'failed', 'stale', 'manual'].includes(item.status)
        || !['done', 'failed', 'stale', 'manual'].includes(outcome)) throw new PublicError(409, '授权任务已经变更')
      if (finalizations.has(accountId)) {
        const current = finalizations.get(accountId)
        if (current.outcome !== outcome) throw new PublicError(409, '授权任务正在完成')
        return current.promise
      }
      if (terminal.has(item.status)) {
        if (item.status !== outcome) throw new PublicError(409, '授权任务已经结束')
        return { acknowledged: true }
      }
      if (item.pendingOutcome && item.pendingOutcome !== outcome) throw new PublicError(409, '授权任务正在完成')
      item.pendingOutcome = outcome; delete item.code; delete item.verifier
      const pending = (async () => {
        await persist()
        if (outcome === 'done') await vault.clearFailure?.(accountId)
        item.status = outcome
        if (outcome === 'failed') { item.message = message; item.nextAttemptAt = clock() + 300000 }
        if (outcome === 'manual') item.message = '令牌交换结果不确定，请手动授权'
        delete item.pendingOutcome
        try { await persist() } catch (error) { item.status = 'exchanging'; item.pendingOutcome = outcome; throw error }
        releaseTarget(accountId)
        if (outcome === 'done') for (const listener of authorizedListeners) {
          try { await listener(accountId) } catch { /* 界面状态清理不能覆盖真实保存结果。 */ }
        }
        return { acknowledged: true }
      })()
      finalizations.set(accountId, { outcome, promise: pending })
      try { return await pending } finally { finalizations.delete(accountId) }
    },
    async idle() { await Promise.all([...active.values()].map(value => value.promise)); await writes },
    async watchdog() {
      if (closed) return
      for (const item of state.items) if (item.pendingOutcome) {
        await controller.ack({ accountId: item.accountId, attemptId: item.attemptId, outcome: item.pendingOutcome }).catch(() => {})
      }
      if (clock() - lastHostPoll <= 180000) return
      for (const aborter of active.values()) aborter.abort()
      for (const item of state.items) {
        if (item.status === 'ready') {
          item.status = 'failed'; item.message = '宿主后台维护已停止，稍后重新授权'; item.nextAttemptAt = clock() + 300000
          delete item.code; delete item.verifier; releaseTarget(item.accountId)
        }
        // 原生维护调用最长 120 秒；超过此期限后才释放可能正在提交的账号。
        if (!item.pendingOutcome && item.status === 'exchanging' && clock() - item.exchangeStartedAt > 180000) {
          item.status = 'manual'; item.message = '令牌交换结果不确定，请手动授权'; releaseTarget(item.accountId)
        }
      }
      await persist()
    },
    async close() { closed = true; clearInterval(watchdog); for (const aborter of active.values()) aborter.abort(); await this.idle(); await Promise.allSettled([...finalizations.values()].map(value => value.promise)); for (const id of heldTargets) releaseTarget(id) },
  }
  const watchdog = setInterval(() => { void controller.watchdog().catch(() => {}) }, 5000)
  watchdog.unref()
  return controller
}

export function registerAutomationRoutes(app, automation) {
  const ok = data => ({ code: 200, message: 'ok', data })
  for (const operation of ['poll', 'configure', 'start', 'claim', 'ack']) {
    app.post(`${privatePrefix}${operation}`, async request => {
      await automation.authorizePrivate(request)
      return ok(await automation[operation](request.body ?? {}))
    })
  }
}
