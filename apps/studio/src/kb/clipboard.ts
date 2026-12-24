interface ClipboardEnv {
  navigator?: { clipboard?: { writeText: (text: string) => Promise<void> } }
  document?: Document
}

/** navigator.clipboard when the page may use it, else a hidden textarea and execCommand. */
export async function copyText(text: string, env: ClipboardEnv = globalThis as ClipboardEnv): Promise<boolean> {
  try {
    if (env.navigator?.clipboard) {
      await env.navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Permission denied or insecure context: fall through to execCommand.
  }
  const doc = env.document
  if (!doc) return false
  const area = doc.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  doc.body.appendChild(area)
  area.select()
  try {
    return doc.execCommand('copy')
  } catch {
    return false
  } finally {
    area.remove()
  }
}
