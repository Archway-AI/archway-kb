import { expect, it, vi } from 'vitest'
import { saveDraft } from '../src/kb/save-draft.ts'

it('saves the Markdown verbatim and only confirms after closing the file', async () => {
  const write = vi.fn()
  const close = vi.fn().mockRejectedValueOnce(new Error('Disk full')).mockResolvedValue(undefined)
  const pick = async () => ({ createWritable: async () => ({ write, close }) })
  await expect(saveDraft('## Draft\n', pick)).rejects.toThrow('Disk full')
  await expect(saveDraft('## Draft\n', pick)).resolves.toBe('saved')
  expect(write).toHaveBeenCalledWith('## Draft\n')
})

it('does not claim a save when the user cancels', async () => {
  expect(await saveDraft('Draft', async () => { throw new DOMException('Cancelled', 'AbortError') })).toBe('cancelled')
})
