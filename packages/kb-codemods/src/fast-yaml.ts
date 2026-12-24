/**
 * A reader for the narrow YAML subset legacy wiki frontmatter uses: plain or
 * simply quoted string scalars, flow and block lists of them, and one level of
 * nested maps (`edges:`). Anything else returns FAIL and the caller uses the
 * full `yaml` parser. Accepted input must give exactly what `yaml` gives;
 * KB_CODEMODS_VERIFY_CACHE=1 cross-checks every accepted frontmatter.
 */
export const FAIL = Symbol('fail')
type Fail = typeof FAIL
type Value = string | null | string[] | Record<string, string | null | string[]>

const KEY_LINE = /^([ \t]*)([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:(?:[ \t]+(.*))?$/
const ITEM_LINE = /^([ \t]*)-(?:[ \t]+(.*))?$/
/** First character never a YAML indicator; later ones exclude `:`, `#` and flow punctuation. */
const PLAIN = /^[A-Za-z0-9_(./][A-Za-z0-9 _./()+?!'&=<>%@"-]*$/
const NOT_STRING = /^(?:[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+|[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN)|true|True|TRUE|false|False|FALSE|null|Null|NULL|~)$/

function scalar(raw: string): string | null | Fail {
  const s = raw.trim()
  if (s === '') return null
  const q = s[0]
  if ((q === '"' || q === "'") && s.length >= 2 && s.endsWith(q)) {
    const inner = s.slice(1, -1)
    return inner.includes(q) || inner.includes('\\') ? FAIL : inner
  }
  if (!PLAIN.test(s) || NOT_STRING.test(s)) return FAIL
  return s
}

function flowList(raw: string): string[] | Fail {
  const inner = raw.trim().slice(1, -1)
  if (inner.trim() === '') return []
  const out: string[] = []
  for (const part of inner.split(',')) {
    const v = scalar(part)
    if (v === FAIL || v === null) return FAIL
    out.push(v)
  }
  return out
}

function inline(raw: string): string | null | string[] | Fail {
  const s = raw.trim()
  if (s.startsWith('[')) return s.endsWith(']') && !/[[\]{}]/.test(s.slice(1, -1)) ? flowList(s) : FAIL
  return scalar(s)
}

/** Parses one indented run of `- item` lines, or FAIL. */
function blockList(lines: readonly string[]): string[] | Fail {
  const out: string[] = []
  let indent: string | null = null
  for (const line of lines) {
    const m = ITEM_LINE.exec(line)
    if (!m || (indent !== null && m[1] !== indent)) return FAIL
    indent = m[1] as string
    const v = scalar(m[2] ?? '')
    if (v === FAIL || v === null) return FAIL
    out.push(v)
  }
  return out
}

function nested(lines: readonly string[]): Record<string, string | null | string[]> | Fail {
  const out: Record<string, string | null | string[]> = {}
  const indent = KEY_LINE.exec(lines[0] as string)?.[1]
  if (!indent) return FAIL
  for (let i = 0; i < lines.length; ) {
    const m = KEY_LINE.exec(lines[i] as string)
    if (!m || m[1] !== indent || Object.hasOwn(out, m[2] as string)) return FAIL
    const children: string[] = []
    for (i++; i < lines.length && !KEY_LINE.test(lines[i] as string); i++) children.push(lines[i] as string)
    const v = m[3] === undefined ? (children.length === 0 ? null : blockList(children)) : children.length === 0 ? inline(m[3]) : FAIL
    if (v === FAIL || (Array.isArray(v) && children.length > 0 && !children.every((c) => (ITEM_LINE.exec(c)?.[1] ?? '').length > indent.length))) return FAIL
    out[m[2] as string] = v
  }
  return out
}

/** One top-level entry (its first line is `key:`), or FAIL. */
export function entryValue(text: string): Value | Fail {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '')
  if (lines.some((l) => l.includes('#') || l.includes('\t'))) return FAIL
  const m = KEY_LINE.exec(lines[0] as string)
  if (m?.[1] !== '') return FAIL
  const rest = lines.slice(1)
  if (m[3] !== undefined) return rest.length === 0 ? inline(m[3]) : FAIL
  if (rest.length === 0) return null
  return ITEM_LINE.test(rest[0] as string) ? blockList(rest) : nested(rest)
}

/** A string as a YAML scalar: plain when that reads back unchanged, else double-quoted. */
export function scalarText(value: string): string {
  return scalar(value) === value ? value : JSON.stringify(value)
}

/**
 * Rewrites the string values of one subset entry in place, token by token,
 * leaving every other character as written. Values under a nested key in
 * `skip` are untouched. FAIL when the entry is outside the subset.
 */
export function rewriteEntry(text: string, fn: (value: string) => string, skip: ReadonlySet<string>): string | Fail {
  if (entryValue(text) === FAIL) return FAIL
  let skipping = false
  const swap = (raw: string): string => {
    const v = scalar(raw)
    if (v === FAIL || v === null) return raw
    const next = fn(v)
    return next === v ? raw : raw.replace(raw.trim(), scalarText(next))
  }
  const swapInline = (raw: string): string => {
    const s = raw.trim()
    if (!s.startsWith('[')) return swap(raw)
    const items = flowList(s)
    if (items === FAIL) return raw
    const next = items.map(fn)
    return next.every((n, i) => n === items[i]) ? raw : raw.replace(s, `[${next.map(scalarText).join(', ')}]`)
  }
  return text
    .split('\n')
    .map((line) => {
      const key = KEY_LINE.exec(line)
      if (key) {
        if (key[1] !== '') skipping = skip.has(key[2] as string)
        if (key[3] === undefined || skipping) return line
        return line.slice(0, line.length - key[3].length) + swapInline(key[3])
      }
      const item = ITEM_LINE.exec(line)
      if (!item || item[2] === undefined || skipping) return line
      return line.slice(0, line.length - item[2].length) + swap(item[2])
    })
    .join('\n')
}
