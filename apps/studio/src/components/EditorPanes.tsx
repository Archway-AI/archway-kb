'use client'

import type { ReactNode } from 'react'
import { splitFrontmatter } from '../kb/markdown.ts'
import type { LintDiagnostic } from '../kb/lint.ts'
import { WIDE_QUERY, useMediaQuery } from '../kb/media.ts'
import { useUrlState } from '../kb/url-state.ts'
import { MarkdownPreview } from './DocBody.tsx'
import { Segmented } from './Segmented.tsx'

export type EditorPane = 'write' | 'split' | 'preview'
const PANES: readonly { id: EditorPane; label: string }[] = [
  { id: 'write', label: 'Write' },
  { id: 'split', label: 'Split' },
  { id: 'preview', label: 'Preview' },
]

/** `?pane=` when set; otherwise Split on wide screens and Write below 1280px. */
export function useEditorPane(): [EditorPane, (p: EditorPane) => void] {
  const wide = useMediaQuery(WIDE_QUERY)
  const [q, setQ] = useUrlState({ pane: '' })
  const pane: EditorPane = q.pane === 'write' || q.pane === 'split' || q.pane === 'preview' ? q.pane : wide ? 'split' : 'write'
  return [pane, (p) => setQ({ pane: p })]
}

export function EditorToolbar({ pane, onPane, onFrontmatter }: { pane: EditorPane; onPane: (p: EditorPane) => void; onFrontmatter: () => void }) {
  return (
    <div className="ks-editor__toolbar">
      <Segmented label="Editor view" value={pane} onChange={onPane} options={PANES} testId="editor-pane" />
      <span className="ks-editor__toolbar-spacer" />
      <button type="button" className="ks-btn" onClick={onFrontmatter} data-testid="frontmatter-open">
        Frontmatter
      </button>
    </div>
  )
}

/** The editor and its preview. The editor stays mounted in Preview (hidden) so its text and undo history live on. */
export function EditorPanes({ pane, editor, text, knownUris }: { pane: EditorPane; editor: ReactNode; text: string; knownUris: ReadonlySet<string> }) {
  return (
    <div className="ks-editor__panes" data-pane={pane}>
      <div hidden={pane === 'preview'}>{editor}</div>
      {pane !== 'write' ? <MarkdownPreview body={splitFrontmatter(text).body} knownUris={knownUris} /> : null}
    </div>
  )
}

export function DiagnosticList({ diagnostics, onPick }: { diagnostics: readonly LintDiagnostic[]; onPick: (d: LintDiagnostic) => void }) {
  if (diagnostics.length === 0) return <p className="ks-dim">No problems found.</p>
  return (
    <ul className="ks-editor__diags">
      {diagnostics.map((d, i) => (
        <li key={`${d.rule}:${d.from}:${i}`}>
          <button type="button" className="ks-editor__diag" data-testid="lint-diagnostic" data-severity={d.severity} data-rule={d.rule} onClick={() => onPick(d)}>
            <span className="ks-editor__sev">{d.severity}</span>
            <span className="ks-editor__rule">{d.rule}</span>
            <span className="ks-editor__msg">{d.message}</span>
          </button>
        </li>
      ))}
    </ul>
  )
}
