import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const dist = process.env.UI_DIST || fileURLToPath(new URL('../../frontend/dist/', import.meta.url))
const output = process.env.UI_SCREENSHOTS || '/tmp/cpr-twofa-ui-verification'

test('plugin UI coalesces refreshes and shows operation feedback', async t => {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://local').pathname
    const file = path === '/' ? 'index.html' : path.slice(1)
    try {
      res.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html')
      res.end(await readFile(`${dist}/${file}`))
    }
    catch {
      res.writeHead(404).end()
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))

  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 900, height: 900 }, reducedMotion: 'reduce' })
  t.after(() => page.close())
  const calls = []
  await page.exposeFunction('recordPluginRequest', input => {
    calls.push(input)
  })
  await page.addInitScript(({ accountData }) => {
    window.codexProxyPlugin = {
      version: 2,
      request: async input => {
        window.recordPluginRequest(input)
        if (input.method === 'GET' && input.path === 'api/status') return { status: 200, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify({ ready: true, workerImageDigest: 'fixture', legacyVaultMounted: true })).buffer }
        if (input.method === 'GET' && input.path === 'api/migration') return { status: 200, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify({ legacyVaultMounted: true, imported: true })).buffer }
        if (input.method === 'GET' && input.path === 'api/accounts') {
          await window.__accountsReady
          return { status: 200, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify(accountData)).buffer }
        }
        if (input.method === 'POST' && input.path === 'api/request' && JSON.parse(input.body).operation === 'deleteAccount') {
          const account = accountData.items.find(item => item.id === JSON.parse(input.body).accountId)
          if (account) {
            accountData.items.splice(accountData.items.indexOf(account), 1)
          }
          return { status: 200, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify({ deleted: true })).buffer }
        }
        if (input.method === 'POST' && input.path === 'api/request') {
          const body = JSON.parse(input.body)
          if (body.operation === 'getAccountGroups') {
            return { status: 200, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify({ items: [{ id: 'group-one', name: '测试分组', color: '#228866', enabled: true }, { id: 'disabled-group', name: '停用分组', enabled: false }] })).buffer }
          }
          if (body.operation === 'getAutomation' || body.operation === 'updateAutomation') {
            const settings = body.operation === 'updateAutomation' ? body.settings : window.__automationSettings || { enabled: false, authorizationConcurrency: 2, inactivityTimeoutSeconds: 30 }
            if (body.operation === 'updateAutomation') window.__automationSettings = settings
            if (body.operation === 'getAutomation' && window.__automationReady) await window.__automationReady
            const items = [{ accountId: 'timed-out', status: 'skipped', attempts: 1, message: '等待人工验证超时' }]
            if (window.__allAutomationStages) {
              for (const status of ['done', 'ready', 'exchanging', 'stale', 'manual', 'login', 'password', 'totp', 'consent', 'importing']) items.push({ accountId: `stage-${status}`, status, attempts: 1 })
            }
            return { status: 200, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify({ settings, running: 0, lastCheckedAt: Date.now(), items })).buffer }
          }
          if (body.operation === 'viewCredentials') {
            window.__credentialReads = (window.__credentialReads || 0) + 1
            if (window.__credentialsReady) await window.__credentialsReady
            const expiresAt = Date.now() + (window.__credentialExpiresSoon ? 50 : 30000)
            window.__credentialExpiresSoon = false
            return { status: 200, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify({ email: 'fixture@example.com', password: 'fixture-password', totpSecret: 'FIXTURE-SECRET', totpCode: '123456', totpExpiresAt: expiresAt, refreshToken: 'fixture-refresh-token', fullCredentials: 'fixture@example.com----fixture-password----FIXTURE-SECRET----fixture-refresh-token' })).buffer }
          }
          if (body.operation === 'reauthorize' || body.operation === 'deleteTask') {
            if (body.operation === 'reauthorize' && window.__reauthorizeRunning) return { status: 200, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify({ id: 'fixture-task', running: true, cancelled: false, items: [{ id: 'one', email: 'task@example.com', status: 'waiting', attempts: 1 }] })).buffer }
            return { status: 200, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify({ id: 'fixture-task', running: false, cancelled: false, items: [] })).buffer }
          }
          if (body.operation === 'startTask') {
            if (window.__startReady) await window.__startReady
            return { status: 200, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify({ id: 'fixture-task', running: true, cancelled: false, items: [{ id: 'one', email: 'task@example.com', status: 'login', attempts: 1 }] })).buffer }
          }
          if (body.operation === 'getTask') {
            if (window.__taskFailure) return { status: window.__taskFailure, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify({ error: { message: 'fixture authorization expired' } })).buffer }
            const stage = window.__taskStage || 'password'
            if (window.__pollReady) await window.__pollReady
            const items = [{ id: 'one', email: 'task@example.com', status: stage, attempts: 1 }]
            if (window.__parallel) items.push({ id: 'two', email: 'parallel@example.com', status: window.__secondSkipped ? 'skipped' : 'waiting', attempts: 1, message: window.__secondSkipped ? '无操作超时' : undefined })
            return { status: 200, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify({ id: 'fixture-task', running: true, cancelled: false, items })).buffer }
          }
          if (body.operation === 'getScreen') {
            if (body.itemId === 'one' && window.__screenReadyOne) await window.__screenReadyOne
            if (body.itemId === 'one' && window.__rejectScreenOneOnce) {
              const status = window.__rejectScreenOneOnce
              window.__rejectScreenOneOnce = undefined
              return { status, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify({ error: { message: 'fixture screen expired' } })).buffer }
            }
            if (body.itemId === 'one' && window.__screenNetworkFailureOnce) {
              window.__screenNetworkFailureOnce = false
              throw new Error('fixture screen network failure')
            }
            const canvas = document.createElement('canvas')
            canvas.width = 1024
            canvas.height = 768
            const context = canvas.getContext('2d')
            context.fillStyle = body.itemId === 'two' ? '#4455ee' : window.__screenColor || '#ffffff'
            context.fillRect(0, 0, 1024, 768)
            return { status: 200, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify({ image: canvas.toDataURL('image/png') })).buffer }
          }
          if (body.operation === 'sendInput') {
            return { status: 200, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify({ accepted: true })).buffer }
          }
          if (body.operation === 'cancelTask') {
            if (window.__cancelReady) await window.__cancelReady
            return { status: 200, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify({ id: 'fixture-task', running: false, cancelled: true, items: [{ id: 'one', email: 'task@example.com', status: 'cancelled', attempts: 1 }] })).buffer }
          }
        }
        return { status: 400, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify({ error: { message: 'fixture request' } })).buffer }
      },
    }
    window.__accountsReady = new Promise(resolve => { window.__releaseAccounts = resolve })
  }, { accountData: { items: [
    { id: 'fixture', email: 'fixture@example.com', status: 'normal', saved: true, needsReauth: false },
    { id: 'reauthorize', email: 'reauthorize@example.com', status: 'error', errorReason: 'credential_revoked', saved: true, needsReauth: true },
    { id: 'unsaved', email: 'unsaved@example.com', status: 'normal', saved: false, needsReauth: false },
  ] } })
  await page.clock.install()
  await page.goto(`http://127.0.0.1:${server.address().port}/`)

  const refresh = page.locator('button').filter({ hasText: /刷新账号|刷新中/ }).first()
  await refresh.waitFor()
  await page.evaluate(() => window.__releaseAccounts())
  await page.getByText('fixture@example.com', { exact: true }).waitFor()
  const savedRow = page.getByRole('row').filter({ hasText: 'reauthorize@example.com' })
  await savedRow.getByRole('button', { name: '重新授权', exact: true }).waitFor()
  await savedRow.getByRole('button', { name: '删除账号', exact: true }).waitFor()
  assert.equal(await savedRow.locator('button').count(), 3)
  assert.deepEqual(await savedRow.locator('button').evaluateAll(buttons => buttons.map(button => button.textContent?.trim())), ['', '', ''])
  const unsavedRow = page.getByRole('row').filter({ hasText: 'unsaved@example.com' })
  assert.equal(await unsavedRow.getByRole('button', { name: '重新授权' }).count(), 0)
  assert.equal(await unsavedRow.getByRole('button', { name: '删除账号' }).count(), 1)

  await t.test('credential inspection is explicit, masked, copyable and cleared on close', async () => {
    const credentialCalls = () => calls.filter(call => call.body && JSON.parse(call.body).operation === 'viewCredentials')
    assert.equal(credentialCalls().length, 0)
    assert.equal(await unsavedRow.getByRole('button', { name: '查看凭据' }).count(), 0)
    await savedRow.getByRole('button', { name: '查看凭据' }).click()
    const dialog = page.getByRole('dialog', { name: '账号凭据' })
    await dialog.getByRole('button', { name: '显示密码', exact: true }).waitFor()
    assert.equal(credentialCalls().length, 1)
    assert.equal(await dialog.getByText('fixture-password', { exact: true }).count(), 0)
    assert.equal(await dialog.locator('[data-credential-field="password"]').textContent().then(text => text.trim()), '••••••••')
    await dialog.getByRole('button', { name: '显示密码', exact: true }).click()
    await dialog.getByText('fixture-password', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '隐藏密码', exact: true }).click()
    assert.equal(await dialog.getByText('fixture-password', { exact: true }).count(), 0)
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await dialog.getByRole('button', { name: '复制完整凭据', exact: true }).click()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'fixture@example.com----fixture-password----FIXTURE-SECRET----fixture-refresh-token')
    await dialog.getByRole('button', { name: '关闭凭据', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await page.getByText('fixture-password', { exact: true }).count(), 0)
    assert.deepEqual(await page.evaluate(() => ({ ...localStorage })), {})
    await savedRow.getByRole('button', { name: '查看凭据' }).click()
    await dialog.getByRole('button', { name: '显示密码', exact: true }).waitFor()
    assert.equal(credentialCalls().length, 2)
    assert.equal(await dialog.getByText('fixture-password', { exact: true }).count(), 0)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await page.evaluate(() => { window.__credentialExpiresSoon = true })
    await savedRow.getByRole('button', { name: '查看凭据' }).click()
    await dialog.getByRole('button', { name: '显示当前验证码', exact: true }).waitFor()
    await dialog.getByRole('button', { name: '显示当前验证码', exact: true }).click()
    await page.waitForFunction(() => window.__credentialReads >= 4)
    await dialog.getByText('123456', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '关闭凭据', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    const readsAfterClose = credentialCalls().length
    await page.evaluate(() => { window.__credentialsReady = new Promise(resolve => { window.__releaseCredentials = resolve }) })
    await savedRow.getByRole('button', { name: '查看凭据' }).click()
    await dialog.getByText('正在读取凭据…', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '关闭凭据', exact: true }).click()
    await page.evaluate(() => window.__releaseCredentials())
    await page.waitForTimeout(100)
    assert.equal(await dialog.count(), 0)
    assert.equal(credentialCalls().length, readsAfterClose + 1)
    assert.equal(await page.getByText('fixture-password', { exact: true }).count(), 0)
  })

  await t.test('background recovery uses its own persisted concurrency and timeout', async () => {
    await page.getByRole('switch', { name: '自动重新授权凭据失效账号' }).check()
    await page.locator('#automation-concurrency').fill('3')
    await page.locator('#automation-timeout').fill('45')
    await page.getByRole('button', { name: '保存设置', exact: true }).click()
    await page.getByText('后台恢复设置已保存', { exact: true }).waitFor()
    const update = calls.find(call => call.body && JSON.parse(call.body).operation === 'updateAutomation')
    assert.deepEqual(JSON.parse(update.body).settings, { enabled: true, authorizationConcurrency: 3, inactivityTimeoutSeconds: 45 })
    await page.getByText('等待人工验证超时', { exact: true }).waitFor()
    assert.equal(await page.locator('#foreground-concurrency').inputValue(), '2')
    assert.equal(await page.locator('#foreground-timeout').inputValue(), '30')
  })

  await t.test('background refresh and save serialize requests and clear stale saved feedback', async () => {
    await page.evaluate(() => {
      window.__allAutomationStages = true
      window.__automationReady = new Promise(resolve => { window.__releaseAutomation = resolve })
    })
    const readsBefore = calls.filter(call => call.body && JSON.parse(call.body).operation === 'getAutomation').length
    await page.clock.fastForward(15001)
    await page.waitForFunction(() => window.__automationReady !== undefined)
    for (let n = 0; n < 20 && calls.filter(call => call.body && JSON.parse(call.body).operation === 'getAutomation').length === readsBefore; n++)
      await page.waitForTimeout(50)
    assert.equal(calls.filter(call => call.body && JSON.parse(call.body).operation === 'getAutomation').length, readsBefore + 1)
    await page.getByRole('switch', { name: '自动重新授权凭据失效账号' }).uncheck()
    await page.locator('#automation-concurrency').fill('5')
    await page.locator('#automation-timeout').fill('600')
    assert.equal(await page.getByText('后台恢复设置已保存', { exact: true }).count(), 0)
    const savesBefore = calls.filter(call => call.body && JSON.parse(call.body).operation === 'updateAutomation').length
    await page.getByRole('button', { name: '保存设置', exact: true }).click()
    await page.getByRole('button', { name: '保存中…', exact: true }).waitFor()
    assert.equal(calls.filter(call => call.body && JSON.parse(call.body).operation === 'updateAutomation').length, savesBefore)
    await page.evaluate(() => window.__releaseAutomation())
    await page.getByText('后台恢复设置已保存', { exact: true }).waitFor()
    await page.getByText('后台已关闭 · 运行中 0', { exact: true }).waitFor()
    assert.equal(await page.locator('#automation-concurrency').inputValue(), '5')
    assert.equal(await page.locator('#automation-timeout').inputValue(), '600')
    for (const label of ['已恢复', '待提交', '提交中', '已跳过', '需手动确认', '填写邮箱', '验证密码', '验证 2FA', '确认授权', '保存账号'])
      assert.ok(await page.getByText(`${label} · 已尝试 1 次`, { exact: true }).count() > 0)
    await page.locator('#automation-concurrency').fill('1')
    await page.locator('#automation-timeout').fill('5')
    assert.equal(await page.getByText('后台恢复设置已保存', { exact: true }).count(), 0)
    await page.getByRole('button', { name: '保存设置', exact: true }).click()
    await page.getByText('后台恢复设置已保存', { exact: true }).waitFor()
    assert.equal(await page.locator('#automation-concurrency').inputValue(), '1')
    assert.equal(await page.locator('#automation-timeout').inputValue(), '5')
    await page.clock.resume()
  })
  await savedRow.getByRole('button', { name: '删除账号', exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: '删除账号' })
  await confirmation.getByText('reauthorize@example.com', { exact: false }).waitFor()
  await confirmation.getByRole('button', { name: '取消' }).click()
  assert.equal(calls.filter(call => call.method === 'POST' && call.path === 'api/request' && JSON.parse(call.body).operation === 'deleteAccount').length, 0)
  await savedRow.getByRole('button', { name: '删除账号', exact: true }).click()
  await confirmation.getByRole('button', { name: '删除', exact: true }).click()
  assert.equal(calls.filter(call => call.method === 'POST' && call.path === 'api/request' && JSON.parse(call.body).operation === 'deleteAccount').length, 1)
  await savedRow.waitFor({ state: 'detached' })
  const accountCallsBefore = calls.filter(call => call.path === 'api/accounts').length

  await page.evaluate(() => {
    window.__accountsReady = new Promise(resolve => { window.__releaseAccounts = resolve })
  })
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find(node => node.textContent?.includes('刷新账号'))
    button?.click()
    button?.click()
  })
  await page.getByRole('button', { name: '刷新中…' }).waitFor()
  assert.equal(calls.filter(call => call.path === 'api/accounts').length, accountCallsBefore + 1)
  await page.evaluate(() => window.__releaseAccounts())
  await page.getByText('fixture@example.com', { exact: true }).waitFor()
  assert.equal(calls.filter(call => call.path === 'api/accounts').length, accountCallsBefore + 1)

  await page.getByLabel('账号列表').fill('fixture@example.com----fixture-password----JBSWY3DPEHPK3PXP')
  await page.getByRole('checkbox', { name: '测试分组' }).check()
  assert.equal(await page.getByRole('checkbox', { name: '停用分组（已停用）' }).isDisabled(), true)
  await page.locator('#foreground-concurrency').fill('4')
  await page.locator('#foreground-timeout').fill('60')
  await page.evaluate(() => { window.__startReady = new Promise(resolve => { window.__releaseStart = resolve }) })
  await page.getByRole('button', { name: '开始授权登录' }).click()
  await page.getByRole('button', { name: '启动中…' }).waitFor()
  assert.equal(await page.locator('.cp-spin').count() > 0, true)
  assert.equal(await page.locator('.cp-spin').first().evaluate(node => getComputedStyle(node).animationName), 'none')
  await page.evaluate(() => window.__releaseStart())
  await page.getByText('task@example.com', { exact: true }).waitFor()
  const startBody = JSON.parse(calls.find(call => call.body && JSON.parse(call.body).operation === 'startTask').body)
  assert.equal(startBody.authorizationConcurrency, 4)
  assert.equal(startBody.inactivityTimeoutSeconds, 60)
  assert.equal(startBody.settings.concurrencyLimit, null)
  assert.deepEqual(startBody.settings.groupIds, ['group-one'])

  await t.test('refresh preserves the table and its horizontal scroll position', async () => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.evaluate(() => {
      window.__tableContainer = document.querySelector('table').parentElement
      window.__tableContainer.scrollLeft = 100
      window.__accountsReady = new Promise(resolve => { window.__releaseAccounts = resolve })
    })
    await page.getByRole('button', { name: '刷新账号', exact: true }).click()
    await page.getByRole('button', { name: '刷新中…' }).waitFor()
    await page.evaluate(() => window.__releaseAccounts())
    await page.getByRole('button', { name: '刷新账号', exact: true }).waitFor()
    await page.waitForTimeout(240)
    assert.equal(await page.evaluate(() => window.__tableContainer.isConnected), true)
    assert.equal(await page.evaluate(() => window.__tableContainer.scrollLeft), 100)
  })

  await t.test('a task stage change keeps one row mounted', async () => {
    const rows = page.getByText('task@example.com', { exact: true })
    await page.getByText('验证密码', { exact: true }).waitFor()
    assert.equal(await rows.count(), 1)
    await mkdir(output, { recursive: true })
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      await page.screenshot({ path: `${output}/operations-${width}.png`, fullPage: true })
    }
  })

  await t.test('updating a manual screenshot preserves its clickable image', async () => {
    await page.evaluate(() => { window.__taskStage = 'waiting' })
    const image = page.getByAltText('等待人工验证的浏览器画面')
    await image.waitFor()
    await page.evaluate(() => {
      window.__screenNode = document.querySelector('img')
      window.__screenSource = window.__screenNode.src
      window.__screenColor = '#22aa55'
    })
    await page.waitForFunction(() => document.querySelector('img')?.src !== window.__screenSource)
    assert.equal(await page.evaluate(() => document.querySelector('img') === window.__screenNode), true)
    await image.click()
    await page.getByText('人工操作已发送', { exact: true }).waitFor()
    const sent = calls.filter(call => call.body && JSON.parse(call.body).operation === 'sendInput')
    assert.equal(sent.length, 1)
    assert.equal(JSON.parse(sent[0].body).data.kind, 'click')
  })

  await t.test('parallel challenges ignore an older screen rejection and keep polling', async () => {
    await page.evaluate(() => { window.__parallel = true })
    const second = page.getByRole('radio', { name: 'parallel@example.com', exact: true })
    await second.waitFor()
    await page.evaluate(() => {
      window.__screenReadyOne = new Promise(resolve => { window.__releaseScreenOne = resolve })
      window.__rejectScreenOneOnce = 409
    })
    const framesBefore = calls.filter(call => call.body && JSON.parse(call.body).operation === 'getScreen' && JSON.parse(call.body).itemId === 'one').length
    for (let n = 0; n < 30 && calls.filter(call => call.body && JSON.parse(call.body).operation === 'getScreen' && JSON.parse(call.body).itemId === 'one').length === framesBefore; n++)
      await page.waitForTimeout(100)
    assert.ok(calls.filter(call => call.body && JSON.parse(call.body).operation === 'getScreen' && JSON.parse(call.body).itemId === 'one').length > framesBefore)
    await second.check()
    await page.getByAltText('等待人工验证的浏览器画面').waitFor()
    const selectedSource = await page.getByAltText('等待人工验证的浏览器画面').getAttribute('src')
    await page.evaluate(() => window.__releaseScreenOne())
    await page.waitForTimeout(100)
    assert.equal(await page.getByAltText('等待人工验证的浏览器画面').getAttribute('src'), selectedSource)
    assert.equal(await page.getByText('fixture screen expired', { exact: true }).count(), 0)
    const pollsAfterRejection = calls.filter(call => call.body && JSON.parse(call.body).operation === 'getTask').length
    await page.clock.fastForward(1501)
    for (let n = 0; n < 20 && calls.filter(call => call.body && JSON.parse(call.body).operation === 'getTask').length === pollsAfterRejection; n++)
      await page.waitForTimeout(50)
    assert.ok(calls.filter(call => call.body && JSON.parse(call.body).operation === 'getTask').length > pollsAfterRejection)
    await page.getByRole('textbox', { name: '人工验证文本', exact: true }).fill('fixture-verification')
    await page.getByRole('button', { name: '发送文本', exact: true }).click()
    await page.getByRole('button', { name: '发送文本', exact: true }).waitFor()
    const sent = calls.filter(call => call.body && JSON.parse(call.body).operation === 'sendInput')
    assert.equal(JSON.parse(sent.at(-1).body).itemId, 'two')
    await page.evaluate(() => { window.__secondSkipped = true })
    await page.getByText('无操作超时', { exact: true }).waitFor()
    assert.equal(await second.count(), 0)
    assert.equal(await page.getByRole('radio', { name: 'task@example.com', exact: true }).isChecked(), true)
    assert.equal(await page.getByRole('textbox', { name: '人工验证文本', exact: true }).inputValue(), '')
  })

  await t.test('a current screenshot timeout or network failure clears stale input and continues polling', async () => {
    for (const failure of ['conflict', 'network']) {
      await page.getByRole('textbox', { name: '人工验证文本', exact: true }).fill('stale-manual-input')
      await page.evaluate(kind => {
        if (kind === 'conflict') window.__rejectScreenOneOnce = 409
        else window.__screenNetworkFailureOnce = true
      }, failure)
      await page.clock.fastForward(1501)
      await page.getByText(failure === 'conflict' ? 'fixture screen expired' : 'fixture screen network failure', { exact: true }).waitFor()
      assert.equal(await page.getByAltText('等待人工验证的浏览器画面').count(), 0)
      const pollsAfterFailure = calls.filter(call => call.body && JSON.parse(call.body).operation === 'getTask').length
      await page.clock.fastForward(1501)
      await page.getByAltText('等待人工验证的浏览器画面').waitFor()
      assert.ok(calls.filter(call => call.body && JSON.parse(call.body).operation === 'getTask').length > pollsAfterFailure)
      assert.equal(await page.getByRole('textbox', { name: '人工验证文本', exact: true }).inputValue(), '')
    }
  })

  await t.test('cancel displays only the cancel loading state', async () => {
    await page.evaluate(() => { window.__pollReady = new Promise(resolve => { window.__releasePoll = resolve }) })
    const pollsBefore = calls.filter(call => call.body && JSON.parse(call.body).operation === 'getTask').length
    await page.waitForFunction(() => window.__pollReady !== undefined)
    for (let n = 0; n < 30 && calls.filter(call => call.body && JSON.parse(call.body).operation === 'getTask').length === pollsBefore; n++)
      await page.waitForTimeout(100)
    assert.ok(calls.filter(call => call.body && JSON.parse(call.body).operation === 'getTask').length > pollsBefore)
    await page.evaluate(() => { window.__cancelReady = new Promise(resolve => { window.__releaseCancel = resolve }) })
    await page.getByRole('button', { name: '取消任务', exact: true }).click()
    await page.getByRole('button', { name: '取消中…', exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '启动中…', exact: true }).count(), 0)
    await page.evaluate(() => window.__releaseCancel())
    await page.getByRole('button', { name: '取消任务', exact: true }).waitFor()
    await page.evaluate(() => window.__releasePoll())
    await page.waitForTimeout(250)
    assert.equal(await page.getByText('已取消', { exact: true }).count(), 1)
    assert.equal(await page.getByRole('button', { name: '取消任务', exact: true }).isDisabled(), true)
  })

  await t.test('reauthorization sends foreground task options without import settings', async () => {
    await page.getByRole('button', { name: '关闭', exact: true }).click()
    const row = page.getByRole('row').filter({ hasText: 'fixture@example.com' })
    await row.getByRole('button', { name: '重新授权', exact: true }).click()
    await page.getByText('已开始重新授权', { exact: true }).waitFor()
    const body = JSON.parse(calls.find(call => call.body && JSON.parse(call.body).operation === 'reauthorize').body)
    assert.equal(body.accountId, 'fixture')
    assert.equal(body.authorizationConcurrency, 4)
    assert.equal(body.inactivityTimeoutSeconds, 60)
    assert.equal('settings' in body, false)
  })

  await t.test('a screenshot authorization failure clears the image and stops automatic task polling', async () => {
    await page.getByRole('button', { name: '关闭', exact: true }).click()
    await page.evaluate(() => { window.__reauthorizeRunning = true })
    await page.getByRole('row').filter({ hasText: 'fixture@example.com' }).getByRole('button', { name: '重新授权', exact: true }).click()
    await page.getByAltText('等待人工验证的浏览器画面').waitFor()
    await page.evaluate(() => { window.__rejectScreenOneOnce = 401 })
    await page.clock.fastForward(1501)
    await page.getByText('fixture screen expired', { exact: true }).waitFor()
    await page.getByAltText('等待人工验证的浏览器画面').waitFor({ state: 'detached' })
    const pollsAfterUnauthorized = calls.filter(call => call.body && JSON.parse(call.body).operation === 'getTask').length
    await page.clock.fastForward(6000)
    await page.waitForTimeout(100)
    assert.equal(calls.filter(call => call.body && JSON.parse(call.body).operation === 'getTask').length, pollsAfterUnauthorized)
  })
})
