'use client'

import { useEffect, useRef } from 'react'
import { EditorState } from '@codemirror/state'
import { EditorView, keymap, lineNumbers, highlightActiveLine } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { linter, lintGutter, type Diagnostic } from '@codemirror/lint'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags as t } from '@lezer/highlight'
import type { LintDiagnostic } from '../kb/lint.ts'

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
})

export interface MarkdownEditorHandle {
  select: (from: number, to: number) => void
}

export function MarkdownEditor({
  initialText,
  lint,
  onChange,
  onReady,
}: {
  initialText: string
  lint: (text: string) => LintDiagnostic[]
  onChange: (text: string) => void
  onReady?: (handle: MarkdownEditorHandle) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const latest = useRef({ lint, onChange, onReady })
  useEffect(() => {
    latest.current = { lint, onChange, onReady }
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
          keymap.of([...defaultKeymap, ...historyKeymap]),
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
    })
    return () => view.destroy()
    // The editor owns its text after mount; initialText only seeds it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return <div className="ks-editor__host" data-testid="editor" ref={host} />
}
