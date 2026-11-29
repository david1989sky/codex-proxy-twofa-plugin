import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { openVault } from '../src/vault.mjs'

test('automation settings and one-time grants use the existing vault key across restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'twofa-automation-vault-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const key = randomBytes(32)
  const options = { directory: join(root, 'credentials'), keyFile: join(root, 'key') }
  await writeFile(options.keyFile, key, { mode: 0o600 })
  const vault = await openVault(options)
  const record = { version: 1, token: 'private-service-token', settings: { enabled: true },
    items: [{ accountId: 'private-account-id', code: 'private-code', verifier: 'private-verifier' }] }
  await vault.setAutomation(record)
  const contents = await readFile(join(options.directory, '.automation.json'), 'utf8')
  for (const secret of [record.token, record.items[0].accountId, record.items[0].code, record.items[0].verifier])
    assert.equal(contents.includes(secret), false)
  const reopened = await openVault(options)
  assert.deepEqual(await reopened.getAutomation(), record)
  assert.deepEqual(await readFile(options.keyFile), key)
})
