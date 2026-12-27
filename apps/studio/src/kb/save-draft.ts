type Picker = (options: { suggestedName: string }) => Promise<{
  createWritable: () => Promise<{ write: (value: string) => Promise<void>; close: () => Promise<void> }>
}>

/** Save only on request. Keep draft text out of shared browser storage. */
export async function saveDraft(text: string, pick?: Picker) {
  const name = 'knowledge-draft.md'
  if (!pick) {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }))
    link.download = name
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 60000)
    return 'requested'
  }
  try {
    const file = await pick({ suggestedName: name })
    const stream = await file.createWritable()
    await stream.write(text)
    await stream.close()
    return 'saved'
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return 'cancelled'
    throw error
  }
}

export function saveLocalDraft(text: string) {
  const browser = window as Window & { showSaveFilePicker?: Picker }
  return saveDraft(text, browser.showSaveFilePicker?.bind(browser))
}
