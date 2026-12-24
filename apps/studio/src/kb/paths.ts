import { parsePodUri } from '@archwayai/kb-contract'

/** pod://archway/law/policies/x.md -> ['archway', 'law', 'policies', 'x.md'] */
export function uriSegments(uri: string): string[] {
  const parsed = parsePodUri(uri)
  if (!parsed.ok) return []
  const { pod, lane, path } = parsed.value
  return [pod, lane, ...path.split('/')]
}

/** The inverse of uriSegments. Returns null when the segments do not form a valid pod:// URI. */
export function uriFromSegments(segments: readonly string[]): string | null {
  const [pod, lane, ...rest] = segments.map((s) => decodeURIComponent(s))
  if (!pod || !lane || rest.length === 0) return null
  const uri = `pod://${pod}/${lane}/${rest.join('/')}`
  return parsePodUri(uri).ok ? uri : null
}

export function podOf(uri: string): string {
  const parsed = parsePodUri(uri)
  return parsed.ok ? parsed.value.pod : ''
}

/**
 * Wikilinks: [[target]], [[target|Label]], or [[target\|Label]] inside a Markdown table, where the
 * backslash escapes the pipe and is not part of the target. Group 1 is the target, group 2 the label.
 */
export const WIKILINK_RE = /\[\[([^\]|\n]+?)\\?(?:\|([^\]\n]*))?\]\]/g

export interface Wikilink {
  /** pod:// URI, lane-relative path or bare stem, without the #heading. */
  target: string
  heading: string | null
  label: string | null
  index: number
  length: number
  /** Offset of target in the scanned text, so a rewrite can keep the rest of the link. */
  targetIndex: number
}

export function findWikilinks(text: string): Wikilink[] {
  const links: Wikilink[] = []
  for (const m of text.matchAll(WIKILINK_RE)) {
    const raw = m[1] ?? ''
    const hash = raw.indexOf('#')
    const target = (hash < 0 ? raw : raw.slice(0, hash)).trim()
    links.push({
      target,
      heading: hash < 0 ? null : raw.slice(hash + 1).trim() || null,
      label: m[2]?.trim() || null,
      index: m.index,
      length: m[0].length,
      targetIndex: m.index + 2 + (raw.length - raw.trimStart().length),
    })
  }
  return links
}
