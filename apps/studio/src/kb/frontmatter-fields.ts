import { isMap, isSeq, parseDocument } from 'yaml'
import { splitFrontmatter } from './markdown.ts'

/** The frontmatter keys the drawer edits. Everything else in the YAML is left exactly as written. */
export const DRAWER_FIELDS = ['title', 'type', 'lifecycle', 'clearance', 'scope', 'authority', 'valid_from', 'valid_until', 'supersedes', 'answers'] as const
export type DrawerField = (typeof DRAWER_FIELDS)[number]
export type DrawerValues = Record<DrawerField, string>

export type ReadFields = { ok: true; values: DrawerValues } | { ok: false; reason: 'missing' | 'yaml' | 'not-a-map'; line?: number; message?: string }

const blank = (): DrawerValues => Object.fromEntries(DRAWER_FIELDS.map((k) => [k, ''])) as DrawerValues

/** The drawer's fields as text, read from the Markdown's frontmatter. A field the YAML leaves out reads as ''. */
export function readDrawerFields(text: string): ReadFields {
  const split = splitFrontmatter(text)
  if (split.frontmatter === null) return { ok: false, reason: 'missing' }
  const doc = parseDocument(split.frontmatter)
  if (doc.errors.length > 0) {
    const line = doc.errors[0]?.linePos?.[0]?.line
    return { ok: false, reason: 'yaml', message: doc.errors[0]!.message.split('\n')[0] ?? 'Invalid YAML', ...(line ? { line: line + 1 } : {}) }
  }
  if (doc.contents !== null && !isMap(doc.contents)) return { ok: false, reason: 'not-a-map' }
  const values = blank()
  for (const k of DRAWER_FIELDS) {
    const v: unknown = doc.get(k)
    if (k === 'answers' && isSeq(v)) {
      values.answers = v.items.map(item => String(item)).join('\n')
      continue
    }
    values[k] = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v)
  }
  return { ok: true, values }
}

/**
 * Writes the drawer's fields back into the Markdown. Raw Markdown stays canonical: only changed keys
 * are touched, an emptied field removes its key, other keys, comments and the body are kept, and a
 * document without frontmatter gets one. Returns the text unchanged when the YAML cannot be parsed.
 */
export function writeDrawerFields(text: string, values: Partial<DrawerValues>): string {
  const split = splitFrontmatter(text)
  const doc = parseDocument(split.frontmatter ?? '')
  if (doc.errors.length > 0 || (doc.contents !== null && !isMap(doc.contents))) return text
  const before = readDrawerFields(text)
  for (const k of DRAWER_FIELDS) {
    const next = values[k]
    if (next === undefined) continue
    const trimmed = next.trim()
    if (before.ok && before.values[k] === trimmed) continue
    if (k === 'answers') doc.set(k, trimmed.split(/\r?\n/).map(line => line.trim()).filter(Boolean))
    else if (trimmed === '') doc.delete(k)
    else doc.set(k, trimmed)
  }
  const yaml = doc.contents === null || (isMap(doc.contents) && doc.contents.items.length === 0) ? '' : doc.toString({ lineWidth: 0 })
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = split.frontmatter === null ? text.slice(bom.length).replace(/^(\r?\n)+/, '') : split.body
  const head = `---\n${yaml}---\n${split.frontmatter === null ? '\n' : ''}`
  const crlf = split.frontmatter === null ? text.includes('\r\n') : /^\uFEFF?---[ \t]*\r\n/.test(text)
  return bom + (crlf ? head.replace(/\r?\n/g, '\r\n') : head) + body
}
