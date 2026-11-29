export async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return
    }
  }
  catch {
    // RS uses an opaque sandbox without permission for the async Clipboard API.
  }

  const focused = document.activeElement
  const inputSelection = focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement
    ? { start: focused.selectionStart, end: focused.selectionEnd, direction: focused.selectionDirection }
    : undefined
  const selection = document.getSelection()
  const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange()) : []
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.readOnly = true
  textarea.tabIndex = -1
  textarea.setAttribute('aria-hidden', 'true')
  Object.assign(textarea.style, { position: 'fixed', top: '0', left: '0', width: '1px', height: '1px', opacity: '0' })
  // Elements outside an open modal dialog cannot receive focus.
  const container = focused?.closest('dialog[open]') || document.body
  try {
    container.appendChild(textarea)
    textarea.focus({ preventScroll: true })
    textarea.select()
    if (!document.execCommand('copy'))
      throw new Error('复制失败')
  }
  finally {
    textarea.value = ''
    textarea.remove()
    selection?.removeAllRanges()
    for (const range of ranges)
      selection?.addRange(range)
    if (focused instanceof HTMLElement && focused.isConnected) {
      focused.focus({ preventScroll: true })
      if (inputSelection && inputSelection.start !== null && inputSelection.end !== null)
        focused.setSelectionRange(inputSelection.start, inputSelection.end, inputSelection.direction || undefined)
    }
  }
}
