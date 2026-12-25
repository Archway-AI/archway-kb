'use client'

import { useEffect, useRef } from 'react'
import { EditorState } from '@codemirror/state'
import { EditorView, keymap, lineNumbers, highlightActiveLine } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { linter, lintGutter, type Diagnostic } from '@codemirror/lint'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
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
  { tag: [t.comment, t.meta, t.processingInstruction], color: 'var(--ds-dim)' },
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
  '&.cm-focused': { outline: '2px solid var(--ds-focus, var(--ds-foreground))', outlineOffset: '2px' },
  '.cm-scroller': { fontFamily: 'var(--ds-font-mono)', fontSize: '13px', lineHeight: '1.6', overflow: 'auto' },
  '.cm-content': { caretColor: 'var(--ds-accent)', padding: '8px 0' },
  '.cm-cursor': { borderLeftColor: 'var(--ds-accent)' },
  '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--ds-muted, var(--ds-line))', borderRight: '1px solid var(--ds-line)' },
  '.cm-activeLine': { backgroundColor: 'var(--ds-subtle)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--ds-accent-soft)' },
  '.cm-lintRange-error': { backgroundImage: 'none', textDecoration: 'underline wavy var(--ds-danger)' },
  '.cm-lintRange-warning': { backgroundImage: 'none', textDecoration: 'underline wavy var(--ds-warning)' },
  '.cm-lintRange-info': { backgroundImage: 'none', textDecoration: 'underline wavy var(--ds-accent)' },
  '.cm-tooltip': { backgroundColor: 'var(--ds-card)', border: '1px solid var(--ds-line)', borderRadius: 'var(--ds-radius-md)' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': { fontFamily: 'var(--ds-font-sans)', fontSize: '13px', maxHeight: '16rem' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': { padding: '4px 8px' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--ds-accent-soft)', color: 'var(--ds-foreground)' },
  '.cm-completionDetail': { fontFamily: 'var(--ds-font-mono)', fontSize: '11px', fontStyle: 'normal', color: 'var(--ds-dim)', marginLeft: '8px' },
})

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
  complete,
}: {
  initialText: string
  lint: (text: string) => LintDiagnostic[]
  onChange: (text: string) => void
  onReady?: (handle: MarkdownEditorHandle) => void
  /** Ranked link targets for what follows an open `[[`. Without it, `[[` does nothing special. */
  complete?: (query: string) => WikilinkOption[]
}) {
  const host = useRef<HTMLDivElement>(null)
  const latest = useRef({ lint, onChange, onReady, complete })
  useEffect(() => {
    latest.current = { lint, onChange, onReady, complete }
  })

  useEffect(() => {
    const parent = host.current
    if (!parent) return
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: initialText,
        extensions: [
          lineNumbers(),
          highlightActiveLine(),
          history(),
          autocompletion({ override: [(ctx: CompletionContext) => wikilinkSource(ctx, latest.current.complete)], icons: false, activateOnTyping: true }),
          keymap.of([...completionKeymap, ...defaultKeymap, ...historyKeymap]),
          markdown(),
          syntaxHighlighting(highlight),
          EditorView.lineWrapping,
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
            if (u.docChanged) latest.current.onChange(u.state.doc.toString())
          }),
          theme,
        ],
      }),
    })
    latest.current.onReady?.({
      select: (from, to) => {
        const len = view.state.doc.length
        view.dispatch({ selection: { anchor: Math.min(from, len), head: Math.min(to, len) }, scrollIntoView: true })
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
    options: options.map((o, i) => ({ label: o.title, detail: o.uri, apply: o.insert, boost: options.length - i, type: 'text' })),
  }
}
