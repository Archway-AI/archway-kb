import { isScalar, parseDocument, stringify, visit } from 'yaml'
import { entryValue, FAIL, rewriteEntry } from './fast-yaml.ts'

const FM_RE = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/
const KEY_RE = /^([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:(?:[ \t]|\r?\n|$)/
const YAML_OPTS = { lineWidth: 0, flowCollectionPadding: false } as const

/** One top-level frontmatter entry with its exact source lines, or a comment/blank run (`key: null`). */
interface Block {
  key: string | null
  text: string
}

interface Frontmatter {
  blocks: readonly Block[]
  values: Readonly<Record<string, unknown>>
}

/**
 * Parsed frontmatter keyed by its YAML text. Every codemod re-reads the same
 * vault, so each distinct frontmatter is parsed once. Values are plain JSON
 * data that is never mutated, so Docs share them safely.
 */
const PARSED = new Map<string, Frontmatter | string>()
const VERIFY = process.env.KB_CODEMODS_VERIFY_CACHE === '1'

function parseFrontmatter(yaml: string): Frontmatter | string {
  let hit = PARSED.get(yaml)
  if (hit === undefined) {
    hit = parseUncached(yaml)
    PARSED.set(yaml, hit)
  }
  return hit
}

function parseUncached(yaml: string): Frontmatter | string {
  const blocks = splitBlocks(yaml === '' ? '' : `${yaml}\n`)
  const fast = blocks ? fastValues(blocks) : FAIL
  if (fast !== FAIL && !VERIFY) return { blocks: blocks as Block[], values: fast }
  const slow = parseWithYaml(yaml, blocks)
  if (fast !== FAIL && (typeof slow === 'string' || JSON.stringify(slow.values) !== JSON.stringify(fast))) {
    throw new Error(`fast frontmatter reader disagrees with yaml on:\n${yaml}`)
  }
  return slow
}

function fastValues(blocks: readonly Block[]): Record<string, unknown> | typeof FAIL {
  const values: Record<string, unknown> = {}
  for (const b of blocks) {
    if (b.key === null) {
      if (b.text.trim() !== '') return FAIL
      continue
    }
    const v = Object.hasOwn(values, b.key) ? FAIL : entryValue(b.text)
    if (v === FAIL) return FAIL
    values[b.key] = v
  }
  return values
}

function parseWithYaml(yaml: string, blocks: Block[] | null): Frontmatter | string {
  const doc = parseDocument(yaml, { uniqueKeys: true, prettyErrors: false })
  const json: unknown = doc.errors.length > 0 ? undefined : doc.toJSON()
  if (doc.errors.length > 0 || (json !== null && (typeof json !== 'object' || Array.isArray(json)))) {
    return 'frontmatter is not a valid YAML mapping'
  }
  const values = (json ?? {}) as Record<string, unknown>
  const keys = blocks?.flatMap((b) => (b.key === null ? [] : [b.key]))
  if (!blocks || JSON.stringify(keys) !== JSON.stringify(Object.keys(values))) {
    return 'frontmatter layout is too complex to edit safely'
  }
  return { blocks, values }
}

function splitBlocks(text: string): Block[] | null {
  const blocks: Block[] = []
  for (const line of text.split(/(?<=\n)/)) {
    if (line === '') continue
    const m = KEY_RE.exec(line)
    const last = blocks[blocks.length - 1]
    if (m) blocks.push({ key: m[1] as string, text: line })
    else if (/^\s*$|^[ \t]|^-( |\r?\n|$)/.test(line) && last?.key) last.text += line
    else if (/^\s*$|^#/.test(line)) blocks.push({ key: null, text: line })
    else return null
  }
  return blocks
}

/** Strings YAML reads back as the same plain string: no indicators, not a number, bool or null. */
const PLAIN_SAFE = /^[A-Za-z_][A-Za-z0-9 _./()-]*[A-Za-z0-9_.)]$|^[A-Za-z_]$/
const RESERVED = /^(true|false|null|yes|no|on|off|y|n|~)$/i

function plain(value: unknown): value is string {
  return typeof value === 'string' && PLAIN_SAFE.test(value) && !RESERVED.test(value) && !value.includes(' #') && !value.includes(': ')
}

/** `key: value` for the common shapes without building a YAML document; YAML itself for the rest. */
function renderEntry(key: string, value: unknown): string {
  if (plain(value)) return `${key}: ${value}\n`
  if (Array.isArray(value) && value.length > 0 && value.every(plain)) return `${key}:\n${value.map((v) => `  - ${v}\n`).join('')}`
  return stringify({ [key]: value }, YAML_OPTS)
}

/**
 * A Markdown file split into YAML frontmatter and body. Rendering a Doc that
 * was not edited returns the original text byte for byte. An edit re-renders
 * only the top-level frontmatter entry it touches; every other line is kept.
 */
export class Doc {
  readonly path: string
  readonly original: string
  readonly error: string | null
  body: string
  private readonly fmSource: string | null
  private blocks: readonly Block[]
  private values: Readonly<Record<string, unknown>>
  private fmDirty = false

  private constructor(path: string, original: string, fmSource: string | null, fm: Frontmatter | null, body: string, error: string | null) {
    this.path = path
    this.original = original
    this.fmSource = fmSource
    this.blocks = fm?.blocks ?? []
    this.values = fm?.values ?? {}
    this.body = body
    this.error = error
  }

  static parse(path: string, text: string): Doc {
    const m = FM_RE.exec(text)
    if (!m) return new Doc(path, text, null, null, text, null)
    const body = text.slice(m[0].length)
    const fm = parseFrontmatter(m[1] ?? '')
    return typeof fm === 'string' ? new Doc(path, text, m[0], null, body, fm) : new Doc(path, text, m[0], fm, body, null)
  }

  /** False when the frontmatter is malformed; such docs must not be edited. */
  get editable(): boolean {
    return this.error === null
  }

  get(key: string): unknown {
    return Object.hasOwn(this.values, key) ? this.values[key] : undefined
  }

  str(key: string): string | null {
    const v = this.get(key)
    if (typeof v === 'string') return v.trim() === '' ? null : v.trim()
    if (typeof v === 'number' || typeof v === 'boolean') return String(v)
    return null
  }

  list(key: string): string[] {
    const v = this.get(key)
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string')
    return typeof v === 'string' && v.trim() !== '' ? [v] : []
  }

  has(key: string): boolean {
    return Object.hasOwn(this.values, key)
  }

  set(key: string, value: unknown): void {
    this.assertEditable()
    if (JSON.stringify(this.get(key)) === JSON.stringify(value)) return
    this.putBlock(key, renderEntry(key, value), value)
  }

  delete(key: string): void {
    this.assertEditable()
    if (!this.has(key)) return
    this.blocks = this.blocks.filter((b) => b.key !== key)
    const { [key]: _, ...rest } = this.values
    this.values = rest
    this.fmDirty = true
  }

  /**
   * Rewrites string values under `key` (map keys excluded, and nothing below a
   * key in `skip`). Only that entry is re-rendered, keeping its flow/block
   * style. Returns how many strings changed.
   */
  mapStrings(key: string, fn: (value: string) => string, skip: ReadonlySet<string> = new Set()): number {
    this.assertEditable()
    if (!this.has(key)) return 0
    let changed = 0
    const counted = (v: string): string => {
      const next = fn(v)
      if (next !== v) changed++
      return next
    }
    const block = this.blocks.find((b) => b.key === key) as Block
    const fast = rewriteEntry(block.text, counted, skip)
    if (fast !== FAIL) {
      if (changed > 0) this.putBlock(key, fast, entryValue(fast))
      return changed
    }
    const replace = new Map<string, string>()
    const walk = (v: unknown): void => {
      if (typeof v === 'string') {
        const next = counted(v)
        if (next !== v) replace.set(v, next)
      } else if (Array.isArray(v)) v.forEach(walk)
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (!skip.has(k)) walk(x)
    }
    walk(this.get(key))
    if (changed === 0) return 0
    const doc = parseDocument(block.text)
    visit(doc, {
      Pair: (_, pair) => (isScalar(pair.key) && typeof pair.key.value === 'string' && skip.has(pair.key.value) ? visit.SKIP : undefined),
      Scalar: (k, node) => {
        if (k === 'key' || typeof node.value !== 'string') return
        const next = replace.get(node.value)
        if (next !== undefined) {
          node.value = next
          node.type = undefined
        }
      },
    })
    this.putBlock(key, doc.toString(YAML_OPTS), (doc.toJSON() as Record<string, unknown>)[key])
    return changed
  }

  render(): string {
    if (!this.fmDirty) return this.fmSource === null ? this.body : this.fmSource + this.body
    const yaml = this.blocks.map((b) => b.text).join('')
    const key = yaml.replace(/\r?\n$/, '')
    const fm: Frontmatter = { blocks: this.blocks, values: this.values }
    if (VERIFY) {
      const fresh = parseUncached(key)
      if (typeof fresh === 'string' || JSON.stringify(fresh.values) !== JSON.stringify(fm.values)) {
        throw new Error(`${this.path}: rendered frontmatter does not re-parse to the edited values`)
      }
    }
    PARSED.set(key, fm)
    return `---\n${yaml}---\n${this.body}`
  }

  private putBlock(key: string, text: string, value: unknown): void {
    const block: Block = { key, text: text.endsWith('\n') ? text : `${text}\n` }
    const i = this.blocks.findIndex((b) => b.key === key)
    this.blocks = i >= 0 ? this.blocks.map((b, j) => (j === i ? block : b)) : [...this.blocks, block]
    this.values = { ...this.values, [key]: value }
    this.fmDirty = true
  }

  private assertEditable(): void {
    if (this.error) throw new Error(`${this.path}: ${this.error}`)
  }
}
