import { codeFolding, foldEffect, foldedRanges } from '@codemirror/language'
import { EditorState, type Transaction } from '@codemirror/state'
import { history, redo, undo } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { expect, it } from 'vitest'
import { EditorView } from '@codemirror/view'
import { writeDrawerFields } from '../src/kb/frontmatter-fields.ts'
import { splitFrontmatter } from '../src/kb/markdown.ts'
import { checkSelection, clipboardLines, protectDetails, writingDecorations } from '../src/components/MarkdownEditor.tsx'

it.each(['\n', '\r\n'])('keeps source bytes through Write, typing, paste and undo with %j', end => {
  const original = ['---', 'title: Café', '---', '# Café', '**Hello** [site](url)', '- item',
    '| A | B |', '|---|---|', '| 1 | 2 |', '```', '# code', '```', '%%unknown%%', ''].join(end)
  let state = EditorState.create({ doc: original, extensions: [EditorState.lineSeparator.of(end), history(), markdown()] })
  const render = () => writingDecorations(state).size
  expect(render()).toBeGreaterThan(2)
  expect(state.sliceDoc()).toBe(original)
  for (const [userEvent, insert] of [['input.type', 'é'], ['input.paste', end + '[[example|Title]]']]) {
    state = state.update({ changes: { from: state.doc.length, insert }, userEvent }).state
    expect(render()).toBeGreaterThan(2)
    expect(state.sliceDoc()).toBe(original + insert)
    expect(undo({ state, dispatch: tr => { state = tr.state } })).toBe(true)
    expect(state.sliceDoc()).toBe(original)
  }
})

it('rejects edits crossing hidden details and refolds restored history', () => {
  const prefix = '---\ntitle: Book\n---\n'
  const doc = prefix + 'Text'
  let state = EditorState.create({ doc, extensions: [codeFolding(), history()] })
  const dispatch = (tr: Transaction) => {
    state = protectDetails(tr)?.state ?? state
  }
  dispatch(state.update({ changes: { from: 11, insert: 'A ' } }))
  const start = prefix.length + 2
  dispatch(state.update({ effects: foldEffect.of({ from: 0, to: start }), selection: { anchor: start } }))
  const original = state.sliceDoc()
  for (const userEvent of ['input.type', 'input.paste', 'move.drop', 'delete.backward', 'input.replace.all']) {
    dispatch(state.update({ userEvent, changes: [{ from: start - 1, to: start }, { from: start + 1, insert: 'X' }] }))
    expect(state.sliceDoc()).toBe(original)
  }
  undo({ state, dispatch })
  expect(state.sliceDoc()).toBe(doc)
  expect(foldedRanges(state).iter().to).toBe(prefix.length)
  redo({ state, dispatch })
  expect(state.sliceDoc()).toBe(original)
  expect(foldedRanges(state).iter().to).toBe(start)
  dispatch(state.update({ selection: { anchor: 0, head: state.doc.length } }))
  expect(state.selection.main.from).toBe(start)
  expect(state.selection.main.to).toBe(state.doc.length)
  dispatch(state.update({ changes: { from: start, insert: 'Body' } }))
  expect(state.sliceDoc()).toBe(original.replace('Text', 'BodyText'))
  undo({ state, dispatch })
  expect(state.sliceDoc()).toBe(original)
})

it('keeps brackets on tasks and footnotes but typesets a link', () => {
  const doc = '- [x] done\n- [ ] later\nSee [^1] and [site](url)'
  const state = EditorState.create({ doc, extensions: [markdown()] })
  const signs: string[] = []
  writingDecorations(state).between(0, doc.length, (from, to, mark) => {
    if (mark.spec.class === 'ks-write-sign') signs.push(doc.slice(from, to))
  })
  expect(signs).toEqual(['[', '](url)'])
})

it('reads and retains the byte order mark when applying Details', () => {
  const text = '\uFEFF---\ntitle: Book\n---\nBody'
  expect(splitFrontmatter(text).body).toBe('Body')
  expect(writeDrawerFields(text, { title: 'Page' })).toBe(text.replace('Book', 'Page'))
})

it.each(['\n', '\r\n'])('pastes using the file separator %j', end => {
  const state = EditorState.create({ extensions: [EditorState.lineSeparator.of(end), clipboardLines] })
  const text = state.facet(EditorView.clipboardInputFilter).reduce((s, filter) => filter(s, state), 'one\r\ntwo\nthree\rfour')
  expect(text).toBe(['one', 'two', 'three', 'four'].join(end))
})

it.each(['\n', '\r\n'])('starts the body below an unterminated details line with %j', end => {
  for (const bom of ['', '\uFEFF']) {
    const doc = bom + ['---', 'title: Book', '---'].join(end)
    const state = EditorState.create({ doc, extensions: [EditorState.lineSeparator.of(end), codeFolding(), history()] })
    const start = state.doc.length
    const folded = state.update({ effects: foldEffect.of({ from: 0, to: start }), selection: { anchor: start } }).state
    for (const userEvent of ['input.type', 'input.paste', 'input.drop', 'input.type.compose']) {
      const edit = folded.update({ ...folded.replaceSelection('Hello'), userEvent })
      let next = protectDetails(edit)!.state
      expect(next.sliceDoc()).toBe(doc + end + 'Hello')
      expect(next.selection.main.head).toBe(next.doc.length)
      expect(protectDetails(next.update({ selection: { anchor: 0 } }))!.state.selection.main.head).toBe(start + 1)
      const dispatch = (tr: Transaction) => { next = protectDetails(tr)!.state }
      undo({ state: next, dispatch })
      expect(next.sliceDoc()).toBe(doc)
      expect(foldedRanges(next).iter().to).toBe(start)
      redo({ state: next, dispatch })
      expect(next.sliceDoc()).toBe(doc + end + 'Hello')
      expect(foldedRanges(next).iter().to).toBe(start + 1)
    }
  }
})

it('reveals line one for a missing frontmatter diagnostic inside a stale fold', () => {
  const prefix = '---\ntitle: Book\n---'
  const state = EditorState.create({ doc: prefix + 'Hello', extensions: [codeFolding()] })
  const folded = state.update({ effects: foldEffect.of({ from: 0, to: prefix.length }) }).state
  expect(checkSelection(folded, 0, 3)).toEqual({ anchor: 0, head: 3, inDetails: true })
  expect(checkSelection(folded, prefix.length, prefix.length).inDetails).toBe(false)
})

it('keeps the line endings of the file when a detail changes', () => {
  const crlf = '---\r\ntitle: Book\r\nowner: me # keep\r\n---\r\n# Head\r\n\r\nText\r\n'
  for (const bom of ['', '\uFEFF']) {
    const next = writeDrawerFields(bom + crlf, { title: 'New title' })
    expect(next).toBe(bom + crlf.replace('Book', 'New title'))
    expect(next.replaceAll('\r\n', '')).not.toContain('\n')
  }
  expect(writeDrawerFields('\r\n# Head\r\n', { title: 'T' })).toBe('---\r\ntitle: T\r\n---\r\n\r\n# Head\r\n')
  expect(writeDrawerFields('---\ntitle: a\n---\nx\r\n', { title: 'b' })).toBe('---\ntitle: b\n---\nx\r\n')
})
