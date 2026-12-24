/** One H1 > H2 > H3 section of a document, as stored in kb_law_chunks. */
export interface KbChunkDraft {
  ord: number
  heading_path: string[]
  breadcrumb: string
  anchor: string
  body: string
}

const HEADING = /^(#{1,3})[ \t]+(.+?)[ \t#]*$/
const FENCE = /^[ \t]{0,3}(```|~~~)/

export const breadcrumbOf = (headingPath: readonly string[]): string => headingPath.join(' > ')

const slugOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, '')
    .trim()
    .replace(/[ _]+/g, '-')

/**
 * Splits Markdown into sections at H1-H3 headings outside code fences. H4 and
 * deeper stay in the body. Anchors follow GitHub's slug-and-suffix rule, so the
 * same input always yields the same chunks, breadcrumbs and anchors.
 */
export function chunkSections(markdown: string): KbChunkDraft[] {
  const sections: Array<{ path: string[]; anchor: string; lines: string[] }> = []
  const used = new Map<string, number>()
  let current = { path: [] as string[], anchor: '', lines: [] as string[] }
  let fence: string | null = null

  for (const line of markdown.split(/\r?\n/)) {
    const f = FENCE.exec(line)
    if (f) fence = fence === null ? f[1] : fence === f[1] ? null : fence
    const h = fence === null && !f ? HEADING.exec(line) : null
    if (!h) {
      current.lines.push(line)
      continue
    }
    sections.push(current)
    const depth = h[1].length
    const path = [...current.path.slice(0, depth - 1), h[2]]
    const base = slugOf(h[2])
    const n = used.get(base) ?? 0
    used.set(base, n + 1)
    current = { path, anchor: n === 0 ? base : `${base}-${n}`, lines: [] }
  }
  sections.push(current)

  return sections
    .map((s) => ({ ...s, body: s.lines.join('\n').trim() }))
    .filter((s) => s.body.length > 0)
    .map((s, ord) => ({
      ord,
      heading_path: s.path,
      breadcrumb: breadcrumbOf(s.path),
      anchor: s.anchor,
      body: s.body,
    }))
}
