import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { chromium } from 'playwright'

test('credential copying works in the RS opaque sandbox', async t => {
  const server = createServer((_request, response) => response.end('<!doctype html><html><body></body></html>'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  t.after(() => page.close())
  await page.goto(`http://127.0.0.1:${server.address().port}/`)

  async function sandbox(script) {
    const source = `<!doctype html><html><body><dialog id="modal"><button id="copy" type="button">Copy dummy</button><input id="focus" value="fixture focus"></dialog><script type="module">document.querySelector('dialog').showModal();${script}</script></body></html>`
    await page.evaluate(html => {
      const frame = document.createElement('iframe')
      frame.sandbox = 'allow-scripts'
      frame.srcdoc = html
      document.body.replaceChildren(frame)
    }, source)
    const frame = page.frameLocator('iframe')
    await frame.getByRole('button', { name: 'Copy dummy' }).waitFor()
    return frame
  }

  await t.test('the real async Clipboard API rejects a click inside allow-scripts without clipboard permission', async () => {
    const frame = await sandbox(`
      document.querySelector('#copy').addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText('sandbox-fixture-only');
          document.body.dataset.result = 'succeeded';
        } catch (cause) {
          document.body.dataset.result = cause.name;
        }
      });
    `)
    await frame.getByRole('button', { name: 'Copy dummy' }).click()
    await frame.locator('body').evaluate(async body => {
      while (!body.dataset.result) await new Promise(resolve => setTimeout(resolve, 5))
    })
    const result = await frame.locator('body').getAttribute('data-result')
    assert.equal(result, 'NotAllowedError')
    assert.equal(await frame.locator('body').evaluate(() => location.origin), 'null')
  })

  await t.test('the actual helper falls back to native copy, restores focus and removes temporary text', async () => {
    const helper = await readFile(new URL('../../frontend/src/clipboard.mjs', import.meta.url), 'utf8')
    const moduleUrl = `data:text/javascript;base64,${Buffer.from(helper).toString('base64')}`
    const frame = await sandbox(`
      import { copyText } from ${JSON.stringify(moduleUrl)};
      const nativeWrite = navigator.clipboard.writeText.bind(navigator.clipboard);
      navigator.clipboard.writeText = async text => {
        try { await nativeWrite(text); }
        catch (cause) { window.modernFailure = cause.name; throw cause; }
      };
      const nativeCommand = document.execCommand.bind(document);
      document.execCommand = command => {
        const selected = document.activeElement;
        const result = nativeCommand(command);
        window.nativeCopy = { command, result, text: selected.value, start: selected.selectionStart, end: selected.selectionEnd, dialog: selected.closest('dialog[open]')?.id };
        window.temporaryInput = selected;
        return result;
      };
      document.querySelector('#copy').addEventListener('click', async () => {
        const focus = document.querySelector('#focus');
        focus.focus(); focus.setSelectionRange(2, 7);
        try {
          await copyText('sandbox-fixture-only');
          document.body.dataset.result = 'copied';
        } catch (cause) {
          document.body.dataset.result = 'failed';
        }
      });
    `)
    await frame.getByRole('button', { name: 'Copy dummy' }).click()
    await frame.locator('body').evaluate(async body => {
      while (!body.dataset.result) await new Promise(resolve => setTimeout(resolve, 5))
    })
    assert.deepEqual(await frame.locator('body').evaluate(() => ({
      result: document.body.dataset.result,
      modernFailure: window.modernFailure,
      nativeCopy: window.nativeCopy,
      textareaCount: document.querySelectorAll('textarea').length,
      temporaryConnected: window.temporaryInput?.isConnected,
      temporaryValue: window.temporaryInput?.value,
      focus: document.activeElement?.id,
      selection: [document.activeElement?.selectionStart, document.activeElement?.selectionEnd],
      retainedText: document.body.innerText.includes('sandbox-fixture-only'),
    })), {
      result: 'copied',
      modernFailure: 'NotAllowedError',
      nativeCopy: { command: 'copy', result: true, text: 'sandbox-fixture-only', start: 0, end: 20, dialog: 'modal' },
      textareaCount: 0,
      temporaryConnected: false,
      temporaryValue: '',
      focus: 'focus',
      selection: [2, 7],
      retainedText: false,
    })
  })

  await t.test('a failed legacy copy also clears temporary text and restores focus', async () => {
    const helper = await readFile(new URL('../../frontend/src/clipboard.mjs', import.meta.url), 'utf8')
    const moduleUrl = `data:text/javascript;base64,${Buffer.from(helper).toString('base64')}`
    const frame = await sandbox(`
      import { copyText } from ${JSON.stringify(moduleUrl)};
      document.execCommand = () => { window.temporaryInput = document.activeElement; return false; };
      document.querySelector('#copy').addEventListener('click', async () => {
        document.querySelector('#focus').focus();
        try { await copyText('sandbox-fixture-only'); document.body.dataset.result = 'copied'; }
        catch { document.body.dataset.result = 'failed'; }
      });
    `)
    await frame.getByRole('button', { name: 'Copy dummy' }).click()
    await frame.locator('body').evaluate(async body => {
      while (!body.dataset.result) await new Promise(resolve => setTimeout(resolve, 5))
    })
    assert.deepEqual(await frame.locator('body').evaluate(() => ({
      result: document.body.dataset.result,
      textareaCount: document.querySelectorAll('textarea').length,
      temporaryConnected: window.temporaryInput?.isConnected,
      temporaryValue: window.temporaryInput?.value,
      focus: document.activeElement?.id,
    })), { result: 'failed', textareaCount: 0, temporaryConnected: false, temporaryValue: '', focus: 'focus' })
  })
})
