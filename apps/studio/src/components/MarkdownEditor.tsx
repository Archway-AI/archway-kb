'use client'

import { useEffect, useRef } from 'react'
import { EditorState } from '@codemirror/state'
import { EditorView, keymap, lineNumbers, highlightActiveLine, tooltips } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { linter, lintGutter, type Diagnostic } from '@codemirror/lint'
import { splitFrontmatter } from '../kb/markdown.ts'
import { foldedRanges, codeFolding, foldEffect, HighlightStyle, syntaxHighlighting } from '@codemirror/language'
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

function hiddenLines(state: EditorState) {
  const fold = foldedRanges(state).iter()
  return fold.value && fold.from === 0 ? state.doc.lineAt(fold.to).number - Number(fold.to === state.doc.lineAt(fold.to).from) : 0
}

export function checkSelection(state: EditorState, from: number, to: number) {
  const position = (offset: number) => {
    const prefix = state.sliceDoc().slice(0, offset)
    return prefix.split(state.lineBreak).join('\n').length
  }
  return { anchor: position(from), head: position(to) }
}

export interface MarkdownEditorHandle {
  select: (from: number, to: number) => void
  /** Replaces the whole text as one undoable edit (the frontmatter drawer writes back through this). */
  replaceAll: (text: string) => void
}

export function MarkdownEditor({
  initialText,
  bodyFirst = false,
  lint,
  onChange,
  onReady,
  onFoldChange,
  complete,
}: {
  initialText: string
  /** Start a question draft at its heading. Details remain accessible through the form. */
  bodyFirst?: boolean
  lint: (text: string) => LintDiagnostic[]
  onChange: (text: string) => void
  onFoldChange?: (lines: number) => void
  onReady?: (handle: MarkdownEditorHandle) => void
  /** Ranked link targets for what follows an open `[[`. Without it, `[[` does nothing special. */
  complete?: (query: string) => WikilinkOption[]
}) {
  const host = useRef<HTMLDivElement>(null)
  const latest = useRef({ lint, onChange, onReady, onFoldChange, complete })
  useEffect(() => {
    latest.current = { lint, onChange, onReady, onFoldChange, complete }
  })

  useEffect(() => {
    const parent = host.current
    if (!parent) return
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: initialText,
        extensions: [
          EditorState.lineSeparator.of(initialText.includes('\r\n') ? '\r\n' : '\n'),
          codeFolding(bodyFirst ? { placeholderDOM: () => document.createElement('span') } : { placeholderText: 'Show file details' }),
          lineNumbers({ formatNumber(line, state) {
            const hidden = hiddenLines(state)
            if (bodyFirst && hidden && line === 1) return '1'
            return line <= hidden ? '' : String(line - hidden)
          } }),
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
    const offset = splitFrontmatter(view.state.doc.toString()).bodyOffset
    const problem = latest.current.lint(initialText).find(d => d.rule === 'frontmatter-yaml')
    if (problem) {
      view.dispatch({ selection: checkSelection(view.state, problem.from, problem.from), scrollIntoView: true })
    } else if (offset > 0) {
      view.dispatch({
        effects: foldEffect.of({ from: 0, to: bodyFirst ? offset : offset - 1 }),
        selection: bodyFirst ? { anchor: offset } : undefined,
      })
    }
    latest.current.onReady?.({
      select: (from, to) => {
        const selection = checkSelection(view.state, from, to)
        view.dispatch({ selection, scrollIntoView: true })
        view.focus()
      },
      replaceAll: (next) => {
        const head = Math.min(view.state.selection.main.head, next.length)
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next }, selection: { anchor: head } })
      },
    })
    return () => view.destroy()
    // The editor owns its text after mount; initialText only seeds it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return <div className="ks-editor__host" data-testid="editor" ref={host} />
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
