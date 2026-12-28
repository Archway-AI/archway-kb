'use client'

import { useEffect, useRef, useState } from 'react'
import { Compartment, EditorSelection, EditorState, type Range, type Transaction } from '@codemirror/state'
import { Decoration, EditorView, keymap, lineNumbers, highlightActiveLine, tooltips } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, isolateHistory, undo } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { linter, lintGutter, type Diagnostic } from '@codemirror/lint'
import { splitFrontmatter } from '../kb/markdown.ts'
import { syntaxTree, unfoldAll, foldedRanges, codeFolding, foldEffect, unfoldEffect, HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { autocompletion, completionKeymap, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete'
import { tags as t } from '@lezer/highlight'
import type { LintDiagnostic } from '../kb/lint.ts'
import { OPEN_WIKILINK_RE, type WikilinkOption } from '../kb/wikilink-complete.ts'

/** Token colors from the design tokens, so the editor follows light and dark with the page. */
const highlight = HighlightStyle.define([
  { tag: [t.heading, t.heading1, t.heading2, t.heading3, t.heading4, t.heading5, t.heading6], color: 'var(--ds-foreground)', fontWeight: '600' },
  { tag: [t.link, t.url], color: 'var(--ds-accent)' },
  { tag: [t.propertyName, t.definition(t.propertyName), t.atom], color: 'var(--ds-muted)' },
  { tag: [t.monospace], fontFamily: 'var(--ds-font-mono)' },
  { tag: [t.comment, t.meta], color: 'var(--ds-dim)' },
  { tag: [t.processingInstruction, t.contentSeparator], color: 'var(--ds-foreground)', fontWeight: '400' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strong, fontWeight: '600' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
])

const theme = EditorView.theme({
  '&': {
    color: 'var(--ds-foreground)',
    backgroundColor: 'var(--ds-card)',
    border: '1px solid var(--ds-line)',
    borderRadius: 'var(--ds-radius-md)',
    maxWidth: '100%',
    minHeight: '420px',
    maxHeight: '70vh',
  },
  '&.cm-focused': { outline: 'none', borderColor: 'var(--ds-muted)' },
  '.cm-scroller': { fontFamily: 'var(--ds-font-mono)', fontSize: '13px', lineHeight: '1.6', overflow: 'auto' },
  '.cm-content': { caretColor: 'var(--ds-accent)', padding: '8px 0' },
  '.cm-cursor': { borderLeftColor: 'var(--ds-accent)' },
  '.cm-gutters': { fontFamily: 'var(--ds-font-sans)', fontSize: '12px', backgroundColor: 'transparent', color: 'var(--ds-dim)', borderRight: '1px solid var(--ds-line)' },
  '.cm-activeLine': { backgroundColor: 'var(--ds-subtle)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--ds-accent-soft)' },
  '.cm-lintRange-error': { backgroundImage: 'none', textDecoration: 'underline wavy var(--ds-danger)' },
  '.cm-lintRange-warning': { backgroundImage: 'none', textDecoration: 'underline wavy var(--ds-warning)' },
  '.cm-lintRange-info': { backgroundImage: 'none', textDecoration: 'underline wavy var(--ds-accent)' },
  '.cm-tooltip': { backgroundColor: 'var(--ds-card)', border: '1px solid var(--ds-line)', borderRadius: 'var(--ds-radius-md)' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': { fontFamily: 'var(--ds-font-sans)', fontSize: '14px', minWidth: 'min(22rem, 80vw)', maxHeight: '16rem' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': { padding: '4px 8px' },
  '.cm-tooltip.cm-tooltip-autocomplete': { border: '1px solid var(--ds-line)', overflow: 'hidden' },
  '.cm-completionLabel': { fontWeight: '500' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--ds-card)', color: 'var(--ds-foreground)' },
  '.cm-completionDetail': { fontFamily: 'var(--ds-font-sans)', fontSize: '13px', marginTop: '4px', fontStyle: 'normal', color: 'var(--ds-dim)', marginLeft: '0' },
})

/** Only decorate source ranges. CodeMirror owns the original text and undo history. */
export function writingDecorations(state: EditorState) {
  const marks: Range<Decoration>[] = []
  const mark = (from: number, to: number, name: string) => {
    if (to > from) marks.push(Decoration.mark({ class: 'ks-write-' + name }).range(from, to))
  }
  syntaxTree(state).iterate({
    enter({ name, from, to, node }) {
      if (name === 'FencedCode' || name === 'CodeBlock' || name === 'InlineCode') {
        mark(from, to, 'code')
        return false
      }
      if (name.startsWith('ATXHeading')) mark(from, to, name === 'ATXHeading1' ? 'title' : 'heading')
      if (name === 'HeaderMark' || name === 'EmphasisMark') mark(from, to, 'sign')
      if (name === 'ListMark' && !/^\d/.test(state.sliceDoc(from, to))) mark(from, to, 'bullet')
      if (name === 'Link' && state.doc.sliceString(from, from + 2) !== '[[') {
        const end = node.getChild('LinkMark', 'LinkMark')
        if (end && end.to < to) {
          mark(from, from + 1, 'sign')
          mark(end.from, to, 'sign')
          mark(from + 1, end.from, 'link')
        }
      }
    },
  })
  for (const match of state.doc.toString().matchAll(/\[\[([^\]\n|]+)\|([^\]\n]+)\]\]/g)) {
    const start = match.index
    if (/Code/.test(syntaxTree(state).resolveInner(start, 1).name)) continue
    const label = start + match[1].length + 3
    const end = start + match[0].length
    mark(start, label, 'sign')
    mark(label, end - 2, 'link')
    mark(end - 2, end, 'sign')
  }
  return Decoration.set(marks, true)
}

function detailsFold(state: EditorState) {
  const offset = splitFrontmatter(state.doc.toString()).bodyOffset
  const fold = foldedRanges(state).iter()
  const effects = []
  if (fold.value) effects.push(unfoldEffect.of({ from: fold.from, to: fold.to }))
  if (offset) effects.push(foldEffect.of({ from: 0, to: offset }))
  return {
    effects,
    selection: state.selection.ranges.some(r => r.from < offset) ? { anchor: offset } : undefined,
  }
}

// Write guards edits at dispatch because CodeMirror history bypasses filters.
export function protectDetails(tr: Transaction) {
  if (tr.isUserEvent('undo') || tr.isUserEvent('redo')) {
    // Restore the entire step, including its history annotations. The restored
    // file may have a different delimiter position or no details at all.
    return tr.startState.update(tr, { sequential: true, filter: false, ...detailsFold(tr.state) })
  }
  const fold = foldedRanges(tr.startState).iter()
  if (!fold.value || fold.from !== 0) return tr
  const start = fold.to
  let touches = false
  tr.changes.iterChangedRanges(from => { if (from < start) touches = true })
  if (touches) return null
  const { ranges, mainIndex } = tr.newSelection
  const needsBreak = start === tr.startState.doc.length && tr.startState.doc.lineAt(start).from !== start
  if (needsBreak && (tr.docChanged || tr.isUserEvent('input.prepareComposition'))) {
    // The closing delimiter was the last line. Keep its separator in the same
    // undo step as the first input, including paste, drop and composition.
    const separator = tr.docChanged && tr.newDoc.lineAt(start).to === start ? 0 : 1
    return tr.startState.update(tr, {
      sequential: true,
      changes: separator ? { from: start, insert: tr.startState.lineBreak } : undefined,
    }, {
      sequential: true,
      selection: EditorSelection.create(ranges.map(r =>
        EditorSelection.range(Math.max(start + 1, r.anchor + separator), Math.max(start + 1, r.head + separator))), mainIndex),
      effects: [unfoldEffect.of({ from: 0, to: start }), foldEffect.of({ from: 0, to: start + 1 })],
    })
  }
  if (ranges.every(range => range.from >= start)) return tr
  if (tr.docChanged) return null
  return tr.startState.update({
    selection: EditorSelection.create(ranges.map(r =>
      EditorSelection.range(Math.max(start, r.anchor), Math.max(start, r.head))), mainIndex),
    scrollIntoView: tr.scrollIntoView,
  })
}

export const clipboardLines = EditorView.clipboardInputFilter.of((text, state) =>
  text.replace(/\r\n?|\n/g, state.lineBreak))

const preparedBody = new WeakMap<EditorView, EditorState['doc']>()

const writing = [
  // Changing the folded range during IME composition replaces the DOM node
  // that holds provisional text. Prepare the boundary before that node exists.
  EditorView.domEventHandlers({
    compositionstart(_event, view) {
      const before = view.state.doc
      view.dispatch({ userEvent: 'input.prepareComposition' })
      if (view.state.doc !== before) preparedBody.set(view, view.state.doc)
    },
    compositionend(event, view) {
      const empty = preparedBody.get(view)
      preparedBody.delete(view)
      if (empty && !event.data) queueMicrotask(() => {
        // Only remove our separator when the composition left no text.
        if (view.state.doc.eq(empty)) undo(view)
      })
    },
  }),
  EditorView.atomicRanges.of(view => foldedRanges(view.state)),
  EditorView.editorAttributes.of({ class: 'ks-writing' }),
  EditorView.decorations.compute(['doc'], writingDecorations),
  lineNumbers({ formatNumber(line, state) {
    const hidden = hiddenLines(state)
    return line === 1 ? '1' : String(line - hidden)
  } }),
]

function hiddenLines(state: EditorState) {
  const fold = foldedRanges(state).iter()
  return fold.value && fold.from === 0 ? state.doc.lineAt(fold.to).number - Number(fold.to === state.doc.lineAt(fold.to).from) : 0
}

export function checkSelection(state: EditorState, from: number, to: number) {
  const position = (offset: number) => {
    const prefix = state.sliceDoc().slice(0, offset)
    return prefix.split(state.lineBreak).join('\n').length
  }
  const anchor = position(from)
  const fold = foldedRanges(state).iter()
  return { anchor, head: position(to), inDetails: !!fold.value && anchor >= fold.from && anchor < fold.to }
}

export interface MarkdownEditorHandle {
  select: (from: number, to: number) => void
  /** Replaces the whole text as one undoable edit (the frontmatter drawer writes back through this). */
  replaceAll: (text: string) => void
}

export function MarkdownEditor({
  initialText,
  lint,
  onChange,
  onReady,
  onFoldChange,
  complete,
}: {
  initialText: string
  lint: (text: string) => LintDiagnostic[]
  onChange: (text: string) => void
  onFoldChange?: (lines: number) => void
  onReady?: (handle: MarkdownEditorHandle) => void
  /** Ranked link targets for what follows an open `[[`. Without it, `[[` does nothing special. */
  complete?: (query: string) => WikilinkOption[]
}) {
  const [raw, setRaw] = useState(false)
  const toggle = useRef<() => void>(() => {})
  const host = useRef<HTMLDivElement>(null)
  const latest = useRef({ lint, onChange, onReady, onFoldChange, complete })
  useEffect(() => {
    latest.current = { lint, onChange, onReady, onFoldChange, complete }
  })

  useEffect(() => {
    const parent = host.current
    if (!parent) return
    const mode = new Compartment()
    const view = new EditorView({
      parent,
      dispatchTransactions(transactions, editor) {
        for (const transaction of transactions) {
          const next = mode.get(transaction.startState) === writing ? protectDetails(transaction) : transaction
          if (!next) break
          editor.update([next])
          if (next !== transaction) break
        }
      },
      state: EditorState.create({
        doc: initialText,
        extensions: [
          EditorState.lineSeparator.of(initialText.includes('\r\n') ? '\r\n' : '\n'),
          clipboardLines,
          codeFolding({ placeholderDOM: () => document.createElement('span') }),
          mode.of(writing),
          highlightActiveLine(),
          history(),
          autocompletion({ aboveCursor: true, override: [(ctx: CompletionContext) => wikilinkSource(ctx, latest.current.complete)], icons: false, activateOnTyping: true }),
          keymap.of([...completionKeymap, ...defaultKeymap, ...historyKeymap]),
          markdown(),
          syntaxHighlighting(highlight),
          EditorView.lineWrapping,
          tooltips({
            tooltipSpace: view => {
              const { left, right } = view.dom.getBoundingClientRect()
              return { left: left + 4, right: right - 4, top: 0, bottom: window.innerHeight }
            },
          }),
          lintGutter(),
          linter(
            (v): Diagnostic[] => {
              const len = v.state.doc.length
              return latest.current.lint(v.state.doc.toString()).map((d) => ({
                from: Math.min(d.from, len),
                to: Math.min(Math.max(d.to, d.from), len),
                severity: d.severity,
                source: d.rule,
                message: d.message,
              }))
            },
            { delay: 150 }
          ),
          EditorView.updateListener.of((u) => {
            const hidden = hiddenLines(u.state)
            if (hidden !== hiddenLines(u.startState)) latest.current.onFoldChange?.(hidden)
            if (u.docChanged) latest.current.onChange(u.state.sliceDoc())
          }),
          theme,
        ],
      }),
    })
    const foldDetails = () => view.dispatch(detailsFold(view.state))
    const problem = latest.current.lint(initialText).find(d => d.rule === 'frontmatter-yaml')
    const showSource = () => {
      unfoldAll(view)
      view.dispatch({ effects: mode.reconfigure(lineNumbers()) })
      setRaw(true)
      view.focus()
    }
    if (problem) {
      showSource()
      view.dispatch({ selection: checkSelection(view.state, problem.from, problem.from), scrollIntoView: true })
    } else foldDetails()
    toggle.current = () => {
      if (mode.get(view.state) === writing) showSource()
      else {
        view.dispatch({ effects: mode.reconfigure(writing) })
        foldDetails()
        setRaw(false)
        view.focus()
      }
    }
    latest.current.onReady?.({
      select: (from, to) => {
        const selection = checkSelection(view.state, from, to)
        if (selection.inDetails) showSource()
        view.dispatch({ selection, scrollIntoView: true })
        view.focus()
      },
      replaceAll: (next) => {
        // Details and draft restoration explicitly replace the whole file.
        unfoldAll(view)
        const insert = view.state.toText(next)
        const head = Math.min(view.state.selection.main.head, insert.length)
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert }, selection: { anchor: head }, annotations: isolateHistory.of('full') })
        if (mode.get(view.state) === writing) foldDetails()
      },
    })
    return () => view.destroy()
    // The editor owns its text after mount; initialText only seeds it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return <div className="ks-editor__host" data-testid="editor">
    <div ref={host} />
    <button type="button" className="ks-source-toggle" data-testid="source-toggle" aria-pressed={raw}
      onClick={() => toggle.current()}>{raw ? 'Back to Write' : 'For developers'}</button>
  </div>
}

/** `[[` opens a completion over link targets; picking one writes `[[pod://…|Title]]`, eating an auto-typed `]]`. */
function wikilinkSource(ctx: CompletionContext, complete: ((query: string) => WikilinkOption[]) | undefined): CompletionResult | null {
  if (!complete) return null
  const line = ctx.state.doc.lineAt(ctx.pos)
  const m = OPEN_WIKILINK_RE.exec(line.text.slice(0, ctx.pos - line.from))
  if (!m) return null
  const from = line.from + m.index
  const after = ctx.state.sliceDoc(ctx.pos, ctx.pos + 2)
  const to = after === ']]' ? ctx.pos + 2 : ctx.pos
  const options = complete(m[1] ?? '')
  if (options.length === 0) return null
  return {
    from,
    to,
    filter: false,
    options: options.map((o, i) => ({ label: o.title, detail: `${o.collection ?? o.uri.split('/')[2]} · ${o.detail}`, apply: o.insert, boost: options.length - i, type: 'text' })),
  }
}
