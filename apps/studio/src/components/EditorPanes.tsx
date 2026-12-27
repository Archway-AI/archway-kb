'use client'

import { useState, useEffect, useMemo, type ReactNode } from 'react'
import { TriangleAlert } from 'lucide-react'
import { splitFrontmatter } from '../kb/markdown.ts'
import type { LintDiagnostic } from '../kb/lint.ts'

import { useUrlState } from '../kb/url-state.ts'
import { MarkdownPreview } from './DocBody.tsx'
import { Segmented } from './Segmented.tsx'

export type EditorPane = 'write' | 'preview' | 'split'
const PANES: readonly { id: EditorPane; label: string }[] = [
  { id: 'write', label: 'Write' },
  { id: 'split', label: 'Side by side' },
  { id: 'preview', label: 'Preview' },
]

export function useChecks(text: string, lint: (text: string) => LintDiagnostic[]) {
  const [checked, setChecked] = useState(text)
  useEffect(() => {
    if (checked === text) return
    const timer = setTimeout(() => setChecked(text), 150)
    return () => clearTimeout(timer)
  }, [checked, text])
  const diagnostics = useMemo(() => lint(checked), [checked, lint])
  return { checking: checked !== text, diagnostics }
}

export function useEditorPane(): [EditorPane, (p: EditorPane) => void] {
  const [q, setQ] = useUrlState({ pane: '' })
  const pane = q.pane === 'preview' || q.pane === 'split' ? q.pane : 'write'
  return [pane, (p) => setQ({ pane: p })]
}

export function EditorToolbar({
  pane,
  onPane,
  onFrontmatter,
}: {
  pane: EditorPane
  onPane: (p: EditorPane) => void
  onFrontmatter?: (button: HTMLButtonElement) => void
}) {
  return (
    <div className="ks-editor__toolbar">
      <Segmented label="Editor view" value={pane} onChange={onPane} options={PANES} testId="editor-pane" />
      <span className="ks-editor__toolbar-spacer" />
      {onFrontmatter && <button type="button" className="ks-btn" onClick={(e) => onFrontmatter(e.currentTarget)} data-testid="frontmatter-open">
        Details
      </button>}
    </div>
  )
}

/** The editor and its preview. The editor stays mounted in Preview (hidden) so its text and undo history live on. */
export function EditorPanes({ pane, editor, text, knownUris, excerpt }: { excerpt?: string | undefined; pane: EditorPane; editor: ReactNode; text: string; knownUris: ReadonlySet<string> }) {
  return (
    <div className="ks-editor__panes" data-pane={pane}>
      <div hidden={pane === 'preview'}>{editor}</div>
      {excerpt !== undefined ? (
        <div className="ks-md-preview ks-edit-excerpt">
          <p>{(excerpt || splitFrontmatter(text).body.split('\n').find(line => line.trim() && !line.startsWith('#')))?.replace(/^#{1,6}\s+/, '')}</p>
        </div>
      ) : pane !== 'write' ? <MarkdownPreview body={splitFrontmatter(text).body} knownUris={knownUris} /> : null}
    </div>
  )
}

export function DiagnosticList({
  text,
  checking,
  diagnostics,
  checks = false,
  hiddenLines = 0,
  onPick,
}: {
  text: string
  checking: boolean
  checks?: boolean
  hiddenLines?: number
  diagnostics: readonly LintDiagnostic[]
  onPick: (d: LintDiagnostic) => void
}) {
  const lineAt = (offset: number) => {
    const line = text.slice(0, offset).split('\n').length
    return line > hiddenLines ? line - hiddenLines : line
  }
  if (checking) return <p role="status">Checking…</p>
  if (!diagnostics.length) return <p className="ks-checks-ok"><span aria-hidden>✓</span> No problems found</p>
  return (
    <>
      <ul className="ks-editor__diags">
        {diagnostics.map((d, i) => (
          <li key={`${d.rule}:${d.from}:${i}`}>
            <button
              type="button"
              className="ks-editor__diag"
              data-testid="lint-diagnostic"
              data-severity={d.severity}
              data-rule={d.rule}
              onClick={() => onPick(d)}
            >
              <TriangleAlert size={14} aria-label={d.severity === 'error' ? 'Problem' : 'Note'} />
              {checks ? <span>{diagnosticText(d)}<small className="block ks-muted">Line {lineAt(d.from)}</small></span> :
                <span>Line {lineAt(d.from)} · {diagnosticText(d)}</span>}
            </button>
          </li>
        ))}
      </ul>
    </>
  )
}

function diagnosticText(d: LintDiagnostic) {
  switch (d.rule) {
    case 'pod-boundary': return 'This link crosses a restricted collection boundary. Remove it.'
    case 'wikilink-broken': return 'No document called ' + d.message.split('/').at(-1)?.replace(/\.md\.$/, '').replaceAll('-', ' ')
    case 'personal-path': return 'This is a folder on one computer. Other people cannot open it.'
    case 'raw-secret': return 'This looks like a password or key. Remove it.'
    default: return d.message
  }
}
