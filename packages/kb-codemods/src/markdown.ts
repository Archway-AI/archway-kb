export type LineKind = 'text' | 'code' | 'table'

export interface Line {
  text: string
  /** Includes the line terminator, so joining every `raw` rebuilds the body. */
  raw: string
  kind: LineKind
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/
const TABLE_DELIM_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/

export function splitLines(body: string): Line[] {
  const lines: Line[] = []
  for (let start = 0; start < body.length; ) {
    const nl = body.indexOf('\n', start)
    const end = nl < 0 ? body.length : nl + 1
    const raw = body.slice(start, end)
    const cut = nl < 0 ? end : body.charCodeAt(nl - 1) === 13 ? nl - 1 : nl
    lines.push({ raw, text: body.slice(start, Math.max(start, cut)), kind: 'text' })
    start = end
  }
  let fence: string | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as Line
    const m = FENCE_RE.exec(line.text)
    if (fence) {
      line.kind = 'code'
      if (m && m[1]?.[0] === fence[0] && (m[1]?.length ?? 0) >= fence.length && line.text.trim() === m[1]) fence = null
      continue
    }
    if (m) {
      fence = m[1] as string
      line.kind = 'code'
      continue
    }
    const next = lines[i + 1]
    if (line.text.includes('|') && next && TABLE_DELIM_RE.test(next.text) && next.text.includes('-')) {
      let j = i
      while (j < lines.length && (lines[j] as Line).text.includes('|') && (lines[j] as Line).text.trim() !== '') {
        ;(lines[j] as Line).kind = 'table'
        j++
      }
      i = j - 1
    }
  }
  return lines
}

export interface Heading {
  level: number
  text: string
  /** Index into splitLines(body). */
  line: number
}

export function headings(lines: readonly Line[]): Heading[] {
  const out: Heading[] = []
  lines.forEach((l, i) => {
    if (l.kind !== 'text') return
    const m = /^(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(l.text)
    if (m) out.push({ level: (m[1] as string).length, text: (m[2] as string).trim(), line: i })
  })
  return out
}

export interface Wikilink {
  embed: boolean
  target: string
  anchor: string | null
  alias: string | null
  /** The separator as written: `|`, `\|`, `\\|`, or null when there is no alias. */
  separator: string | null
}

const WIKILINK_RE = /(!?)\[\[([^[\]\n]+?)\]\]/g
const CODE_SPAN_RE = /(`+)[^`]*?\1/g

export function parseWikilink(embed: boolean, inner: string): Wikilink {
  const sep = /\\*\|/.exec(inner)
  const head = sep ? inner.slice(0, sep.index) : inner
  const alias = sep ? inner.slice(sep.index + sep[0].length) : null
  const hash = head.indexOf('#')
  return {
    embed,
    target: (hash >= 0 ? head.slice(0, hash) : head).trim(),
    anchor: hash >= 0 ? head.slice(hash + 1) : null,
    alias,
    separator: sep ? sep[0] : null,
  }
}

/** Inside a table row the alias pipe must be escaped or it splits the cell. */
export function formatWikilink(link: Wikilink, inTable: boolean): string {
  const anchor = link.anchor === null ? '' : `#${link.anchor}`
  const alias = link.alias === null ? '' : `${inTable ? '\\|' : '|'}${link.alias}`
  return `${link.embed ? '!' : ''}[[${link.target}${anchor}${alias}]]`
}

export type LinkRewriter = (link: Wikilink, inTable: boolean, raw: string) => string

/** Applies `fn` to every wikilink outside fenced code and inline code spans. */
export function rewriteWikilinks(body: string, fn: LinkRewriter): string {
  if (!body.includes('[[')) return body
  const lines = splitLines(body)
  let changed = false
  for (const line of lines) {
    if (line.kind === 'code' || !line.raw.includes('[[')) continue
    const next = mapOutsideCodeSpans(line.raw, (seg) =>
      seg.replace(WIKILINK_RE, (raw, bang: string, inner: string) =>
        fn(parseWikilink(bang === '!', inner), line.kind === 'table', raw),
      ),
    )
    if (next !== line.raw) {
      line.raw = next
      changed = true
    }
  }
  return changed ? lines.map((l) => l.raw).join('') : body
}

export function forEachWikilink(body: string, fn: (link: Wikilink, inTable: boolean, raw: string) => void): void {
  rewriteWikilinks(body, (link, inTable, raw) => {
    fn(link, inTable, raw)
    return raw
  })
}

function mapOutsideCodeSpans(text: string, fn: (segment: string) => string): string {
  if (!text.includes('`')) return fn(text)
  let out = ''
  let last = 0
  for (const m of text.matchAll(CODE_SPAN_RE)) {
    out += fn(text.slice(last, m.index)) + m[0]
    last = m.index + m[0].length
  }
  return out + fn(text.slice(last))
}

/**
 * GFM cell count of a table row: split on pipes that are not backslash-escaped,
 * ignoring the optional leading and trailing pipe.
 */
export function tableCells(row: string): string[] {
  const cells: string[] = []
  let cur = ''
  for (let i = 0; i < row.length; i++) {
    const ch = row[i]
    if (ch === '\\' && i + 1 < row.length) {
      cur += ch + row[i + 1]
      i++
    } else if (ch === '|') {
      cells.push(cur)
      cur = ''
    } else cur += ch
  }
  cells.push(cur)
  const t = row.trim()
  if (t.startsWith('|')) cells.shift()
  if (t.endsWith('|') && !t.endsWith('\\|')) cells.pop()
  return cells.map((c) => c.trim())
}

/** Lowercase kebab slug: ASCII letters and digits joined by single hyphens. */
export function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}
