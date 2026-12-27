import { hunkHeader, type Hunk } from '../kb/diff.ts'
import './changed-lines.css'

export function ChangedLines({ hunks, plain = false }: { plain?: boolean; hunks: readonly Hunk[] }) {
  const onlyBlank = plain && hunks.length > 0 && !hunks.some(h => h.lines.some(l => l.op !== 'context' && l.text.trim()))
  return (
    <div className="ks-changes">
      {onlyBlank && <p>Only blank lines changed.</p>}
      {!hunks.length && <p>No text changes.</p>}
      {hunks.map((h) => (
        <div key={hunkHeader(h)}>
          {h.lines.map(
            (l, i) =>
              l.op !== 'context' && (!plain || l.text.trim()) && (
                <p key={i} data-op={l.op}>
                  <strong className="ks-visually-hidden">{l.op === 'del' ? 'Before' : 'After'}</strong> {plain ? l.text.replace(/^#{1,6}\s+/, '') : l.text || '(blank line)'}
                </p>
              )
          )}
        </div>
      ))}
    </div>
  )
}
